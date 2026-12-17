//! Ask's index of the projects on this computer, in `<data>/ask/index.json`:
//! for each project, the facts the renderer read from its files, the summary
//! Copilot wrote from them, and whether its published app refused Fabricator's
//! sign-in. Several Fabricator windows share the file, so every change reads,
//! changes and writes it under a lock file, and a write replaces it whole.
//!
//! Where an app's data is read ([`state_of`]) isn't stored: it follows the
//! project's deployment registry, which a publish changes.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};

use super::deployment::{self, Deployment};
use super::facts::AppFacts;
use super::{AppState, AskApp, AskIndexStatus, SetupReason};
use crate::commands::util::now_iso;
use crate::services::{paths, store};
use crate::types::StudioProject;

const VERSION: u32 = 1;

/// One change at a time in this window; the lock file orders the windows.
static CHANGING: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
  version: u32,
  apps: BTreeMap<String, Entry>,
}

/// What Ask keeps about one project.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
  pub facts: AppFacts,
  /// What a summary is written from (see [`AppFacts::hash`]).
  pub facts_hash: String,
  pub indexed_at: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub summary: Option<Summary>,
  /// Fabric refused the exchange for the app's published version.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub refused: Option<Refused>,
}

/// What Copilot wrote about an app.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
  pub text: String,
  /// Questions the app can answer.
  pub questions: Vec<String>,
  pub keywords: Vec<String>,
  /// The facts it was written from.
  pub facts_hash: String,
  pub written_at: String,
}

/// The publish Fabric refused the exchange for: a later publish tries again.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Refused {
  pub deployed_at: Option<String>,
  pub at: String,
}

impl Entry {
  /// It has something to read, and no summary of its current facts.
  pub fn needs_summary(&self) -> bool {
    !self.facts.is_empty() && self.summary.as_ref().is_none_or(|s| s.facts_hash != self.facts_hash)
  }
}

/// Where Ask keeps its files.
pub fn dir() -> PathBuf {
  paths::data_dir().join("ask")
}

fn index_file(dir: &Path) -> PathBuf {
  dir.join("index.json")
}

fn read(dir: &Path) -> Saved {
  std::fs::read_to_string(index_file(dir))
    .ok()
    .and_then(|text| serde_json::from_str::<Saved>(&text).ok())
    .filter(|saved| saved.version == VERSION)
    .unwrap_or_default()
}

/// Replace the index whole, so a reader never sees half of it.
fn write(dir: &Path, saved: &Saved) -> Result<(), String> {
  let text = serde_json::to_string(saved).map_err(|e| e.to_string())?;
  let tmp = dir.join(format!("index.{}.tmp", uuid::Uuid::new_v4()));
  std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
  // Another window reading it can hold the file for a moment.
  for attempt in 0..4 {
    match std::fs::rename(&tmp, index_file(dir)) {
      Ok(()) => return Ok(()),
      Err(_) if attempt < 3 => std::thread::sleep(Duration::from_millis(25)),
      Err(e) => {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
      }
    }
  }
  Ok(())
}

/// Read the index in `dir`, let `change` change it, and write it when `change`
/// says it did, holding this window's turn and the windows' lock file.
fn change_in<R>(dir: &Path, change: impl FnOnce(&mut Saved) -> (R, bool)) -> Result<R, String> {
  let _turn = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
  std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  let lock = std::fs::OpenOptions::new()
    .read(true)
    .write(true)
    .create(true)
    .truncate(false)
    .open(dir.join("index.lock"))
    .map_err(|e| e.to_string())?;
  lock.lock().map_err(|e| e.to_string())?;
  let mut saved = read(dir);
  saved.version = VERSION;
  let (out, changed) = change(&mut saved);
  if changed {
    write(dir, &saved)?;
  }
  Ok(out)
}

/// The ids of the projects Fabricator knows.
fn known_projects() -> HashSet<String> {
  store::get_state().projects.into_iter().map(|p| p.id).collect()
}

fn entries_in(dir: &Path, known: &HashSet<String>) -> BTreeMap<String, Entry> {
  change_in(dir, |saved| {
    let before = saved.apps.len();
    saved.apps.retain(|id, _| known.contains(id));
    (saved.apps.clone(), saved.apps.len() != before)
  })
  .unwrap_or_else(|_| read(dir).apps)
}

/// Every project's entry, after dropping the projects Fabricator no longer knows.
pub fn entries() -> BTreeMap<String, Entry> {
  entries_in(&dir(), &known_projects())
}

/// One project's entry.
pub fn get(project_id: &str) -> Option<Entry> {
  read(&dir()).apps.remove(project_id)
}

fn put_in(dir: &Path, project_id: &str, facts: AppFacts, hash: String) -> Result<Entry, String> {
  change_in(dir, |saved| {
    let entry = saved.apps.entry(project_id.to_string()).or_default();
    entry.facts = facts;
    entry.facts_hash = hash;
    entry.indexed_at = now_iso();
    (entry.clone(), true)
  })
}

/// Keep what the renderer read from a project's files.
pub fn put(project_id: &str, facts: AppFacts, hash: String) -> Result<Entry, String> {
  put_in(&dir(), project_id, facts, hash)
}

fn set_summary_in(dir: &Path, project_id: &str, summary: Summary) -> Result<bool, String> {
  change_in(dir, |saved| match saved.apps.get_mut(project_id) {
    // Facts read again meanwhile are summarized again; this one is for older ones.
    Some(entry) if entry.facts_hash == summary.facts_hash => {
      entry.summary = Some(summary);
      (true, true)
    }
    _ => (false, false),
  })
}

/// Keep a summary, unless the project's facts changed since it was asked for.
pub fn set_summary(project_id: &str, summary: Summary) -> Result<bool, String> {
  set_summary_in(&dir(), project_id, summary)
}

/// Remember that Fabric refused the exchange for the app's publish of `deployed_at`.
pub fn refuse(project_id: &str, deployed_at: Option<String>) -> Result<(), String> {
  change_in(&dir(), |saved| match saved.apps.get_mut(project_id) {
    Some(entry) => {
      entry.refused = Some(Refused { deployed_at, at: now_iso() });
      ((), true)
    }
    None => ((), false),
  })
}

/// Where Ask reads an app's data, by its facts and its published app.
pub fn state_of(entry: &Entry, deployment: Option<&Deployment>) -> (AppState, Option<SetupReason>) {
  if entry.facts.is_empty() {
    return (AppState::NoData, None);
  }
  match deployment {
    None => (AppState::Local, None),
    Some(_) if !entry.facts.entra_exchange => (AppState::NeedsSetup, Some(SetupReason::ExchangeOff)),
    Some(d) if entry.refused.as_ref().is_some_and(|r| r.deployed_at == d.deployed_at) => {
      (AppState::NeedsSetup, Some(SetupReason::ExchangeRefused))
    }
    Some(_) => (AppState::Published, None),
  }
}

/// A project's entry, as the renderer shows it.
pub fn app_of(project: &StudioProject, entry: &Entry, summarizing: bool) -> AskApp {
  let deployment = deployment::published(Path::new(&project.path));
  let (state, setup_reason) = state_of(entry, deployment.as_ref());
  let facts = &entry.facts;
  AskApp {
    project_id: project.id.clone(),
    name: project.name.clone(),
    state,
    setup_reason,
    summary: entry.summary.as_ref().map(|s| s.text.clone()).filter(|s| !s.is_empty()),
    questions: entry.summary.as_ref().map(|s| s.questions.clone()).unwrap_or_default(),
    summarizing,
    entities: facts.entities.len() + facts.connectors.iter().map(|c| c.entities.len()).sum::<usize>(),
    functions: facts.functions.len(),
    connectors: facts.connectors.len(),
    hosting_url: deployment.as_ref().and_then(|d| d.hosting_url.clone()),
    portal_url: deployment.as_ref().and_then(|d| d.portal_url.clone()),
    published_at: deployment.and_then(|d| d.deployed_at),
    indexed_at: entry.indexed_at.clone(),
  }
}

/// The projects Ask knows, in the order Fabricator lists them.
pub fn known() -> Vec<(StudioProject, Entry)> {
  let mut entries = entries();
  store::get_state()
    .projects
    .into_iter()
    .filter(|p| Path::new(&p.path).is_dir())
    .filter_map(|p| entries.remove(&p.id).map(|e| (p, e)))
    .collect()
}

/// Every app Ask knows, as the renderer shows them; `summarizing` are the
/// projects whose summaries are being written or waiting.
pub fn status(summarizing: &HashSet<String>) -> AskIndexStatus {
  AskIndexStatus {
    apps: known().iter().map(|(p, e)| app_of(p, e, summarizing.contains(&p.id))).collect(),
    summarizing: summarizing.len(),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::facts::Entity;

  struct Dir(PathBuf);

  impl Dir {
    fn new() -> Dir {
      Dir(std::env::temp_dir().join(format!("fab-ask-index-{}", uuid::Uuid::new_v4())))
    }
  }

  impl Drop for Dir {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  fn facts(entities: &[&str]) -> AppFacts {
    AppFacts {
      entities: entities.iter().map(|n| Entity { name: n.to_string(), root: n.to_lowercase(), ..Default::default() }).collect(),
      entra_exchange: true,
      ..Default::default()
    }
  }

  #[test]
  fn a_summary_is_kept_only_for_the_facts_it_was_written_from() {
    let dir = Dir::new();
    let first = put_in(&dir.0, "p1", facts(&["Order"]), "h1".into()).unwrap();
    assert!(first.needs_summary());
    let summary = |hash: &str| Summary { text: "Tracks orders.".into(), facts_hash: hash.into(), ..Default::default() };
    assert!(set_summary_in(&dir.0, "p1", summary("h1")).unwrap());
    assert!(!read(&dir.0).apps["p1"].needs_summary());

    put_in(&dir.0, "p1", facts(&["Order", "Item"]), "h2".into()).unwrap();
    assert!(read(&dir.0).apps["p1"].needs_summary(), "new facts need a new summary");
    assert!(!set_summary_in(&dir.0, "p1", summary("h1")).unwrap(), "a summary of older facts is dropped");
    assert!(!set_summary_in(&dir.0, "gone", summary("h1")).unwrap());
    assert!(!put_in(&dir.0, "p2", AppFacts::default(), "h3".into()).unwrap().needs_summary(), "nothing to read, nothing to summarize");
  }

  #[test]
  fn projects_fabricator_forgot_are_dropped() {
    let dir = Dir::new();
    put_in(&dir.0, "kept", facts(&["Order"]), "h".into()).unwrap();
    put_in(&dir.0, "removed", facts(&["Order"]), "h".into()).unwrap();
    let known: HashSet<String> = ["kept".to_string()].into();
    assert_eq!(entries_in(&dir.0, &known).keys().collect::<Vec<_>>(), ["kept"]);
    assert_eq!(read(&dir.0).apps.keys().collect::<Vec<_>>(), ["kept"]);
  }

  #[test]
  fn an_unreadable_index_starts_again() {
    let dir = Dir::new();
    std::fs::create_dir_all(&dir.0).unwrap();
    std::fs::write(index_file(&dir.0), "{ not json").unwrap();
    assert!(read(&dir.0).apps.is_empty());
    put_in(&dir.0, "p1", facts(&["Order"]), "h".into()).unwrap();
    assert_eq!(read(&dir.0).apps.len(), 1);
  }

  #[test]
  fn changes_from_many_threads_all_land() {
    let dir = Dir::new();
    let threads: Vec<_> = (0..8)
      .map(|i| {
        let dir = dir.0.clone();
        std::thread::spawn(move || put_in(&dir, &format!("p{i}"), facts(&["Order"]), "h".into()).unwrap())
      })
      .collect();
    for thread in threads {
      thread.join().unwrap();
    }
    assert_eq!(read(&dir.0).apps.len(), 8);
  }

  #[test]
  fn the_state_follows_the_facts_and_the_published_app() {
    let published = Deployment { deployed_at: Some("2026-12-01T00:00:00Z".into()), ..Default::default() };
    let entry = Entry { facts: facts(&["Order"]), ..Default::default() };
    assert_eq!(state_of(&entry, None), (AppState::Local, None));
    assert_eq!(state_of(&entry, Some(&published)), (AppState::Published, None));
    let off = Entry { facts: AppFacts { entra_exchange: false, ..facts(&["Order"]) }, ..Default::default() };
    assert_eq!(state_of(&off, Some(&published)), (AppState::NeedsSetup, Some(SetupReason::ExchangeOff)));
    let refused = Entry {
      refused: Some(Refused { deployed_at: published.deployed_at.clone(), at: "now".into() }),
      ..entry.clone()
    };
    assert_eq!(state_of(&refused, Some(&published)), (AppState::NeedsSetup, Some(SetupReason::ExchangeRefused)));
    let republished = Deployment { deployed_at: Some("2026-12-02T00:00:00Z".into()), ..published };
    assert_eq!(state_of(&refused, Some(&republished)), (AppState::Published, None), "a new publish tries again");
    assert_eq!(state_of(&Entry::default(), Some(&republished)), (AppState::NoData, None));
  }
}
