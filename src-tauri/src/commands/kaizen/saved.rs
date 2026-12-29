//! What Kaizen remembers of an app: its runs, its suggestions and what became
//! of them, and the numbers Copilot last looked at. It's kept in app data, not
//! in the project, since it says how people use the app.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::PathBuf;

use chrono::{DateTime, Duration, SecondsFormat, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use super::model::{Kind, Outcome, Problem, Run, Signals, Status, Suggestion, Trigger};
use super::spec::Schedule;
use super::{schedule, signals};
use crate::services::{paths, store::replace_file};

const MAX_RUNS: usize = 20;
/// Most sent and dismissed suggestions kept, so what was turned down stays down.
const MAX_CLOSED: usize = 100;
/// How often a scheduled run is tried, and how long after one that failed.
const TRIES: u32 = 3;
const RETRY_MINUTES: i64 = 15;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
  /// The newest first.
  pub runs: Vec<Run>,
  pub suggestions: Vec<Suggestion>,
  /// What the telemetry said when it was last read.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub signals: Option<Signals>,
  /// What it said when Copilot last looked.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub reviewed: Option<Signals>,
  /// The schedule being followed. Its times after `since` are still to run.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub schedule: Option<Schedule>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub since: Option<String>,
  /// How often the run that's due has failed, and when it's tried again.
  pub tries: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub retry_at: Option<String>,
  /// When the user last looked at Kaizen.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub seen_at: Option<String>,
}

pub fn iso(at: DateTime<Utc>) -> String {
  at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn time(text: Option<&String>) -> Option<DateTime<Utc>> {
  DateTime::parse_from_rfc3339(text?).ok().map(|at| at.with_timezone(&Utc))
}

impl Saved {
  /// Whether the user hasn't seen what happened at `at`.
  fn unseen(&self, at: &String) -> bool {
    time(self.seen_at.as_ref()).is_none_or(|seen| time(Some(at)).is_some_and(|at| at > seen))
  }

  /// How many open suggestions the user hasn't seen.
  pub fn unseen_suggestions(&self) -> usize {
    self.suggestions.iter().filter(|s| s.status == Status::Open && self.unseen(&s.at)).count()
  }

  /// Whether the last scheduled run failed, unseen.
  pub fn unseen_problem(&self) -> bool {
    self.runs.first().is_some_and(|run| run.trigger == Trigger::Schedule && run.outcome == Outcome::Failed && self.unseen(&run.at))
  }

  /// The events the app was to record so Copilot could tell more, by id.
  pub fn awaited(&self) -> Vec<&str> {
    let added = self.suggestions.iter().filter(|s| s.kind == Kind::Telemetry && s.status == Status::Sent);
    added.filter_map(|s| s.watch.as_ref()).map(|event| event.id.as_str()).collect()
  }

  /// Keep what a run found: a suggestion found again changes in place, and one
  /// the user dealt with meanwhile stays as it is.
  pub fn add(&mut self, found: Vec<Suggestion>) {
    let new: Vec<String> = found.iter().filter(|s| s.again_at.is_none()).map(|s| s.id.clone()).collect();
    for suggestion in found {
      match self.suggestions.iter_mut().find(|s| s.id == suggestion.id) {
        Some(known) if known.status == Status::Open => *known = suggestion,
        Some(_) => {}
        None => self.suggestions.push(suggestion),
      }
    }
    // New ones go first, in the order they were found, also when each was kept as it was.
    self.suggestions.sort_by_key(|s| new.iter().position(|id| *id == s.id).unwrap_or(new.len()));
    let mut closed = 0;
    self.suggestions.retain(|s| {
      closed += usize::from(s.status != Status::Open);
      s.status == Status::Open || closed <= MAX_CLOSED
    });
  }

  /// Keep a run that's over, with the numbers it read.
  pub fn finish(&mut self, run: Run, signals: Option<Signals>) {
    if let Some(signals) = signals {
      let read = time(Some(&signals.at));
      for suggestion in self.suggestions.iter_mut().filter(|s| s.status == Status::Sent) {
        // What was read before it was sent says nothing about it.
        let after = time(suggestion.closed_at.as_ref()).zip(read).is_none_or(|(sent, read)| read > sent);
        let watch = suggestion.watch.as_ref().filter(|_| after);
        if let Some(latest) = watch.and_then(|watch| signals::latest(&signals, watch)) {
          suggestion.latest = Some(latest);
        }
      }
      if run.outcome == Outcome::Reviewed {
        self.reviewed = Some(signals.clone());
      }
      self.signals = Some(signals);
    }
    // One entry says a scheduled run failed, however often it was tried.
    let failed = |run: &Run| run.trigger == Trigger::Schedule && run.outcome == Outcome::Failed;
    if failed(&run) && self.runs.first().is_some_and(failed) {
      self.runs.remove(0);
    }
    self.runs.insert(0, run);
    self.runs.truncate(MAX_RUNS);
  }

  /// What the user did with a suggestion. Whether there's one with this id.
  pub fn mark(&mut self, id: &str, status: Status, now: DateTime<Utc>) -> bool {
    let Some(suggestion) = self.suggestions.iter_mut().find(|s| s.id == id) else { return false };
    suggestion.status = status;
    suggestion.closed_at = (status != Status::Open).then(|| iso(now));
    suggestion.latest = None;
    true
  }

  /// Follow `schedule` from now on: times that passed already don't count.
  pub fn follow(&mut self, schedule: &Schedule, now: DateTime<Utc>) {
    self.schedule = Some(schedule.clone());
    self.since = Some(iso(now));
    self.tries = 0;
    self.retry_at = None;
  }

  /// The scheduled time to run for now, if any. When several passed while
  /// Fabricator was closed, only the last one counts.
  pub fn due<Z: TimeZone>(&self, now: DateTime<Utc>, zone: &Z) -> Option<DateTime<Utc>> {
    let at = schedule::last(self.schedule.as_ref()?, now, zone)?;
    let waits = time(self.retry_at.as_ref()).is_some_and(|retry| now < retry);
    (at > time(self.since.as_ref())? && !waits).then_some(at)
  }

  /// A scheduled run starts. If Fabricator closes before Copilot is asked, it's
  /// tried again a little later.
  pub fn start(&mut self, now: DateTime<Utc>) {
    self.retry_at = Some(iso(now + Duration::minutes(RETRY_MINUTES)));
  }

  /// A scheduled run is about to ask Copilot. What was due counts as done from
  /// here on, however it ends: trying again would use credits twice.
  pub fn asked(&mut self, now: DateTime<Utc>) {
    self.since = Some(iso(now));
    self.tries = 0;
    self.retry_at = None;
  }

  /// The run for `at` is over. One that failed for something that may pass is
  /// tried again a little later, a few times, unless Copilot was asked.
  pub fn settle(&mut self, at: DateTime<Utc>, now: DateTime<Utc>, problem: Option<&Problem>) {
    if time(self.since.as_ref()).is_some_and(|since| since >= at) {
      return;
    }
    if problem.is_some_and(Problem::passing) && self.tries + 1 < TRIES {
      self.tries += 1;
      self.start(now);
    } else {
      self.asked(at);
    }
  }
}

/// The folder with a file for each app.
#[derive(Clone)]
pub struct Memory {
  dir: PathBuf,
}

pub fn shared() -> Memory {
  Memory::at(paths::kaizen_dir())
}

impl Memory {
  pub fn at(dir: PathBuf) -> Memory {
    Memory { dir }
  }

  fn file(&self, id: &str, extension: &str) -> PathBuf {
    self.dir.join(format!("{}.{extension}", paths::safe_segment(id)))
  }

  fn lock(&self, id: &str, extension: &str) -> Option<File> {
    let _ = std::fs::create_dir_all(&self.dir);
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(self.file(id, extension)).ok()
  }

  /// What's kept, or why it can't be read just now: another program can have
  /// the file for a moment. One that makes no sense counts as none.
  pub fn read(&self, id: &str) -> Result<Saved, String> {
    let text = match std::fs::read_to_string(self.file(id, "json")) {
      Ok(text) => text,
      Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidData) => String::from("{}"),
      Err(e) => return Err(e.to_string()),
    };
    Ok(serde_json::from_str(&text).unwrap_or_else(|e| {
      log::warn!("couldn't read what Kaizen remembers of {id}: {e}");
      Saved::default()
    }))
  }

  /// What's kept, to show it.
  pub fn load(&self, id: &str) -> Saved {
    self.read(id).unwrap_or_default()
  }

  /// Change what's kept. Windows take turns, each from what the last one left.
  pub fn update<R>(&self, id: &str, change: impl FnOnce(&mut Saved) -> R) -> Result<R, String> {
    let _turn = self.lock(id, "lock").filter(|file| file.lock().is_ok());
    let mut saved = self.read(id)?;
    let out = change(&mut saved);
    let text = serde_json::to_string(&saved).map_err(|e| e.to_string())?;
    replace_file(&self.file(id, "json"), &text).map_err(|e| e.to_string())?;
    Ok(out)
  }

  /// Hold the app's run for as long as the file is kept: `None` while another
  /// window has it.
  pub fn begin(&self, id: &str) -> Option<Option<File>> {
    let file = self.lock(id, "run.lock");
    match file.as_ref().map(File::try_lock) {
      Some(Err(TryLockError::WouldBlock)) => None,
      _ => Some(file),
    }
  }

  /// Whether a window runs the app now. The lock is shared here, so asking twice
  /// at once doesn't look like a run.
  pub fn held(&self, id: &str) -> bool {
    self.file(id, "run.lock").exists()
      && self.lock(id, "run.lock").is_some_and(|file| matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock)))
  }

  pub fn forget(&self, id: &str) {
    for extension in ["json", "lock", "run.lock"] {
      let _ = std::fs::remove_file(self.file(id, extension));
    }
  }
}

#[cfg(test)]
pub mod tests {
  use chrono::FixedOffset;

  use super::super::model::{Group, Level, ProblemKind, Size, Unit};
  use super::super::signals::tests::metric;
  use super::*;

  pub fn memory() -> (Memory, PathBuf) {
    let dir = std::env::temp_dir().join(format!("fab-kaizen-{}", uuid::Uuid::new_v4()));
    (Memory::at(dir.join("data")), dir)
  }

  pub fn suggestion(id: &str, status: Status) -> Suggestion {
    Suggestion {
      id: id.into(),
      kind: Kind::Fix,
      title: format!("Fix {id}"),
      why: "It fails.".into(),
      change: "Handle it.".into(),
      impact: Level::High,
      effort: Size::Small,
      evidence: Vec::new(),
      places: Vec::new(),
      watch: Some(metric("queries.errorRate", Group::App, Unit::Percent, 9.0)),
      latest: None,
      status,
      at: "2026-12-01T10:00:00.000Z".into(),
      again_at: None,
      closed_at: None,
    }
  }

  fn run(outcome: Outcome, trigger: Trigger, at: &str) -> Run {
    Run { id: at.into(), at: at.into(), trigger, outcome, duration_ms: 1, problem: None, summary: None, added: 0, changes: Vec::new() }
  }

  fn at(text: &str) -> DateTime<Utc> {
    time(Some(&text.to_string())).unwrap()
  }

  #[test]
  fn what_the_user_decided_while_a_run_worked_stays() {
    let mut saved = Saved { suggestions: vec![suggestion("a", Status::Dismissed), suggestion("b", Status::Open)], ..Default::default() };
    let found = |id: &str| Suggestion { why: "Still.".into(), ..suggestion(id, Status::Open) };
    let again = |id: &str| Suggestion { again_at: Some("2026-12-02T10:00:00.000Z".into()), ..found(id) };
    // Each is kept as it's found, then all of them once the run is over.
    saved.add(vec![found("c")]);
    saved.add(vec![found("d")]);
    saved.add(vec![found("c"), again("a"), again("b"), found("d")]);
    let now = saved.suggestions.iter().map(|s| (s.id.as_str(), s.status, s.why.as_str())).collect::<Vec<_>>();
    assert_eq!(now, [
      ("c", Status::Open, "Still."),
      ("d", Status::Open, "Still."),
      ("a", Status::Dismissed, "It fails."),
      ("b", Status::Open, "Still."),
    ]);
  }

  #[test]
  fn a_run_that_reads_the_numbers_updates_what_was_sent_to_chat() {
    let mut saved = Saved { suggestions: vec![suggestion("sent", Status::Sent), suggestion("open", Status::Open)], ..Default::default() };
    let numbers = Signals {
      at: "2026-12-02T10:00:00.000Z".into(),
      metrics: vec![
        metric("queries.errorRate", Group::App, Unit::Percent, 1.0),
        metric("queries.calls", Group::App, Unit::Count, 50.0),
      ],
      ..Default::default()
    };
    // Sent while the run worked, from numbers read before that.
    saved.suggestions[0].closed_at = Some("2026-12-02T10:01:00.000Z".into());
    saved.finish(run(Outcome::Quiet, Trigger::Schedule, "0"), Some(numbers.clone()));
    assert_eq!(saved.suggestions[0].latest, None);
    saved.suggestions[0].closed_at = Some("2026-12-01T10:00:00.000Z".into());
    saved.finish(run(Outcome::Quiet, Trigger::Schedule, "1"), Some(numbers.clone()));
    let latest = |saved: &Saved, n: usize| saved.suggestions[n].latest.as_ref().and_then(|m| m.now);
    assert_eq!((latest(&saved, 0), latest(&saved, 1)), (Some(1.0), None));
    // Copilot didn't look at these, so the next run compares with what it did look at.
    assert_eq!((saved.reviewed.is_none(), saved.signals.is_some()), (true, true));
    saved.finish(run(Outcome::Reviewed, Trigger::Manual, "2"), Some(numbers));
    assert!(saved.reviewed.is_some());
  }

  #[test]
  fn a_scheduled_run_that_keeps_failing_is_one_entry_until_its_seen() {
    let mut saved = Saved::default();
    for at in ["2026-12-01T09:00:00.000Z", "2026-12-01T09:15:00.000Z"] {
      saved.finish(run(Outcome::Failed, Trigger::Schedule, at), None);
    }
    assert_eq!((saved.runs.len(), saved.unseen_problem()), (1, true));
    saved.seen_at = Some("2026-12-01T10:00:00.000Z".into());
    assert!(!saved.unseen_problem());
  }

  #[test]
  fn a_schedule_runs_once_for_each_time_and_catches_up_on_the_last() {
    let zone = FixedOffset::west_opt(8 * 3600).unwrap();
    let nine = Schedule::Day { at: "09:00".into(), utc: None };
    let mut saved = Saved::default();
    // Turned on at 10:00, an hour after today's time.
    saved.follow(&nine, at("2026-12-01T18:00:00Z"));
    assert_eq!(saved.due(at("2026-12-01T18:01:00Z"), &zone), None);
    let tomorrow = at("2026-12-02T17:00:00Z");
    assert_eq!(saved.due(at("2026-12-02T16:59:00Z"), &zone), None);
    assert_eq!(saved.due(at("2026-12-02T17:00:30Z"), &zone), Some(tomorrow));
    saved.settle(tomorrow, at("2026-12-02T17:05:00Z"), None);
    assert_eq!(saved.due(at("2026-12-02T17:06:00Z"), &zone), None);
    // Closed over the weekend: one run, not three.
    let last = at("2026-12-05T17:00:00Z");
    assert_eq!(saved.due(at("2026-12-05T20:00:00Z"), &zone), Some(last));
    saved.settle(last, at("2026-12-05T20:03:00Z"), None);
    assert_eq!(saved.due(at("2026-12-05T20:04:00Z"), &zone), None);
  }

  #[test]
  fn a_run_that_failed_for_now_is_tried_again_a_few_times() {
    let utc = FixedOffset::east_opt(0).unwrap();
    let offline = Problem::new(ProblemKind::Unreachable);
    let mut saved = Saved::default();
    saved.follow(&Schedule::Day { at: "09:00".into(), utc: None }, at("2026-12-01T00:00:00Z"));
    let due = at("2026-12-01T09:00:00Z");
    saved.settle(due, at("2026-12-01T09:01:00Z"), Some(&offline));
    assert_eq!(saved.due(at("2026-12-01T09:10:00Z"), &utc), None);
    assert_eq!(saved.due(at("2026-12-01T09:16:00Z"), &utc), Some(due));
    saved.settle(due, at("2026-12-01T09:16:00Z"), Some(&offline));
    saved.settle(due, at("2026-12-01T09:31:00Z"), Some(&offline));
    assert_eq!(saved.due(at("2026-12-01T12:00:00Z"), &utc), None, "three tries");

    // Trying again wouldn't help the one, and could cost credits for the other.
    for kind in [ProblemKind::Denied, ProblemKind::Copilot] {
      let mut saved = Saved::default();
      saved.follow(&Schedule::Day { at: "09:00".into(), utc: None }, at("2026-12-01T00:00:00Z"));
      saved.settle(due, at("2026-12-01T09:01:00Z"), Some(&Problem::new(kind)));
      assert_eq!(saved.due(at("2026-12-01T10:00:00Z"), &utc), None, "{kind:?}");
    }
  }

  #[test]
  fn a_run_that_fabricator_closed_on_is_tried_again_unless_copilot_was_asked() {
    let utc = FixedOffset::east_opt(0).unwrap();
    let due = at("2026-12-01T09:00:00Z");
    let mut saved = Saved::default();
    saved.follow(&Schedule::Day { at: "09:00".into(), utc: None }, at("2026-12-01T00:00:00Z"));
    saved.start(at("2026-12-01T09:01:00Z"));
    assert_eq!(saved.due(at("2026-12-01T09:02:00Z"), &utc), None);
    assert_eq!(saved.due(at("2026-12-01T09:17:00Z"), &utc), Some(due));
    saved.asked(at("2026-12-01T09:18:00Z"));
    assert_eq!(saved.due(at("2026-12-01T12:00:00Z"), &utc), None);
    // Not even when what it found couldn't be kept.
    saved.settle(due, at("2026-12-01T09:20:00Z"), Some(&Problem::new(ProblemKind::Failed)));
    assert_eq!(saved.due(at("2026-12-01T12:00:00Z"), &utc), None);
    assert_eq!(saved.due(at("2026-12-02T09:01:00Z"), &utc), Some(at("2026-12-02T09:00:00Z")));
  }

  #[test]
  fn an_app_has_one_run_at_a_time_across_windows() {
    let (memory, dir) = memory();
    let first = memory.begin("app");
    assert!(first.is_some());
    assert!(memory.begin("app").is_none());
    assert!(memory.begin("other").is_some());
    assert_eq!((memory.held("app"), memory.held("other"), memory.held("never")), (true, false, false));
    drop(first);
    assert!(memory.begin("app").is_some());
    memory.update("app", |saved| saved.seen_at = Some("now".into())).unwrap();
    assert_eq!(memory.load("app").seen_at.as_deref(), Some("now"));
    memory.forget("app");
    assert_eq!(memory.read("app"), Ok(Saved::default()));
    // What can't be read isn't taken for nothing, which would then be kept instead.
    std::fs::create_dir_all(memory.file("app", "json")).unwrap();
    assert!(memory.read("app").is_err() && memory.update("app", |_| ()).is_err());
    let _ = std::fs::remove_dir_all(dir);
  }
}
