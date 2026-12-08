//! Adding earlier chats: the turns of Build chat sessions the Copilot CLI saved
//! before the experiment was on (or while it was off), read from its session
//! folder, `~/.copilot/session-state/<sessionId>/events.jsonl`, which
//! Fabricator's sessions use too.
//!
//! A session counts when it ran in one of the user's projects' folders and its
//! messages carry Fabricator's turn note, or it's a project's current chat. The
//! sessions Fabricator opens for other work in a project's folder (starter
//! suggestions, descriptions, commit messages, reviews) carry no note. Saved
//! sessions don't keep the tools the model was offered, so these turns borrow
//! them from a recorded turn when they're exported (`toolsApproximate`).

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::capture::record_for;
use super::convert;
use super::store::Store;
use crate::types::{TrainingBackfillProgress, TrainingBackfillResult};

/// How often adding earlier chats says how it's going.
const PROGRESS_EVERY: Duration = Duration::from_millis(150);

/// The Copilot CLI's session folder.
pub fn sessions_dir() -> PathBuf {
  crate::services::paths::home_dir().join(".copilot").join("session-state")
}

/// A project whose chats can be added.
#[derive(Clone, Debug, Default)]
pub struct Project {
  pub id: String,
  pub name: String,
  pub path: String,
  /// The project's current chat session.
  pub session_id: Option<String>,
}

/// A folder path as comparable text: separators alike, no trailing one, any case.
fn comparable(path: &str) -> String {
  path.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// A saved session's events, when it ran in one of `projects`' folders:
/// `session.start` first, then every line that reads as an event (the last
/// may be half-written while the session runs).
fn read_session<'a>(file: &Path, projects: &'a [Project]) -> Option<(&'a Project, Vec<Value>)> {
  let mut lines = BufReader::new(std::fs::File::open(file).ok()?).lines();
  let first: Value = serde_json::from_str(&lines.next()?.ok()?).ok()?;
  if convert::kind(&first) != "session.start" {
    return None;
  }
  let cwd = first.pointer("/data/context/cwd").and_then(Value::as_str).map(comparable)?;
  let project = projects.iter().find(|p| comparable(&p.path) == cwd)?;
  let mut events = vec![first];
  events.extend(lines.map_while(Result::ok).filter_map(|line| serde_json::from_str::<Value>(&line).ok()));
  Some((project, events))
}

/// Add the turns of `projects`' saved chats in `root` to the store, which
/// `with_store` lends one session at a time, so a turn finishing meanwhile can
/// still be recorded. Turns already recorded are kept as they are, and
/// `cancel` stops between sessions.
pub fn backfill(
  root: &Path,
  projects: &[Project],
  with_store: &dyn Fn(&mut dyn FnMut(&mut Store)),
  cancel: &AtomicBool,
  progress: &mut dyn FnMut(TrainingBackfillProgress),
) -> TrainingBackfillResult {
  let mut result = TrainingBackfillResult::default();
  let mut sessions: Vec<(String, PathBuf)> = std::fs::read_dir(root)
    .map(|rd| {
      rd.flatten()
        .map(|e| (e.file_name().to_string_lossy().to_string(), e.path().join("events.jsonl")))
        .filter(|(_, file)| file.is_file())
        .collect()
    })
    .unwrap_or_default();
  sessions.sort();
  let total = sessions.len() as u32;
  let now = chrono::Utc::now().to_rfc3339();
  // Progress goes out every so often, not once per session: there can be thousands.
  let mut reported: Option<Instant> = None;
  for (n, (session_id, file)) in sessions.iter().enumerate() {
    if cancel.load(Ordering::Relaxed) {
      result.cancelled = true;
      break;
    }
    if reported.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
      progress(TrainingBackfillProgress { scanned: n as u32, total, turns: result.turns });
      reported = Some(Instant::now());
    }
    let Some((project, events)) = read_session(file, projects) else {
      continue;
    };
    let marked = convert::is_marked(&events);
    if !marked && project.session_id.as_deref() != Some(session_id.as_str()) {
      continue;
    }
    let turns = convert::turn_ranges(&events, marked);
    if turns.is_empty() {
      continue;
    }
    let skills = convert::skill_texts(&events);
    let mut added = 0;
    with_store(&mut |store: &mut Store| {
      for i in 0..turns.len() {
        let key = format!("{session_id}:{}", convert::event_id(&events[turns[i].start]));
        if store.get(&key).is_some_and(|m| !m.context_only) {
          result.known += 1;
          continue;
        }
        let Ok(mut record) = record_for(store, &events, &turns, i, &skills, session_id, &now) else {
          continue;
        };
        record.meta.source = "backfill".into();
        record.meta.project_id = Some(project.id.clone());
        record.meta.project_name = Some(project.name.clone());
        record.meta.tools_approximate = true;
        if store.insert(record).unwrap_or(false) {
          added += 1;
        }
      }
    });
    if added > 0 {
      result.chats += 1;
      result.turns += added;
    }
  }
  if !result.cancelled {
    progress(TrainingBackfillProgress { scanned: total, total, turns: result.turns });
  }
  result
}
