//! Source-writing chat turns and deployments share one per-project lease, so a
//! deploy never publishes a half-written turn and a turn never edits source
//! while `rayfin up` is packaging it. A lease also holds the project's lock
//! (`project_locks`), so no other Fabricator window opens or changes it meanwhile.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::services::project_locks::{self, ProjectLocks};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Owner {
  Chat,
  Deploy,
  Team,
  Secrets,
  Export,
  Relocate,
  Restore,
}

impl Owner {
  fn busy_message(self) -> String {
    match self {
      Owner::Chat => t!("services.projectMutation.busyChat"),
      Owner::Deploy => t!("services.projectMutation.busyDeploy"),
      Owner::Team => t!("services.projectMutation.busyTeam"),
      Owner::Secrets => t!("services.projectMutation.busySecrets"),
      Owner::Export => t!("services.projectMutation.busyExport"),
      Owner::Relocate => t!("services.projectMutation.busyRelocate"),
      Owner::Restore => t!("services.projectMutation.busyRestore"),
    }
  }
}

struct Lease {
  generation: String,
  owner: Owner,
}

#[derive(Clone)]
pub struct ProjectMutations {
  inner: Arc<Mutex<HashMap<String, Lease>>>,
  windows: &'static ProjectLocks,
}

impl Default for ProjectMutations {
  fn default() -> Self {
    ProjectMutations { inner: Default::default(), windows: project_locks::shared() }
  }
}

/// Releases the project's lease when dropped (only if it still owns it).
pub struct MutationGuard {
  state: ProjectMutations,
  project_id: String,
  generation: String,
}

impl Drop for MutationGuard {
  fn drop(&mut self) {
    let mut map = self.state.inner.lock().unwrap();
    if map.get(&self.project_id).is_some_and(|l| l.generation == self.generation) {
      map.remove(&self.project_id);
      self.state.windows.give(&self.project_id);
    }
  }
}

impl ProjectMutations {
  fn acquire(&self, project_id: &str, owner: Owner) -> Result<MutationGuard, String> {
    let mut map = self.inner.lock().map_err(|_| t!("services.projectMutation.unavailable"))?;
    if let Some(existing) = map.get(project_id) {
      return Err(existing.owner.busy_message());
    }
    self.windows.take(project_id)?;
    let generation = uuid::Uuid::new_v4().to_string();
    map.insert(project_id.to_string(), Lease { generation: generation.clone(), owner });
    Ok(MutationGuard { state: self.clone(), project_id: project_id.to_string(), generation })
  }

  /// Lease the project for a source-writing chat turn.
  pub fn chat(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Chat)
  }

  /// Lease the project for a deployment (or deployment switch).
  pub fn deploy(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Deploy)
  }

  /// Lease a team project while Fabricator commits, pushes, updates or
  /// publishes its working branch.
  pub fn team(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Team)
  }

  /// Lease the project while the Rayfin CLI sets or deletes a secret: it
  /// rewrites `rayfin/rayfin.yml`, which a turn or a deploy may be using.
  pub fn secrets(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Secrets)
  }

  /// Lease the project while its files are written to an export, so the file
  /// never holds a half-written turn or a half-updated publishing record.
  pub fn export(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Export)
  }

  /// Lease the project while it's pointed at another folder, so no turn,
  /// publish or export runs in the folder it's leaving.
  pub fn relocate(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Relocate)
  }

  /// Lease the project while its files go back to an earlier version, so no turn
  /// or publish reads them half-way.
  pub fn restore(&self, project_id: &str) -> Result<MutationGuard, String> {
    self.acquire(project_id, Owner::Restore)
  }

  /// Run `write`, which updates the project's record of its published apps, once no other change
  /// to the project is running. A chat turn has nothing to do with that record and can take long,
  /// so it isn't waited for.
  pub async fn record<R>(&self, project_id: &str, write: impl FnOnce() -> R) -> R {
    loop {
      {
        // Nothing else starts while this is locked.
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if map.get(project_id).is_none_or(|lease| lease.owner == Owner::Chat) {
          return write();
        }
      }
      tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
  }

  /// Whether a chat turn, publish or other change runs in the project.
  pub fn busy(&self, project_id: &str) -> bool {
    self.inner.lock().unwrap_or_else(|e| e.into_inner()).contains_key(project_id)
  }

  #[cfg(test)]
  fn in_window(windows: &'static ProjectLocks) -> ProjectMutations {
    ProjectMutations { inner: Default::default(), windows }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_change_in_one_window_holds_the_project_off_in_another() {
    let dir = std::env::temp_dir().join(format!("fab-leases-{}", uuid::Uuid::new_v4()));
    let window = || ProjectMutations::in_window(Box::leak(Box::new(ProjectLocks::at(Some(dir.clone())))));
    let (one, two) = (window(), window());
    let chat = one.chat("p").unwrap();
    let elsewhere = two.deploy("p").err();
    drop(chat);
    let after = two.deploy("p").is_ok();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(elsewhere.unwrap().contains("another Fabricator window"));
    assert!(after, "the lease's end lets the other window in");
  }

  #[test]
  fn chat_and_deploy_exclude_each_other_until_released() {
    let state = ProjectMutations::default();
    let chat = state.chat("p").unwrap();
    assert!(state.deploy("p").err().unwrap().contains("Copilot is still working"));
    assert!(state.chat("p").is_err());
    drop(chat);
    let deploy = state.deploy("p").unwrap();
    assert!(state.chat("p").err().unwrap().contains("is publishing"));
    drop(deploy);
    assert!(!state.busy("p"));
  }

  #[tokio::test]
  async fn the_published_apps_record_is_written_during_a_turn_but_not_during_a_switch() {
    let state = ProjectMutations::default();
    let turn = state.chat("p").unwrap();
    assert_eq!(state.record("p", || "written").await, "written");
    drop(turn);
    let switch = state.deploy("p").unwrap();
    let waiting = tokio::spawn({
      let state = state.clone();
      async move { state.record("p", || std::time::Instant::now()).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let switched = std::time::Instant::now();
    drop(switch);
    assert!(waiting.await.unwrap() >= switched);
  }

  #[test]
  fn leases_are_per_project() {
    let state = ProjectMutations::default();
    let a = state.chat("p").unwrap();
    let b = state.deploy("q").unwrap();
    assert!(state.busy("p") && state.busy("q"));
    drop(a);
    assert!(!state.busy("p"));
    assert!(state.chat("p").is_ok());
    drop(b);
    assert!(!state.busy("q"));
  }

  #[test]
  fn team_work_excludes_chat_turns() {
    let state = ProjectMutations::default();
    let team = state.team("p").unwrap();
    assert!(state.chat("p").err().unwrap().contains("publishing"));
    drop(team);
    let chat = state.chat("p").unwrap();
    assert!(state.team("p").err().unwrap().contains("Copilot is still working"));
    drop(chat);
  }

  #[test]
  fn secret_changes_exclude_turns_and_deploys() {
    let state = ProjectMutations::default();
    let secrets = state.secrets("p").unwrap();
    assert!(state.deploy("p").err().unwrap().contains("secrets"));
    assert!(state.chat("p").err().unwrap().contains("secrets"));
    drop(secrets);
    let deploy = state.deploy("p").unwrap();
    assert!(state.secrets("p").err().unwrap().contains("is publishing"));
    drop(deploy);
  }

  #[test]
  fn changing_the_folder_waits_for_turns_and_publishes_and_holds_them_off() {
    let state = ProjectMutations::default();
    let chat = state.chat("p").unwrap();
    assert!(state.relocate("p").err().unwrap().contains("Copilot is still working"));
    drop(chat);
    let deploy = state.deploy("p").unwrap();
    assert!(state.relocate("p").err().unwrap().contains("is publishing"));
    drop(deploy);
    let relocate = state.relocate("p").unwrap();
    assert!(state.chat("p").err().unwrap().contains("changing this project's folder"));
    assert!(state.export("p").is_err());
    drop(relocate);
    assert!(!state.busy("p"));
  }
}
