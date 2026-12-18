//! A run's live output belongs to its current attempt, not to the history file.
//! Readers with a different history revision must reload before applying it.

use std::collections::VecDeque;
use std::sync::{
  atomic::{AtomicBool, Ordering},
  Arc, Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::commands::chat_tools::strip_ansi;
use crate::services::{
  diagnostics,
  exec::{OnData, Stream},
};

use super::model::{Mode, Run, Step};

#[derive(Clone, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Check {
  Source,
  Github,
  Account,
  Destination { number: usize, total: usize },
}

impl Check {
  pub fn send(self, channel: &Channel<Self>) {
    if let Err(error) = channel.send(self) {
      log::debug!("Could not report pipeline review progress: {error}");
    }
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
  Copy,
  Install,
  Script,
  Account,
  Destination,
  Create,
  Publish,
  Receipt,
  Activate,
  OpenReview,
  CheckReview,
  Checks,
  Approval,
  Merge,
  Dispatch,
  FindRun,
  TrackRun,
  RemoteQueued,
  RemoteRunning,
  RemoteWaiting,
}

impl Phase {
  pub fn first(step: &Step, attached: bool) -> Self {
    match step {
      Step::Review { .. } if attached => Self::CheckReview,
      Step::Review { .. } => Self::OpenReview,
      Step::Workflow { .. } if attached => Self::TrackRun,
      Step::Workflow { mode: Mode::Start, .. } => Self::Dispatch,
      Step::Workflow { .. } => Self::FindRun,
      _ => Self::Copy,
    }
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
  index: usize,
  #[serde(skip_serializing_if = "Option::is_none")]
  phase: Option<Phase>,
  #[serde(skip_serializing_if = "Option::is_none")]
  log: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  rayfin: Option<String>,
  stopping: bool,
}

pub(super) struct Worker {
  pub project_id: String,
  pub stop: AtomicBool,
  current: Mutex<Option<Current>>,
}

struct Current {
  revision: String,
  index: usize,
  phase: Option<Phase>,
  output: Tail,
}

impl Worker {
  pub fn new(project_id: String) -> Self {
    Self { project_id, stop: AtomicBool::new(false), current: Mutex::new(None) }
  }

  pub fn watch(&self, run: &Run, index: usize) {
    *self.current.lock().unwrap() =
      Some(Current { revision: run.updated_at.clone(), index, phase: run.tasks[index].phase, output: Tail::default() });
  }

  pub fn phase(&self, phase: Phase) {
    if let Some(current) = self.current.lock().unwrap().as_mut() {
      current.phase = Some(phase);
      if !matches!(phase, Phase::Receipt | Phase::Activate) {
        current.output = Tail::default();
      }
    }
  }

  pub fn command(self: &Arc<Self>, phase: Phase) -> OnData {
    self.phase(phase);
    let worker = self.clone();
    Arc::new(move |stream, chunk| {
      if let Some(current) = worker.current.lock().unwrap().as_mut() {
        current.output.push(stream, chunk);
      }
    })
  }

  pub fn activity(&self, revision: &str) -> Option<Activity> {
    let current = self.current.lock().unwrap();
    let current = current.as_ref().filter(|c| c.revision == revision)?;
    Some(Activity {
      index: current.index,
      phase: current.phase,
      log: current.output.text(),
      rayfin: current.output.rayfin.clone(),
      stopping: self.stop.load(Ordering::Acquire),
    })
  }

  pub fn finish(&self) -> Option<Phase> {
    self.current.lock().unwrap().take().and_then(|current| current.phase)
  }
}

pub(super) const CACHE_PARSE_WARNING: &str = "token cache could not be parsed";
const MAX_LINES: usize = 18;
const MAX_CHARS: usize = 3000;

fn sensitive(text: &str) -> bool {
  text.to_ascii_lowercase().contains(CACHE_PARSE_WARNING)
    || (text.contains("-----BEGIN ") && text.contains("PRIVATE KEY-----"))
}

pub(super) fn excerpt(text: &str) -> Option<String> {
  let text = text.trim_end();
  if text.is_empty() || sensitive(text) {
    return None;
  }
  let lines = text.lines().rev().take(MAX_LINES).collect::<Vec<_>>();
  let tail = diagnostics::redact_secrets(&lines.into_iter().rev().collect::<Vec<_>>().join("\n"));
  let start = tail.char_indices().rev().nth(MAX_CHARS - 1).map_or(0, |(i, _)| i);
  Some(tail[start..].to_owned())
}

#[derive(Default)]
struct Tail {
  partial: [String; 2],
  lines: VecDeque<String>,
  rayfin: Option<String>,
  hidden: bool,
}

impl Tail {
  fn push(&mut self, stream: Stream, chunk: &str) {
    if self.hidden || stream == Stream::System {
      return;
    }
    // Only complete lines can be masked safely. stdout and stderr can interleave
    // in the middle of a secret, an ANSI sequence or a cache warning.
    let pending = &mut self.partial[usize::from(stream == Stream::Stderr)];
    for part in chunk.split_inclusive(['\n', '\r']) {
      if pending.len() + part.len() > 16 * 1024 {
        *self = Self { hidden: true, ..Self::default() };
        return;
      }
      pending.push_str(part);
      if !part.ends_with(['\n', '\r']) {
        continue;
      }
      let plain = strip_ansi(pending);
      pending.clear();
      let line = plain.trim_end();
      if line.is_empty() {
        continue;
      }
      if sensitive(line) {
        *self = Self { hidden: true, ..Self::default() };
        return;
      }
      // A noisy build may push the last actual Rayfin progress line out of the tail.
      if line.trim_start().starts_with("[rayfin] ") && line.contains(':') {
        self.rayfin = Some(diagnostics::redact_secrets(line).chars().take(512).collect());
      }
      if self.lines.len() == MAX_LINES {
        self.lines.pop_front();
      }
      self.lines.push_back(line.to_owned());
    }
  }

  fn text(&self) -> Option<String> {
    excerpt(&self.lines.iter().map(String::as_str).collect::<Vec<_>>().join("\n"))
  }
}

#[cfg(test)]
mod tests {
  use super::super::tests::started;
  use super::*;

  #[test]
  fn activity_tracks_only_the_current_persisted_attempt_and_clips_noisy_output() {
    let mut run = started();
    let worker = Arc::new(Worker::new("app".into()));
    worker.watch(&run, 0);
    let write = worker.command(Phase::Publish);
    write(Stream::Stderr, "\x1b[1m[rayfin] static: Uploading (32%)\x1b[0m\r");
    for i in 1..=40 {
      write(Stream::Stdout, &format!("Chunk {i}\n"));
    }
    let live = worker.activity(&run.updated_at).unwrap();
    assert_eq!(live.rayfin.as_deref(), Some("[rayfin] static: Uploading (32%)"));
    let log = live.log.unwrap();
    assert_eq!(log.lines().count(), 18);
    assert!(log.ends_with("Chunk 40"));
    assert!(worker.activity("old").is_none());
    worker.finish();
    assert!(worker.activity(&run.updated_at).is_none());
    run.updated_at = "next".into();
    worker.watch(&run, 1);
    let next = worker.activity("next").unwrap();
    assert_eq!(next.index, 1);
    assert!(next.log.is_none() && next.rayfin.is_none());
  }

  #[test]
  fn interleaved_chunks_never_expose_partial_credentials_or_cache_diagnostics() {
    let mut output = Tail::default();
    output.push(Stream::Stdout, "Bearer abcdef");
    output.push(Stream::Stderr, "working\nToken cache could ");
    assert_eq!(output.text().as_deref(), Some("working"));
    output.push(Stream::Stdout, "ghijk\n");
    assert_eq!(output.text().as_deref(), Some("working\nBearer [redacted]"));
    output.push(Stream::Stderr, "not be parsed (Unexpected token '\x01',\n");
    output.push(Stream::Stderr, "private bytes\n");
    assert!(output.text().is_none());
    assert!(output.rayfin.is_none());
    assert!(excerpt("-----BEGIN PRIVATE KEY-----\nkey\n").is_none());
  }
}
