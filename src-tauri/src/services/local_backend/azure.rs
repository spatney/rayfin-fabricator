//! Follows the Azure CLI's current account. rayfin-local signs the app in as
//! the developer's Azure account, and its connectors and functions reach Azure
//! and Fabric as that account, with tokens it keeps while they last: a backend
//! that runs when the account changes would go on as the previous one. So when
//! it changes, Fabricator starts each running backend again; then, for an app
//! that signs in as the developer, it signs the sessions out and reloads the
//! preview, which signs in again as the new account.
//!
//! The account comes from the Azure CLI's profile, `azureProfile.json`, which
//! is quick to read: `az account show` takes a second or more.

use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use serde::Deserialize;
use tauri::AppHandle;

use super::{state, LocalBackends};
use crate::types::{LocalIdentityRequest, LocalStatus};

/// How often Fabricator looks at the profile.
const POLL: Duration = Duration::from_secs(2);
/// How long a backend that starts again gets to run before Fabricator stops waiting for it.
const READY_WAIT: Duration = Duration::from_secs(180);

/// The Azure CLI's profile, in `AZURE_CONFIG_DIR`, else `~/.azure`.
fn profile_path() -> PathBuf {
  let dir = std::env::var_os("AZURE_CONFIG_DIR")
    .filter(|dir| !dir.is_empty())
    .map(PathBuf::from)
    .unwrap_or_else(|| crate::services::paths::home_dir().join(".azure"));
  dir.join("azureProfile.json")
}

#[derive(Deserialize)]
struct Profile {
  #[serde(default)]
  subscriptions: Vec<Subscription>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
  #[serde(default)]
  is_default: bool,
  #[serde(default)]
  tenant_id: String,
  #[serde(default)]
  user: Option<User>,
}

#[derive(Deserialize)]
struct User {
  #[serde(default)]
  name: String,
}

/// The current account in a profile's text: the user and tenant of its default
/// subscription, in lower case. `None` when none is current, or the text isn't
/// a profile.
fn current_account(profile: &str) -> Option<String> {
  // The Azure CLI writes it with a byte order mark.
  let profile: Profile = serde_json::from_str(profile.trim_start_matches('\u{feff}')).ok()?;
  let current = profile.subscriptions.into_iter().find(|s| s.is_default)?;
  let user = current.user?.name.trim().to_lowercase();
  let tenant = current.tenant_id.trim().to_lowercase();
  (!user.is_empty()).then(|| format!("{user} {tenant}"))
}

/// When the profile was last written, and its size: it's read again only when they change.
fn profile_stamp() -> Option<(SystemTime, u64)> {
  let meta = std::fs::metadata(profile_path()).ok()?;
  Some((meta.modified().ok()?, meta.len()))
}

fn read_account() -> Option<String> {
  std::fs::read_to_string(profile_path()).ok().as_deref().and_then(current_account)
}

/// The Azure CLI's current account (`"<user> <tenant>"`, in lower case), from its profile.
pub(crate) fn current() -> Option<String> {
  read_account()
}

/// Says when the backends should start again as another account: once the
/// profile names the same new account twice running, since the Azure CLI can
/// write it more than once as it signs in or out.
struct Follower {
  /// The account the backends run as.
  current: Option<String>,
  /// The account the profile named last.
  seen: Option<String>,
}

impl Follower {
  fn new(account: Option<String>) -> Self {
    Self { current: account.clone(), seen: account }
  }

  /// The account the profile names now; true when the backends should start again as it.
  fn changed(&mut self, now: Option<String>) -> bool {
    if now != self.seen {
      self.seen = now;
      return false;
    }
    if self.seen == self.current {
      return false;
    }
    self.current = self.seen.clone();
    true
  }
}

/// Follow the Azure CLI's account for as long as Fabricator runs.
pub fn watch(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let mut stamp = profile_stamp();
    let mut account = read_account();
    let mut follower = Follower::new(account.clone());
    loop {
      tokio::time::sleep(POLL).await;
      let now = profile_stamp();
      if now != stamp {
        stamp = now;
        account = read_account();
      }
      if follower.changed(account.clone()) {
        follow(&app).await;
      }
    }
  });
}

/// Start each running backend again as the Azure CLI's account now, then
/// bring the preview along.
async fn follow(app: &AppHandle) {
  let backends = state(app);
  let restarted = backends.restart_running(&t!("services.localBackend.azureAccountChanged")).await;
  for project_id in restarted {
    let app = app.clone();
    let backends = backends.clone();
    tauri::async_runtime::spawn(async move { sign_in_again(&app, &backends, &project_id).await });
  }
}

/// Once `project_id`'s backend runs again, bring the preview along when the app
/// signs in as the developer.
async fn sign_in_again(app: &AppHandle, backends: &LocalBackends, project_id: &str) {
  let Some(status) = sign_developer_in_again(backends, project_id, READY_WAIT).await else {
    return;
  };
  if let Some(url) = status.ready.and_then(|ready| ready.app_url) {
    crate::services::preview::reset_site_data_if_showing(app, &url).await;
  }
}

/// Once `project_id`'s backend runs again (within `wait`), when it signs the app
/// in as the developer: sign its sessions out, so a page that kept one signs in
/// again, and sign the developer in, so Preview as names the new account.
/// Returns the backend's status when it did.
pub(super) async fn sign_developer_in_again(backends: &LocalBackends, project_id: &str, wait: Duration) -> Option<LocalStatus> {
  let status = backends.until_running(project_id, wait).await?;
  let control = backends.control(project_id).ok()?;
  if control.identity().await.ok()?.kind != "developer" {
    return None;
  }
  let developer = LocalIdentityRequest { kind: "developer".into(), ..Default::default() };
  control.set_identity(&developer).await.ok()?;
  let _ = control.token(None, false).await;
  Some(status)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_current_account_is_the_default_subscriptions_user_and_tenant() {
    let profile = r#"{"installationId":"i","subscriptions":[
      {"id":"s1","isDefault":false,"tenantId":"T1","user":{"name":"Ana@Contoso.com","type":"user"}},
      {"id":"s2","isDefault":true,"tenantId":"T2","user":{"name":"Bo@Fabrikam.com","type":"user"}}
    ]}"#;
    assert_eq!(current_account(&format!("\u{feff}{profile}")).as_deref(), Some("bo@fabrikam.com t2"));
    let signed_out = r#"{"installationId":"i","subscriptions":[]}"#;
    assert_eq!(current_account(signed_out), None);
    assert_eq!(current_account(r#"{"subscriptions":[{"isDefault":true,"tenantId":"t"}]}"#), None);
    assert_eq!(current_account("{\"subscriptions\": [{"), None, "a profile caught half written");
  }

  #[test]
  fn backends_follow_an_account_once_the_profile_settles_on_it() {
    let account = |name: &str| Some(name.to_string());
    let mut follower = Follower::new(account("ana"));
    assert!(!follower.changed(account("ana")));
    // Signing in writes the profile more than once.
    assert!(!follower.changed(None));
    assert!(!follower.changed(account("bo")));
    assert!(follower.changed(account("bo")), "the same new account twice running");
    assert!(!follower.changed(account("bo")));
    // A blip that comes back to the same account changes nothing.
    assert!(!follower.changed(None));
    assert!(!follower.changed(account("bo")));
    assert!(!follower.changed(account("bo")));
    // Signing out is a change too: the backends stop acting as the account.
    assert!(!follower.changed(None));
    assert!(follower.changed(None));
  }
}
