//! What Ask sends the renderer and takes from it (mirrored in `src/shared/ipc.ts`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::chart::Chart;
pub use super::media::MediaKind;
pub use super::uploads::AskFile;
use crate::types::ChatToolCall;

/// Where Ask reads an app's data.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AppState {
  /// Its published app, in Fabric.
  Published,
  /// Its local backend: the app was never published.
  Local,
  /// Published, but the published app doesn't accept Fabricator's sign-in, so
  /// Ask reads its local data until it does (see [`SetupReason`]).
  NeedsSetup,
  /// It has no data, functions or connectors to read.
  NoData,
}

/// Why a published app doesn't accept Fabricator's sign-in.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SetupReason {
  /// `rayfin.yml` doesn't turn on `externalEntraExchange`.
  ExchangeOff,
  /// Fabric refused the exchange: the published app doesn't have it on yet.
  ExchangeRefused,
}

/// One app in Ask's index, as the renderer shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskApp {
  pub project_id: String,
  pub name: String,
  pub state: AppState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub setup_reason: Option<SetupReason>,
  /// What Copilot wrote the app is for.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub summary: Option<String>,
  /// Questions Copilot wrote the app's data can answer.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub questions: Vec<String>,
  /// Copilot is writing its summary, or will.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub summarizing: bool,
  pub entities: usize,
  pub functions: usize,
  pub connectors: usize,
  /// The published app's own address.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub hosting_url: Option<String>,
  /// The published app's page in the Fabric portal.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub portal_url: Option<String>,
  /// When it was last published.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub published_at: Option<String>,
  /// When its facts were last read.
  pub indexed_at: String,
}

/// Every app Ask knows. Never an error across IPC.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskIndexStatus {
  pub apps: Vec<AskApp>,
  /// Summaries being written, or waiting to be.
  pub summarizing: usize,
}

/// One earlier exchange, replayed with a follow-up question.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AskTurn {
  pub question: String,
  #[serde(default)]
  pub answer: String,
  /// The files attached to it, by id ([`super::uploads`]).
  #[serde(default)]
  pub files: Vec<String>,
}

/// A question.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AskRequest {
  /// Routes the streamed events back to the question.
  pub ask_id: String,
  pub question: String,
  #[serde(default)]
  pub history: Vec<AskTurn>,
  #[serde(default)]
  pub model: Option<String>,
  #[serde(default)]
  pub effort: Option<String>,
  /// The files attached to the question, by id.
  #[serde(default)]
  pub files: Vec<String>,
  /// The model can't see pictures: none are sent with the question.
  #[serde(default)]
  pub no_images: bool,
}

/// Where a read went.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DataSource {
  Published,
  Local,
}

/// An app an answer read.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskSource {
  pub project_id: String,
  pub name: String,
  pub source: DataSource,
  /// Its local data, because its published app doesn't accept Fabricator's sign-in.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub fallback: bool,
  /// The connector read: data in Fabric, the same whichever way the app is
  /// read, published or local.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub connector: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub hosting_url: Option<String>,
}

impl AskSource {
  /// Whether `other` is the same source: the same connector of the same app,
  /// whichever way it was read, or the app's own data read the same way.
  pub fn same(&self, other: &AskSource) -> bool {
    self.project_id == other.project_id
      && self.connector == other.connector
      && (self.connector.is_some() || self.source == other.source)
  }
}

/// A finished answer.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AskAnswer {
  pub text: String,
  /// The apps it read, in the order first read.
  pub sources: Vec<AskSource>,
  /// What it shows: pictures, audio, video, documents and charts.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub attachments: Vec<AskAttachment>,
  pub elapsed_ms: u64,
}

/// Where something an answer shows is from.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MediaFrom {
  /// A file of an app's project.
  Project,
  /// A file on the web.
  Web,
  /// The data Ask read: a chart.
  Data,
}

/// The picture for a song, or a video before it plays.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskCover {
  pub url: String,
  /// A web picture the apps didn't name: shown once the user asks.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub ask_first: bool,
}

/// Something an answer shows inline, which its text places with
/// `![title](attachment:<id>)`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskAttachment {
  pub id: String,
  pub kind: MediaKind,
  pub title: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub caption: Option<String>,
  pub from: MediaFrom,
  /// The app it's from.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub app: Option<String>,
  /// What the renderer loads: an `askmedia` URL ([`super::media::url`]).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  /// The file's name (its project path, for a project's file), size and type.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub size: Option<u64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mime: Option<String>,
  /// A web file's address.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub web_url: Option<String>,
  /// A web file the apps didn't name: loaded once the user asks (presses
  /// play, or shows the picture).
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub ask_first: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub cover: Option<AskCover>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub chart: Option<Chart>,
}

/// A call that could change an app, waiting for the user's approval.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskApproval {
  pub id: String,
  pub project_id: String,
  pub app_name: String,
  /// `function`, `connector` for a connector's operation, `change` for a
  /// change to the app's data, or `upload` for a file put into its storage.
  pub kind: String,
  /// The function's name, `<connector>.<operation>`, the mutations a change
  /// makes (`createTask, deleteNote`), or where an upload puts the file
  /// (`<folder>/<path>`).
  pub target: String,
  /// The function's input, a change's variables, or the fields an upload
  /// stores with the file.
  pub input: Value,
  /// A change's GraphQL mutation, as sent.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub document: Option<String>,
  /// The attached file an upload puts into the app.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file: Option<AskFile>,
  /// Why the agent wants to run it, in its words.
  pub reason: String,
  pub source: DataSource,
  /// The app is published, but this runs on its local backend: its published
  /// app doesn't accept Fabricator's sign-in.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub fallback: bool,
}

/// How an approval ended.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalOutcome {
  Approved,
  Declined,
  /// Nobody answered in time, or the answer stopped.
  Expired,
}

/// One event of an answer, as it streams.
#[derive(Serialize, Clone)]
#[serde(tag = "type")]
pub enum AskEvent {
  /// A chunk of the answer.
  #[serde(rename = "delta")]
  Delta { text: String },
  /// A step of the work log (start, then end).
  #[serde(rename = "activity")]
  Activity { tool: ChatToolCall },
  /// An app the answer read.
  #[serde(rename = "source")]
  Source { source: AskSource },
  /// Something the answer shows.
  #[serde(rename = "attachment")]
  Attachment { attachment: AskAttachment },
  /// A call that waits for the user's approval.
  #[serde(rename = "approval")]
  Approval { approval: AskApproval },
  #[serde(rename = "approval-settled")]
  ApprovalSettled { id: String, outcome: ApprovalOutcome },
  /// Terminal: the finished answer.
  #[serde(rename = "done")]
  Done { answer: AskAnswer },
  /// Terminal: the question failed.
  #[serde(rename = "error")]
  Error { message: String },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AskEventEnvelope {
  pub ask_id: String,
  pub event: AskEvent,
}
