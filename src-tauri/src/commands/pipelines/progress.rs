//! A run's live output belongs to its current attempt, not to the history file.
//! Readers with a different history revision must reload before applying it.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::sync::Notify;

use crate::commands::chat_tools::strip_ansi;
use crate::services::{
  diagnostics,
  exec::{CancelToken, RunOptions, Stream},
  local_backend::process::kill_command,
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
  /// The provider can't be reached. It's asked again.
  Reconnect,
  /// Another change to the project has to end first.
  WaitForProject,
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

  /// A step cut off here may have changed something elsewhere, which only its own record could say.
  pub fn leaves_a_mark(self) -> bool {
    matches!(self, Self::Create | Self::Publish | Self::Receipt | Self::Dispatch)
  }
}

#[cfg(test)]
impl Activity {
  pub fn is_at(&self, phase: Phase) -> bool {
    self.phase == Some(phase)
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
  /// The plan has steps on GitHub or Azure DevOps.
  pub remote: bool,
  /// Ends the run, along with a script or an install that's running. A publish gets to finish.
  pub stop: CancelToken,
  /// Asks the provider now instead of after the wait.
  pub look: Notify,
  current: Mutex<Option<Current>>,
  /// The command the current step runs, which ends when Fabricator does.
  process: Mutex<Option<u32>>,
  left: AtomicBool,
}

struct Current {
  revision: String,
  index: usize,
  phase: Option<Phase>,
  output: Tail,
  /// The plan's name, while a step runs on this computer.
  local: Option<String>,
}

impl Worker {
  pub fn new(project_id: String, remote: bool) -> Self {
    Self {
      project_id,
      remote,
      stop: CancelToken::new(),
      look: Notify::new(),
      current: Mutex::new(None),
      process: Mutex::new(None),
      left: AtomicBool::new(false),
    }
  }

  pub fn watch(&self, run: &Run, index: usize) {
    let task = &run.tasks[index];
    *self.current.lock().unwrap() = Some(Current {
      revision: run.updated_at.clone(),
      index,
      phase: task.phase,
      output: Tail::default(),
      local: run.plan.steps[task.step].local().then(|| run.plan.name.clone()),
    });
  }

  /// The plan with a step running on this computer now, if any: closing Fabricator would cut it off.
  pub fn working(&self) -> Option<String> {
    self.current.lock().unwrap().as_ref()?.local.clone()
  }

  /// Fabricator closes: end what the step runs, a publish too, and leave the run as it is. Its
  /// next start sorts the run out.
  pub fn leave(&self) {
    self.left.store(true, Ordering::Release);
    self.stop.cancel();
    if let Some(pid) = *self.process.lock().unwrap() {
      kill_command(pid);
    }
  }

  pub fn left(&self) -> bool {
    self.left.load(Ordering::Acquire)
  }

  #[cfg(test)]
  pub fn runs_something(&self) -> bool {
    self.process.lock().unwrap().is_some()
  }

  pub fn phase(&self, phase: Phase) {
    if let Some(current) = self.current.lock().unwrap().as_mut() {
      current.phase = Some(phase);
      if !matches!(phase, Phase::Receipt | Phase::Activate) {
        current.output = Tail::default();
      }
    }
  }

  /// `opts` for a command of this step: its output shows as it comes, and nothing it starts
  /// outlives it, or the next step couldn't have the folder. `stoppable` ends it with the run. Run
  /// it with [`Self::run`].
  pub fn command(self: &Arc<Self>, phase: Phase, stoppable: bool, mut opts: RunOptions) -> RunOptions {
    self.phase(phase);
    let worker = self.clone();
    opts.on_data = Some(Arc::new(move |stream, chunk| {
      if let Some(current) = worker.current.lock().unwrap().as_mut() {
        current.output.push(stream, chunk);
      }
    }));
    let worker = self.clone();
    opts.on_spawn = Some(Arc::new(move |pid| {
      *worker.process.lock().unwrap() = Some(pid);
      // It started just as Fabricator closes.
      if worker.left() {
        kill_command(pid);
      }
    }));
    opts.cancel = stoppable.then(|| self.stop.clone());
    opts.alone = true;
    opts
  }

  /// Wait for a command [`Self::command`] prepared. Once it ends, its process id can become
  /// another program's.
  pub async fn run<R>(&self, command: impl Future<Output = R>) -> R {
    let result = command.await;
    *self.process.lock().unwrap() = None;
    result
  }

  pub fn activity(&self, revision: &str) -> Option<Activity> {
    let current = self.current.lock().unwrap();
    let current = current.as_ref().filter(|c| c.revision == revision)?;
    Some(Activity {
      index: current.index,
      phase: current.phase,
      log: current.output.text(),
      rayfin: current.output.rayfin.clone(),
      stopping: self.stop.is_cancelled(),
    })
  }

  pub fn finish(&self) -> Option<Phase> {
    self.current.lock().unwrap().take().and_then(|current| current.phase)
  }
}

pub(super) const CACHE_PARSE_WARNING: &str = "token cache could not be parsed";
const MAX_LINES: usize = 40;
const MAX_CHARS: usize = 6000;

fn sensitive(text: &str) -> bool {
  text.to_ascii_lowercase().contains(CACHE_PARSE_WARNING)
    || (text.contains("-----BEGIN ") && text.contains("PRIVATE KEY-----"))
}

pub(super) fn excerpt(text: &str) -> Option<String> {
  let text = text.trim_end().trim_start_matches(['\r', '\n']);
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
  use std::time::Duration;

  use super::super::tests::started;
  use super::*;
  use crate::services::exec;

  #[test]
  fn activity_tracks_only_the_current_persisted_attempt_and_clips_noisy_output() {
    let mut run = started();
    let worker = Arc::new(Worker::new("app".into(), false));
    worker.watch(&run, 0);
    let write = worker.command(Phase::Publish, false, RunOptions::default()).on_data.unwrap();
    write(Stream::Stderr, "\x1b[1m[rayfin] static: Uploading (32%)\x1b[0m\r");
    for i in 1..=90 {
      write(Stream::Stdout, &format!("Chunk {i}\n"));
    }
    let live = worker.activity(&run.updated_at).unwrap();
    assert_eq!(live.rayfin.as_deref(), Some("[rayfin] static: Uploading (32%)"));
    let log = live.log.unwrap();
    assert_eq!(log.lines().count(), 40);
    assert!(log.ends_with("Chunk 90"));
    assert!(worker.activity("old").is_none());
    worker.finish();
    assert!(worker.activity(&run.updated_at).is_none());
    run.updated_at = "next".into();
    worker.watch(&run, 1);
    let next = worker.activity("next").unwrap();
    assert_eq!(next.index, 1);
    assert!(next.log.is_none() && next.rayfin.is_none());
  }

  #[tokio::test]
  async fn closing_fabricator_ends_even_a_publish_which_ending_a_run_doesnt() {
    if which::which("node").is_err() {
      return;
    }
    let worker = Arc::new(Worker::new("app".into(), false));
    let opts = worker.command(Phase::Publish, false, RunOptions::timeout(60_000));
    let publish = worker.run(exec::run("node", &["-e", "setTimeout(() => {}, 60000)"], opts));
    let closes = async {
      while !worker.runs_something() {
        tokio::time::sleep(Duration::from_millis(20)).await;
      }
      worker.stop.cancel();
      tokio::time::sleep(Duration::from_millis(500)).await;
      assert!(worker.runs_something());
      let worker = worker.clone();
      tokio::task::spawn_blocking(move || worker.leave()).await.unwrap();
    };
    let ended = tokio::time::timeout(Duration::from_secs(20), async { tokio::join!(publish, closes) }).await;
    assert!(!ended.expect("the publish ended").0.ok && worker.left());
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
