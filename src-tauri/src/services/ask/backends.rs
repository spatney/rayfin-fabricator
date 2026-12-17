//! The local backends Ask runs to read the apps on this computer.
//!
//! A window runs a few local backends at once (`local_backend`'s
//! `max_running`), for the projects it has open, and holds those projects'
//! locks (`project_locks`) so no other window serves them meanwhile. Ask runs
//! the backend of an app it reads the same way: it holds the app's lock while
//! the backend it started runs, and lets go once that stops. To make room it
//! stops a backend it started, the one it used longest ago first, then another
//! the window runs; never the one of the project the window shows, one a chat
//! turn, publish or other change runs in, or one Ask is reading. It doesn't
//! start the shown project's backend either: the window starts it, or keeps it
//! stopped, for its own reasons. One read at a time makes room and starts a
//! backend, so two reads can't both take the last place free: the second start
//! would make `local_backend` stop the backend it used longest ago, whichever
//! that is.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use tauri::{AppHandle, Manager};
use tokio::sync::OwnedMutexGuard;

use crate::services::local_backend;
use crate::services::project_locks;
use crate::state::AppState;

/// How often Ask checks that the backends it started still run.
const WATCH: Duration = Duration::from_secs(3);
/// How long a backend Ask is about to start may not be up yet before Ask lets
/// its project go.
const GRACE: Duration = Duration::from_secs(60);
/// The most backends Ask stops to start one.
const MAX_STOPS: usize = 4;

/// A backend Ask started.
#[derive(Clone, Copy, Debug)]
struct Borrowed {
  /// When Ask last used it.
  used: Instant,
  /// Whether it's been up since Ask started it.
  seen_up: bool,
}

impl Borrowed {
  fn new() -> Borrowed {
    Borrowed { used: Instant::now(), seen_up: false }
  }
}

#[derive(Default)]
struct Registry {
  borrowed: HashMap<String, Borrowed>,
  /// Ask's reads under way, by project.
  reading: HashMap<String, usize>,
  watching: bool,
}

static REGISTRY: Lazy<Mutex<Registry>> = Lazy::new(Default::default);
static APP: OnceLock<AppHandle> = OnceLock::new();
/// Held by the read that makes room for a backend and starts it, until it's done.
static STARTING: Lazy<Arc<tokio::sync::Mutex<()>>> = Lazy::new(Default::default);

fn registry() -> MutexGuard<'static, Registry> {
  REGISTRY.lock().unwrap_or_else(|e| e.into_inner())
}

/// One of Ask's reads of a project's local backend, from [`ready`] until it's
/// dropped. Meanwhile Ask doesn't stop that backend to make room for another,
/// and a read that has to start it holds the others that do until it's done.
pub struct Reading {
  id: String,
  _starting: Option<OwnedMutexGuard<()>>,
}

impl Reading {
  fn new(id: &str) -> Reading {
    let mut registry = registry();
    *registry.reading.entry(id.to_string()).or_default() += 1;
    if let Some(entry) = registry.borrowed.get_mut(id) {
      entry.used = Instant::now();
    }
    Reading { id: id.to_string(), _starting: None }
  }
}

impl Drop for Reading {
  fn drop(&mut self) {
    let mut registry = registry();
    if let Some(count) = registry.reading.get_mut(&self.id) {
      *count -= 1;
      if *count == 0 {
        registry.reading.remove(&self.id);
      }
    }
    if let Some(entry) = registry.borrowed.get_mut(&self.id) {
      entry.used = Instant::now();
    }
  }
}

/// Get project `id`'s local backend ready for a read: it runs, or Ask holds the
/// project and has made room to start it. Keep the [`Reading`] until the read
/// is done. `Err` tells the model why not.
pub async fn ready(app: &AppHandle, id: &str, name: &str) -> Result<Reading, String> {
  let _ = APP.set(app.clone());
  let backends = local_backend::state(app);
  let mut reading = Reading::new(id);
  if backends.is_up(id) {
    return Ok(reading);
  }
  if project_locks::shared().shown().as_deref() == Some(id) {
    return Err(format!(
      "{name}'s local backend isn't running, and {name} is the project open in Fabricator, which starts its backend \
       when it can. Tell the user to open {name} in Fabricator, check its preview, and ask again."
    ));
  }
  let starting = STARTING.clone().lock_owned().await;
  // Another read may have started it meanwhile.
  if backends.is_up(id) {
    return Ok(reading);
  }
  borrow(id, name)?;
  let mut stops = 0;
  while backends.start_would_stop_another(id) {
    let running = backends.running();
    let pick = {
      let registry = registry();
      victim(&running, id, &registry, |other| protected(app, other))
    };
    let Some(other) = pick.filter(|_| stops < MAX_STOPS) else {
      release(id);
      return Err(format!(
        "{name}'s local backend isn't running, and Fabricator can't start it now without stopping one in use: the \
         backend of the project open in Fabricator, of one a chat turn or publish is changing, or of an app you're \
         reading right now. Read one app at a time, or tell the user to ask again once the change is done, or to \
         open {name} in Fabricator."
      ));
    };
    stops += 1;
    backends.stop(&other).await;
    release(&other);
  }
  reading._starting = Some(starting);
  Ok(reading)
}

/// Hold project `id` for a backend Ask is about to start, unless it does already.
fn borrow(id: &str, name: &str) -> Result<(), String> {
  let mut registry = registry();
  if let Some(entry) = registry.borrowed.get_mut(id) {
    entry.used = Instant::now();
    return Ok(());
  }
  project_locks::shared().take(id).map_err(|_| {
    format!(
      "{name} is open in another Fabricator window, which runs its local backend, so this one can't read it. Tell \
       the user to ask in that window, or to close {name} there."
    )
  })?;
  registry.borrowed.insert(id.to_string(), Borrowed::new());
  if !registry.watching {
    registry.watching = true;
    tauri::async_runtime::spawn(watch());
  }
  Ok(())
}

/// Let go of project `id`, if Ask holds it.
fn release(id: &str) {
  if registry().borrowed.remove(id).is_some() {
    project_locks::shared().give(id);
  }
}

/// Whether Ask must leave project `id`'s backend running: it's the shown
/// project's, or a change is running in it.
fn protected(app: &AppHandle, id: &str) -> bool {
  project_locks::shared().shown().as_deref() == Some(id)
    || app.try_state::<AppState>().is_some_and(|state| state.mutations.busy(id))
}

/// The running backend to stop so `keep`'s can start: of those Ask started,
/// the one it used longest ago, else the first of the rest (`running` lists
/// the one used longest ago first). Never one Ask is reading, nor a protected
/// one.
fn victim(running: &[String], keep: &str, registry: &Registry, protected: impl Fn(&str) -> bool) -> Option<String> {
  let candidates: Vec<&String> = running
    .iter()
    .filter(|other| other.as_str() != keep && !registry.reading.contains_key(other.as_str()) && !protected(other))
    .collect();
  candidates
    .iter()
    .filter_map(|other| registry.borrowed.get(other.as_str()).map(|entry| (entry.used, *other)))
    .min_by_key(|(used, _)| *used)
    .map(|(_, other)| other.clone())
    .or_else(|| candidates.first().map(|other| other.to_string()))
}

/// Mark the borrowed backends that are up, and say which Ask should let go:
/// those that stopped after they were up, and those that haven't come up
/// within [`GRACE`] of Ask's last use.
fn settle(borrowed: &mut HashMap<String, Borrowed>, up: impl Fn(&str) -> bool, now: Instant) -> Vec<String> {
  let mut gone = Vec::new();
  for (id, entry) in borrowed.iter_mut() {
    if up(id) {
      entry.seen_up = true;
    } else if entry.seen_up || now.saturating_duration_since(entry.used) >= GRACE {
      gone.push(id.clone());
    }
  }
  gone
}

/// Let go of each project whose backend Ask started once it stops, while Ask
/// holds any.
async fn watch() {
  loop {
    tokio::time::sleep(WATCH).await;
    let Some(app) = APP.get() else { continue };
    let backends = local_backend::state(app);
    let mut registry = registry();
    for id in settle(&mut registry.borrowed, |id| backends.is_up(id), Instant::now()) {
      registry.borrowed.remove(&id);
      project_locks::shared().give(&id);
    }
    if registry.borrowed.is_empty() {
      registry.watching = false;
      return;
    }
  }
}

/// The experiment was turned off: stop the backends Ask started, except one
/// the window now uses itself, which it keeps.
pub fn stop_all() {
  let Some(app) = APP.get().cloned() else { return };
  let ids: Vec<String> = registry().borrowed.keys().cloned().collect();
  if ids.is_empty() {
    return;
  }
  tauri::async_runtime::spawn(async move {
    let backends = local_backend::state(&app);
    for id in ids {
      if !protected(&app, &id) {
        backends.stop(&id).await;
      }
      release(&id);
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|id| id.to_string()).collect()
  }

  /// Used `secs` after `base`.
  fn used(base: Instant, secs: u64) -> Borrowed {
    Borrowed { used: base + Duration::from_secs(secs), seen_up: true }
  }

  #[test]
  fn ask_stops_its_own_backends_first_and_never_a_protected_one() {
    let base = Instant::now();
    let running = ids(&["shown", "previous", "mine-recent", "mine-old"]);
    let mut mine = Registry {
      borrowed: HashMap::from([("mine-recent".to_string(), used(base, 50)), ("mine-old".to_string(), used(base, 5))]),
      ..Default::default()
    };
    let shown = |id: &str| id == "shown";
    assert_eq!(victim(&running, "next", &mine, shown).as_deref(), Some("mine-old"), "the one Ask used longest ago");
    mine.reading.insert("mine-old".to_string(), 1);
    assert_eq!(victim(&running, "next", &mine, shown).as_deref(), Some("mine-recent"), "not one Ask is reading");

    let none_of_mine = Registry::default();
    assert_eq!(
      victim(&running, "next", &none_of_mine, shown).as_deref(),
      Some("previous"),
      "else the window's other backend, the one used longest ago first"
    );
    assert_eq!(victim(&ids(&["shown"]), "next", &none_of_mine, shown), None, "never the shown project's");
    assert_eq!(victim(&ids(&["next"]), "next", &none_of_mine, |_| false), None, "nor the one starting");
  }

  #[test]
  fn a_backend_is_in_use_until_every_read_of_it_ends() {
    let id = format!("reading-{}", uuid::Uuid::new_v4());
    let reading = || registry().reading.get(&id).copied();
    let one = Reading::new(&id);
    let two = Reading::new(&id);
    assert_eq!(reading(), Some(2));
    drop(one);
    assert_eq!(reading(), Some(1));
    drop(two);
    assert_eq!(reading(), None);
  }

  #[test]
  fn ask_lets_go_of_a_backend_once_it_stops_or_never_comes_up() {
    let base = Instant::now();
    let now = base + GRACE;
    let mut borrowed = HashMap::from([
      ("up".to_string(), Borrowed { used: base, seen_up: false }),
      ("stopped".to_string(), Borrowed { used: now, seen_up: true }),
      ("starting".to_string(), Borrowed { used: now, seen_up: false }),
      ("never".to_string(), Borrowed { used: base, seen_up: false }),
    ]);
    let mut gone = settle(&mut borrowed, |id| id == "up", now);
    gone.sort();
    assert_eq!(gone, ids(&["never", "stopped"]));
    assert!(borrowed["up"].seen_up);
    assert!(!borrowed["starting"].seen_up, "it may still come up");
  }
}
