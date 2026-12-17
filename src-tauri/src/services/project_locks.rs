//! Which Fabricator window a project is open in. Each window is its own process,
//! and a project is open in one window at a time: the window holds a lock file
//! for the project while it shows it or showed it last (that app keeps running;
//! see `local_backend`'s `max_running`), and while a chat turn, publish or other
//! change (`project_mutation`) runs in it. Meanwhile another window can't open,
//! move or remove the project. A window that closes, or stops part way, lets
//! its projects go.

use std::collections::HashMap;
use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};

use crate::services::paths;

/// How many projects a window keeps open: the one it shows and the one before.
const KEPT_OPEN: usize = 2;

pub struct ProjectLocks {
  /// Where the lock files are; `None` keeps no locks.
  dir: Option<PathBuf>,
  /// The locks this window holds, each with how many reasons it has to.
  held: Mutex<HashMap<String, (File, usize)>>,
  /// The projects open in this window, the one it shows first.
  open: Mutex<Vec<String>>,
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
    ProjectLocks { dir, held: Mutex::new(HashMap::new()), open: Mutex::new(Vec::new()) }
  }

  /// Hold `id`'s lock for one more reason. Fails while another window holds it.
  /// A lock file that can't be made doesn't stand in the way.
  pub fn take(&self, id: &str) -> Result<(), String> {
    let Some(dir) = &self.dir else { return Ok(()) };
    let mut held = self.held.lock().unwrap();
    if let Some((_, reasons)) = held.get_mut(id) {
      *reasons += 1;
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
        held.insert(id.to_string(), (file, 1));
        Ok(())
      }
      Err(TryLockError::WouldBlock) => Err(t!("services.projectLocks.openElsewhere")),
      Err(TryLockError::Error(e)) => {
        log::warn!("couldn't lock project {id}: {e}");
        Ok(())
      }
    }
  }

  /// Let go of one reason to hold `id`'s lock; with none left, of the lock.
  pub fn give(&self, id: &str) {
    let mut held = self.held.lock().unwrap();
    if let Some((_, reasons)) = held.get_mut(id) {
      *reasons -= 1;
      if *reasons == 0 {
        held.remove(id);
      }
    }
  }

  /// Show project `id` in this window, or none (`None`, when the one shown is
  /// closed). The project shown before stays open; the one before that goes.
  pub fn open(&self, id: Option<&str>) -> Result<(), String> {
    let mut open = self.open.lock().unwrap();
    let Some(id) = id else {
      if !open.is_empty() {
        let shown = open.remove(0);
        self.give(&shown);
      }
      return Ok(());
    };
    match open.iter().position(|o| o == id) {
      Some(at) => {
        let again = open.remove(at);
        open.insert(0, again);
      }
      None => {
        self.take(id)?;
        open.insert(0, id.to_string());
      }
    }
    while open.len() > KEPT_OPEN {
      if let Some(gone) = open.pop() {
        self.give(&gone);
      }
    }
    Ok(())
  }

  /// The project this window shows, if any: the one it had open last, also
  /// while Home or another screen covers it.
  pub fn shown(&self) -> Option<String> {
    self.open.lock().unwrap().first().cloned()
  }

  /// Close every project, as Fabricator's own window closes. A change still
  /// running in one keeps it.
  pub fn close_all(&self) {
    let mut open = self.open.lock().unwrap();
    for id in std::mem::take(&mut *open) {
      self.give(&id);
    }
  }

  /// Forget project `id`, removed in this window.
  pub fn forget(&self, id: &str) {
    let mut open = self.open.lock().unwrap();
    if let Some(at) = open.iter().position(|o| o == id) {
      open.remove(at);
      self.give(id);
    }
  }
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

  #[test]
  fn a_project_opens_in_one_window_at_a_time() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    assert!(two.open(Some("a")).unwrap_err().contains("another Fabricator window"));
    // Shown again in the same window, it's still that window's.
    one.open(Some("a")).unwrap();
    // The project shown before stays open, as its app keeps running...
    one.open(Some("b")).unwrap();
    assert!(two.open(Some("a")).is_err());
    // ...until a third one opens.
    one.open(Some("c")).unwrap();
    two.open(Some("a")).unwrap();
    assert!(one.open(Some("a")).is_err());
  }

  #[test]
  fn a_change_running_in_a_project_keeps_it_from_other_windows() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.take("a").unwrap(); // a publish starts
    one.open(Some("b")).unwrap();
    one.open(Some("c")).unwrap();
    assert!(two.take("a").is_err(), "a closed project whose publish still runs");
    one.give("a"); // the publish ends
    two.take("a").unwrap();
  }

  #[test]
  fn closing_fabricators_window_lets_its_projects_go_but_not_a_running_change() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(Some("b")).unwrap();
    one.take("b").unwrap(); // a chat turn runs on
    one.close_all();
    two.open(Some("a")).unwrap();
    assert!(two.open(Some("b")).is_err());
    one.give("b");
    two.open(Some("b")).unwrap();
  }

  #[test]
  fn closing_or_removing_a_project_lets_it_go() {
    let windows = Windows::new();
    let (one, two) = (windows.window(), windows.window());
    one.open(Some("a")).unwrap();
    one.open(None).unwrap();
    two.open(Some("a")).unwrap();
    two.open(Some("b")).unwrap();
    two.forget("a");
    one.open(Some("a")).unwrap();
  }
}
