//! What Kaizen keeps for an app and shows of it: the same shapes as
//! `src/shared/kaizen.ts`.

use serde::{Deserialize, Serialize};

use super::signals::Source;
use super::spec::Schedule;
use crate::types::ChatToolCall;

/// What a number is about.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Group {
  /// The whole app, as Fabric counts it: sign-ins, data queries and so on.
  App,
  Page,
  Event,
  Error,
  Function,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Unit {
  Count,
  Percent,
  Ms,
}

/// One number from the app's telemetry, for this period and the one before.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Metric {
  /// What a suggestion cites it by: `queries.errorRate` for the app's own
  /// numbers, or `page:`, `event:`, `error:` or `function:` with a hash.
  pub id: String,
  pub group: Group,
  /// The page, event, error or function. Empty for the app's own numbers.
  #[serde(default, skip_serializing_if = "String::is_empty")]
  pub label: String,
  pub unit: Unit,
  /// `None` when there was nothing to measure, such as the error rate of no queries.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub now: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub before: Option<f64>,
  /// How many visits had it this period, for pages, events and errors.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub sessions: Option<f64>,
}

/// What the telemetry said when it was read.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Signals {
  pub at: String,
  /// How many days a period has.
  pub days: u32,
  pub metrics: Vec<Metric>,
  /// Nothing was recorded there. The app may not report it, so it isn't good news.
  #[serde(default)]
  pub empty: Vec<Source>,
  /// Couldn't be read this time.
  #[serde(default)]
  pub unread: Vec<Source>,
}

impl Signals {
  pub fn get(&self, id: &str) -> Option<&Metric> {
    self.metrics.iter().find(|m| m.id == id)
  }

  /// Whether anything happened in the app this period.
  pub fn active(&self) -> bool {
    self.metrics.iter().any(|m| m.unit == Unit::Count && m.now.is_some_and(|n| n > 0.0))
  }
}

/// Why a run couldn't do its work.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProblemKind {
  NotPublished,
  /// The published app has no telemetry: it's off, or was turned on after the last publish.
  NotEnabled,
  /// Fabric doesn't offer telemetry in the app's workspace.
  NotAvailable,
  SignIn,
  /// The Fabric account in use can't read the app's telemetry.
  Denied,
  Unreachable,
  /// The spec can't be read.
  Spec,
  Copilot,
  Stopped,
  Failed,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
  pub kind: ProblemKind,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub detail: Option<String>,
}

impl Problem {
  pub fn new(kind: ProblemKind) -> Self {
    Problem { kind, detail: None }
  }

  pub fn with(kind: ProblemKind, detail: impl Into<String>) -> Self {
    Problem { kind, detail: Some(detail.into()).filter(|d: &String| !d.trim().is_empty()) }
  }

  /// Whether trying again a little later could go better, at no cost: a run
  /// that got as far as Copilot isn't repeated, since it may have used credits.
  pub fn passing(&self) -> bool {
    matches!(self.kind, ProblemKind::Unreachable | ProblemKind::SignIn | ProblemKind::Failed)
  }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
  Manual,
  Schedule,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
  /// Copilot looked at the numbers.
  Reviewed,
  /// Nothing notable changed since Copilot last looked, so it wasn't asked.
  Quiet,
  /// Nobody used the app, as far as its telemetry says.
  NoActivity,
  Failed,
}

/// How a number moved.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
  New,
  Up,
  Down,
}

/// A number that moved since Copilot last looked.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
  pub direction: Direction,
  pub metric: Metric,
  /// The number when Copilot last looked.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub was: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
  pub id: String,
  pub at: String,
  pub trigger: Trigger,
  pub outcome: Outcome,
  pub duration_ms: u64,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub problem: Option<Problem>,
  /// Copilot's account of how the app is doing.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub summary: Option<String>,
  /// How many suggestions it added.
  #[serde(default)]
  pub added: usize,
  /// What moved since Copilot last looked.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub changes: Vec<Change>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
  Fix,
  Improve,
  Feature,
  /// Something for the app to record, so a later run can tell more.
  Telemetry,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Level {
  High,
  Medium,
  Low,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Size {
  Small,
  Medium,
  Large,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
  Open,
  /// The user sent it to chat.
  Sent,
  Dismissed,
}

/// The answer to a question Copilot asked the telemetry.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
  pub id: String,
  /// What it asked, in a few words.
  pub label: String,
  pub kql: String,
  pub columns: Vec<String>,
  /// The first rows, as text.
  pub rows: Vec<Vec<String>>,
  /// How many rows there were. None says that nothing was recorded, which only
  /// a telemetry suggestion can rest on.
  pub total: usize,
}

/// What a suggestion rests on. The numbers are the telemetry's own, never Copilot's.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Evidence {
  Metric { metric: Metric },
  Answer { answer: Answer },
}

impl Evidence {
  pub fn id(&self) -> &str {
    match self {
      Evidence::Metric { metric } => &metric.id,
      Evidence::Answer { answer } => &answer.id,
    }
  }
}

/// Code a suggestion is about, read from the file itself.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
  pub file: String,
  pub line: u32,
  pub excerpt: String,
  /// The line `excerpt` starts at.
  pub first: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
  pub id: String,
  pub kind: Kind,
  pub title: String,
  pub why: String,
  /// What to change, which is what chat is asked for.
  pub change: String,
  pub impact: Level,
  pub effort: Size,
  pub evidence: Vec<Evidence>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub places: Vec<Place>,
  /// The number that should move once it's built. For telemetry, the event it adds.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub watch: Option<Metric>,
  /// That number at the last run, for a suggestion that was sent to chat.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub latest: Option<Metric>,
  pub status: Status,
  pub at: String,
  /// When a later run found it again.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub again_at: Option<String>,
  /// When it was sent to chat or dismissed.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub closed_at: Option<String>,
}

/// What the app has of what Kaizen needs.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
  /// The Rayfin version the project has installed.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub rayfin: Option<String>,
  /// That version can read telemetry.
  pub rayfin_ok: bool,
  /// `rayfin.yml` turns telemetry on.
  pub telemetry_on: bool,
  /// The app reports its page views and events.
  pub tracks_pages: bool,
  pub published: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SpecView {
  pub path: String,
  pub schedule: Schedule,
  pub max_suggestions: usize,
  pub instructions: String,
  /// Why the file can't be read, when it can't.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KaizenState {
  pub setup: Setup,
  pub spec: SpecView,
  pub runs: Vec<Run>,
  pub suggestions: Vec<Suggestion>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub signals: Option<Signals>,
  pub running: bool,
  /// When the schedule comes round next.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub next_run: Option<String>,
  /// Open suggestions the user hasn't seen.
  pub unseen: usize,
  /// The last scheduled run failed, and the user hasn't seen that.
  pub unseen_problem: bool,
}

/// What a run tells the window while it works.
#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum KaizenEvent {
  Started { trigger: Trigger },
  Reading { source: Source },
  Reviewing,
  Activity { tool: Box<ChatToolCall> },
  Suggestion { suggestion: Box<Suggestion> },
  Done { run: Box<Run> },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KaizenEnvelope {
  pub project_id: String,
  pub event: KaizenEvent,
}
