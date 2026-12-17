//! Ask your apps (experimental): the commands behind the Ask screen. See
//! [`crate::services::ask`].
//!
//! Each question runs on a throwaway session that can use only Ask's own tools,
//! with the conversation so far replayed in its prompt (as Help does). The
//! session runs in Ask's own folder, reading no project's files as its
//! instructions. Every command refuses while the experiment is off.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine;
use github_copilot_sdk::handler::{PermissionHandler, PermissionResult};
use github_copilot_sdk::{PermissionRequestData, PermissionRequestKind, RequestId, SessionId};
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::commands::advisor::{self, DrainEnd, RunCtx};
use crate::services::ask::facts::AppFacts;
use crate::services::ask::media::{self, Target};
use crate::services::ask::prompt::Attached;
use crate::services::ask::tools::{self, Known, Turn};
use crate::services::ask::uploads::{self, Prepared};
use crate::services::ask::{self, approvals, backends, index, prompt, summary};
use crate::services::ask::{AskAnswer, AskApp, AskEvent, AskFile, AskIndexStatus, AskRequest, AskTurn};
use crate::services::copilot::{ModelChoice, SessionOptions};
use crate::services::exec::CancelToken;
use crate::services::journal::{self, Area, Level};
use crate::services::store;
use crate::state::AppState;

/// The message a stopped question returns; the renderer matches on it.
pub const STOPPED: &str = "Stopped.";
/// Ceiling for one answer, long enough for an approval and a slow function.
const TURN_TIMEOUT_MS: u64 = 12 * 60_000;
/// Longest question accepted.
const MAX_QUESTION: usize = 8_000;
/// Largest conversation kept on disk.
const MAX_HISTORY_BYTES: usize = 4 * 1024 * 1024;
/// How long a kept media file that no saved conversation shows stays: an
/// answer still arriving shows it before the conversation is saved.
const KEPT_MEDIA_GRACE: Duration = Duration::from_secs(60 * 60);
const CLEARED_MEDIA_GRACE: Duration = Duration::from_secs(10 * 60);
/// How long an attached file that no saved conversation shows stays: one
/// waiting in the box for its question is newer than that.
const KEPT_FILES_GRACE: Duration = Duration::from_secs(24 * 60 * 60);
/// On New conversation, only the files of a question being asked stay.
const CLEARED_FILES_GRACE: Duration = Duration::from_secs(60);
/// Pictures of attached files the model sees with a question.
const MAX_PICTURES_SENT: usize = 8;

/// The answer arriving, if any.
static CURRENT: Lazy<Mutex<Option<CancelToken>>> = Lazy::new(Default::default);

fn current() -> MutexGuard<'static, Option<CancelToken>> {
  CURRENT.lock().unwrap_or_else(|e| e.into_inner())
}

fn require_enabled() -> Result<(), String> {
  if store::ask_apps_enabled() {
    Ok(())
  } else {
    Err(t!("assist.ask.off"))
  }
}

/// Every app Ask knows; none while the experiment is off.
#[tauri::command(async)]
pub fn ask_index_list() -> AskIndexStatus {
  if store::ask_apps_enabled() {
    index::status(&summary::pending())
  } else {
    AskIndexStatus::default()
  }
}

/// Keep what the renderer read from a project's files, and have Copilot
/// summarize the app again when that changed.
#[tauri::command]
pub async fn ask_index_put(app: AppHandle, project_id: String, facts: AppFacts) -> Result<AskApp, String> {
  require_enabled()?;
  let project = store::find_project(&project_id).ok_or_else(|| t!("commands.shared.projectGone"))?;
  let facts = facts.checked();
  let hash = facts.hash(&project.name, &summary::first_requests(&project_id));
  let entry = index::put(&project_id, facts, hash)?;
  if entry.needs_summary() {
    summary::enqueue(&app, &project_id);
  }
  ask::emit_index(&app);
  Ok(index::app_of(&project, &entry, summary::pending().contains(&project_id)))
}

/// Answer one question, streaming it as `ask:event`s.
#[tauri::command]
pub async fn ask_ask(app: AppHandle, state: State<'_, AppState>, request: AskRequest) -> Result<AskAnswer, String> {
  require_enabled()?;
  let AskRequest { ask_id, question, history, model, effort, files, no_images } = request;
  let question = question.trim().to_string();
  if question.is_empty() {
    return Err(t!("assist.ask.emptyQuestion"));
  }
  if question.chars().count() > MAX_QUESTION {
    return Err(t!("assist.ask.questionTooLong"));
  }
  let known: Vec<Known> = index::known().into_iter().map(|(p, e)| Known::new(p, e)).collect();
  if known.is_empty() {
    return Err(t!("assist.ask.noApps"));
  }
  let gathered = {
    let history = history.clone();
    tokio::task::spawn_blocking(move || gather(&history, &files, !no_images)).await.map_err(|e| e.to_string())?
  };

  let token = begin();
  let emit: tools::Emit = {
    let (app, ask_id) = (app.clone(), ask_id.clone());
    Arc::new(move |event| ask::emit_event(&app, &ask_id, event))
  };
  let asked = Question { history: &history, text: &question, files: gathered, sees: !no_images };
  let result = run(&app, state.inner(), known, asked, ModelChoice::of(model, effort), &token, emit.clone()).await;
  end(&token);
  match result {
    Ok(answer) => {
      emit(AskEvent::Done { answer: answer.clone() });
      Ok(answer)
    }
    Err(message) => {
      if message != STOPPED {
        journal::entry(Level::Error, Area::App, "ask.failed", &message)
          .surface(journal::Surface::Inline)
          .operation("ask_ask")
          .write();
      }
      emit(AskEvent::Error { message: message.clone() });
      Err(message)
    }
  }
}

/// Stop the answer arriving. Returns true when one was.
#[tauri::command]
pub fn ask_cancel() -> bool {
  match current().take() {
    Some(token) => {
      token.cancel();
      true
    }
    None => false,
  }
}

/// The user's answer to a call waiting for approval.
#[tauri::command]
pub fn ask_approve(approval_id: String, approved: bool) -> bool {
  approvals::answer(&approval_id, approved)
}

fn history_file() -> PathBuf {
  index::dir().join("conversation.json")
}

/// The conversation, as the screen saved it, until New conversation.
#[tauri::command(async)]
pub fn ask_history_load() -> Option<Value> {
  let text = std::fs::read_to_string(history_file()).ok()?;
  serde_json::from_str(&text).ok()
}

#[tauri::command(async)]
pub fn ask_history_save(data: Value) -> Result<(), String> {
  require_enabled()?;
  let text = serde_json::to_string(&data).map_err(|e| e.to_string())?;
  if text.len() > MAX_HISTORY_BYTES {
    return Err(t!("assist.ask.historyTooLong"));
  }
  std::fs::create_dir_all(index::dir()).map_err(|e| e.to_string())?;
  let tmp = index::dir().join(format!("conversation.{}.tmp", uuid::Uuid::new_v4()));
  std::fs::write(&tmp, &text).map_err(|e| e.to_string())?;
  std::fs::rename(&tmp, history_file()).map_err(|e| {
    let _ = std::fs::remove_file(&tmp);
    e.to_string()
  })?;
  let shown = media::shown_in(&text);
  media::prune(&shown.kept, KEPT_MEDIA_GRACE);
  uploads::prune(&shown.uploads, KEPT_FILES_GRACE);
  Ok(())
}

/// Forget the conversation, and delete the files it showed and the user
/// attached to it, except `keep`: the files attached to the next question.
#[tauri::command(async)]
pub fn ask_history_clear(keep: Option<Vec<String>>) {
  let _ = std::fs::remove_file(history_file());
  media::prune(&HashSet::new(), CLEARED_MEDIA_GRACE);
  uploads::prune(&keep.unwrap_or_default().into_iter().collect(), CLEARED_FILES_GRACE);
}

/// Open a file an answer shows in the app it opens with, or show it in its
/// folder (`reveal`); a web file opens in the browser.
#[tauri::command]
pub async fn ask_media_open(app: AppHandle, url: String, reveal: bool) -> Result<(), String> {
  use tauri_plugin_opener::OpenerExt;
  require_enabled()?;
  let file = match media::target_of(&url) {
    Some(Target::File { p, f }) => {
      let project = store::find_project(&p).ok_or_else(|| t!("commands.shared.projectGone"))?;
      let dir = PathBuf::from(&project.path);
      tokio::task::spawn_blocking(move || media::project_file(&dir, &f)).await.map_err(|e| e.to_string())??.abs
    }
    Some(Target::Cached { c }) => media::kept_path(&c).filter(|path| path.is_file()).ok_or_else(|| t!("assist.ask.mediaGone"))?,
    Some(Target::Upload { u }) => {
      uploads::stored(&u).map(|(path, ..)| path).filter(|path| path.is_file()).ok_or_else(|| t!("assist.ask.files.gone"))?
    }
    Some(Target::Web { u, .. }) => {
      let url = media::web_url(&u)?;
      return app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string());
    }
    None => return Err(t!("assist.ask.mediaGone")),
  };
  if reveal {
    app.opener().reveal_item_in_dir(&file).map_err(|e| e.to_string())
  } else {
    app.opener().open_path(file.to_string_lossy().to_string(), None::<&str>).map_err(|e| e.to_string())
  }
}

/* ------------------------------ attached files ------------------------------ */

/// What attaching files did: the files kept, and why others weren't.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AskFilesAdded {
  pub files: Vec<AskFile>,
  pub problems: Vec<String>,
}

/// Let the user pick files to attach to a question.
#[tauri::command]
pub async fn ask_files_pick(app: AppHandle) -> Result<Vec<String>, String> {
  require_enabled()?;
  let (tx, rx) = tokio::sync::oneshot::channel();
  app.dialog().file().set_title(t!("assist.ask.files.pickTitle")).pick_files(move |picked| {
    let _ = tx.send(picked);
  });
  Ok(rx
    .await
    .ok()
    .flatten()
    .unwrap_or_default()
    .into_iter()
    .filter_map(|p| p.into_path().ok())
    .map(|p| p.to_string_lossy().to_string())
    .take(uploads::MAX_FILES)
    .collect())
}

/// Attach the files at `paths` (picked, or dropped on Ask): copies Ask keeps.
#[tauri::command]
pub async fn ask_files_add(paths: Vec<String>) -> Result<AskFilesAdded, String> {
  require_enabled()?;
  tokio::task::spawn_blocking(move || {
    let mut added = AskFilesAdded::default();
    for path in paths.iter().take(uploads::MAX_FILES) {
      match uploads::add(Path::new(path)) {
        Ok(file) => added.files.push(file),
        Err(problem) => added.problems.push(problem),
      }
    }
    added
  })
  .await
  .map_err(|e| e.to_string())
}

/// Attach a file the user pasted: `data` is its bytes in base64, or a data URL.
#[tauri::command]
pub async fn ask_files_add_bytes(name: String, data: String) -> Result<AskFile, String> {
  require_enabled()?;
  let encoded = match data.split_once(',') {
    Some((head, rest)) if head.starts_with("data:") => rest,
    _ => data.as_str(),
  };
  if encoded.len() as u64 > uploads::MAX_PASTED / 3 * 4 + 8 {
    return Err(t!("assist.ask.files.tooBig", name = name, size = uploads::MAX_PASTED / (1024 * 1024)));
  }
  let bytes = base64::engine::general_purpose::STANDARD.decode(encoded.trim()).map_err(|e| e.to_string())?;
  tokio::task::spawn_blocking(move || uploads::add_bytes(&name, &bytes)).await.map_err(|e| e.to_string())?
}

/// Keep what the renderer read of attached file `id`: a PDF's text, and the
/// pictures of it the model sees.
#[tauri::command]
pub async fn ask_files_prepare(id: String, prepared: Prepared) -> Result<AskFile, String> {
  require_enabled()?;
  tokio::task::spawn_blocking(move || uploads::prepare(&id, prepared)).await.map_err(|e| e.to_string())?
}

/// Delete attached files the user took off a question before asking it.
#[tauri::command(async)]
pub fn ask_files_remove(ids: Vec<String>) {
  uploads::remove(&ids);
}

/// The experiment was turned off: stop the answer, decline what waits for
/// approval, stop writing summaries, and stop the local backends Ask started.
/// The index and conversation stay.
pub fn turned_off() {
  ask_cancel();
  approvals::decline_all();
  summary::clear();
  backends::stop_all();
}

fn begin() -> CancelToken {
  let mut slot = current();
  if let Some(previous) = slot.take() {
    previous.cancel();
  }
  let token = CancelToken::new();
  *slot = Some(token.clone());
  token
}

fn end(token: &CancelToken) {
  let mut slot = current();
  if slot.as_ref().is_some_and(|t| t.same(token)) {
    *slot = None;
  }
}

/// Lets the session use Ask's own tools, and nothing else.
struct AskPolicy;

fn custom_tool(data: &PermissionRequestData) -> bool {
  let body = data.extra.get("permissionRequest").filter(|v| v.is_object()).unwrap_or(&data.extra);
  match body.get("kind").and_then(Value::as_str) {
    Some(kind) => kind == "custom-tool",
    None => matches!(data.kind, Some(PermissionRequestKind::CustomTool)),
  }
}

#[async_trait]
impl PermissionHandler for AskPolicy {
  async fn handle(&self, _: SessionId, _: RequestId, data: PermissionRequestData) -> PermissionResult {
    if custom_tool(&data) {
      PermissionResult::approve_once()
    } else {
      // Fails only this call; the answer carries on.
      PermissionResult::user_not_available()
    }
  }
}

/// The answer's text, across streaming deltas and finished messages, with a
/// blank line between the messages it's made of.
#[derive(Default)]
struct Text {
  text: String,
  streamed: HashMap<String, usize>,
  last_message: Option<String>,
  errored: Option<String>,
}

impl Text {
  /// Take one event; returns the text it adds, if any.
  fn feed(&mut self, event_type: &str, data: &Value) -> Option<String> {
    let id = data.get("messageId").and_then(Value::as_str).unwrap_or("").to_string();
    let added = match event_type {
      "assistant.message_delta" => data.get("deltaContent").and_then(Value::as_str).unwrap_or("").to_string(),
      "assistant.message" => {
        let content = data.get("content").and_then(Value::as_str).unwrap_or("");
        let have = self.streamed.get(&id).copied().unwrap_or(0);
        content.chars().skip(have).collect()
      }
      "session.error" => {
        let message = data.get("message").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty());
        self.errored = Some(message.map_or_else(|| t!("assist.common.copilotError"), str::to_string));
        return None;
      }
      _ => return None,
    };
    if added.is_empty() {
      return None;
    }
    *self.streamed.entry(id.clone()).or_insert(0) += added.chars().count();
    let mut out = String::new();
    if self.last_message.as_ref() != Some(&id) && !self.text.trim().is_empty() {
      out.push_str("\n\n");
    }
    self.last_message = Some(id);
    out.push_str(&added);
    self.text.push_str(&out);
    Some(out)
  }
}

fn friendly_send_error(raw: &str) -> String {
  let lower = raw.to_ascii_lowercase();
  if lower.contains("sign in") || lower.contains("authenticat") || lower.contains("unauthor") {
    t!("assist.ask.signInRequired")
  } else if lower.contains("quota") || lower.contains("rate limit") {
    t!("assist.ask.quotaUsed")
  } else {
    t!("assist.ask.cantReachCopilot", error = raw)
  }
}

/// The files of a conversation, for one question.
#[derive(Default)]
struct Gathered {
  /// What the agent is told of each.
  attached: Vec<Attached>,
  /// The pictures the model sees with the question.
  pictures: Vec<PathBuf>,
  /// Every file, for the tools.
  files: Vec<AskFile>,
}

/// The files attached to this question (`current`) and the earlier ones
/// (`history`'s), each once: the start of this question's files' text, and
/// the pictures of them the model sees (when it `sees`), this question's
/// first. A file deleted since is left out.
fn gather(history: &[AskTurn], current: &[String], sees: bool) -> Gathered {
  let mut out = Gathered::default();
  let mut ids = HashSet::new();
  let mut budget = prompt::FILES_TEXT_CHARS;
  let earlier = history.iter().rev().flat_map(|turn| turn.files.iter().map(|id| (id, false)));
  for (id, is_current) in current.iter().take(uploads::MAX_FILES).map(|id| (id, true)).chain(earlier) {
    if !ids.insert(id.clone()) {
      continue;
    }
    let Ok(file) = uploads::get(id) else { continue };
    let head = if is_current && budget > 0 {
      let head = uploads::head(id, budget.min(prompt::FILE_TEXT_CHARS));
      if let Some((text, _)) = &head {
        budget = budget.saturating_sub(text.chars().count());
      }
      head
    } else {
      None
    };
    let mut seen = false;
    if sees && out.pictures.len() < MAX_PICTURES_SENT {
      let pictures = uploads::pictures(id);
      seen = !pictures.is_empty();
      let room = MAX_PICTURES_SENT - out.pictures.len();
      out.pictures.extend(pictures.into_iter().take(room));
    }
    let unreadable = if is_current { uploads::unreadable(id) } else { None };
    out.attached.push(Attached { file: file.clone(), current: is_current, head, unreadable, seen });
    out.files.push(file);
  }
  out
}

/// A question, with the conversation so far and the files of both.
struct Question<'a> {
  history: &'a [AskTurn],
  text: &'a str,
  files: Gathered,
  /// The model sees pictures.
  sees: bool,
}

async fn run(
  app: &AppHandle,
  state: &AppState,
  known: Vec<Known>,
  question: Question<'_>,
  choice: ModelChoice,
  token: &CancelToken,
  emit: tools::Emit,
) -> Result<AskAnswer, String> {
  let started = Instant::now();
  let today = chrono::Local::now().format("%A, %Y-%m-%d").to_string();
  let Question { history, text: asked, files, sees } = question;
  let message = prompt::compose(&known, history, asked, &today, &files.attached, sees);
  let turn = Arc::new(Turn::new(app.clone(), emit.clone(), token.clone(), known, files.files));
  let cwd = index::dir();
  std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
  let cwd = cwd.to_string_lossy().to_string();
  let opts = SessionOptions {
    permission: Some(Arc::new(AskPolicy)),
    available_tools: Some(vec!["custom:*".to_string()]),
    tools: tools::tools(turn.clone()),
    untrusted: true,
    ..Default::default()
  };
  let run = RunCtx { copilot: &state.copilot, byok: &state.byok, root: &cwd, choice, token };
  let mut text = Text::default();
  let end = advisor::one_shot_with(&run, opts, message, files.pictures, TURN_TIMEOUT_MS, |event_type, data| {
    if let Some(added) = text.feed(event_type, data) {
      emit(AskEvent::Delta { text: added });
    }
    matches!(event_type, "session.idle" | "session.error")
  })
  .await
  .map_err(|e| friendly_send_error(&e))?;
  if let Some(error) = text.errored {
    return Err(error);
  }
  let answer = text.text.trim().to_string();
  match end {
    DrainEnd::Cancelled => Err(STOPPED.to_string()),
    DrainEnd::TimedOut if answer.is_empty() => Err(t!("assist.ask.tookTooLong")),
    DrainEnd::Closed if answer.is_empty() => Err(t!("assist.ask.connectionClosed")),
    _ if answer.is_empty() => Err(t!("assist.ask.noAnswer")),
    _ => Ok(AskAnswer {
      text: answer,
      sources: turn.sources(),
      attachments: turn.attachments(),
      elapsed_ms: started.elapsed().as_millis() as u64,
    }),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn the_answer_joins_its_messages_without_repeating_what_streamed() {
    let mut text = Text::default();
    let delta = |id: &str, t: &str| json!({ "messageId": id, "deltaContent": t });
    assert_eq!(text.feed("assistant.message_delta", &delta("m1", "Let me ")).as_deref(), Some("Let me "));
    assert_eq!(text.feed("assistant.message_delta", &delta("m1", "check.")).as_deref(), Some("check."));
    assert_eq!(text.feed("assistant.message", &json!({ "messageId": "m1", "content": "Let me check." })), None);
    assert_eq!(text.feed("assistant.message", &json!({ "messageId": "m2", "content": "West sold most." })).as_deref(), Some("\n\nWest sold most."));
    assert_eq!(text.text, "Let me check.\n\nWest sold most.");
    assert_eq!(text.feed("tool.execution_start", &json!({})), None);
    text.feed("session.error", &json!({ "message": "model unavailable" }));
    assert_eq!(text.errored.as_deref(), Some("model unavailable"));
  }

  #[test]
  fn only_asks_own_tools_are_allowed() {
    let request = |kind: &str| -> PermissionRequestData {
      PermissionRequestData { extra: json!({ "permissionRequest": { "kind": kind } }), ..Default::default() }
    };
    assert!(custom_tool(&request("custom-tool")));
    for kind in ["read", "write", "shell", "url", "mcp"] {
      assert!(!custom_tool(&request(kind)), "{kind}");
    }
  }

  #[test]
  fn a_new_question_stops_the_one_before() {
    let first = begin();
    let second = begin();
    assert!(first.is_cancelled());
    assert!(!second.is_cancelled());
    end(&first);
    assert!(current().as_ref().is_some_and(|t| t.same(&second)), "an old question can't clear the new one's slot");
    assert!(ask_cancel());
    assert!(second.is_cancelled());
    assert!(!ask_cancel());
  }
}
