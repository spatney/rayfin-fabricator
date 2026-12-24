//! Shared Fabric helper transport. Tokens remain in the Node child; Rust only
//! reads its structured result and never accepts success from a failed process.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use once_cell::sync::{Lazy, OnceCell};
use regex::Regex;
use serde::de::DeserializeOwned;
use tokio::sync::Mutex;

use crate::services::{exec, paths};

pub const HELPER_SOURCE: &str = include_str!("fabric_auth_helper.mjs");

/// How long a process that opens the Rayfin CLI's token cache keeps the next
/// one waiting, when it's still running: long enough to have opened the cache,
/// which the CLI does within a few seconds of starting.
const CACHE_OPEN_WAIT: Duration = Duration::from_secs(20);

/// Taken while a process that opens the token cache starts. See [`one_at_a_time`].
static CACHE_OPENING: Mutex<()> = Mutex::const_new(());

static LOGIN_ERROR: Lazy<Regex> = Lazy::new(|| {
  Regex::new(concat!(
    r"(?i)\b(interaction_required|login_required|consent_required|invalid_grant|",
    r"no_account_error|no_account_in_silent_request|no_tokens_found)\b|",
    r"\bno (?:cached )?(?:account|credentials?|tokens?|session)\b|",
    r"\bnot (?:signed|logged) in\b|",
    r"\b(?:sign[ -]?in|log[ -]?in|interactive authentication) (?:is )?required\b|",
    r"\binteractive\s+(?:log[ -]?in|authentication)\s+(?:(?:was|is)\s+)?not\s+allowed\b|",
    r"\b(?:please|must|need to) (?:sign|log)[ -]?in\b|",
    r"\b(?:access|refresh) token\b[^\n]*(?:expired|revoked)|",
    r"\bAADSTS(?:50058|50076|50079|50173|65001|70043|700082|700084)\b|",
    r#"(?:run|use)\s+[`'"]?(?:az|rayfin) login\b"#,
  ))
  .unwrap()
});
static AZ_ERROR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\baz\b|azure cli").unwrap());
static TRANSPORT_ERROR: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b|timed? ?out|network (?:error|request failed)|fetch failed").unwrap()
});
static BEARER: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\bBearer\s+[^\s"',;]+"#).unwrap());
static JWT: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b").unwrap());

pub fn failure_flags(error: &str) -> (bool, bool) {
  if TRANSPORT_ERROR.is_match(error) {
    return (false, false);
  }
  let login = LOGIN_ERROR.is_match(error);
  let az = AZ_ERROR.is_match(error)
    && (login || error.to_lowercase().contains("not found") || error.to_lowercase().contains("not recognized"));
  (login && !az, az)
}

pub fn failure_message(res: &exec::RunResult) -> String {
  let message = if res.not_found {
    t!("services.fabricHelper.nodeMissing")
  } else if !res.stderr.trim().is_empty() {
    res.stderr.trim().to_string()
  } else if let Some(error) = serde_json::from_str::<serde_json::Value>(res.stdout.trim())
    .ok()
    .and_then(|value| value.get("error").and_then(|error| error.as_str()).map(str::to_owned))
  {
    error
  } else if !res.stdout.trim().is_empty() {
    t!("services.fabricHelper.invalidResponse")
  } else {
    match res.exit_code {
      Some(code) => t!("services.fabricHelper.failedCode", code = code),
      None => t!("services.fabricHelper.failedUnknown"),
    }
  };
  redact(&message)
}

/// `text` with bearer tokens and JWTs masked, for errors shown in the app.
pub fn redact(text: &str) -> String {
  JWT.replace_all(&BEARER.replace_all(text, "Bearer [redacted]"), "[redacted]").into_owned()
}

pub fn parse_helper_output<T: DeserializeOwned>(res: &exec::RunResult) -> Result<T, String> {
  if !res.ok || res.not_found {
    return Err(failure_message(res));
  }
  serde_json::from_str(res.stdout.trim()).map_err(|_| failure_message(res))
}

pub fn write_helper() -> std::io::Result<PathBuf> {
  static HELPER_PATH: OnceCell<PathBuf> = OnceCell::new();
  HELPER_PATH
    .get_or_try_init(|| {
      let path = paths::ensure_data_dir()?.join("fabric_auth_helper.mjs");
      std::fs::write(&path, HELPER_SOURCE)?;
      Ok(path)
    })
    .cloned()
}

/// Run `task`, which starts a Rayfin CLI command or Fabric helper that opens the
/// CLI's token cache, once the one before it has finished or has run for
/// [`CACHE_OPEN_WAIT`].
///
/// Opening the cache first checks that its encryption works, with a test file in
/// the CLI's folder that every process shares. Two processes checking at once
/// can fail the check; the CLI then falls back to an unencrypted cache, can't
/// read the encrypted one, and deletes it, which signs you out of Fabric. Every
/// Fabricator window takes its turn with the same lock file, so windows take
/// turns too. The process acts as the account active in Accounts, which another
/// window may have switched.
pub async fn one_at_a_time<F: Future>(task: F) -> F::Output {
  crate::services::fabric_accounts::follow_active();
  // Unit tests keep out of the real data folder.
  let windows = (!cfg!(test)).then(|| paths::data_dir().join("rayfin-cache.lock"));
  take_turn(&CACHE_OPENING, windows.as_deref(), CACHE_OPEN_WAIT, task).await
}

async fn take_turn<F: Future>(turns: &Mutex<()>, windows: Option<&Path>, wait: Duration, task: F) -> F::Output {
  let turn = turns.lock().await;
  // Another window's turn ends within `wait` too, so one that takes twice as
  // long is stuck, and isn't waited for any longer.
  let window_turn = match windows {
    Some(path) => other_windows_turn(path, wait * 2).await,
    None => None,
  };
  tokio::pin!(task);
  tokio::select! {
    output = &mut task => return output,
    () = tokio::time::sleep(wait) => {}
  }
  drop(window_turn);
  drop(turn);
  task.await
}

/// The lock file at `path`, once no other window holds it or `patience` runs
/// out; `None` without one.
async fn other_windows_turn(path: &Path, patience: Duration) -> Option<std::fs::File> {
  if let Some(dir) = path.parent() {
    let _ = std::fs::create_dir_all(dir);
  }
  let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path).ok()?;
  let deadline = tokio::time::Instant::now() + patience;
  loop {
    match file.try_lock() {
      Ok(()) => return Some(file),
      Err(std::fs::TryLockError::WouldBlock) if tokio::time::Instant::now() < deadline => {
        tokio::time::sleep(Duration::from_millis(50)).await
      }
      Err(_) => return None,
    }
  }
}

/// Run a Fabric helper, `node <script> …`, that opens the Rayfin CLI's token
/// cache: one at a time (see [`one_at_a_time`]).
pub async fn run_helper(args: &[&str], opts: exec::RunOptions) -> exec::RunResult {
  one_at_a_time(exec::run("node", args, opts)).await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn auth_failures_are_distinct_from_permission_and_transport_errors() {
    assert_eq!(failure_flags("no cached account"), (true, false));
    assert_eq!(failure_flags("invalid_grant: AADSTS700082"), (true, false));
    assert_eq!(failure_flags("Please run 'az login'"), (false, true));
    for message in [
      "Silent token acquisition failed and interactive login was not allowed",
      "Silent token acquisition failed and interactive login is not allowed",
      "Interactive login not allowed",
    ] {
      assert_eq!(failure_flags(message), (true, false), "{message}");
    }
    for message in [
      "Unexpected token in JSON",
      "Workspace role assignment failed (403)",
      "Account limit exceeded",
      "az account get-access-token timed out",
      "Network request failed: token endpoint",
      "Silent token acquisition failed and interactive login was not allowed: request timed out",
    ] {
      assert_eq!(failure_flags(message), (false, false), "{message}");
    }
  }

  #[test]
  fn failed_process_cannot_return_success() {
    let res = exec::RunResult {
      ok: false,
      exit_code: Some(1),
      stdout: r#"{"ok":true,"workspaces":[]}"#.into(),
      stderr: "process terminated".into(),
      not_found: false,
      stopped: false,
    };
    assert!(parse_helper_output::<serde_json::Value>(&res).is_err());
  }

  async fn step(log: &std::sync::Mutex<Vec<String>>, name: &str, ms: u64) {
    log.lock().unwrap().push(format!("{name} start"));
    tokio::time::sleep(Duration::from_millis(ms)).await;
    log.lock().unwrap().push(format!("{name} end"));
  }

  /// The lock file the windows of a test share, in a folder removed afterwards.
  struct WindowsLock(PathBuf);

  impl WindowsLock {
    fn new() -> WindowsLock {
      let dir = std::env::temp_dir().join(format!("fab-rayfin-lock-{}", uuid::Uuid::new_v4()));
      WindowsLock(dir.join("rayfin-cache.lock"))
    }
  }

  impl Drop for WindowsLock {
    fn drop(&mut self) {
      if let Some(dir) = self.0.parent() {
        let _ = std::fs::remove_dir_all(dir);
      }
    }
  }

  #[tokio::test]
  async fn processes_that_open_the_token_cache_start_one_at_a_time() {
    let (turns, log, windows) = (Mutex::new(()), std::sync::Mutex::new(Vec::new()), WindowsLock::new());
    let wait = Duration::from_secs(5);
    tokio::join!(
      take_turn(&turns, Some(&windows.0), wait, step(&log, "check", 30)),
      take_turn(&turns, Some(&windows.0), wait, step(&log, "list", 0))
    );
    assert_eq!(*log.lock().unwrap(), ["check start", "check end", "list start", "list end"]);
  }

  #[tokio::test]
  async fn a_long_process_lets_the_next_one_start_once_it_has_had_time_to_open_the_cache() {
    let (turns, log, windows) = (Mutex::new(()), std::sync::Mutex::new(Vec::new()), WindowsLock::new());
    let wait = Duration::from_millis(20);
    tokio::join!(
      take_turn(&turns, Some(&windows.0), wait, step(&log, "deploy", 400)),
      take_turn(&turns, Some(&windows.0), wait, step(&log, "check", 0))
    );
    assert_eq!(*log.lock().unwrap(), ["deploy start", "check start", "check end", "deploy end"]);
  }

  #[tokio::test]
  async fn processes_in_different_windows_take_turns_too() {
    // Each window orders its own processes; the lock file orders the windows.
    let (here, there, log, windows) = (Mutex::new(()), Mutex::new(()), std::sync::Mutex::new(Vec::new()), WindowsLock::new());
    let wait = Duration::from_secs(5);
    tokio::join!(
      take_turn(&here, Some(&windows.0), wait, step(&log, "publish", 120)),
      take_turn(&there, Some(&windows.0), wait, step(&log, "check", 0))
    );
    assert_eq!(*log.lock().unwrap(), ["publish start", "publish end", "check start", "check end"]);
  }

  #[test]
  fn fallback_errors_redact_authorization_values() {
    let res = exec::RunResult {
      ok: false,
      exit_code: Some(1),
      stdout: String::new(),
      stderr: "Request rejected: Bearer synthetic-test-value".into(),
      not_found: false,
      stopped: false,
    };
    assert_eq!(failure_message(&res), "Request rejected: Bearer [redacted]");
  }

  #[test]
  fn fabric_auth_helper_regressions() {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
      .join("src").join("services").join("fabric_auth_helper.test.mjs");
    let output = match std::process::Command::new("node").arg("--test").arg(script).output() {
      Ok(output) => output,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
      Err(error) => panic!("Could not run offline Fabric auth tests: {error}"),
    };
    assert!(
      output.status.success(),
      "{}\n{}",
      String::from_utf8_lossy(&output.stdout),
      String::from_utf8_lossy(&output.stderr)
    );
  }
}
