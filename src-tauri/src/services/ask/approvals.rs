//! Calls that wait for the user's approval: an app's function, or a connector
//! operation that could change data. The agent's tool asks, the screen shows a
//! card with the call, and `ask_approve` answers. No answer in time, or the
//! answer stopping, declines it.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use once_cell::sync::Lazy;
use tokio::sync::oneshot;

use super::{ApprovalOutcome, AskApproval, AskEvent};
use crate::services::exec::CancelToken;

/// How long a call waits for an answer.
pub const WAIT: Duration = Duration::from_secs(5 * 60);

static PENDING: Lazy<Mutex<HashMap<String, oneshot::Sender<bool>>>> = Lazy::new(Default::default);

fn pending() -> std::sync::MutexGuard<'static, HashMap<String, oneshot::Sender<bool>>> {
  PENDING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Ask the user, through `emit`, to approve `approval`, and wait for the answer.
pub async fn request(
  approval: AskApproval,
  emit: &(dyn Fn(AskEvent) + Send + Sync),
  token: &CancelToken,
  wait: Duration,
) -> ApprovalOutcome {
  let id = approval.id.clone();
  let (tx, rx) = oneshot::channel();
  pending().insert(id.clone(), tx);
  emit(AskEvent::Approval { approval });
  let outcome = tokio::select! {
    answer = rx => match answer {
      Ok(true) => ApprovalOutcome::Approved,
      Ok(false) => ApprovalOutcome::Declined,
      Err(_) => ApprovalOutcome::Expired,
    },
    () = token.wait_cancelled() => ApprovalOutcome::Expired,
    () = tokio::time::sleep(wait) => ApprovalOutcome::Expired,
  };
  pending().remove(&id);
  emit(AskEvent::ApprovalSettled { id, outcome });
  outcome
}

/// The user's answer to approval `id`; false when nothing waits for it.
pub fn answer(id: &str, approved: bool) -> bool {
  match pending().remove(id) {
    Some(tx) => tx.send(approved).is_ok(),
    None => false,
  }
}

/// Decline every call that waits: the experiment was turned off.
pub fn decline_all() {
  for (_, tx) in pending().drain() {
    let _ = tx.send(false);
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::DataSource;
  use std::sync::Arc;

  fn approval(id: &str) -> AskApproval {
    AskApproval {
      id: id.into(),
      project_id: "p".into(),
      app_name: "Sales".into(),
      kind: "function".into(),
      target: "closeMonth".into(),
      input: serde_json::json!({ "month": "2026-11" }),
      document: None,
      file: None,
      reason: "To total November.".into(),
      source: DataSource::Published,
      fallback: false,
    }
  }

  fn recorder() -> (Arc<Mutex<Vec<String>>>, impl Fn(AskEvent) + Send + Sync) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    (seen, move |event: AskEvent| {
      let name = match event {
        AskEvent::Approval { approval } => format!("asked {}", approval.id),
        AskEvent::ApprovalSettled { id, outcome } => format!("settled {id} {outcome:?}"),
        _ => "other".into(),
      };
      sink.lock().unwrap().push(name);
    })
  }

  #[tokio::test]
  async fn an_answer_settles_the_call() {
    let (seen, emit) = recorder();
    let token = CancelToken::new();
    let waiting = tokio::spawn(async move { request(approval("a1"), &emit, &token, WAIT).await });
    while !pending().contains_key("a1") {
      tokio::task::yield_now().await;
    }
    assert!(answer("a1", true));
    assert_eq!(waiting.await.unwrap(), ApprovalOutcome::Approved);
    assert_eq!(*seen.lock().unwrap(), ["asked a1", "settled a1 Approved"]);
    assert!(!answer("a1", true), "an answered call takes no second answer");
  }

  #[tokio::test]
  async fn declining_stopping_and_waiting_too_long_all_mean_no() {
    let (_, emit) = recorder();
    let token = CancelToken::new();
    let declined = {
      let token = token.clone();
      tokio::spawn(async move { request(approval("a2"), &emit, &token, WAIT).await })
    };
    while !pending().contains_key("a2") {
      tokio::task::yield_now().await;
    }
    assert!(answer("a2", false));
    assert_eq!(declined.await.unwrap(), ApprovalOutcome::Declined);

    let (_, emit) = recorder();
    let stopped = {
      let token = token.clone();
      tokio::spawn(async move { request(approval("a3"), &emit, &token, WAIT).await })
    };
    while !pending().contains_key("a3") {
      tokio::task::yield_now().await;
    }
    token.cancel();
    assert_eq!(stopped.await.unwrap(), ApprovalOutcome::Expired);

    let (_, emit) = recorder();
    let outcome = request(approval("a4"), &emit, &CancelToken::new(), Duration::from_millis(10)).await;
    assert_eq!(outcome, ApprovalOutcome::Expired);
    assert!(!pending().contains_key("a4"));
  }
}
