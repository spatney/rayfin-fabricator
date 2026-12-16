//! Which Fabricator window a project is open in. Each window is its own process,
//! and a project is open in one window at a time: the window holds a lock file
//! for the project while it shows it, and while a chat turn, publish or other
//! change (`project_mutation`) runs in it. After switching away, idle projects
//! keep their locks until their local processes have stopped.

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions, TryLockError};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

use crate::services::paths;

struct Held {
  _file: File,
  reasons: usize,
  releasing: bool,
}

#[derive(Default)]
struct OpenProjects {
  shown: Option<String>,
  owned: HashSet<String>,
}

pub struct ProjectLocks {
  /// Where the lock files are; `None` keeps no locks.
  dir: Option<PathBuf>,
  /// The locks this window holds, each with how many reasons it has to.
  held: Mutex<HashMap<String, Held>>,
  open: Mutex<OpenProjects>,
  changed: Notify,
}

pub struct ProjectLease<'a> {
  windows: &'a ProjectLocks,
  id: String,
}

impl Drop for ProjectLease<'_> {
  fn drop(&mut self) {
    self.windows.give(&self.id);
  }
}

struct Release<'a> {
  windows: &'a ProjectLocks,
  id: String,
  completed: bool,
}

impl Drop for Release<'_> {
  fn drop(&mut self) {
    if self.completed {
      return;
    }
    if let Some(held) = self.windows.held.lock().unwrap().get_mut(&self.id) {
      held.releasing = false;
    }
  }
}

/// This window's locks. Unit tests keep none, so they never touch the real
/// data folder.
static SHARED: Lazy<ProjectLocks> =
  Lazy::new(|| ProjectLocks::at((!cfg!(test)).then(|| paths::data_dir().join("project-locks"))));

pub fn shared() -> &'static ProjectLocks {
  &SHARED
}

impl ProjectLocks {
  pub fn at(dir: Option<PathBuf>) -> ProjectLocks {
    ProjectLocks { dir, held: Mutex::new(HashMap::new()), open: Mutex::new(OpenProjects::default()), changed: Notify::new() }
  }

  /// Hold `id`'s lock for one more reason. Fails while another window holds it.
  /// A lock file that can't be made doesn't stand in the way.
  pub fn take(&self, id: &str) -> Result<(), String> {
    let Some(dir) = &self.dir else { return Ok(()) };
    let mut held = self.held.lock().unwrap();
    if let Some(lock) = held.get_mut(id) {
      if lock.releasing {
        return Err(t!("services.projectLocks.closing"));
      }
      lock.reasons += 1;
      return Ok(());
    }
    let file = match lock_file(dir, id) {
      Ok(file) => file,
      Err(e) => {
        log::warn!("couldn't open the lock file of project {id}: {e}");
        return Ok(());
      }
    };
    match file.try_lock() {
      Ok(()) => {
        held.insert(id.to_string(), Held { _file: file, reasons: 1, releasing: false });
        Ok(())
      }
      Err(TryLockError::WouldBlock) => Err(t!("services.projectLocks.openElsewhere")),
      Err(TryLockError::Error(e)) => {
        log::warn!("couldn't lock project {id}: {e}");
        Ok(())
      }
    }
  }

  /// Keep an already-owned project while a local process starts or work runs.
  /// Delayed requests must not restart a project this window already released.
  pub fn lease(&self, id: &str) -> Result<ProjectLease<'_>, String> {
    if self.dir.is_some() {
      let mut open = self.open.lock().unwrap();
      let mut held = self.held.lock().unwrap();
      let lock = held.get_mut(id).ok_or_else(|| t!("services.projectLocks.notOpen"))?;
      if lock.releasing {
        return Err(t!("services.projectLocks.closing"));
      }
      if open.owned.insert(id.to_string()) {
        lock.reasons += 1;
      }
      lock.reasons += 1;
    }
    Ok(ProjectLease { windows: self, id: id.to_string() })
  }

  /// Let go of one reason to hold `id`'s lock; with none left, of the lock.
  pub fn give(&self, id: &str) {
    let mut held = self.held.lock().unwrap();
    if let Some(lock) = held.get_mut(id) {
      lock.reasons -= 1;
      if lock.reasons == 0 {
        held.remove(id);
      }
    }
    self.changed.notify_waiters();
  }

  /// Show project `id` in this window, or none (`None`, when the one shown is
  /// closed). Previous projects are released after their work and processes end.
  pub fn open(&self, id: Option<&str>) -> Result<(), String> {
    let mut open = self.open.lock().unwrap();
    if let Some(id) = id {
      if open.owned.contains(id) {
        if self.held.lock().unwrap().get(id).is_some_and(|lock| lock.releasing) {
          return Err(t!("services.projectLocks.closing"));
        }
      } else {
        self.take(id)?;
        open.owned.insert(id.to_string());
      }
    }
    open.shown = id.map(str::to_string);
    self.changed.notify_waiters();
    Ok(())
  }

  /// Close the window's projects, keeping their locks until cleanup completes.
  pub fn close_all(&self) {
    self.open.lock().unwrap().shown = None;
    self.changed.notify_waiters();
  }

  /// Forget project `id`, removed in this window.
  pub fn forget(&self, id: &str) {
    let mut open = self.open.lock().unwrap();
    if open.owned.remove(id) {
      if open.shown.as_deref() == Some(id) {
        open.shown = None;
      }
      self.give(id);
    }
  }

  fn inactive(&self) -> Vec<String> {
    let open = self.open.lock().unwrap();
    open.owned.iter().filter(|id| open.shown.as_ref() != Some(id)).cloned().collect()
  }

  /// Exclude new work and reopening during cleanup, and unlock only on success.
  pub async fn release_idle<F, Fut>(&self, id: &str, stop: F) -> Result<bool, String>
  where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<(), String>>,
  {
    let mut release = {
      let open = self.open.lock().unwrap();
      if open.shown.as_deref() == Some(id) || !open.owned.contains(id) {
        return Ok(false);
      }
      let mut held = self.held.lock().unwrap();
      if let Some(lock) = held.get_mut(id) {
        if lock.reasons != 1 || lock.releasing {
          return Ok(false);
        }
        lock.releasing = true;
      }
      Release { windows: self, id: id.to_string(), completed: false }
    };
    stop().await?;
    release.completed = true;
    self.forget(id);
    drop(release);
    Ok(true)
  }
}

/// One cleanup task per Fabricator process, woken by switches and finished work.
pub fn watch(app: &tauri::AppHandle) {
  use tauri::Manager;
  use crate::services::{dev_server::DevServers, journal, local_backend};

  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let locks = shared();
    loop {
      let changed = locks.changed.notified();
      tokio::pin!(changed);
      changed.as_mut().enable();
      let mut retry = false;
      for id in locks.inactive() {
        let result = locks.release_idle(&id, || async {
          local_backend::state(&app).stop_for_release(&id).await?;
          app.state::<DevServers>().stop(&id).await.map_err(|error| error.to_string())
        }).await;
        if let Err(error) = result {
          retry = true;
          log::error!("couldn't release project {id}: {error}");
          journal::entry(journal::Level::Error, journal::Area::Preview, "project.release.failed", &error)
            .project(Some(id))
            .surface(journal::Surface::Backend)
            .write();
        }
      }
      tokio::select! {
        _ = changed => {}
        _ = tokio::time::sleep(std::time::Duration::from_secs(1)), if retry => {}
      }
    }
  });
}

/// The lock file of project `id`. Ids are UUIDs; any other is hashed into a name.
fn lock_file(dir: &Path, id: &str) -> std::io::Result<File> {
  std::fs::create_dir_all(dir)?;
  let plain = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
  let name = if plain { id.to_string() } else { hex::encode(Sha256::digest(id.as_bytes())) };
  OpenOptions::new().read(true).write(true).create(true).truncate(false).open(dir.join(format!("{name}.lock")))
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Two windows' locks in one folder, removed afterwards.
  struct Windows(PathBuf);

  impl Windows {
    fn new() -> Windows {
      Windows(std::env::temp_dir().join(format!("fab-project-locks-{}", uuid::Uuid::new_v4())))
    }

    fn window(&self) -> ProjectLocks {
      ProjectLocks::at(Some(self.0.clone()))
    }
  }

  impl Drop for Windows {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  #[tokio::test]
  async fn switching_releases_the_previous_project_only_after_its_processes_stop() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    assert!(two.open(Some("a")).unwrap_err().contains("another Fabricator window"));
    // Shown again in the same window, it's still that window's.
    one.open(Some("a")).unwrap();
    one.open(Some("b")).unwrap();
    assert!(two.open(Some("a")).is_err());
    assert!(one.release_idle("a", || async {
      assert!(two.open(Some("a")).is_err(), "cleanup still owns the project");
      assert!(one.take("a").unwrap_err().contains("closing"));
      assert!(one.lease("a").err().unwrap().contains("closing"));
      assert!(one.open(Some("a")).unwrap_err().contains("closing"));
      Ok(())
    }).await.unwrap());
    assert!(one.lease("a").is_err(), "a delayed start cannot resurrect the released backend");
    two.open(Some("a")).unwrap();
    assert!(one.open(Some("a")).is_err());
    assert!(two.open(Some("b")).is_err(), "the current project stays protected");
  }

  #[tokio::test]
  async fn a_change_running_in_a_project_defers_cleanup_until_it_finishes() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.take("a").unwrap(); // a publish starts
    one.open(Some("b")).unwrap();
    assert!(!one.release_idle("a", || async { panic!("busy projects must not stop") }).await.unwrap());
    assert!(two.take("a").is_err(), "a closed project whose publish still runs");
    let changed = one.changed.notified();
    tokio::pin!(changed);
    changed.as_mut().enable();
    one.give("a"); // the publish ends
    tokio::time::timeout(std::time::Duration::from_secs(1), changed).await.unwrap();
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.take("a").unwrap();
  }

  #[tokio::test]
  async fn closing_the_window_waits_for_cleanup_and_running_work() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(Some("b")).unwrap();
    one.take("b").unwrap(); // a chat turn runs on
    one.close_all();
    assert!(two.open(Some("a")).is_err(), "closing a window does not unlock live processes");
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.open(Some("a")).unwrap();
    assert!(!one.release_idle("b", || async { panic!("a chat turn still needs its backend") }).await.unwrap());
    assert!(two.open(Some("b")).is_err());
    one.give("b");
    assert!(one.release_idle("b", || async { Ok(()) }).await.unwrap());
    two.open(Some("b")).unwrap();
  }

  #[tokio::test]
  async fn closing_or_removing_a_project_lets_it_go() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(None).unwrap();
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.open(Some("a")).unwrap();
    two.open(Some("b")).unwrap();
    two.forget("a");
    one.open(Some("a")).unwrap();
  }

  #[tokio::test]
  async fn cleanup_failures_keep_the_lock_and_allow_retrying() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(Some("b")).unwrap();
    assert_eq!(one.release_idle("a", || async { Err("still stopping".into()) }).await.unwrap_err(), "still stopping");
    assert!(two.open(Some("a")).is_err());
    let activity = one.lease("a").unwrap();
    assert!(!one.release_idle("a", || async { panic!("the project became busy again") }).await.unwrap());
    drop(activity);
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.open(Some("a")).unwrap();
  }

  #[tokio::test]
  async fn cancelled_cleanup_keeps_ownership_without_leaving_the_project_closing() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(Some("b")).unwrap();
    let mut cleanup = Box::pin(one.release_idle("a", || std::future::pending()));
    assert!(futures::poll!(&mut cleanup).is_pending());
    assert!(one.lease("a").is_err());
    drop(cleanup);
    assert!(two.open(Some("a")).is_err());
    drop(one.lease("a").unwrap());
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.open(Some("a")).unwrap();
  }

  #[tokio::test]
  async fn failed_switches_and_reopening_do_not_release_the_current_project() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    two.open(Some("b")).unwrap();
    assert!(one.open(Some("b")).is_err());
    assert!(one.inactive().is_empty(), "a refused switch must keep the original selection");
    assert!(!one.release_idle("a", || async { panic!("the current project must not stop") }).await.unwrap());
    one.open(Some("c")).unwrap();
    one.open(Some("a")).unwrap();
    assert!(!one.release_idle("a", || async { panic!("a reselected project must not stop") }).await.unwrap());
    assert!(two.open(Some("a")).is_err());
  }

  #[tokio::test]
  async fn a_backend_started_by_background_work_keeps_ownership_until_cleanup() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.take("a").unwrap();
    let start = one.lease("a").unwrap();
    drop(start);
    one.give("a");
    assert!(two.open(Some("a")).is_err(), "ending the work must not unlock its live backend");
    assert!(one.release_idle("a", || async { Ok(()) }).await.unwrap());
    two.open(Some("a")).unwrap();
  }
}
