//! Whether other Fabricator windows are running. Each window is its own process,
//! and holds a shared lock on one lock file for as long as it runs: a window
//! that can take the lock for itself alone is the only one. Installing an update
//! replaces files the other windows use, so it waits until they're closed.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

use once_cell::sync::OnceCell;

use crate::services::paths;

static HELD: OnceCell<Option<File>> = OnceCell::new();

/// Count this process among the running windows until it exits. Once, at startup.
pub fn register() {
  let _ = HELD.set(share(&paths::data_dir().join("windows.lock")));
}

/// Whether another Fabricator window is running. Without the lock file there's
/// no telling, and nothing waits on it.
pub fn others_running() -> bool {
  HELD.get().and_then(Option::as_ref).is_some_and(others_hold)
}

fn share(path: &Path) -> Option<File> {
  if let Some(dir) = path.parent() {
    let _ = std::fs::create_dir_all(dir);
  }
  let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path).ok()?;
  file.lock_shared().ok()?;
  Some(file)
}

/// Whether another process holds the lock `ours` shares.
fn others_hold(ours: &File) -> bool {
  let _ = ours.unlock();
  let others = matches!(ours.try_lock(), Err(TryLockError::WouldBlock));
  let _ = ours.unlock();
  let _ = ours.lock_shared();
  others
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_window_sees_the_others_until_they_close() {
    let dir = std::env::temp_dir().join(format!("fab-windows-{}", uuid::Uuid::new_v4()));
    let path = dir.join("windows.lock");
    let here = share(&path).unwrap();
    let alone = !others_hold(&here);
    let there = share(&path).unwrap();
    let both = (others_hold(&here), others_hold(&there));
    drop(there);
    let alone_again = !others_hold(&here);
    drop(here);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!((alone, both, alone_again), (true, (true, true), true));
  }
}
