//! Chat engine: drives the GitHub Copilot CLI as the app's AI agent and maps its
//! event stream into clean ChatEvents for the renderer.
//!
//! Built on the GitHub Copilot Rust SDK: each project keeps one persistent
//! [`Session`](github_copilot_sdk::session::Session) — created or resumed from
//! its stored `copilot_session_id` by
//! [`CopilotManager`](crate::services::copilot::CopilotManager) — and a turn sends
//! the prompt, then drains the session's typed event subscription to idle. Reusing
//! the same session id across turns preserves conversation context (and survives
//! app restarts), exactly like the old `--session-id <uuid>` reuse did.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use github_copilot_sdk::handler::{ExitPlanModeHandler, ExitPlanModeResult, UserInputHandler, UserInputResponse};
use github_copilot_sdk::rpc::{ModeSetRequest, PlanSqlTodoDependency, PlanSqlTodosRow, PlanUpdateRequest};
use github_copilot_sdk::session::Session;
use github_copilot_sdk::session_events::SessionMode;
use github_copilot_sdk::subscription::RecvErrorKind;
use github_copilot_sdk::{Attachment, DeliveryMode, MessageOptions};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use crate::commands::chat_tools;
use crate::commands::screenshot;
use crate::services::agent_skills::{self, Guidance};
use crate::services::copilot::{is_recoverable_session_error, PlanModeHandler};
use crate::services::diagnostics;
use crate::services::emit::emit_chat_event;
use crate::services::journal;
use crate::services::history;
use crate::services::byok;
use crate::services::copilot::ModelChoice;
use crate::services::exec::CancelToken;
use crate::services::iq::{self, IqConfig};
use crate::services::mcp::{self, McpServers};
use crate::services::store;
use crate::services::training;
use crate::services::usage;
use crate::state::{AppState, TurnRoute};
use crate::types::{
  AppSettings, ChatDefaults, ChatEvent, ChatFusion, ChatFusionModel, ChatMessage, ChatOptions, ChatPathInfo,
  ChatPlanDependency, ChatPlanTodo, ChatToolCall, ChatToolState, ChatTurnResult, ChatUsage, CopilotModel,
  CopilotQuota, McpServerEntry, SteerResult, StudioProject,
};

/// Up to this many copilot invocations per turn on a transient pre-work failure.
const MAX_ATTEMPTS: u32 = 3;
/// How many hours a turn can run unless Settings → Chat defaults says
/// otherwise. Long agent turns (large refactors, multi-step deploys) can
/// legitimately run for hours.
pub(crate) const DEFAULT_TURN_HOURS: u32 = 5;
/// The longest time limit Chat defaults takes.
pub(crate) const MAX_TURN_HOURS: u32 = 24;

/// How many hours a turn can run: Chat defaults' time limit, from 1 to
/// [`MAX_TURN_HOURS`], else [`DEFAULT_TURN_HOURS`].
pub(crate) fn turn_hours(settings: &AppSettings) -> u32 {
  settings
    .chat_defaults
    .as_ref()
    .and_then(|d| d.turn_timeout_hours)
    .map_or(DEFAULT_TURN_HOURS, |hours| hours.clamp(1, MAX_TURN_HOURS))
}

/// Notes prepended to each chat message of a personal app, on how its changes
/// go live, which the session's guidance leaves to the message: whether chat
/// turns publish (the published apps panel's "Publish after each chat turn")
/// can change between turns. Team apps get the team's note instead.
///
/// Fabricator runs the app on this computer (the Local guidance), and turns don't publish.
const LOCAL_NOTE: &str = "[Fabricator: this app runs on this computer. Publish after each chat turn is off, so your changes stay here until the user publishes them.]";
/// Fabricator runs the app on this computer, and publishes it after each turn.
const LOCAL_AUTO_PUBLISH_NOTE: &str = "[Fabricator: this app runs on this computer. Publish after each chat turn is on, so Fabricator also publishes the app to Microsoft Fabric when this turn ends.]";
/// Fabricator runs the app on this computer, and it was never published. Turns
/// don't publish it whatever Publish after each chat turn says: the first
/// publish is the user's, who chooses where the app goes.
const LOCAL_UNPUBLISHED_NOTE: &str = "[Fabricator: this app runs on this computer and hasn't been published yet, so your changes stay here until the user publishes it.]";
/// A published app the local backend can't run all of (the Fabric-backed
/// guidance), whose turns don't publish.
const FALLBACK_NOTE: &str = "[Fabricator: this app's backend runs on Microsoft Fabric, because the local backend can't run all of it. The preview shows your frontend changes against the published backend. Publish after each chat turn is off, so changes to data, permissions or functions reach that backend only once the user publishes. End by saying what to try in the preview and whether it needs a publish first.]";
/// A published app the local backend can't run all of, published after each turn.
const FALLBACK_AUTO_PUBLISH_NOTE: &str = "[Fabricator: this app's backend runs on Microsoft Fabric, because the local backend can't run all of it. Publish after each chat turn is on, so Fabricator publishes the app when this turn ends, and the preview then shows the result.]";
/// While the user has custom instructions: a reminder on each message, since
/// instructions alone are easy to miss among Fabricator's and the project's own.
const CUSTOM_INSTRUCTIONS_NOTE: &str = "[Fabricator: the user's custom instructions are part of this message too. Follow them in what you build and change, and call fabricator_followed_instruction for each one that shapes your work.]";
/// While the app's chat has supporting items on (see `supporting_items::on_for`).
const SUPPORTING_ITEMS_NOTE: &str = "[Fabricator: Supporting items are on in this chat. When the app needs a semantic model that isn't part of the Rayfin app, or a lakehouse to stage data files in, define it in supporting-items/ and apply it with fabricator_apply_supporting_items, as the supporting items instructions say. Fabricator asks the user before it changes anything in Fabric.]";

/// The text sent to Copilot for a chat message in `project`, with the note on
/// how its changes go live, on the Fabric IQ and Work IQ servers (`iq`) and the
/// user's own MCP servers (`mcp`) it can use, on the user's custom
/// instructions when they have some, and on supporting items when the app's
/// chat has them on.
#[allow(clippy::too_many_arguments)]
fn turn_text(
  project: &StudioProject,
  text: &str,
  guidance: Guidance,
  manual_publish: bool,
  iq: &iq::Prepared,
  mcp: &mcp::Prepared,
  custom_instructions: bool,
  supporting_items: bool,
) -> String {
  let custom = custom_instructions.then(|| CUSTOM_INSTRUCTIONS_NOTE.to_string());
  let supporting = supporting_items.then(|| SUPPORTING_ITEMS_NOTE.to_string());
  let notes: Vec<String> = [iq.note(), mcp.note(), custom, supporting].into_iter().flatten().collect();
  let text = if notes.is_empty() { text.to_string() } else { format!("{}\n\n{text}", notes.join("\n\n")) };
  if project.team.is_some() {
    let note = crate::services::team::chat_note(guidance == Guidance::FabricBacked);
    return format!("{note}\n\n{text}");
  }
  let note = match (guidance, manual_publish) {
    (Guidance::Local, true) => LOCAL_NOTE,
    (Guidance::Local, false) if !agent_skills::is_published(project) => LOCAL_UNPUBLISHED_NOTE,
    (Guidance::Local, false) => LOCAL_AUTO_PUBLISH_NOTE,
    (Guidance::FabricBacked, true) => FALLBACK_NOTE,
    (Guidance::FabricBacked, false) => FALLBACK_AUTO_PUBLISH_NOTE,
  };
  format!("{note}\n\n{text}")
}

/// Connects a turn's session to the Fabric IQ and Work IQ servers that are on,
/// asking the user to sign in when one needs it.
async fn prepare_iq(
  app: &AppHandle,
  project_id: &str,
  turn_id: &str,
  session: &Session,
  iq: IqConfig,
  cancel: &CancelToken,
) -> iq::Prepared {
  if !iq.any() {
    return iq::Prepared::default();
  }
  let notice = |text: String| emit_chat_event(app, project_id, turn_id, ChatEvent::Notice { text });
  let open = |url: &str| {
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("Fabricator couldn't open the browser ({e})"))
  };
  let ui = iq::Ui { notice: &notice, open: &open };
  iq::prepare(session, iq, &ui, &iq::Microsoft, &iq::MEMORY, cancel, iq::Waits::default()).await
}

/// Connects a turn's session to the user's MCP servers that are on, asking the
/// user to sign in to one in the browser when it needs that.
async fn prepare_mcp(
  app: &AppHandle,
  project_id: &str,
  turn_id: &str,
  session: &Session,
  servers: &McpServers,
  cancel: &CancelToken,
) -> mcp::Prepared {
  if servers.is_empty() {
    return mcp::Prepared::default();
  }
  let notice = |text: String| emit_chat_event(app, project_id, turn_id, ChatEvent::Notice { text });
  let open = |url: &str| {
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("Fabricator couldn't open the browser ({e})"))
  };
  let ui = iq::Ui { notice: &notice, open: &open };
  mcp::prepare(session, servers, &ui, &mcp::MEMORY, cancel, mcp::Waits::default()).await
}

/// Stderr signatures that indicate a transient, safe-to-retry failure. Status
/// codes count only as whole numbers: "15003 tokens" is no server error.
static TRANSIENT_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)rate.?limit|too many requests|temporar|timeout|etimedout|econnreset|enotfound|socket hang up|network error|\b50[023]\b|overloaded|service unavailable|try again",
  )
  .unwrap()
});

/// A `rayfin up` invocation inside a tool call marks the turn as a deploy.
static RAYFIN_UP_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\brayfin\s+up\b").unwrap());

/// Map the renderer's mode string to an SDK [`SessionMode`]. Unknown / missing
/// falls back to the interactive "Agent" default.
fn session_mode(mode: &Option<String>) -> SessionMode {
  match mode.as_deref() {
    Some("plan") => SessionMode::Plan,
    Some("autopilot") => SessionMode::Autopilot,
    _ => SessionMode::Interactive,
  }
}

/// Map the SDK's `session.mode_changed` wire mode (`newMode`) to the renderer's
/// mode string. Unknown/unrecognized values are dropped rather than guessed at.
fn map_sdk_mode(new_mode: &str) -> Option<String> {
  match new_mode {
    "interactive" => Some("agent".to_string()),
    "plan" => Some("plan".to_string()),
    "autopilot" => Some("autopilot".to_string()),
    _ => None,
  }
}

/// Normalize a best-effort SQL todo status into one of the four statuses the
/// renderer understands; unknown/missing values fall back to `"pending"`.
fn normalize_status(status: Option<&str>) -> String {
  match status.map(str::trim).map(str::to_lowercase).as_deref() {
    Some("in_progress") | Some("in-progress") | Some("inprogress") => "in_progress",
    Some("done") | Some("complete") | Some("completed") => "done",
    Some("blocked") => "blocked",
    _ => "pending",
  }
  .to_string()
}

/// Normalize best-effort SQL todo rows + dependency edges (from
/// `readSqlTodosWithDependencies`) into the renderer DTOs. Rows without a
/// nonblank id are dropped (nothing to key them on); a missing/blank title
/// falls back to a nonblank description, then the id itself.
fn normalize_todos(
  rows: Vec<PlanSqlTodosRow>,
  deps: Vec<PlanSqlTodoDependency>,
) -> (Vec<ChatPlanTodo>, Vec<ChatPlanDependency>) {
  let todos = rows
    .into_iter()
    .filter_map(|row| {
      let id = row.id.as_deref().map(str::trim).filter(|s| !s.is_empty())?.to_string();
      let description = row
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
      let title = row
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| description.clone())
        .unwrap_or_else(|| id.clone());
      let status = normalize_status(row.status.as_deref());
      Some(ChatPlanTodo { id, title, description, status })
    })
    .collect();
  let dependencies = deps
    .into_iter()
    .map(|d| ChatPlanDependency { todo_id: d.todo_id, depends_on: d.depends_on })
    .collect();
  (todos, dependencies)
}

/// How the drain loop should treat a raw SDK event with respect to Plan
/// structural state. `session.todos_changed`/`session.plan_changed` are
/// general SDK events (not exclusive to Plan mode); bridging them into
/// `plan-todos`/`plan-content` (RPC reads + chat events) only makes sense for
/// turns that started in Plan mode ([`TurnRoute::plan_context`]) — otherwise
/// they're treated as [`PlanStructuralEvent::Other`] and fall through to the
/// normal `map_event` path (which ignores them).
#[derive(Debug, PartialEq, Eq)]
enum PlanStructuralEvent {
  TodosChanged,
  PlanChanged,
  Other,
}

/// Classify a raw SDK event for the drain loop's Plan-structural handling.
/// `plan_context` gates `TodosChanged`/`PlanChanged` so non-Plan turns never
/// trigger a `plan().read()`/`readSqlTodosWithDependencies()` RPC call.
fn classify_plan_event(event_type: &str, plan_context: bool) -> PlanStructuralEvent {
  match event_type {
    "session.todos_changed" if plan_context => PlanStructuralEvent::TodosChanged,
    "session.plan_changed" if plan_context => PlanStructuralEvent::PlanChanged,
    _ => PlanStructuralEvent::Other,
  }
}

/// Read the session's current SQL todos + dependencies and emit the full
/// snapshot as a `plan-todos` chat event. Best-effort: a read failure is logged
/// and swallowed rather than ending the turn — the next `todos_changed` retries.
async fn emit_plan_todos(session: &Session, app: &AppHandle, project_id: &str, turn_id: &str) {
  match session.rpc().plan().read_sql_todos_with_dependencies().await {
    Ok(result) => {
      let (todos, dependencies) = normalize_todos(result.rows, result.dependencies);
      emit_chat_event(app, project_id, turn_id, ChatEvent::PlanTodos { todos, dependencies });
    }
    Err(e) => log::warn!("failed to read session plan todos: {e}"),
  }
}

/// Read (or, for a delete, skip reading) the session plan file and emit its
/// content as a `plan-content` chat event. Best-effort: a read failure is
/// logged and swallowed rather than ending the turn.
async fn emit_plan_content(session: &Session, app: &AppHandle, project_id: &str, turn_id: &str, operation: &str) {
  if operation == "delete" {
    emit_chat_event(
      app,
      project_id,
      turn_id,
      ChatEvent::PlanContent { content: String::new(), operation: operation.to_string() },
    );
    return;
  }
  match session.rpc().plan().read().await {
    Ok(result) => {
      let content = result.content.unwrap_or_default();
      emit_chat_event(app, project_id, turn_id, ChatEvent::PlanContent { content, operation: operation.to_string() });
    }
    Err(e) => log::warn!("failed to read session plan file: {e}"),
  }
}

/// One tool invocation observed during a turn, accumulated for diagnostics.
struct ToolCallAcc {
  id: String,
  name: String,
  ok: Option<bool>,
  output: Option<String>,
  /// The files the call writes, as it named them: the turn changed them once
  /// it succeeds.
  writes: Vec<String>,
}

/// Per-attempt accumulator for a single turn.
struct TurnCtx {
  /// The project files the turn changed, relative to `cwd`, each once.
  files_modified: Vec<String>,
  /// The project's folder, which the agent's file paths are under.
  cwd: String,
  ran_deploy: bool,
  /// Set once the session signalled turn end (`session.idle`).
  saw_result: bool,
  /// True once any assistant text or tool call occurred (blocks unsafe retries).
  saw_activity: bool,
  /// Set when the session reported an error (`session.error`); holds the message.
  errored: Option<String>,
  /// Characters of each assistant message already streamed as deltas (dedup).
  streamed: HashMap<String, usize>,
  /// Characters of each reasoning block already streamed (dedup), by reasoningId.
  reasoning_streamed: HashMap<String, usize>,
  /// Live output of running tools, by toolCallId.
  live_output: HashMap<String, chat_tools::LiveOutput>,
  /// The assistant message currently being appended. When the agent emits a new
  /// message mid-turn we insert a blank line, so consecutive messages don't run
  /// together (e.g. "…the implementation.Now let me…").
  cur_msg: Option<String>,
  /// The main agent replied since its last step the work log shows, so the
  /// chat already has the turn's answer (the prose after the last step).
  answered: bool,
  /// When true, capture content (assistant text + tool output) for full
  /// diagnostics. Off by default — only cheap metadata is accumulated.
  capture_full: bool,
  /// Tool calls seen this turn (name + success), for diagnostics.
  tool_calls: Vec<ToolCallAcc>,
  /// Reconstructed assistant response text (full-diagnostics mode only).
  response: Option<String>,
  /// The id of the event of the user's message that started the turn (the
  /// main agent's first `user.message`), so the turn can be found among its
  /// session's events (Collect training data).
  first_event_id: Option<String>,
  /// Count of dropped events reported by the subscription (stream lag).
  lagged_events: u64,
  /// True if the event stream closed before a terminal state.
  stream_closed: bool,
  /// The latest model response had no text and no tool call (a model that
  /// stopped without doing anything; see `byok::CONTINUE_PROMPT`).
  ended_empty: bool,
  /// For a turn on a provider's model (your own key): the provider and model
  /// names, to put its errors in plain language.
  provider: Option<(String, String)>,
  /// The id and name of each MCP server the user added that's on in the chat,
  /// so the work log names the server a tool came from.
  mcp_servers: Vec<(String, String)>,
  /// What Copilot Fusion chose for the turn so far, on a Fusion tier.
  fusion: Option<ChatFusion>,
  /// Where each subagent's steps go, by the subagent's id.
  agents: HashMap<String, AgentLink>,
  /// The group of each step a subagent took, by its call id: an agent that
  /// step starts joins the same group.
  agent_steps: HashMap<String, String>,
}

/// Where a subagent's steps go in the work log, and how its run is going.
struct AgentLink {
  /// The main agent's step that started this agent, or the agent above it.
  group: String,
  /// The agent's name, as the work log shows it.
  name: String,
  /// The main agent started it, so the group is its own.
  top: bool,
  /// It runs in the background.
  background: bool,
  /// How its run is going, as the work log last showed it.
  state: ChatToolState,
}

impl AgentLink {
  /// The work log's view of this agent's run.
  fn event(&self) -> ChatEvent {
    ChatEvent::Agent {
      id: self.group.clone(),
      name: self.name.clone(),
      state: self.state.clone(),
      background: self.background,
    }
  }
}

impl TurnCtx {
  fn new(capture_full: bool) -> Self {
    TurnCtx {
      files_modified: vec![],
      cwd: String::new(),
      ran_deploy: false,
      saw_result: false,
      saw_activity: false,
      errored: None,
      streamed: HashMap::new(),
      reasoning_streamed: HashMap::new(),
      live_output: HashMap::new(),
      cur_msg: None,
      answered: false,
      capture_full,
      tool_calls: vec![],
      response: None,
      first_event_id: None,
      lagged_events: 0,
      stream_closed: false,
      ended_empty: false,
      provider: None,
      mcp_servers: vec![],
      fusion: None,
      agents: HashMap::new(),
      agent_steps: HashMap::new(),
    }
  }

  /// The name of the user's MCP server a tool call came from, and the tool's
  /// own name, by what the runtime reports, or else by the tool's name
  /// (`chart-generate_bar_chart`).
  fn mcp_tool(&self, data: &Value, tool_name: &str) -> Option<(String, String)> {
    let field = |key: &str| data.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let after = |id: &str| tool_name.strip_prefix(id).and_then(|t| t.strip_prefix('-')).filter(|t| !t.is_empty());
    let (id, name) = match field("mcpServerName") {
      Some(server) => self.mcp_servers.iter().find(|(id, _)| id == server)?,
      None => self.mcp_servers.iter().filter(|(id, _)| after(id).is_some()).max_by_key(|(id, _)| id.len())?,
    };
    let tool = field("mcpToolName").or_else(|| after(id))?;
    Some((name.clone(), tool.to_string()))
  }

  /// Record the start of a tool call (metadata always; cheap), with the files
  /// it writes.
  fn tool_start(&mut self, id: &str, name: &str, writes: Vec<String>) {
    self.tool_calls.push(ToolCallAcc {
      id: id.to_string(),
      name: name.to_string(),
      ok: None,
      output: None,
      writes,
    });
  }

  /// Name of a tool call seen earlier in this turn, by its call id.
  fn tool_name(&self, id: &str) -> Option<&str> {
    self.tool_calls.iter().rev().find(|t| t.id == id).map(|t| t.name.as_str())
  }

  /// Record a tool call's outcome, and the files it changed when it
  /// succeeded; capture its output only in full mode.
  fn tool_end(&mut self, id: &str, ok: bool, output: Option<&str>) {
    let full = self.capture_full;
    let mut changed = Vec::new();
    if let Some(tc) = self.tool_calls.iter_mut().rev().find(|t| t.id == id) {
      tc.ok = Some(ok);
      if full {
        tc.output = output.map(|s| s.to_string());
      }
      if ok {
        changed = std::mem::take(&mut tc.writes);
      }
    }
    for path in changed {
      self.file_changed(&path);
    }
  }

  /// Record a file the turn changed, by its path in the project. One outside
  /// the project, such as Copilot's own plan file, isn't the app's.
  fn file_changed(&mut self, path: &str) {
    let Some(path) = chat_tools::project_relative(path, &self.cwd).filter(|p| !p.is_empty()) else {
      return;
    };
    if !self.files_modified.contains(&path) {
      self.files_modified.push(path);
    }
  }

  /// Append assistant text to the reconstructed response, full mode only, with a
  /// soft cap so a very long turn can't grow the buffer without bound.
  fn push_response(&mut self, text: &str) {
    if !self.capture_full || text.is_empty() {
      return;
    }
    const CAP: usize = 200_000;
    let buf = self.response.get_or_insert_with(String::new);
    if buf.len() < CAP {
      buf.push_str(text);
    }
  }
}

/// Outcome of feeding one server event to [`map_event`].
enum Flow {
  /// Keep draining the subscription.
  Continue,
  /// Turn reached a terminal state (`session.idle` / `session.error`).
  Stop,
}

/// If the agent has started a *different* assistant message than the one we were
/// appending, emit a blank-line delta first so the two messages read as separate
/// paragraphs instead of being concatenated ("…implementation.Now let me…").
fn ensure_separator(id: &str, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) {
  if ctx.cur_msg.as_deref() == Some(id) {
    return;
  }
  if ctx.cur_msg.is_some() {
    sink(ChatEvent::Delta { text: "\n\n".to_string() });
  }
  ctx.cur_msg = Some(id.to_string());
}

/// Steps the work log doesn't show (the renderer's `HIDDEN_TOOLS`): they don't
/// split the reply, so prose before one of them still reads as the answer.
const HIDDEN_STEPS: [&str; 10] = [
  "ask_user",
  "exit_plan_mode",
  "report_intent",
  "task_complete",
  crate::services::agent_tools::CONNECT_FABRIC_IQ_TOOL,
  crate::services::agent_tools::FOLLOWED_INSTRUCTION_TOOL,
  crate::services::supporting_items::tools::APPLY_TOOL,
  crate::services::supporting_items::tools::REFRESH_TOOL,
  crate::services::supporting_items::tools::RUN_TOOL,
  crate::services::supporting_items::tools::TURN_ON_TOOL,
];

/// A step starting: shown as it runs, and, for a step a subagent took, under
/// `group`, the main agent's step that started that agent.
fn tool_started(data: &Value, group: Option<String>, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) {
  let tool_name = data.get("toolName").and_then(|v| v.as_str()).unwrap_or("tool").to_string();
  let args = data.get("arguments");
  // A tool of a server the user added goes by its own name, with the server's.
  let (title, server) = match ctx.mcp_tool(data, &tool_name) {
    Some((server, tool)) => (tool, Some(server)),
    None => (chat_tools::tool_title(&tool_name, args), None),
  };
  let command = args.and_then(|a| a.get("command")).and_then(|v| v.as_str()).unwrap_or("");
  if RAYFIN_UP_RE.is_match(command) {
    ctx.ran_deploy = true;
  }
  ctx.saw_activity = true;
  // A step of the main agent that the work log shows ends the prose before it.
  if group.is_none() && !HIDDEN_STEPS.iter().any(|hidden| hidden.eq_ignore_ascii_case(&tool_name)) {
    ctx.answered = false;
  }
  let id = data
    .get("toolCallId")
    .and_then(|v| v.as_str())
    .map(|s| s.to_string())
    .unwrap_or_else(|| Uuid::new_v4().to_string());
  let paths = chat_tools::tool_paths(&tool_name, args);
  let writes = if chat_tools::is_mutating_tool(&tool_name) { paths.clone().unwrap_or_default() } else { Vec::new() };
  ctx.tool_start(&id, &tool_name, writes);
  if let Some(group) = &group {
    ctx.agent_steps.insert(id.clone(), group.clone());
  }
  sink(ChatEvent::ToolStart {
    tool: ChatToolCall {
      id,
      command: chat_tools::shell_command(&tool_name, args),
      paths,
      name: tool_name,
      title,
      server,
      state: ChatToolState::Running,
      parent: group,
      ..Default::default()
    },
  });
}

/// The name the work log gives an agent, from its internal name until the
/// runtime reports its own (`subagent.selected`).
fn agent_label(name: &str) -> String {
  let words = name.replace(['-', '_'], " ");
  let mut chars = words.trim().chars();
  match chars.next() {
    Some(first) => first.to_uppercase().chain(chars).collect(),
    None => "Agent".to_string(),
  }
}

/// Set how an agent's run is going, and show it when the agent has a group of
/// its own and that changed.
fn set_agent_state(agent: &str, state: ChatToolState, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) {
  let Some(link) = ctx.agents.get_mut(agent) else { return };
  if link.state == state {
    return;
  }
  link.state = state;
  if link.top {
    sink(link.event());
  }
}

/// A subagent starting, getting its name, or finishing. An agent the main
/// agent started gets a group in the work log, under the step that started it;
/// one a subagent started joins its starter's group.
fn agent_lifecycle(agent: Option<&str>, event_type: &str, data: &Value, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) {
  let field = |key: &str| data.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
  match event_type {
    "subagent.started" => {
      let (Some(agent), Some(step)) = (agent, field("toolCallId")) else { return };
      let starter = ctx.agent_steps.get(step).cloned();
      let link = AgentLink {
        top: starter.is_none(),
        group: starter.unwrap_or_else(|| step.to_string()),
        name: agent_label(field("agentName").unwrap_or_default()),
        background: field("executionMode") == Some("background"),
        state: ChatToolState::Running,
      };
      if link.top {
        sink(link.event());
      }
      ctx.agents.insert(agent.to_string(), link);
    }
    "subagent.selected" => {
      let (Some(link), Some(name)) = (agent.and_then(|a| ctx.agents.get_mut(a)), field("agentDisplayName")) else { return };
      if link.name != name {
        link.name = name.to_string();
        if link.top {
          sink(link.event());
        }
      }
    }
    "subagent.completed" | "subagent.failed" => {
      let step = field("toolCallId");
      let key = agent.filter(|a| ctx.agents.contains_key(*a)).map(str::to_string).or_else(|| {
        ctx.agents.iter().find(|(_, l)| l.top && Some(l.group.as_str()) == step).map(|(key, _)| key.clone())
      });
      let Some(key) = key else { return };
      // A cancelled agent reports completion too, but didn't finish its work.
      let cancelled = data.get("cancelled").and_then(Value::as_bool) == Some(true);
      let state =
        if event_type == "subagent.completed" && !cancelled { ChatToolState::Success } else { ChatToolState::Error };
      set_agent_state(&key, state, sink, ctx);
    }
    _ => {}
  }
}

/// Map one server event by whoever sent it: `agent` is a subagent's id, absent
/// for the main agent and for events of the whole session. A subagent's steps
/// go under the step that started it, and its own messages and reasoning stay
/// out of the reply: the main agent reads its result and reports what matters.
fn route_event(agent: Option<&str>, event_type: &str, data: &Value, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) -> Flow {
  // An empty id is the main agent's, as the SDK reads it.
  let agent = agent.filter(|a| !a.is_empty());
  if event_type.starts_with("subagent.") {
    agent_lifecycle(agent, event_type, data, sink, ctx);
    return Flow::Continue;
  }
  let Some(agent) = agent else {
    return map_event(event_type, data, sink, ctx);
  };
  match event_type {
    "tool.execution_start" => {
      let group = ctx.agents.get(agent).map(|link| link.group.clone());
      tool_started(data, group, sink, ctx);
    }
    "tool.execution_partial_result" | "tool.execution_complete" | "session.info" => {
      map_event(event_type, data, sink, ctx);
    }
    // A background agent takes more work after its first run (`write_agent`),
    // and the runtime reports no start or end for those runs: a message to it
    // starts one, and a response that asks for no tool ends it.
    "user.message" => set_agent_state(agent, ChatToolState::Running, sink, ctx),
    "assistant.message" if data.get("toolRequests").and_then(Value::as_array).is_some_and(|r| r.is_empty()) => {
      set_agent_state(agent, ChatToolState::Success, sink, ctx);
    }
    _ => {}
  }
  Flow::Continue
}

/// Map a single Copilot **server** event (`event_type` plus its `data` object) to
/// ChatEvents pushed into `sink`, updating the turn accumulator. Unlike the old
/// one-shot `-p` JSONL, server events carry `data` as the inner object directly
/// (no `{type,data}` wrapper) and end the turn with `session.idle`.
fn map_event(event_type: &str, data: &Value, sink: &mut dyn FnMut(ChatEvent), ctx: &mut TurnCtx) -> Flow {
  match event_type {
    "assistant.message_delta" => {
      let id = data.get("messageId").and_then(|v| v.as_str()).unwrap_or("").to_string();
      let text = data.get("deltaContent").and_then(|v| v.as_str()).unwrap_or("");
      if text.is_empty() {
        return Flow::Continue;
      }
      ctx.saw_activity = true;
      ensure_separator(&id, sink, ctx);
      *ctx.streamed.entry(id).or_insert(0) += text.chars().count();
      ctx.answered |= !text.trim().is_empty();
      sink(ChatEvent::Delta { text: text.to_string() });
      ctx.push_response(text);
    }
    "assistant.message" => {
      let id = data.get("messageId").and_then(|v| v.as_str()).unwrap_or("").to_string();
      let content = data.get("content").and_then(|v| v.as_str()).unwrap_or("");
      ctx.ended_empty = byok::is_empty_response(data);
      let total = content.chars().count();
      let have = *ctx.streamed.get(&id).unwrap_or(&0);
      if total > have {
        ctx.saw_activity = true;
        ensure_separator(&id, sink, ctx);
        let rest: String = content.chars().skip(have).collect();
        ctx.answered |= !rest.trim().is_empty();
        ctx.push_response(&rest);
        sink(ChatEvent::Delta { text: rest });
        ctx.streamed.insert(id, total);
      }
    }
    "assistant.reasoning_delta" | "assistant.reasoning" => {
      // Readable reasoning streams as deltas; the complete event only fills in
      // whatever the deltas missed. Reasoning deliberately does not count as
      // `saw_activity`: a transient failure after thinking alone stays retryable.
      let id = data.get("reasoningId").and_then(|v| v.as_str()).unwrap_or("").to_string();
      let text = if event_type == "assistant.reasoning_delta" {
        let delta = data.get("deltaContent").and_then(|v| v.as_str()).unwrap_or("");
        *ctx.reasoning_streamed.entry(id.clone()).or_insert(0) += delta.chars().count();
        delta.to_string()
      } else {
        let content = data.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let total = content.chars().count();
        let have = *ctx.reasoning_streamed.get(&id).unwrap_or(&0);
        if total > have {
          ctx.reasoning_streamed.insert(id.clone(), total);
          content.chars().skip(have).collect()
        } else {
          String::new()
        }
      };
      if !text.is_empty() {
        sink(ChatEvent::Reasoning { id, text });
      }
    }
    "tool.execution_start" => tool_started(data, None, sink, ctx),
    "tool.execution_partial_result" => {
      let id = data.get("toolCallId").and_then(|v| v.as_str()).unwrap_or("");
      let text = data.get("partialOutput").and_then(|v| v.as_str()).unwrap_or("");
      if !id.is_empty() && !text.is_empty() {
        let shown = ctx.live_output.entry(id.to_string()).or_default().push(&chat_tools::strip_ansi(text));
        sink(ChatEvent::ToolOutput { id: id.to_string(), text: shown });
      }
    }
    "tool.execution_complete" => {
      let id = data.get("toolCallId").and_then(|v| v.as_str()).unwrap_or("").to_string();
      ctx.live_output.remove(&id);
      let success = data.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
      let details = chat_tools::tool_end_details(ctx.tool_name(&id), data);
      ctx.tool_end(&id, success, details.output.as_deref());
      sink(ChatEvent::ToolEnd {
        id,
        state: if success { ChatToolState::Success } else { ChatToolState::Error },
        output: details.output,
        diff: details.diff,
        diff_truncated: details.diff_truncated,
        added: details.added,
        removed: details.removed,
        exit_code: details.exit_code,
      });
    }
    "session.info" => {
      // The runtime reports the files it creates (`file_created`). Edits
      // aren't reported: a successful edit is recorded as its step ends.
      if data.get("infoType").and_then(|v| v.as_str()).is_some_and(|t| t.starts_with("file_")) {
        if let Some(path) = data.get("message").and_then(|v| v.as_str()) {
          ctx.file_changed(path);
        }
      }
    }
    // In Autopilot the agent ends by calling `task_complete`, often with its
    // summary only there. When it said nothing after its last step, that
    // summary is the turn's answer. A completion the runtime turned down
    // (more work remains) isn't.
    "session.task_complete" => {
      let summary = data.get("summary").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
      let accepted = data.get("success").and_then(Value::as_bool) != Some(false)
        && data.get("outcome").and_then(Value::as_str) != Some("continue");
      if let Some(summary) = summary.filter(|_| accepted && !ctx.answered) {
        ctx.saw_activity = true;
        ensure_separator("task_complete", sink, ctx);
        ctx.answered = true;
        ctx.push_response(summary);
        sink(ChatEvent::Delta { text: summary.to_string() });
      }
    }
    "exit_plan_mode.completed" => {
      // The plan prompt was answered (here or by another client) — let the
      // renderer dismiss its approval card.
      if let Some(request_id) = data.get("requestId").and_then(|v| v.as_str()) {
        sink(ChatEvent::PlanResolved { request_id: request_id.to_string() });
      }
    }
    "session.mode_changed" => {
      // Purely a data-mapping event (no RPC needed), so it's handled inline
      // here rather than in the drain loop's async plan_changed/todos_changed path.
      if let Some(mode) = data.get("newMode").and_then(|v| v.as_str()).and_then(map_sdk_mode) {
        sink(ChatEvent::ModeChanged { mode });
      }
    }
    // Copilot Fusion planned a request, couldn't plan one and fell back to one
    // model, or started a model on a phase: what it chose goes under the turn.
    "session.fusion_resolved" | "session.fusion_route_failed" | "assistant.fusion_phase_started" => {
      let field = |key: &str| data.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
      let before = ctx.fusion.clone();
      let fusion = ctx.fusion.get_or_insert_with(ChatFusion::default);
      if let Some(level) = field("syntheticModel") {
        fusion.level = level.to_string();
      }
      let (pattern, model, phase) = match event_type {
        "session.fusion_resolved" => (field("pattern"), None, None),
        "session.fusion_route_failed" => (Some("fallback"), field("fallbackModel"), None),
        _ => (None, field("model"), field("phaseKind")),
      };
      if let Some(pattern) = pattern.filter(|p| !fusion.patterns.iter().any(|known| known == p)) {
        fusion.patterns.push(pattern.to_string());
      }
      if let Some(hint) = field("hint") {
        fusion.hint = Some(hint.to_string());
      }
      if let Some(model) = model {
        let known = match fusion.models.iter().position(|m| m.id == model) {
          Some(i) => i,
          None => {
            fusion.models.push(ChatFusionModel { id: model.to_string(), phases: vec![] });
            fusion.models.len() - 1
          }
        };
        let phases = &mut fusion.models[known].phases;
        if let Some(phase) = phase.filter(|p| !phases.iter().any(|known| known == p)) {
          phases.push(phase.to_string());
        }
      }
      if ctx.fusion != before {
        if let Some(fusion) = &ctx.fusion {
          sink(ChatEvent::Fusion { fusion: fusion.clone() });
        }
      }
    }
    "session.idle" => {
      ctx.saw_result = true;
      return Flow::Stop;
    }
    "session.error" => {
      let msg = data
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| t!("commands.chat.copilotError"));
      if ctx.saw_activity || !is_recoverable_session_error(&msg) {
        // A provider's error on the user's own key, in plain language.
        let shown = ctx
          .provider
          .as_ref()
          .and_then(|(provider, model)| byok::explain(provider, model, &msg))
          .unwrap_or_else(|| msg.clone());
        sink(ChatEvent::Error { text: shown });
      }
      ctx.errored = Some(msg);
      return Flow::Stop;
    }
    _ => {}
  }
  Flow::Continue
}

struct ProjectContext {
  cwd: String,
  session_id: String,
}

/// Resolve the working dir + Copilot session id for a project, creating and
/// persisting a session id on first use. Returns None when the project is gone.
fn resolve_context(project_id: &str) -> Option<ProjectContext> {
  let project = store::find_project(project_id)?;
  let session_id = match project.copilot_session_id {
    Some(s) => s,
    None => {
      let sid = Uuid::new_v4().to_string();
      let stored = sid.clone();
      store::mutate_project(project_id, move |p| p.copilot_session_id = Some(stored));
      sid
    }
  };
  Some(ProjectContext { cwd: project.path, session_id })
}

/// Build and persist a diagnostics record for one completed turn. Best-effort;
/// [`diagnostics::record_turn`] swallows all I/O failures so this can never break
/// a chat. Content fields (`prompt`/`response`/tool output) are included only
/// when `full` is set (the opt-in Settings → Diagnostics toggle).
#[allow(clippy::too_many_arguments)]
fn record_turn_diagnostics(
  app_version: &str,
  session_id: &str,
  project_id: &str,
  turn_id: &str,
  model: &Option<String>,
  mode: &Option<String>,
  effort: &Option<String>,
  prompt: &str,
  attachments: usize,
  full: bool,
  duration_ms: u64,
  attempts: u32,
  outcome: &str,
  error: Option<String>,
  ctx: &TurnCtx,
) {
  let rec = diagnostics::TurnDiagnostics {
    time: chrono::Utc::now().to_rfc3339(),
    app_version: app_version.to_string(),
    os: std::env::consts::OS.to_string(),
    project_id: project_id.to_string(),
    turn_id: turn_id.to_string(),
    session_id: session_id.to_string(),
    model: model.clone(),
    mode: mode.clone(),
    effort: effort.clone(),
    duration_ms,
    attempts,
    attachments,
    files_modified: ctx.files_modified.len(),
    ran_deploy: ctx.ran_deploy,
    outcome: outcome.to_string(),
    error: error.clone().map(|e| diagnostics::clip(&e)),
    lagged_events: ctx.lagged_events,
    stream_closed: ctx.stream_closed,
    tools: ctx
      .tool_calls
      .iter()
      .map(|t| diagnostics::ToolDiag {
        name: t.name.clone(),
        ok: t.ok.unwrap_or(false),
        output: t.output.clone(),
      })
      .collect(),
    prompt: if full { Some(diagnostics::clip(prompt)) } else { None },
    response: if full {
      ctx.response.as_deref().map(diagnostics::clip)
    } else {
      None
    },
  };
  diagnostics::record_turn(&rec);

  // Record the outcome either way. A turn that failed is what the user will
  // ask about; a turn that worked is what tells Help the failure before it was
  // already resolved. Cancelling is neither.
  if outcome != "cancelled" {
    use journal::{Area, Level};
    let failed = outcome != "ok";
    let message = if failed {
      error.unwrap_or_else(|| match outcome {
        "timed_out" => "The chat turn timed out.".to_string(),
        "incomplete" => "The chat turn ended before it finished.".to_string(),
        _ => "The chat turn failed.".to_string(),
      })
    } else {
      format!("A chat turn finished in {}s.", duration_ms / 1000)
    };
    let mut entry = journal::entry(
      if failed { Level::Error } else { Level::Info },
      Area::Chat,
      if failed { "chat.turn.failed" } else { "chat.turn.ok" },
      &message,
    )
    .operation(format!("chat_turn:{outcome}"))
    .project(Some(project_id.to_string()));
    if failed {
      entry = entry.surface(journal::Surface::Inline);
    }
    entry.write();
  }
}

#[tauri::command]
pub async fn chat_send(
  app: AppHandle,
  state: State<'_, AppState>,
  project_id: String,
  turn_id: String,
  text: String,
  attachments: Option<Vec<String>>,
  mode: Option<String>,
) -> Result<ChatTurnResult, String> {
  let _ = state;
  // The task owns the lease until the real turn ends, even if the invoking
  // renderer navigates away and stops awaiting its IPC promise.
  tokio::spawn(async move {
    let state = app.state::<AppState>();
    run_turn(app.clone(), state.inner(), project_id, turn_id, text, attachments, mode).await
  }).await.map_err(|e| t!("commands.chat.taskFailed", error = e))?
}

/// The turn engine behind `chat_send`. Drives one Copilot invocation and streams
/// its events to `(project_id, turn_id)`. Always resolves to `Ok` — failures
/// surface inside the [`ChatTurnResult`].
pub(crate) async fn run_turn(
  app: AppHandle,
  state: &AppState,
  project_id: String,
  turn_id: String,
  text: String,
  attachments: Option<Vec<String>>,
  mode: Option<String>,
) -> Result<ChatTurnResult, String> {
  let attachments = attachments.unwrap_or_default();
  // Source-writing chat and deployment share one per-project lease, so a deploy
  // never publishes a half-written turn (and a turn never edits mid-deploy).
  let _mutation = match state.mutations.chat(&project_id) {
    Ok(guard) => guard,
    Err(error) => {
      screenshot::cleanup(&attachments);
      emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: error.clone() });
      return Ok(ChatTurnResult { ok: false, error: Some(error), files_modified: vec![], ran_deploy: false, ..Default::default() });
    }
  };

  let Some(project) = store::find_project(&project_id) else {
    emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: t!("commands.shared.projectNotFound") });
    screenshot::cleanup(&attachments);
    return Ok(ChatTurnResult {
      ok: false,
      error: Some(t!("commands.shared.projectNotFound")),
      files_modified: vec![],
      ran_deploy: false,
      ..Default::default()
    });
  };

  let Some(ctx_info) = resolve_context(&project_id) else {
    emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: t!("commands.shared.projectNotFound") });
    screenshot::cleanup(&attachments);
    return Ok(ChatTurnResult {
      ok: false,
      error: Some(t!("commands.shared.projectNotFound")),
      files_modified: vec![],
      ran_deploy: false,
      ..Default::default()
    });
  };

  // Guard against two concurrent turns on the same project.
  let Some(token) = state.try_begin_chat(&project_id) else {
    emit_chat_event(
      &app,
      &project_id,
      &turn_id,
      ChatEvent::Error { text: t!("commands.chat.busy") },
    );
    return Ok(ChatTurnResult {
      ok: false,
      error: Some(t!("commands.chat.turnRunning")),
      files_modified: vec![],
      ran_deploy: false,
      ..Default::default()
    });
  };
  state.cancel_suggest(&project_id);

  // Diagnostics context, captured once per turn (cheap): a monotonic start for
  // duration, whether the user opted into full (content) capture, and the app
  // version for the record. Read here so a session-open failure is also recorded.
  let started = std::time::Instant::now();
  let full = diagnostics::full_enabled();
  let app_version = app.package_info().version.to_string();

  // Surface plan-approval prompts (`exit_plan_mode`) and structured questions
  // (`ask_user`) to this turn's UI. Both are backed by the same handler/gate and
  // installed on every chat turn (cheap, harmless when neither fires) because the
  // SDK session is cached/reused and may switch to Plan (or call `ask_user`) on a
  // later turn.
  let bridge = Arc::new(PlanModeHandler::new(app.clone(), state.plan.clone()));
  let plan_handler: Arc<dyn ExitPlanModeHandler> = bridge.clone();
  let user_input_handler: Arc<dyn UserInputHandler> = bridge;

  // The guidance and Fabricator's in-process tools fit where the app's backend
  // runs (see `agent_skills::guidance_for`): on this computer, with the local
  // backend tools beside the Fabric IQ one, or on Microsoft Fabric. The
  // session is resumed with another set when that changes.
  let guidance = agent_skills::guidance_for(&project, &crate::services::local_backend::snapshot(&app, &project_id));
  // The user's own instructions for every app, beside Fabricator's guidance,
  // with the tool that shows when one shaped the work.
  let settings = store::get_settings();
  // How long the turn can run (Settings → Chat defaults), read as it starts.
  let hours = turn_hours(&settings);
  let custom_instructions = settings.custom_instructions.as_deref().and_then(agent_skills::custom_instructions);
  // Supporting items: the tools that create and change the Fabric items the app
  // relies on, with their guidance, while its chat has them on; while they're
  // off, the one that asks the user to turn them on.
  let supporting = crate::services::supporting_items::in_chat(&project);
  let supporting_items = supporting.on();
  let fab_tools = crate::services::agent_tools::fabricator_tools(
    app.clone(),
    project_id.clone(),
    guidance,
    custom_instructions.is_some(),
    supporting,
  );

  // Your own API keys: every session gets the provider registry so
  // a thread can switch between Copilot's models and the user's own, and a turn
  // on a provider's model first checks it can run, so it never quietly runs on
  // another model. Without a Copilot sign-in, a chat on Auto or one of
  // Copilot's models runs on the user's own default model (the picker shows it).
  let byok_registry = state.byok.session_registry();
  // The plugins on in this chat: the Fabric IQ and Work IQ servers it can research
  // with, and the MCP servers the user added (an experiment).
  let iq = IqConfig::for_project(&project, &settings);
  let mcp_servers = McpServers::for_project(&project, &settings);
  let resolved = state
    .copilot
    .resolve_choice(ModelChoice::new(
      project.model.clone(),
      project.effort.clone(),
      project.auto_tier.clone(),
      project.context_tier.clone(),
    ))
    .await;
  let choice = resolved.clone().unwrap_or_default();
  let provider_model = choice.model.clone().filter(|m| byok::is_provider_selection(m));
  let provider = provider_model.as_deref().and_then(byok::describe);

  // Open (or resume) this project's persistent SDK session, reconciling the model choice.
  let open_turn_session = || state.copilot.turn_session(
      &project_id,
      &ctx_info.cwd,
      &ctx_info.session_id,
      choice.clone(),
      Some(plan_handler.clone()),
      Some(user_input_handler.clone()),
      fab_tools.clone(),
      Some(guidance),
      byok_registry.clone(),
      iq,
      mcp_servers.clone(),
      custom_instructions.clone(),
      supporting,
    );
  let first_open = match (&resolved, &provider_model) {
    (Err(e), _) => Err(e.clone()),
    (Ok(_), Some(model)) => match state.byok.ensure_ready(model) {
      Ok(()) => open_turn_session().await,
      Err(e) => Err(e),
    },
    (Ok(_), None) => open_turn_session().await,
  };
  let opened = match first_open {
    Ok(s) => s,
    Err(e) => {
      emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: e.clone() });
      screenshot::cleanup(&attachments);
      state.end_chat(&project_id);
      let empty = TurnCtx::new(full);
      record_turn_diagnostics(
        &app_version,
        &ctx_info.session_id,
        &project_id,
        &turn_id,
        &project.model,
        &mode,
        &project.effort,
        &text,
        attachments.len(),
        full,
        started.elapsed().as_millis() as u64,
        0,
        "error",
        Some(e.clone()),
        &empty,
      );
      return Ok(ChatTurnResult { ok: false, error: Some(e), files_modified: vec![], ran_deploy: false, ..Default::default() });
    }
  };
  if opened.recreated && project.copilot_session_id.is_some() {
    emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Notice {
      text: t!("commands.chat.sessionGone"),
    });
  }
  let mut session = opened.session;

  // Apply the requested mode (Agent / Plan / Autopilot) to the session before
  // sending. Mode is sticky on the session, so this also handles switching modes
  // between turns. A failure here is non-fatal — fall back to the prior mode.
  let session_mode = session_mode(&mode);
  if let Err(e) = session.rpc().mode().set(ModeSetRequest { mode: session_mode.clone(), ..Default::default() }).await {
    log::warn!("failed to set session mode {session_mode:?}: {e}");
  }
  // Fabric IQ, Work IQ and the user's MCP servers connect (and sign in) before
  // the message goes, so their tools are there for it.
  let (mut iq_ready, mut mcp_ready) = tokio::join!(
    prepare_iq(&app, &project_id, &turn_id, &session, iq, &token),
    prepare_mcp(&app, &project_id, &turn_id, &session, &mcp_servers, &token),
  );

  // Point the plan handler at this turn's UI for the duration of the turn.
  // `plan_context` records whether this turn was started in Plan mode:
  // `UserInputHandler` uses it to route an `ask_user` question into the Plan
  // artifact (`plan-question`) for Plan-mode turns, or a standalone question
  // card (`agent-question`) for Agent-mode turns. It stays fixed for the whole
  // route (i.e. through an approved Plan continuation into Autopilot/Interactive),
  // since the route isn't replaced again until the turn ends.
  let session_key = ctx_info.session_id.clone();
  let plan_context = mode.as_deref() == Some("plan");
  state.plan.set_route(
    &session_key,
    TurnRoute { project_id: project_id.clone(), turn_id: turn_id.clone(), plan_context },
  );

  // File attachments → typed SDK attachments (built once, cloned per attempt).
  let attach: Vec<Attachment> = attachments
    .iter()
    .map(|a| Attachment::File { path: PathBuf::from(a), display_name: None, line_range: None })
    .collect();

  enum DrainEnd {
    Finished,
    Cancelled,
    Closed,
  }

  let new_ctx = || {
    let mut ctx = TurnCtx::new(full);
    ctx.cwd = ctx_info.cwd.clone();
    ctx.provider = provider.clone();
    ctx.mcp_servers = mcp_servers.names();
    ctx
  };
  let mut ctx = new_ctx();
  let mut cancelled = false;
  let mut timed_out = false;
  let mut send_error: Option<String> = None;
  let mut attempt: u32 = 1;
  let mut reconnect = false;
  let mut reconnected = false;
  // Once set, a provider's model stopped mid-turn and every further send asks
  // it to continue: the user's message was already accepted, so it's never resent.
  let mut continuation: Option<&str> = None;
  let mut continues: u32 = 0;

  loop {
    if token.is_cancelled() {
      cancelled = true;
      break;
    }
    if attempt > 1 {
      if continuation.is_none() {
        ctx = new_ctx();
      } else {
        // Retrying a continuation keeps what the turn already did (its edits,
        // the reply so far); only the failed attempt's outcome goes, or a
        // continuation that then succeeds would still report the old error.
        ctx.errored = None;
        ctx.saw_result = false;
        ctx.ended_empty = false;
        ctx.stream_closed = false;
      }
      cancelled = false;
      timed_out = false;
    }
    if reconnect {
      state.copilot.forget(&project_id).await;
      match open_turn_session().await {
        Ok(opened) => {
          session = opened.session;
          if opened.recreated {
            emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Notice {
              text: t!("commands.chat.sessionUnavailable"),
            });
          }
          if let Err(e) = session.rpc().mode().set(ModeSetRequest { mode: session_mode.clone(), ..Default::default() }).await {
            log::warn!("failed to set recovered session mode {session_mode:?}: {e}");
          }
          (iq_ready, mcp_ready) = tokio::join!(
            prepare_iq(&app, &project_id, &turn_id, &session, iq, &token),
            prepare_mcp(&app, &project_id, &turn_id, &session, &mcp_servers, &token),
          );
        }
        Err(error) => {
          send_error = Some(error);
          break;
        }
      }
      reconnect = false;
    }

    // Subscribe before sending so the turn's events can't be missed.
    let mut sub = session.subscribe();
    // Coalesces bursts of `session.todos_changed` signals (no payload; a bulk
    // todo-table write can fire many in a row) into one `readSqlTodosWithDependencies`
    // RPC + `plan-todos` emit, flushed right before the next distinct event so
    // relative event order is preserved.
    let mut todos_dirty = false;

    let opts = match continuation {
      Some(prompt) => MessageOptions::new(prompt.to_string()),
      None => {
        let opts = MessageOptions::new(turn_text(
          &project,
          &text,
          guidance,
          store::manual_deploy_enabled() || super::pipelines::publish_allowed(&project, None).is_err(),
          &iq_ready,
          &mcp_ready,
          custom_instructions.is_some(),
          supporting_items,
        ));
        if attach.is_empty() { opts } else { opts.with_attachments(attach.clone()) }
      }
    };
    if let Err(e) = session.send(opts).await {
      // An explicit rejection means the message was not accepted. Reopen once,
      // but never replay an ambiguous transport failure or a turn that did work.
      if !reconnected && is_recoverable_session_error(&e.to_string()) {
        reconnect = true;
        reconnected = true;
        attempt += 1;
        emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Notice {
          text: t!("commands.chat.reconnecting"),
        });
        continue;
      }
      if e.is_transport_failure() {
        state.copilot.invalidate_transport(&project_id, &session).await;
      }
      send_error = Some(e.to_string());
      break;
    }

    // Drain events until the session goes idle / errors, while honouring the stop
    // button (→ `session.abort()`) and the per-turn time limit.
    let drain = async {
      loop {
        if token.is_cancelled() {
          if todos_dirty {
            emit_plan_todos(&session, &app, &project_id, &turn_id).await;
            todos_dirty = false;
          }
          abort_turn_and_wait(state, &project_id, &session).await;
          return DrainEnd::Cancelled;
        }
        tokio::select! {
          _ = token.wait_cancelled() => {
            if todos_dirty {
              emit_plan_todos(&session, &app, &project_id, &turn_id).await;
              todos_dirty = false;
            }
            abort_turn_and_wait(state, &project_id, &session).await;
            return DrainEnd::Cancelled;
          }
          recv = sub.recv() => match recv {
            // A Fusion draft may yet be revised: its settled answer follows.
            Ok(ev) if crate::services::copilot::is_fusion_draft(&ev) => {}
            Ok(ev) => match classify_plan_event(&ev.event_type, plan_context) {
              // Signal-only (no payload): defer the actual read/emit until the
              // burst settles (see `todos_dirty` above).
              PlanStructuralEvent::TodosChanged => {
                todos_dirty = true;
              }
              PlanStructuralEvent::PlanChanged => {
                if todos_dirty {
                  emit_plan_todos(&session, &app, &project_id, &turn_id).await;
                  todos_dirty = false;
                }
                let operation = ev.data.get("operation").and_then(|v| v.as_str()).unwrap_or("update");
                emit_plan_content(&session, &app, &project_id, &turn_id, operation).await;
              }
              PlanStructuralEvent::Other => {
                if todos_dirty {
                  emit_plan_todos(&session, &app, &project_id, &turn_id).await;
                  todos_dirty = false;
                }
                if ctx.first_event_id.is_none()
                  && ev.event_type == "user.message"
                  && ev.agent_id.as_deref().is_none_or(str::is_empty)
                {
                  ctx.first_event_id = Some(ev.id.clone());
                }
                let mut sink = |e: ChatEvent| emit_chat_event(&app, &project_id, &turn_id, e);
                if let Flow::Stop = route_event(ev.agent_id.as_deref(), &ev.event_type, &ev.data, &mut sink, &mut ctx) {
                  return DrainEnd::Finished;
                }
              }
            },
            Err(err) => match err.kind() {
              RecvErrorKind::Lagged(l) => {
                ctx.lagged_events += l.skipped();
                log::warn!("chat event stream lagged, skipped {} events", l.skipped());
              }
              RecvErrorKind::Closed => return DrainEnd::Closed,
              // Unknown future error kind: stop draining rather than spin.
              other => {
                log::warn!("chat event stream error: {other:?}");
                return DrainEnd::Closed;
              }
            },
          }
        }
      }
    };

    match tokio::time::timeout(Duration::from_secs(u64::from(hours) * 3600), drain).await {
      Ok(DrainEnd::Cancelled) => cancelled = true,
      Ok(DrainEnd::Finished) => {}
      Ok(DrainEnd::Closed) => ctx.stream_closed = true,
      Err(_) => {
        abort_turn_and_wait(state, &project_id, &session).await;
        timed_out = true;
      }
    }

    // A provider's model can end its turn with an empty response, with no reply
    // and no tool call. Ask it to carry on instead of stopping without a word,
    // and give up (without the retries below) if it keeps doing it.
    if provider_model.is_some() && ctx.saw_result && ctx.ended_empty && ctx.errored.is_none() && !cancelled && !timed_out {
      if continues < byok::MAX_CONTINUES {
        continues += 1;
        emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Notice {
          text: t!("commands.chat.continuing"),
        });
        continuation = Some(byok::CONTINUE_PROMPT);
        ctx.saw_result = false;
        ctx.ended_empty = false;
        continue;
      }
      // A model that keeps stopping without finishing.
      let error = t!("services.byok.stoppedEarly");
      emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: error.clone() });
      ctx.errored = Some(error);
      break;
    }

    if !cancelled && !timed_out && !ctx.saw_activity && ctx.lagged_events == 0 && !reconnected
      && ctx.errored.as_deref().is_some_and(is_recoverable_session_error)
    {
      reconnect = true;
      reconnected = true;
      attempt += 1;
      emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Notice {
        text: t!("commands.chat.reconnecting"),
      });
      continue;
    }

    // Retry only a transient failure that struck before any work happened —
    // re-sending the same prompt is then side-effect free. A provider error
    // that retrying can't fix (a rejected key, no credit, a request too big
    // for the plan) isn't retried.
    let transient = !cancelled
      && !timed_out
      && !ctx.saw_activity
      && ctx.lagged_events == 0
      && attempt < MAX_ATTEMPTS
      && ctx.errored.as_deref().map(|m| TRANSIENT_RE.is_match(m)).unwrap_or(false)
      && !(provider_model.is_some() && ctx.errored.as_deref().is_some_and(byok::is_permanent));
    if !transient {
      break;
    }
    emit_chat_event(
      &app,
      &project_id,
      &turn_id,
      ChatEvent::Notice { text: t!("commands.chat.retrying", attempt = attempt, max = MAX_ATTEMPTS - 1) },
    );
    tokio::time::sleep(Duration::from_millis(attempt as u64 * 1000)).await;
    attempt += 1;
  }

  screenshot::cleanup(&attachments);
  if ctx.saw_activity && !ctx.saw_result && !cancelled && !timed_out && !ctx.stream_closed {
    abort_turn_and_wait(state, &project_id, &session).await;
  }
  if ctx.stream_closed {
    state.copilot.invalidate_transport(&project_id, &session).await;
  }
  state.end_chat(&project_id);
  // Drop this turn's plan route and unblock any handler still awaiting a decision
  // (covers Stop / timeout while an approval card or a structured question is open).
  state.plan.clear_route(&session_key);
  state.plan.reject_pending_plan(&session_key);
  state.plan.reject_pending_question(&session_key);
  state.plan.reject_pending_review(&session_key);

  // Keep what the chat has used so far, for when its session isn't open. Saved
  // before the turn's result goes out, so the chat reads the new totals.
  if !ctx.stream_closed {
    if let Ok(Some(used)) = tokio::time::timeout(Duration::from_secs(5), usage::read(&session)).await {
      history::save_usage(&project_id, &used);
    }
  }

  // Record one lightweight diagnostics line for this turn (off the streaming hot
  // path, best-effort). `outcome` mirrors the branches below.
  let outcome = if send_error.is_some() {
    "send_error"
  } else if cancelled {
    "cancelled"
  } else if timed_out {
    "timed_out"
  } else if ctx.errored.is_some() {
    "error"
  } else if ctx.saw_result {
    "ok"
  } else {
    "incomplete"
  };
  record_turn_diagnostics(
    &app_version,
    &ctx_info.session_id,
    &project_id,
    &turn_id,
    &project.model,
    &mode,
    &project.effort,
    &text,
    attachments.len(),
    full,
    started.elapsed().as_millis() as u64,
    attempt,
    outcome,
    send_error.clone().or_else(|| ctx.errored.clone()),
    &ctx,
  );

  // Collect training data (an experiment): record the turn from its session's
  // events, in the background, so the chat never waits on it.
  if store::training_data_enabled() && send_error.is_none() && !ctx.stream_closed {
    if let Some(first_event_id) = ctx.first_event_id.clone() {
      let mut plugins = project.plugins.clone();
      if supporting_items {
        plugins.push(crate::services::supporting_items::PLUGIN.to_string());
      }
      let turn = training::capture::LiveTurn {
        project_id: project_id.clone(),
        project_name: project.name.clone(),
        turn_id: turn_id.clone(),
        session_id: session.id().as_str().to_string(),
        first_event_id,
        outcome: outcome.to_string(),
        attempts: attempt,
        mode: mode.clone(),
        requested_model: project.model.clone(),
        effort: project.effort.clone(),
        plugins,
      };
      tokio::spawn(training::capture::capture(session.clone(), turn));
    }
  }

  if let Some(e) = send_error {
    emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: e.clone() });
    emit_chat_event(
      &app,
      &project_id,
      &turn_id,
      ChatEvent::Result { ok: false, files_modified: vec![], ran_deploy: ctx.ran_deploy },
    );
    return Ok(ChatTurnResult { ok: false, error: Some(e), files_modified: vec![], ran_deploy: ctx.ran_deploy, ..Default::default() });
  }

  let ok = ctx.saw_result && ctx.errored.is_none() && !cancelled && !timed_out;
  if !ctx.saw_activity {
    if let Some(error) = ctx.errored.as_ref().filter(|e| is_recoverable_session_error(e)) {
      emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: error.clone() });
    }
  }
  // `session.error` already emitted its own Error; cancellation is user-initiated.
  if !ok && !cancelled && ctx.errored.is_none() {
    let detail = if timed_out {
      t!("commands.chat.timedOut", count = hours)
    } else {
      t!("commands.chat.endedUnexpectedly")
    };
    emit_chat_event(&app, &project_id, &turn_id, ChatEvent::Error { text: detail });
  }

  emit_chat_event(
    &app,
    &project_id,
    &turn_id,
    ChatEvent::Result { ok, files_modified: ctx.files_modified.clone(), ran_deploy: ctx.ran_deploy },
  );
  // The user turned supporting items on in this turn: chat continues in a new
  // message, whose session has their tools.
  let continues = crate::services::supporting_items::tools::take_continue(&project_id, &turn_id) && ok;
  Ok(ChatTurnResult {
    ok,
    error: if ok || cancelled { None } else { ctx.errored.or_else(|| Some(t!("commands.chat.turnFailed"))) },
    files_modified: ctx.files_modified,
    ran_deploy: ctx.ran_deploy,
    continue_with: continues.then(|| crate::services::supporting_items::PLUGIN.to_string()),
  })
}

#[tauri::command]
pub fn chat_cancel(state: State<'_, AppState>, project_id: String) {
  state.cancel_chat(&project_id);
}

/// Abort is a request, not proof that source-writing tools have stopped. Wait
/// for idle before releasing ownership; a wedged owned runtime is torn down.
/// Only the main agent's idle counts: a subagent's says nothing of the session.
async fn abort_turn_and_wait(state: &AppState, project_id: &str, session: &Arc<Session>) {
  let mut events = session.subscribe();
  let stopped = tokio::time::timeout(Duration::from_secs(30), async {
    session.abort().await.map_err(|_| ())?;
    loop {
      match events.recv().await {
        Ok(event) if event.event_type == "session.idle" && event.agent_id.as_deref().is_none_or(str::is_empty) => {
          return Ok::<(), ()>(())
        }
        Ok(_) => {}
        Err(_) => return Err(()),
      }
    }
  }).await;
  if !matches!(stopped, Ok(Ok(()))) {
    state.copilot.invalidate_transport(project_id, session).await;
  }
}

/// Interject a message into the turn already running for `project` —
/// conversation steering. Returns `{ steered: true }` when a turn was in flight:
/// the message either interrupts the current step immediately (Immediate
/// delivery), answers a pending structured question (when it accepts a
/// free-form answer), or, when a Plan card is awaiting a decision, is routed as
/// plan-revision feedback. Returns `{ steered: false }` when nothing is running,
/// so the renderer sends it as a normal new turn instead.
#[tauri::command]
pub async fn chat_steer(
  app: AppHandle,
  state: State<'_, AppState>,
  project_id: String,
  text: String,
  attachments: Option<Vec<String>>,
) -> Result<SteerResult, String> {
  let attachments = attachments.unwrap_or_default();

  // Nothing running → let the caller start a normal turn.
  if !state.is_chat_running(&project_id) {
    return Ok(SteerResult { steered: false });
  }
  let Some(ctx_info) = resolve_context(&project_id) else {
    return Ok(SteerResult { steered: false });
  };
  // Where the live turn is streaming, so any plan/question card dismisses on
  // the right turn.
  let active_turn = state.plan.route(&ctx_info.session_id).map(|r| r.turn_id);

  // Plan mode: a plan card is awaiting the user's decision, so the agent is
  // blocked on that choice rather than "thinking". Treat the typed message as
  // feedback that asks it to revise the plan instead of an immediate interjection.
  if let Some(request_id) = state.plan.pending_plan_request(&ctx_info.session_id) {
    if let Some(turn) = &active_turn {
      emit_chat_event(&app, &project_id, turn, ChatEvent::PlanResolved { request_id: request_id.clone() });
    }
    state.plan.resolve_plan(
      &request_id,
      ExitPlanModeResult { approved: false, selected_action: None, feedback: Some(text) },
    );
    screenshot::cleanup(&attachments);
    return Ok(SteerResult { steered: true });
  }

  // A structured `ask_user` question is awaiting an answer. Only consume the
  // typed message as its answer when the question accepts a free-form reply —
  // otherwise leave it pending for the renderer's own choice UI and fall
  // through to a normal interjection.
  if let Some((request_id, allow_freeform)) = state.plan.pending_question(&ctx_info.session_id) {
    if allow_freeform {
      // Mirror `chat_resolve_question`: only emit `plan-question-resolved` once
      // the pending oneshot has actually resolved, so a dropped receiver (the
      // turn ending in the same race) can't render an answered card.
      let resolved = state
        .plan
        .resolve_question(&request_id, Some(UserInputResponse { answer: text.clone(), was_freeform: true }));
      if resolved {
        if let Some(turn) = &active_turn {
          emit_chat_event(
            &app,
            &project_id,
            turn,
            ChatEvent::PlanQuestionResolved { request_id: request_id.clone(), answer: Some(text.clone()) },
          );
        }
      }
      screenshot::cleanup(&attachments);
      return Ok(SteerResult { steered: true });
    }
  }

  // Normal interjection: deliver the message Immediately so it interrupts the
  // current step. The in-flight `run_turn` drain loop streams the resulting
  // events to the same turn, so we take no new turn lock here.
  let Some(session) = state.copilot.peek_session(&project_id).await else {
    // Running but no cached session (shouldn't happen) — treat as handled so the
    // renderer doesn't start a competing turn that the run guard would reject.
    screenshot::cleanup(&attachments);
    return Ok(SteerResult { steered: true });
  };

  let attach: Vec<Attachment> = attachments
    .iter()
    .map(|a| Attachment::File { path: PathBuf::from(a), display_name: None, line_range: None })
    .collect();
  let mut opts = MessageOptions::new(text).with_mode(DeliveryMode::Immediate);
  if !attach.is_empty() {
    opts = opts.with_attachments(attach);
  }
  if let Err(e) = session.send(opts).await {
    if let Some(turn) = &active_turn {
      emit_chat_event(&app, &project_id, turn, ChatEvent::Error { text: t!("commands.chat.cantInterject", error = e) });
    }
    screenshot::cleanup(&attachments);
    // Handled (with an error shown) — don't start a competing turn.
    return Ok(SteerResult { steered: true });
  }

  // The agent reads attachments early in the interjected step; defer cleanup so
  // we neither delete them before they're read nor leak temp files.
  if !attachments.is_empty() {
    tokio::spawn(async move {
      tokio::time::sleep(Duration::from_secs(120)).await;
      screenshot::cleanup(&attachments);
    });
  }
  Ok(SteerResult { steered: true })
}

#[tauri::command]
pub async fn chat_reset(state: State<'_, AppState>, project_id: String) -> Result<bool, String> {
  // Stop any in-flight turn first (mirrors chat.ts resetSession → cancelMessage).
  state.cancel_chat(&project_id);
  state.cancel_suggest(&project_id);
  // Drop the cached SDK session so the next turn starts a brand-new conversation.
  state.copilot.forget(&project_id).await;
  history::clear_history(&project_id);
  store::mutate_project(&project_id, |p| p.copilot_session_id = None);
  // Changes to supporting items it allowed were for that session only.
  crate::services::supporting_items::tools::set_allowed(&project_id, false);
  // This is only a local eligibility check. Starting a chat never requests ideas.
  let Some(project) = store::find_project(&project_id) else { return Ok(false) };
  // A slow repository must not hold up clearing the conversation.
  match tokio::time::timeout(Duration::from_secs(3), crate::commands::git::app_code_changed(&project.path)).await {
    Ok(changed) => Ok(changed),
    Err(_) => {
      log::warn!("Timed out checking for app edits after New chat");
      Ok(false)
    }
  }
}

/// Runs off the main thread: a long transcript is a large file to read and parse,
/// and the app is opening it at startup.
#[tauri::command(async)]
pub fn chat_history(project_id: String) -> Vec<ChatMessage> {
  history::load_history(&project_id)
}

/// Sanitize a user-suggested export filename: keep letters, digits, spaces,
/// `_`/`-`; everything else becomes `-`. Falls back to `"plan"` when nothing
/// usable remains (e.g. an all-emoji summary).
fn sanitize_export_name(input: &str) -> String {
  let mapped: String = input
    .chars()
    .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ' { c } else { '-' })
    .collect();
  let trimmed = mapped.trim().trim_matches('-').trim();
  if trimmed.is_empty() {
    "plan".to_string()
  } else {
    trimmed.to_string()
  }
}

/// Resolve a pending Plan-mode approval prompt raised via `exit_plan_mode`.
/// `action` is one of "interactive" | "autopilot" | "autopilot_fleet" | "exit_only"
/// (approve and continue with that route) — anything else (e.g. "keep_planning")
/// rejects the plan so the agent revises it, optionally using `feedback`.
///
/// Before resolving, writes `plan_content` back to the session's plan file via
/// `session.plan.update` (the user may have edited the card). Validates that
/// `request_id` is still pending *for this project*, and that the update RPC
/// succeeds, before ever touching the pending oneshot — a failure here leaves
/// the prompt outstanding rather than silently discarding the user's edits.
#[tauri::command]
pub async fn chat_resolve_plan(
  state: State<'_, AppState>,
  project_id: String,
  request_id: String,
  action: String,
  plan_content: String,
  feedback: Option<String>,
) -> Result<(), String> {
  let owner = state.plan.plan_owner(&request_id).ok_or_else(|| t!("commands.chat.noPendingPlan"))?;
  if owner.project_id != project_id {
    return Err(t!("commands.chat.planNotThisProject"));
  }
  let session = state
    .copilot
    .peek_session(&project_id)
    .await
    .ok_or_else(|| t!("commands.chat.noSession"))?;
  session
    .rpc()
    .plan()
    .update(PlanUpdateRequest { content: plan_content })
    .await
    .map_err(|e| t!("commands.chat.cantUpdatePlan", error = e))?;

  let result = match action.as_str() {
    "interactive" | "autopilot" | "autopilot_fleet" | "exit_only" => {
      ExitPlanModeResult { approved: true, selected_action: Some(action), feedback }
    }
    _ => ExitPlanModeResult { approved: false, selected_action: None, feedback },
  };
  if state.plan.resolve_plan(&request_id, result) {
    Ok(())
  } else {
    Err(t!("commands.chat.noPendingPlan"))
  }
}

/// Resolve a pending structured question raised via the `ask_user` tool.
/// Rejects an empty/whitespace-only answer, and rejects `was_freeform: true`
/// when the question doesn't accept a free-form reply. Only emits
/// `plan-question-resolved` to the question's turn *after* the pending oneshot
/// resolves successfully — if the receiver was already dropped (e.g. the turn
/// ended), we return `Err` without telling the renderer the card was answered.
#[tauri::command]
pub fn chat_resolve_question(
  app: AppHandle,
  state: State<'_, AppState>,
  request_id: String,
  answer: String,
  was_freeform: bool,
) -> Result<(), String> {
  let trimmed = answer.trim();
  if trimmed.is_empty() {
    return Err(t!("commands.chat.answerRequired"));
  }
  let owner = state
    .plan
    .question_owner(&request_id)
    .ok_or_else(|| t!("commands.chat.noPendingQuestion"))?;
  if was_freeform && !owner.allow_freeform {
    return Err(t!("commands.chat.noFreeform"));
  }
  if !state
    .plan
    .resolve_question(&request_id, Some(UserInputResponse { answer: trimmed.to_string(), was_freeform }))
  {
    return Err(t!("commands.chat.noPendingQuestion"));
  }
  emit_chat_event(
    &app,
    &owner.project_id,
    &owner.turn_id,
    ChatEvent::PlanQuestionResolved { request_id: request_id.clone(), answer: Some(trimmed.to_string()) },
  );
  Ok(())
}

/// Answer a supporting items review card (see `supporting_items::tools`):
/// approve it, with the workspace picked on it when it asked for one, or turn it
/// down. Approving with `allow_all` also lets the chat change supporting items
/// without asking for the rest of the session. The tool waiting on it updates
/// the card from there.
#[tauri::command]
pub fn chat_resolve_supporting_review(
  state: State<'_, AppState>,
  project_id: String,
  request_id: String,
  approve: bool,
  workspace_id: Option<String>,
  workspace_name: Option<String>,
  allow_all: Option<bool>,
) -> Result<(), String> {
  let owner = state.plan.review_owner(&request_id).ok_or_else(|| t!("commands.chat.noPendingReview"))?;
  if owner.project_id != project_id {
    return Err(t!("commands.chat.planNotThisProject"));
  }
  let workspace = workspace_id
    .map(|id| id.trim().to_string())
    .filter(|id| crate::services::supporting_items::is_guid(id))
    .map(|id| (id, workspace_name.unwrap_or_default().trim().to_string()));
  let decision = crate::state::ReviewDecision { approved: approve, workspace };
  if !state.plan.resolve_review(&request_id, decision) {
    return Err(t!("commands.chat.noPendingReview"));
  }
  if approve && allow_all == Some(true) {
    crate::services::supporting_items::tools::set_allowed(&project_id, true);
  }
  Ok(())
}

/// Whether the app's chat changes supporting items in Fabric without asking,
/// for the rest of the session.
#[tauri::command]
pub fn chat_supporting_allowed(project_id: String) -> bool {
  crate::services::supporting_items::tools::allowed(&project_id)
}

/// Let the app's chat change supporting items in Fabric without asking, for
/// the rest of the session, or have it ask before each change again.
#[tauri::command]
pub fn chat_allow_supporting(project_id: String, allowed: bool) -> bool {
  crate::services::supporting_items::tools::set_allowed(&project_id, allowed);
  allowed
}

#[tauri::command]
pub fn chat_save_history(project_id: String, messages: Vec<ChatMessage>) {
  history::save_history(&project_id, messages);
}

/// Export a plan's Markdown content via the OS's native "Save As" dialog.
/// Returns `Ok(None)` when the user cancels; writes UTF-8 to disk only after a
/// destination is chosen — the project tree is never touched automatically.
#[tauri::command]
pub async fn chat_export_plan(app: AppHandle, suggested_name: String, content: String) -> Result<Option<String>, String> {
  let file_name = format!("{}.md", sanitize_export_name(&suggested_name));
  let (tx, rx) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .file()
    .add_filter("Markdown", &["md"])
    .set_file_name(file_name)
    .save_file(move |picked| {
      let _ = tx.send(picked);
    });
  let Some(picked) = rx.await.ok().flatten() else {
    return Ok(None);
  };
  let Some(path) = picked.into_path().ok() else {
    return Ok(None);
  };
  std::fs::write(&path, content.as_bytes()).map_err(|e| t!("commands.chat.cantSavePlan", error = e))?;
  Ok(Some(path.display().to_string()))
}

/// Let the user pick files and folders on this computer, in one system dialog,
/// to add to a message: the composer adds each as an attachment. Empty when the
/// dialog is closed.
#[tauri::command]
pub async fn chat_pick_paths(app: AppHandle) -> Vec<String> {
  crate::services::path_picker::pick_files_and_folders(&app, &t!("commands.chat.pickPathsTitle"))
    .await
    .into_iter()
    .map(|path| path.to_string_lossy().into_owned())
    .collect()
}

/// Which of `paths`, dropped on the composer or picked on this computer, are
/// folders. Paths that don't exist are left out.
#[tauri::command]
pub async fn chat_inspect_paths(paths: Vec<String>) -> Vec<ChatPathInfo> {
  tokio::task::spawn_blocking(move || inspect_paths(&paths)).await.unwrap_or_default()
}

fn inspect_paths(paths: &[String]) -> Vec<ChatPathInfo> {
  paths
    .iter()
    .filter_map(|path| {
      let meta = std::fs::metadata(path).ok()?;
      Some(ChatPathInfo { path: path.clone(), dir: meta.is_dir() })
    })
    .collect()
}

#[tauri::command]
pub fn chat_set_options(project_id: String, options: ChatOptions) {
  let choice = ModelChoice::new(options.model, options.effort, options.auto_tier, options.context_tier);
  store::mutate_project(&project_id, |p| {
    p.model = choice.model;
    p.effort = choice.effort;
    p.auto_tier = choice.auto_tier;
    p.context_tier = choice.context_tier;
  });
}

/// Turns a plugin on or off in a project's chat, from its next message, and
/// returns the plugins now on there: Fabric IQ, Work IQ, an MCP server the
/// user added (`mcp:<id>`), or supporting items, while the app isn't a team
/// app.
#[tauri::command]
pub fn chat_set_plugin(project_id: String, plugin: String, on: bool) -> Result<Vec<String>, String> {
  let iq = iq::Iq::from_plugin(&plugin);
  let server = mcp::server_of_plugin(&plugin).map(str::to_string);
  let supporting = plugin == crate::services::supporting_items::PLUGIN;
  if iq.is_none() && server.is_none() && !supporting {
    return Err(t!("commands.chat.unknownPlugin", plugin = plugin));
  }
  let Some(project) = store::find_project(&project_id) else {
    return Err(t!("commands.shared.projectNotFound"));
  };
  if supporting && on && project.team.is_some() {
    return Err(t!("commands.chat.supportingItemsTeam"));
  }
  if let Some(id) = &server {
    if on && !store::mcp_servers().iter().any(|s| &s.id == id) {
      return Err(t!("commands.chat.serverGone"));
    }
  }
  let state = store::mutate_project(&project_id, |p| {
    p.plugins.retain(|id| *id != plugin);
    if on {
      p.plugins.push(plugin.clone());
    }
  });
  if let Some(iq) = iq {
    iq::toggled(iq, IqConfig::in_use(&state.projects, &store::get_settings()));
  }
  if let Some(id) = &server {
    mcp::MEMORY.reset(&project_id, id);
  }
  Ok(state.projects.into_iter().find(|p| p.id == project_id).map(|p| p.plugins).unwrap_or_default())
}

/// Chat defaults as they're saved: the model choice normalized as a project's
/// chat keeps it, each plugin Fabricator has, once, and a time limit Chat
/// defaults offers. An MCP server counts only while it's added; a plugin whose
/// experiment is off is kept for when it's on again.
pub(crate) fn chat_defaults(defaults: ChatDefaults, servers: &[McpServerEntry]) -> ChatDefaults {
  let choice = ModelChoice::new(defaults.model, defaults.effort, defaults.auto_tier, defaults.context_tier);
  let mut plugins: Vec<String> = Vec::new();
  for plugin in defaults.plugins.iter().map(|p| p.trim()) {
    let known = iq::Iq::from_plugin(plugin).is_some()
      || mcp::server_of_plugin(plugin).is_some_and(|id| servers.iter().any(|s| s.id == id));
    if known && !plugins.iter().any(|p| p == plugin) {
      plugins.push(plugin.to_string());
    }
  }
  ChatDefaults {
    model: choice.model,
    effort: choice.effort,
    auto_tier: choice.auto_tier,
    context_tier: choice.context_tier,
    plugins,
    turn_timeout_hours: defaults.turn_timeout_hours.map(|hours| hours.clamp(1, MAX_TURN_HOURS)),
  }
}

/// What a new project's chat starts with: the chat defaults, with only the
/// plugins chat offers it now (Work IQ while its experiment is on, and an MCP
/// server only while it's added). Auto with none on without them.
pub(crate) fn new_project_chat(settings: &AppSettings) -> (ModelChoice, Vec<String>) {
  let Some(defaults) = settings.chat_defaults.clone() else {
    return (ModelChoice::default(), Vec::new());
  };
  let work_iq = settings.experiments.as_ref().and_then(|f| f.work_iq).unwrap_or(false);
  let plugins = defaults
    .plugins
    .iter()
    .filter(|plugin| match iq::Iq::from_plugin(plugin) {
      Some(iq::Iq::Fabric) => true,
      Some(iq::Iq::Work) => work_iq,
      None => mcp::server_of_plugin(plugin).is_some_and(|id| settings.mcp_servers.iter().any(|s| s.id == id)),
    })
    .cloned()
    .collect();
  (ModelChoice::new(defaults.model, defaults.effort, defaults.auto_tier, defaults.context_tier), plugins)
}

/// List the Copilot models available to the signed-in user, for the chat model
/// picker, followed by the user's own models (Your own API keys). Without
/// Copilot, the user's own models are the choices; with neither, it returns an
/// `Err` (the renderer then falls back to its static suggestions).
#[tauri::command]
pub async fn chat_models(state: State<'_, AppState>) -> Result<Vec<CopilotModel>, String> {
  let mut own = state.byok.picker_models();
  let mut models = match state.copilot.list_models().await {
    Ok(models) => models,
    Err(e) if own.iter().any(|m| m.byok.as_ref().is_some_and(|b| b.ready)) => {
      log::info!("Copilot's models aren't available ({e}); offering the user's own");
      // A chat on Auto or one of Copilot's models runs on this one now.
      let stand_in = state.byok.default_own_model();
      for meta in own.iter_mut().filter(|m| Some(&m.id) == stand_in.as_ref()).filter_map(|m| m.byok.as_mut()) {
        meta.stand_in = true;
      }
      Vec::new()
    }
    Err(e) => return Err(e),
  };
  models.extend(own);
  Ok(models)
}

/// What Auto can optimize for ("Optimized for") on the signed-in account;
/// `None` when Copilot offers no choice.
#[tauri::command]
pub async fn chat_auto_tiers(state: State<'_, AppState>) -> Result<Option<crate::types::AutoTiers>, String> {
  state.copilot.auto_tiers().await
}

/// What this project's chat has used: live from its Copilot session while that's
/// open, else as of its last turn. `None` before the chat has a session.
#[tauri::command]
pub async fn chat_usage(state: State<'_, AppState>, project_id: String) -> Result<Option<ChatUsage>, String> {
  let Some(session_id) = store::find_project(&project_id).and_then(|p| p.copilot_session_id) else {
    return Ok(None);
  };
  let open = state.copilot.peek_session(&project_id).await.filter(|s| s.id().as_str() == session_id);
  if let Some(session) = open {
    if let Ok(Some(used)) = tokio::time::timeout(Duration::from_secs(5), usage::read(&session)).await {
      history::save_usage(&project_id, &used);
      return Ok(Some(used));
    }
  }
  Ok(history::load_usage(&project_id).filter(|used| used.session_id == session_id))
}

/// The signed-in account's Copilot allowance, read fresh: how much of it is left.
#[tauri::command]
pub async fn chat_quota(state: State<'_, AppState>) -> Result<Option<CopilotQuota>, String> {
  state.copilot.account_quota().await
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn collect(events: &[(&str, Value)], ctx: &mut TurnCtx) -> Vec<ChatEvent> {
    let mut out = vec![];
    let mut sink = |e: ChatEvent| out.push(e);
    for (event_type, data) in events {
      map_event(event_type, data, &mut sink, ctx);
    }
    out
  }

  /// Like [`collect`], with the id of the subagent each event came from.
  fn route(events: &[(Option<&str>, &str, Value)], ctx: &mut TurnCtx) -> Vec<ChatEvent> {
    let mut out = vec![];
    let mut sink = |e: ChatEvent| out.push(e);
    for (agent, event_type, data) in events {
      route_event(*agent, event_type, data, &mut sink, ctx);
    }
    out
  }

  /// The agent runs (step, name, state, background) and the steps (id, parent) in events.
  #[allow(clippy::type_complexity)]
  fn agents_and_steps(events: &[ChatEvent]) -> (Vec<(String, String, Value, bool)>, Vec<(String, Option<String>)>) {
    let mut agents = vec![];
    let mut steps = vec![];
    for event in events {
      match event {
        ChatEvent::Agent { id, name, state, background } => {
          agents.push((id.clone(), name.clone(), json!(state), *background))
        }
        ChatEvent::ToolStart { tool } => steps.push((tool.id.clone(), tool.parent.clone())),
        _ => {}
      }
    }
    (agents, steps)
  }

  /// A subagent's steps go under the main agent's step that started it, the
  /// steps of an agent it starts too, and its own words stay out of the reply.
  #[test]
  fn a_subagents_work_goes_under_the_step_that_started_it_and_its_words_stay_out_of_the_reply() {
    let mut ctx = TurnCtx::new(false);
    let worker = Some("gp-1");
    let events = route(
      &[
        (None, "tool.execution_start", json!({"toolCallId":"task-1","toolName":"task","arguments":{"description":"Build the screens","agent_type":"general-purpose","mode":"background"}})),
        (None, "tool.execution_complete", json!({"toolCallId":"task-1","success":true})),
        (worker, "subagent.started", json!({"toolCallId":"task-1","agentName":"general-purpose","agentDisplayName":"screens","executionMode":"background"})),
        (worker, "subagent.selected", json!({"agentName":"general-purpose","agentDisplayName":"General purpose"})),
        (worker, "assistant.reasoning_delta", json!({"reasoningId":"r1","deltaContent":"Shell first."})),
        (worker, "assistant.message_delta", json!({"messageId":"s1","deltaContent":"I'll put the shell in place."})),
        (worker, "tool.execution_start", json!({"toolCallId":"edit-1","toolName":"create","arguments":{"path":"src/App.tsx"}})),
        (worker, "session.info", json!({"infoType":"file_created","message":"src/App.tsx"})),
        (worker, "tool.execution_complete", json!({"toolCallId":"edit-1","success":true})),
        // An agent it starts joins its group.
        (worker, "tool.execution_start", json!({"toolCallId":"task-2","toolName":"task","arguments":{"description":"Find the styles"}})),
        (Some("explore-1"), "subagent.started", json!({"toolCallId":"task-2","agentName":"explore","parentId":"gp-1"})),
        (Some("explore-1"), "tool.execution_start", json!({"toolCallId":"grep-1","toolName":"grep","arguments":{"pattern":"--accent"}})),
        (Some("explore-1"), "subagent.completed", json!({"toolCallId":"task-2","agentName":"explore"})),
        (worker, "assistant.message", json!({"messageId":"s2","content":"Report: the screens are in."})),
        (None, "assistant.message_delta", json!({"messageId":"m1","deltaContent":"Your screens are in."})),
        (worker, "subagent.completed", json!({"toolCallId":"task-1","agentName":"general-purpose"})),
      ],
      &mut ctx,
    );
    let reply: String = events.iter().map(|e| match e { ChatEvent::Delta { text } => text.as_str(), _ => "" }).collect();
    assert_eq!(reply, "Your screens are in.");
    assert!(!events.iter().any(|e| matches!(e, ChatEvent::Reasoning { .. })));
    let (agents, steps) = agents_and_steps(&events);
    assert_eq!(
      agents,
      [
        ("task-1".to_string(), "General purpose".to_string(), json!("running"), true),
        ("task-1".to_string(), "General purpose".to_string(), json!("success"), true),
      ]
    );
    let group = Some("task-1".to_string());
    assert_eq!(
      steps,
      [
        ("task-1".to_string(), None),
        ("edit-1".to_string(), group.clone()),
        ("task-2".to_string(), group.clone()),
        ("grep-1".to_string(), group),
      ]
    );
    assert_eq!(ctx.files_modified, ["src/App.tsx"]);
  }

  /// An agent goes by the runtime's name for it once that's known, and one that
  /// fails or is cancelled shows it didn't finish.
  #[test]
  fn an_agent_takes_the_runtimes_name_and_shows_when_it_didnt_finish() {
    let mut ctx = TurnCtx::new(false);
    let events = route(
      &[
        (Some("r-1"), "subagent.started", json!({"toolCallId":"t-1","agentName":"research"})),
        (Some("r-1"), "subagent.selected", json!({"agentName":"research","agentDisplayName":"Research Agent"})),
        (Some("r-1"), "subagent.completed", json!({"toolCallId":"t-1","agentName":"research","cancelled":true})),
        (Some("g-1"), "subagent.started", json!({"toolCallId":"t-2","agentName":"general-purpose"})),
        (Some("g-1"), "subagent.failed", json!({"toolCallId":"t-2","agentName":"general-purpose","error":"boom"})),
      ],
      &mut ctx,
    );
    let (agents, _) = agents_and_steps(&events);
    assert_eq!(
      agents,
      [
        ("t-1".to_string(), "Research".to_string(), json!("running"), false),
        ("t-1".to_string(), "Research Agent".to_string(), json!("running"), false),
        ("t-1".to_string(), "Research Agent".to_string(), json!("error"), false),
        ("t-2".to_string(), "General purpose".to_string(), json!("running"), false),
        ("t-2".to_string(), "General purpose".to_string(), json!("error"), false),
      ]
    );
  }

  /// A background agent takes more work after its first run (`write_agent`),
  /// and the runtime reports no start or end for that run: the agent's own
  /// messages show when it works and when it's done.
  #[test]
  fn a_background_agents_later_runs_show_from_its_own_messages() {
    let mut ctx = TurnCtx::new(false);
    let worker = Some("gp-1");
    let done = json!({"messageId":"d","content":"The screens are in.","toolRequests":[]});
    let events = route(
      &[
        (None, "tool.execution_start", json!({"toolCallId":"task-1","toolName":"task","arguments":{"agent_type":"general-purpose","mode":"background"}})),
        (worker, "subagent.started", json!({"toolCallId":"task-1","agentName":"general-purpose","executionMode":"background"})),
        (worker, "user.message", json!({"content":"Put up the shell."})),
        (worker, "assistant.message", json!({"messageId":"a","content":"","toolRequests":[{"name":"create"}]})),
        (worker, "assistant.message", done.clone()),
        (worker, "subagent.completed", json!({"toolCallId":"task-1","agentName":"general-purpose"})),
        (None, "tool.execution_start", json!({"toolCallId":"msg-1","toolName":"write_agent","arguments":{"agent_id":"gp-1"}})),
        (worker, "user.message", json!({"content":"Here's the data contract."})),
        (worker, "tool.execution_start", json!({"toolCallId":"edit-2","toolName":"edit","arguments":{"path":"src/App.tsx"}})),
        (worker, "assistant.message", done),
      ],
      &mut ctx,
    );
    let (agents, steps) = agents_and_steps(&events);
    let states: Vec<Value> = agents.into_iter().map(|(_, _, state, _)| state).collect();
    assert_eq!(states, [json!("running"), json!("success"), json!("running"), json!("success")]);
    assert!(steps.contains(&("edit-2".to_string(), Some("task-1".to_string()))), "{steps:?}");
  }

  /// What Copilot Fusion chose goes under the turn: each change once, with a
  /// request it couldn't plan shown as a fallback.
  #[test]
  fn what_copilot_fusion_chose_goes_under_the_turn() {
    let mut ctx = TurnCtx::new(false);
    let phase = |kind: &str, model: &str| json!({ "phaseKind": kind, "model": model });
    let events = collect(
      &[
        ("session.fusion_resolved", json!({ "syntheticModel": "hydrafusion", "pattern": "critique", "hint": "Using Critique." })),
        ("assistant.fusion_phase_started", phase("draft", "claude-sonnet-5")),
        ("assistant.fusion_phase_started", phase("draft", "claude-sonnet-5")),
        ("assistant.fusion_phase_started", phase("critic", "gpt-5.6-sol")),
        ("assistant.fusion_phase_started", phase("revision", "claude-sonnet-5")),
        ("session.fusion_route_failed", json!({ "syntheticModel": "hydrafusion", "fallbackModel": "gpt-5.6-sol" })),
      ],
      &mut ctx,
    );
    let fusions: Vec<ChatFusion> = events
      .into_iter()
      .filter_map(|e| match e {
        ChatEvent::Fusion { fusion } => Some(fusion),
        _ => None,
      })
      .collect();
    assert_eq!(fusions.len(), 5, "a phase seen before changes nothing");
    let last = fusions.last().unwrap();
    assert_eq!((last.level.as_str(), last.hint.as_deref()), ("hydrafusion", Some("Using Critique.")));
    assert_eq!(last.patterns, ["critique", "fallback"]);
    let models: Vec<(&str, Vec<&str>)> =
      last.models.iter().map(|m| (m.id.as_str(), m.phases.iter().map(String::as_str).collect())).collect();
    assert_eq!(models, [("claude-sonnet-5", vec!["draft", "revision"]), ("gpt-5.6-sol", vec!["critic"])]);
  }

  #[test]
  fn each_message_says_where_the_app_runs_and_whether_the_turn_publishes() {
    let project: StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "App", "path": "C:\\apps\\app", "addedAt": "2026-01-01T00:00:00.000Z",
      "lastDeploy": { "url": "https://app.example", "status": "success" }
    }))
    .unwrap();
    // The app runs here, or falls back to its published backend.
    assert_eq!(turn_text(&project, "Add a list", Guidance::Local, true, &iq::Prepared::default(), &mcp::Prepared::default(), false, false), format!("{LOCAL_NOTE}\n\nAdd a list"));
    assert!(turn_text(&project, "x", Guidance::Local, false, &iq::Prepared::default(), &mcp::Prepared::default(), false, false).starts_with(LOCAL_AUTO_PUBLISH_NOTE));
    assert!(turn_text(&project, "x", Guidance::FabricBacked, true, &iq::Prepared::default(), &mcp::Prepared::default(), false, false).starts_with(FALLBACK_NOTE));
    assert!(turn_text(&project, "x", Guidance::FabricBacked, false, &iq::Prepared::default(), &mcp::Prepared::default(), false, false).starts_with(FALLBACK_AUTO_PUBLISH_NOTE));
    // Never published: no turn publishes it, even with publishing after each turn on.
    let mut unpublished = project.clone();
    unpublished.last_deploy = None;
    assert!(turn_text(&unpublished, "x", Guidance::Local, false, &iq::Prepared::default(), &mcp::Prepared::default(), false, false).starts_with(LOCAL_UNPUBLISHED_NOTE));
    assert!(turn_text(&unpublished, "x", Guidance::Local, true, &iq::Prepared::default(), &mcp::Prepared::default(), false, false).starts_with(LOCAL_NOTE));
    assert!(LOCAL_NOTE.contains("runs on this computer") && LOCAL_NOTE.contains("Publish after each chat turn is off"));
    assert!(LOCAL_UNPUBLISHED_NOTE.contains("hasn't been published yet") && !LOCAL_UNPUBLISHED_NOTE.contains("when this turn ends"));
    assert!(FALLBACK_NOTE.contains("published backend") && FALLBACK_NOTE.contains("whether it needs a publish first"));
    // A team app runs here too; its turns never publish, whatever the setting says.
    let mut team = project.clone();
    team.team = Some(crate::types::TeamBinding::default());
    for manual in [true, false] {
      let local = turn_text(&team, "x", Guidance::Local, manual, &iq::Prepared::default(), &mcp::Prepared::default(), false, false);
      assert_eq!(local, format!("{}\n\nx", crate::services::team::CHAT_NOTE));
      let fallback = turn_text(&team, "x", Guidance::FabricBacked, manual, &iq::Prepared::default(), &mcp::Prepared::default(), false, false);
      assert_eq!(fallback, format!("{}\n\nx", crate::services::team::FALLBACK_CHAT_NOTE));
    }
    assert!(crate::services::team::CHAT_NOTE.contains("runs on this computer"));
    assert!(crate::services::team::FALLBACK_CHAT_NOTE.contains("whether it needs a publish first"));
    for note in [LOCAL_NOTE, LOCAL_AUTO_PUBLISH_NOTE, LOCAL_UNPUBLISHED_NOTE, FALLBACK_NOTE, FALLBACK_AUTO_PUBLISH_NOTE] {
      assert!(note.starts_with("[Fabricator: ") && note.ends_with(']'), "{note}");
      // Publishing is what the UI calls it: no note talks about deploying.
      assert!(!note.to_lowercase().contains("deploy"), "{note}");
    }
  }

  #[test]
  fn a_message_names_the_iq_servers_it_can_research_with() {
    let project: StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "App", "path": "C:\\apps\\app", "addedAt": "2026-01-01T00:00:00.000Z"
    }))
    .unwrap();
    let work = iq::Prepared { ready: IqConfig { fabric: false, work: true }, unavailable: vec![] };
    let note = work.note().unwrap();
    assert_eq!(
      turn_text(&project, "Who owns billing?", Guidance::Local, true, &work, &mcp::Prepared::default(), false, false),
      format!("{LOCAL_NOTE}\n\n{note}\n\nWho owns billing?")
    );
    // The user's MCP servers come after them.
    let chart = mcp::Prepared {
      ready: vec![mcp::connect::Ready { id: "chart".into(), name: "Chart".into(), read_only: false }],
      unavailable: vec![],
    };
    let chart_note = chart.note().unwrap();
    assert_eq!(
      turn_text(&project, "Chart sales", Guidance::Local, true, &work, &chart, false, false),
      format!("{LOCAL_NOTE}\n\n{note}\n\n{chart_note}\n\nChart sales")
    );
    assert_eq!(
      turn_text(&project, "Chart sales", Guidance::Local, true, &iq::Prepared::default(), &chart, false, false),
      format!("{LOCAL_NOTE}\n\n{chart_note}\n\nChart sales")
    );
  }

  /// While the user has custom instructions, each message reminds Copilot of
  /// them, last of the notes, right before the user's own words.
  #[test]
  fn a_message_reminds_copilot_of_the_users_custom_instructions() {
    let project: StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "App", "path": "C:\\apps\\app", "addedAt": "2026-01-01T00:00:00.000Z"
    }))
    .unwrap();
    let work = iq::Prepared { ready: IqConfig { fabric: false, work: true }, unavailable: vec![] };
    let note = work.note().unwrap();
    assert_eq!(
      turn_text(&project, "Add a list", Guidance::Local, true, &work, &mcp::Prepared::default(), true, false),
      format!("{LOCAL_NOTE}\n\n{note}\n\n{CUSTOM_INSTRUCTIONS_NOTE}\n\nAdd a list")
    );
    assert!(CUSTOM_INSTRUCTIONS_NOTE.starts_with("[Fabricator: ") && CUSTOM_INSTRUCTIONS_NOTE.ends_with(']'));
    assert!(CUSTOM_INSTRUCTIONS_NOTE.contains(crate::services::agent_tools::FOLLOWED_INSTRUCTION_TOOL));
  }

  /// While the app's chat has supporting items on, each message says so, after
  /// the other notes, and names the tool that applies them.
  #[test]
  fn a_message_says_when_supporting_items_are_on() {
    let project: StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "App", "path": "C:\\apps\\app", "addedAt": "2026-01-01T00:00:00.000Z"
    }))
    .unwrap();
    let none = (iq::Prepared::default(), mcp::Prepared::default());
    assert_eq!(
      turn_text(&project, "Build a sales model", Guidance::Local, true, &none.0, &none.1, true, true),
      format!("{LOCAL_NOTE}\n\n{CUSTOM_INSTRUCTIONS_NOTE}\n\n{SUPPORTING_ITEMS_NOTE}\n\nBuild a sales model")
    );
    assert!(!turn_text(&project, "x", Guidance::Local, true, &none.0, &none.1, false, false).contains("Supporting items"));
    assert!(SUPPORTING_ITEMS_NOTE.contains(crate::services::supporting_items::tools::APPLY_TOOL));
  }

  #[test]
  fn a_tool_of_an_mcp_server_the_user_added_goes_by_its_own_name_and_the_servers() {
    let mut ctx = TurnCtx::new(false);
    ctx.mcp_servers = vec![("chart".into(), "Chart".into()), ("chart-2".into(), "Charts".into())];
    let events = collect(
      &[
        (
          "tool.execution_start",
          json!({"toolCallId":"t1","toolName":"chart-generate_bar_chart","mcpServerName":"chart","mcpToolName":"generate_bar_chart","arguments":{"title":"Sales"}}),
        ),
        // A runtime that doesn't name the server: by the tool's name, the longest id first.
        ("tool.execution_start", json!({"toolCallId":"t2","toolName":"chart-2-generate_pie_chart","arguments":{}})),
        (
          "tool.execution_start",
          json!({"toolCallId":"t3","toolName":"workiq-ask","mcpServerName":"workiq","mcpToolName":"ask","arguments":{"question":"Who owns billing?"}}),
        ),
      ],
      &mut ctx,
    );
    let tools: Vec<(String, Option<String>)> = events
      .into_iter()
      .filter_map(|e| match e {
        ChatEvent::ToolStart { tool } => Some((tool.title, tool.server)),
        _ => None,
      })
      .collect();
    assert_eq!(
      tools,
      [
        ("generate_bar_chart".to_string(), Some("Chart".to_string())),
        ("generate_pie_chart".to_string(), Some("Charts".to_string())),
        ("Who owns billing?".to_string(), None),
      ]
    );
  }

  #[test]
  fn delta_then_file_info_collects_files_and_flags() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[
        ("assistant.message_delta", json!({"messageId":"m1","deltaContent":"Hello"})),
        ("session.info", json!({"infoType":"file_created","message":"a.ts"})),
        ("session.info", json!({"infoType":"file_edited","message":"b.ts"})),
        // Duplicate path is ignored.
        ("session.info", json!({"infoType":"file_created","message":"a.ts"})),
        // Non-file info is ignored.
        ("session.info", json!({"infoType":"thinking","message":"hmm"})),
      ],
      &mut ctx,
    );
    assert!(ctx.saw_activity);
    assert_eq!(ctx.files_modified, vec!["a.ts".to_string(), "b.ts".to_string()]);
    assert_eq!(events.len(), 1);
    match &events[0] {
      ChatEvent::Delta { text } => assert_eq!(text, "Hello"),
      _ => panic!("expected delta"),
    }
  }

  /// The runtime reports only the files it creates, so the files a turn changed
  /// also come from its edits and patches that succeeded, in the project, once each.
  #[test]
  fn successful_edits_and_patches_are_the_files_a_turn_changed() {
    let mut ctx = TurnCtx::new(false);
    ctx.cwd = "C:\\apps\\todo".to_string();
    let start = |id: &str, tool: &str, args: Value| {
      ("tool.execution_start", json!({"toolCallId": id, "toolName": tool, "arguments": args}))
    };
    let end = |id: &str, success: bool| ("tool.execution_complete", json!({"toolCallId": id, "success": success}));
    let patch = "*** Begin Patch\n*** Update File: C:\\apps\\todo\\src\\App.tsx\n@@\n-a\n+b\n*** Add File: rayfin/rayfin.yml\n+x\n*** End Patch";
    collect(
      &[
        start("e1", "edit", json!({"path": "C:\\apps\\todo\\src\\App.tsx", "old_str": "a", "new_str": "b"})),
        end("e1", true),
        start("e2", "edit", json!({"path": "C:\\apps\\todo\\src\\Broken.tsx", "old_str": "x", "new_str": "y"})),
        end("e2", false),
        start("v1", "view", json!({"path": "C:\\apps\\todo\\src\\Read.tsx"})),
        end("v1", true),
        start("p1", "apply_patch", json!(patch)),
        end("p1", true),
        start("c1", "create", json!({"path": "c:\\Apps\\Todo\\src\\theme.ts", "file_text": "x"})),
        ("session.info", json!({"infoType": "file_created", "message": "C:\\apps\\todo\\src\\theme.ts"})),
        end("c1", true),
        // Copilot's own plan file isn't the app's.
        ("session.info", json!({"infoType": "file_created", "message": "C:\\Users\\me\\.copilot\\session-state\\s\\plan.md"})),
      ],
      &mut ctx,
    );
    assert_eq!(ctx.files_modified, ["src/App.tsx", "rayfin/rayfin.yml", "src/theme.ts"]);
  }

  /// In Autopilot the agent ends with `task_complete`, often with its summary
  /// only there: that summary is the answer when nothing was said after the
  /// last step, and isn't when a reply already is or the runtime wants more.
  #[test]
  fn an_autopilot_summary_is_the_answer_only_when_the_turn_has_none() {
    let reply = |events: &[ChatEvent]| -> String {
      events.iter().map(|e| match e { ChatEvent::Delta { text } => text.as_str(), _ => "" }).collect()
    };
    let steps = |closing: &str| {
      vec![
        ("assistant.message", json!({"messageId": "m1", "content": "Starting now.", "toolRequests": [{"name": "create"}]})),
        ("tool.execution_start", json!({"toolCallId": "c1", "toolName": "create", "arguments": {"path": "a.txt"}})),
        ("tool.execution_complete", json!({"toolCallId": "c1", "success": true})),
        ("assistant.message", json!({"messageId": "m2", "content": closing, "toolRequests": [{"name": "task_complete"}]})),
        ("tool.execution_start", json!({"toolCallId": "t1", "toolName": "task_complete", "arguments": {"summary": "Created a.txt."}})),
        ("tool.execution_complete", json!({"toolCallId": "t1", "success": true})),
      ]
    };
    let done = json!({"summary": "Created a.txt.", "success": true, "outcome": "completed"});

    let mut ctx = TurnCtx::new(false);
    let mut events = steps("");
    events.push(("session.task_complete", done.clone()));
    assert_eq!(reply(&collect(&events, &mut ctx)), "Starting now.\n\nCreated a.txt.");

    let mut ctx = TurnCtx::new(false);
    let mut events = steps("Your file is ready.");
    events.push(("session.task_complete", done));
    assert_eq!(reply(&collect(&events, &mut ctx)), "Starting now.\n\nYour file is ready.");

    let mut ctx = TurnCtx::new(false);
    let mut events = steps("");
    events.push(("session.task_complete", json!({"summary": "Created a.txt.", "success": false, "outcome": "continue"})));
    assert_eq!(reply(&collect(&events, &mut ctx)), "Starting now.");
  }

  #[test]
  fn an_event_with_an_empty_agent_id_is_the_main_agents() {
    let mut ctx = TurnCtx::new(false);
    let events = route(&[(Some(""), "assistant.message_delta", json!({"messageId": "m1", "deltaContent": "Done."}))], &mut ctx);
    assert!(matches!(events.as_slice(), [ChatEvent::Delta { text }] if text == "Done."));
    let flow = route_event(Some(""), "session.idle", &json!({}), &mut |_e: ChatEvent| {}, &mut ctx);
    assert!(matches!(flow, Flow::Stop));
  }

  #[test]
  fn only_whole_status_codes_read_as_transient() {
    assert!(TRANSIENT_RE.is_match("HTTP 503 Service Unavailable"));
    assert!(TRANSIENT_RE.is_match("the model returned 500"));
    assert!(!TRANSIENT_RE.is_match("The request has 15003 tokens, more than this model takes."));
    assert!(!TRANSIENT_RE.is_match("Error 5021: model not supported"));
  }

  #[test]
  fn session_idle_marks_result_and_stops() {
    let mut ctx = TurnCtx::new(false);
    let flow = map_event("session.idle", &json!({}), &mut |_e: ChatEvent| {}, &mut ctx);
    assert!(matches!(flow, Flow::Stop));
    assert!(ctx.saw_result);
  }

  #[test]
  fn a_response_with_neither_reply_nor_tool_call_is_an_empty_stop() {
    // gpt-oss garbled a grep call and the server dropped it: only reasoning came back.
    let dropped_call = json!({"messageId":"m3","content":"","toolRequests":[],"reasoningText":"Escape dot."});
    let mut ctx = TurnCtx::new(false);
    collect(&[
      ("assistant.message", json!({"messageId":"m1","content":"","toolRequests":[{"name":"grep"}]})),
      ("assistant.message", dropped_call.clone()),
      ("session.idle", json!({})),
    ], &mut ctx);
    assert!(ctx.ended_empty && ctx.saw_result);

    let mut ctx = TurnCtx::new(false);
    collect(&[
      ("assistant.message", dropped_call),
      ("assistant.message", json!({"messageId":"m4","content":"The cards are flat now.","toolRequests":[]})),
    ], &mut ctx);
    assert!(!ctx.ended_empty);
  }

  #[test]
  fn provider_errors_on_your_own_key_read_plainly_but_stay_raw_for_diagnostics() {
    let raw = "429 Request too large for gpt-6.1-sol in organization org-1 on tokens per min (TPM): Limit 30000, Requested 52000.";
    let mut ctx = TurnCtx::new(false);
    ctx.saw_activity = true;
    ctx.provider = Some(("OpenAI".into(), "GPT-6.1 Sol".into()));
    let events = collect(&[("session.error", json!({ "message": raw }))], &mut ctx);
    match &events[..] {
      [ChatEvent::Error { text }] => assert!(text.starts_with("This request is bigger than your OpenAI plan"), "{text}"),
      _ => panic!("expected one error"),
    }
    assert_eq!(ctx.errored.as_deref(), Some(raw));
    // A Copilot model's error is shown as is.
    let mut ctx = TurnCtx::new(false);
    ctx.saw_activity = true;
    let events = collect(&[("session.error", json!({ "message": raw }))], &mut ctx);
    assert!(matches!(&events[..], [ChatEvent::Error { text }] if text == raw));
  }

  #[test]
  fn session_error_emits_error_and_stops() {
    let mut ctx = TurnCtx::new(false);
    let mut events = vec![];
    let flow = {
      let mut sink = |e: ChatEvent| events.push(e);
      map_event("session.error", &json!({"message":"rate limit exceeded"}), &mut sink, &mut ctx)
    };
    assert!(matches!(flow, Flow::Stop));
    assert_eq!(ctx.errored.as_deref(), Some("rate limit exceeded"));
    assert_eq!(events.len(), 1);
    match &events[0] {
      ChatEvent::Error { text } => assert_eq!(text, "rate limit exceeded"),
      _ => panic!("expected error"),
    }
  }

  #[test]
  fn missing_session_before_work_is_deferred_for_recovery() {
    let mut ctx = TurnCtx::new(false);
    let mut events = Vec::new();
    let flow = map_event(
      "session.error", &json!({"message":"Session not found abc"}),
      &mut |event| events.push(event), &mut ctx,
    );
    assert!(matches!(flow, Flow::Stop));
    assert_eq!(ctx.errored.as_deref(), Some("Session not found abc"));
    assert!(events.is_empty());
  }

  #[test]
  fn missing_session_after_work_remains_an_error_not_a_replay() {
    let mut ctx = TurnCtx::new(false);
    ctx.saw_activity = true;
    let mut events = Vec::new();
    map_event(
      "session.error", &json!({"message":"Session not found abc"}),
      &mut |event| events.push(event), &mut ctx,
    );
    assert!(matches!(&events[..], [ChatEvent::Error { .. }]));
  }

  #[test]
  fn a_complete_non_streamed_reply_counts_as_work_before_recovery() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(&[
      ("assistant.message", json!({"messageId":"m1","content":"Work completed"})),
      ("session.error", json!({"message":"Session not found abc"})),
    ], &mut ctx);
    assert!(ctx.saw_activity);
    assert!(matches!(events.last(), Some(ChatEvent::Error { .. })));
  }

  #[test]
  fn assistant_message_only_emits_untyped_remainder() {
    let mut ctx = TurnCtx::new(false);
    // 5 chars already streamed as a delta; the full message adds " world".
    let events = collect(
      &[
        ("assistant.message_delta", json!({"messageId":"m1","deltaContent":"Hello"})),
        ("assistant.message", json!({"messageId":"m1","content":"Hello world"})),
      ],
      &mut ctx,
    );
    assert_eq!(events.len(), 2);
    match &events[1] {
      ChatEvent::Delta { text } => assert_eq!(text, " world"),
      _ => panic!("expected remainder delta"),
    }
  }

  #[test]
  fn new_message_inserts_blank_line_separator() {
    let mut ctx = TurnCtx::new(false);
    // Two distinct assistant messages in one turn must read as separate
    // paragraphs, not concatenated ("First thought.Second thought.").
    let events = collect(
      &[
        ("assistant.message", json!({"messageId":"m1","content":"First thought."})),
        ("assistant.message", json!({"messageId":"m2","content":"Second thought."})),
      ],
      &mut ctx,
    );
    let text: String = events
      .iter()
      .map(|e| match e {
        ChatEvent::Delta { text } => text.as_str(),
        _ => "",
      })
      .collect();
    assert_eq!(text, "First thought.\n\nSecond thought.");
  }

  #[test]
  fn same_message_deltas_are_not_separated() {
    let mut ctx = TurnCtx::new(false);
    // Multiple deltas for the same messageId stream as one continuous paragraph.
    let events = collect(
      &[
        ("assistant.message_delta", json!({"messageId":"m1","deltaContent":"Hel"})),
        ("assistant.message_delta", json!({"messageId":"m1","deltaContent":"lo"})),
      ],
      &mut ctx,
    );
    let text: String = events
      .iter()
      .map(|e| match e {
        ChatEvent::Delta { text } => text.as_str(),
        _ => "",
      })
      .collect();
    assert_eq!(text, "Hello");
  }

  #[test]
  fn tool_start_detects_deploy_and_titles() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[(
        "tool.execution_start",
        json!({"toolCallId":"t1","toolName":"shell","arguments":{"command":"npx rayfin up --json"}}),
      )],
      &mut ctx,
    );
    assert!(ctx.ran_deploy);
    assert!(ctx.saw_activity);
    match &events[0] {
      ChatEvent::ToolStart { tool } => {
        assert_eq!(tool.id, "t1");
        assert_eq!(tool.name, "shell");
        assert_eq!(tool.title, "npx rayfin up --json");
        assert!(matches!(tool.state, ChatToolState::Running));
      }
      _ => panic!("expected tool-start"),
    }
  }

  #[test]
  fn tool_complete_maps_success_and_output() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[(
        "tool.execution_complete",
        json!({"toolCallId":"t1","success":true,"result":{"content":"done"}}),
      )],
      &mut ctx,
    );
    match &events[0] {
      ChatEvent::ToolEnd { id, state, output, .. } => {
        assert_eq!(id, "t1");
        assert!(matches!(state, ChatToolState::Success));
        assert_eq!(output.as_deref(), Some("done"));
      }
      _ => panic!("expected tool-end"),
    }
  }

  #[test]
  fn tool_complete_maps_failure_to_error_message() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[(
        "tool.execution_complete",
        json!({"toolCallId":"t1","success":false,"error":{"code":"E","message":"boom"}}),
      )],
      &mut ctx,
    );
    match &events[0] {
      ChatEvent::ToolEnd { id, state, output, .. } => {
        assert_eq!(id, "t1");
        assert!(matches!(state, ChatToolState::Error));
        assert_eq!(output.as_deref(), Some("boom"));
      }
      _ => panic!("expected tool-end"),
    }
  }

  #[test]
  fn shell_tool_start_carries_its_command_and_edit_carries_its_path() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[
        (
          "tool.execution_start",
          json!({"toolCallId":"t1","toolName":"powershell","arguments":{"command":"npm run build","description":"Build the app"}}),
        ),
        (
          "tool.execution_start",
          json!({"toolCallId":"t2","toolName":"edit","arguments":{"path":"C:\\p\\src\\App.tsx","old_str":"a","new_str":"b"}}),
        ),
      ],
      &mut ctx,
    );
    match (&events[0], &events[1]) {
      (ChatEvent::ToolStart { tool: shell }, ChatEvent::ToolStart { tool: edit }) => {
        assert_eq!(shell.title, "Build the app");
        assert_eq!(shell.command.as_deref(), Some("npm run build"));
        assert!(shell.paths.is_none());
        assert_eq!(edit.title, "C:\\p\\src\\App.tsx");
        assert_eq!(edit.paths.as_deref(), Some(&["C:\\p\\src\\App.tsx".to_string()][..]));
        assert!(edit.command.is_none());
      }
      _ => panic!("expected two tool-starts"),
    }
  }

  #[test]
  fn edit_completion_forwards_the_diff_using_the_started_tool_name() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[
        ("tool.execution_start", json!({"toolCallId":"t1","toolName":"edit","arguments":{"path":"C:\\p\\a.ts"}})),
        (
          "tool.execution_complete",
          json!({"toolCallId":"t1","success":true,"result":{
            "content":"File C:\\p\\a.ts updated with changes.",
            "detailedContent":"\ndiff --git a/C:/p/a.ts b/C:/p/a.ts\n--- a/C:/p/a.ts\n+++ b/C:/p/a.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n"
          }}),
        ),
      ],
      &mut ctx,
    );
    match &events[1] {
      ChatEvent::ToolEnd { diff, added, removed, exit_code, .. } => {
        assert!(diff.as_deref().unwrap().starts_with("diff --git"));
        assert_eq!((*added, *removed), (Some(2), Some(1)));
        assert_eq!(*exit_code, None);
      }
      _ => panic!("expected tool-end"),
    }
  }

  #[test]
  fn partial_tool_output_streams_the_cumulative_tail_without_ansi() {
    let mut ctx = TurnCtx::new(false);
    // Real shell partials repeat the whole output so far.
    let events = collect(
      &[
        ("tool.execution_partial_result", json!({"toolCallId":"t1","partialOutput":"\n\u{1b}[32mvite\u{1b}[0m building\n"})),
        ("tool.execution_partial_result", json!({"toolCallId":"t1","partialOutput":""})),
        ("tool.execution_partial_result", json!({"toolCallId":"t1","partialOutput":"\nvite building\n✓ 42 modules\n"})),
      ],
      &mut ctx,
    );
    let shown: Vec<&str> = events
      .iter()
      .map(|e| match e {
        ChatEvent::ToolOutput { id, text } => {
          assert_eq!(id, "t1");
          text.as_str()
        }
        _ => panic!("expected tool-output"),
      })
      .collect();
    assert_eq!(shown, vec!["vite building\n", "vite building\n✓ 42 modules\n"]);
  }

  #[test]
  fn reasoning_streams_once_and_is_not_counted_as_activity() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(
      &[
        ("assistant.reasoning_delta", json!({"reasoningId":"r1","deltaContent":"Let me "})),
        ("assistant.reasoning_delta", json!({"reasoningId":"r1","deltaContent":"look"})),
        // The complete event only adds what the deltas missed.
        ("assistant.reasoning", json!({"reasoningId":"r1","content":"Let me look at App.tsx"})),
        ("assistant.reasoning", json!({"reasoningId":"r1","content":"Let me look at App.tsx"})),
        // A complete block that never streamed is emitted whole.
        ("assistant.reasoning", json!({"reasoningId":"r2","content":"Done thinking"})),
      ],
      &mut ctx,
    );
    let chunks: Vec<(String, String)> = events
      .iter()
      .map(|e| match e {
        ChatEvent::Reasoning { id, text } => (id.clone(), text.clone()),
        _ => panic!("expected reasoning"),
      })
      .collect();
    assert_eq!(
      chunks,
      vec![
        ("r1".to_string(), "Let me ".to_string()),
        ("r1".to_string(), "look".to_string()),
        ("r1".to_string(), " at App.tsx".to_string()),
        ("r2".to_string(), "Done thinking".to_string()),
      ]
    );
    assert!(!ctx.saw_activity);
  }

  #[test]
  fn map_sdk_mode_maps_known_wire_values() {
    assert_eq!(map_sdk_mode("interactive").as_deref(), Some("agent"));
    assert_eq!(map_sdk_mode("plan").as_deref(), Some("plan"));
    assert_eq!(map_sdk_mode("autopilot").as_deref(), Some("autopilot"));
    assert_eq!(map_sdk_mode("something_else"), None);
    assert_eq!(map_sdk_mode(""), None);
  }

  #[test]
  fn classify_plan_event_bridges_structural_events_only_in_plan_context() {
    // In a Plan-mode turn, both structural events are bridged.
    assert_eq!(classify_plan_event("session.todos_changed", true), PlanStructuralEvent::TodosChanged);
    assert_eq!(classify_plan_event("session.plan_changed", true), PlanStructuralEvent::PlanChanged);
    // In an ordinary Agent/Autopilot turn, the same events are general SDK
    // signals (not exclusive to Plan mode) and must NOT trigger an RPC
    // read/emit — they fall through to `Other` (→ `map_event`, which ignores
    // them) instead.
    assert_eq!(classify_plan_event("session.todos_changed", false), PlanStructuralEvent::Other);
    assert_eq!(classify_plan_event("session.plan_changed", false), PlanStructuralEvent::Other);
    // Unrelated event types are always `Other`, regardless of plan_context.
    assert_eq!(classify_plan_event("session.idle", true), PlanStructuralEvent::Other);
    assert_eq!(classify_plan_event("session.idle", false), PlanStructuralEvent::Other);
  }

  #[test]
  fn mode_changed_event_maps_new_mode_to_chat_event() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(&[("session.mode_changed", json!({"newMode":"plan","previousMode":"interactive"}))], &mut ctx);
    assert_eq!(events.len(), 1);
    match &events[0] {
      ChatEvent::ModeChanged { mode } => assert_eq!(mode, "plan"),
      _ => panic!("expected mode-changed"),
    }
  }

  #[test]
  fn mode_changed_event_drops_unknown_mode() {
    let mut ctx = TurnCtx::new(false);
    let events = collect(&[("session.mode_changed", json!({"newMode":"mystery"}))], &mut ctx);
    assert!(events.is_empty());
  }

  #[test]
  fn normalize_status_maps_known_variants_and_defaults_unknown_to_pending() {
    assert_eq!(normalize_status(Some("in_progress")), "in_progress");
    assert_eq!(normalize_status(Some("in-progress")), "in_progress");
    assert_eq!(normalize_status(Some("InProgress")), "in_progress");
    assert_eq!(normalize_status(Some("done")), "done");
    assert_eq!(normalize_status(Some("complete")), "done");
    assert_eq!(normalize_status(Some("completed")), "done");
    assert_eq!(normalize_status(Some("blocked")), "blocked");
    assert_eq!(normalize_status(Some("pending")), "pending");
    assert_eq!(normalize_status(Some("whatever")), "pending");
    assert_eq!(normalize_status(None), "pending");
  }

  #[test]
  fn normalize_todos_drops_blank_or_missing_ids() {
    let rows = vec![
      PlanSqlTodosRow {
        created_at: None,
        id: Some("t1".into()),
        title: Some("Do the thing".into()),
        description: None,
        status: Some("done".into()),
      },
      PlanSqlTodosRow { created_at: None, id: None, title: Some("orphaned".into()), description: None, status: None },
      PlanSqlTodosRow { created_at: None, id: Some("  ".into()), title: Some("blank id".into()), description: None, status: None },
    ];
    let (todos, deps) = normalize_todos(rows, vec![]);
    assert_eq!(todos.len(), 1);
    assert_eq!(todos[0].id, "t1");
    assert_eq!(todos[0].title, "Do the thing");
    assert_eq!(todos[0].status, "done");
    assert!(deps.is_empty());
  }

  #[test]
  fn normalize_todos_title_falls_back_to_description_then_id() {
    let rows = vec![
      PlanSqlTodosRow { created_at: None, id: Some("t1".into()), title: None, description: Some("desc only".into()), status: None },
      PlanSqlTodosRow { created_at: None, id: Some("t2".into()), title: Some("   ".into()), description: None, status: None },
      PlanSqlTodosRow {
        created_at: None,
        id: Some("t3".into()),
        title: Some("   ".into()),
        description: Some("   ".into()),
        status: None,
      },
    ];
    let (todos, _deps) = normalize_todos(rows, vec![]);
    assert_eq!(todos[0].title, "desc only");
    assert_eq!(todos[0].description.as_deref(), Some("desc only"));
    assert_eq!(todos[1].title, "t2");
    assert_eq!(todos[1].description, None);
    // Blank title AND blank description both fall back to the id.
    assert_eq!(todos[2].title, "t3");
    assert_eq!(todos[2].description, None);
  }

  #[test]
  fn normalize_todos_maps_dependencies() {
    let deps = vec![PlanSqlTodoDependency { todo_id: "t2".into(), depends_on: "t1".into() }];
    let (_todos, mapped) = normalize_todos(vec![], deps);
    assert_eq!(mapped.len(), 1);
    assert_eq!(mapped[0].todo_id, "t2");
    assert_eq!(mapped[0].depends_on, "t1");
  }

  #[test]
  fn sanitize_export_name_replaces_unsafe_chars_and_falls_back() {
    assert_eq!(sanitize_export_name("My Plan / v2?"), "My Plan - v2");
    assert_eq!(sanitize_export_name("  "), "plan");
    assert_eq!(sanitize_export_name("💥💥"), "plan");
    assert_eq!(sanitize_export_name("normal-name_1"), "normal-name_1");
  }

  #[test]
  fn dropped_paths_say_which_are_folders_and_skip_what_is_gone() {
    let dir = std::env::temp_dir().join(format!("fabricator-drop-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("Design docs")).unwrap();
    std::fs::write(dir.join("brief.md"), "# Brief").unwrap();
    let at = |name: &str| dir.join(name).to_string_lossy().to_string();
    let paths = vec![at("Design docs"), at("brief.md"), at("missing.md")];
    assert_eq!(
      inspect_paths(&paths),
      vec![ChatPathInfo { path: at("Design docs"), dir: true }, ChatPathInfo { path: at("brief.md"), dir: false }]
    );
    std::fs::remove_dir_all(dir).unwrap();
  }

  fn server(id: &str) -> McpServerEntry {
    McpServerEntry { id: id.into(), name: id.into(), ..Default::default() }
  }

  #[test]
  fn chat_defaults_are_saved_as_a_chat_keeps_them_with_each_plugin_once() {
    let plugins = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
    let saved = chat_defaults(
      ChatDefaults {
        model: Some(" claude-opus-5.5 ".into()),
        effort: Some("high".into()),
        auto_tier: Some("efficiency".into()),
        context_tier: Some("long_context".into()),
        plugins: plugins(&["mcp:chart", "fabric-iq", " fabric-iq ", "work-iq", "mcp:gone", "mcp:", "a-later-plugin"]),
        turn_timeout_hours: Some(48),
      },
      &[server("chart")],
    );
    assert_eq!(
      saved,
      ChatDefaults {
        model: Some("claude-opus-5.5".into()),
        effort: Some("high".into()),
        auto_tier: None,
        context_tier: Some("long_context".into()),
        plugins: plugins(&["mcp:chart", "fabric-iq", "work-iq"]),
        turn_timeout_hours: Some(MAX_TURN_HOURS),
      }
    );
    // On Auto, Copilot decides the effort; what Auto optimizes for stays.
    let auto = chat_defaults(
      ChatDefaults { model: Some("auto".into()), effort: Some("high".into()), auto_tier: Some("efficiency".into()), ..Default::default() },
      &[],
    );
    assert_eq!((auto.model, auto.effort, auto.auto_tier.as_deref()), (None, None, Some("efficiency")));
  }

  #[test]
  fn a_new_project_starts_with_the_chat_defaults_chat_offers_it() {
    let settings = |work_iq: bool| -> AppSettings {
      let mut settings: AppSettings = serde_json::from_value(json!({
        "theme": "dark",
        "experiments": { "workIq": work_iq },
        "chatDefaults": { "model": "gpt-6-sol", "effort": "xhigh", "plugins": ["work-iq", "fabric-iq", "mcp:chart", "mcp:gone"] }
      }))
      .unwrap();
      settings.mcp_servers = vec![server("chart")];
      settings
    };
    let (chat, plugins) = new_project_chat(&settings(true));
    assert_eq!((chat.model.as_deref(), chat.effort.as_deref()), (Some("gpt-6-sol"), Some("xhigh")));
    assert_eq!(plugins, ["work-iq", "fabric-iq", "mcp:chart"]);
    // Work IQ only while its experiment is on; an MCP server whenever it's added.
    assert_eq!(new_project_chat(&settings(false)).1, ["fabric-iq", "mcp:chart"]);
    // Without chat defaults, as before: Auto, with every plugin off.
    let (chat, plugins) = new_project_chat(&serde_json::from_value(json!({ "theme": "dark" })).unwrap());
    assert_eq!((chat, plugins), (ModelChoice::default(), Vec::<String>::new()));
  }

  #[test]
  fn a_turn_runs_for_chat_defaults_time_limit_else_five_hours() {
    let hours = |defaults: Value| turn_hours(&serde_json::from_value(json!({ "theme": "dark", "chatDefaults": defaults })).unwrap());
    assert_eq!(turn_hours(&serde_json::from_value(json!({ "theme": "dark" })).unwrap()), 5);
    assert_eq!(hours(json!({ "model": "gpt-6-sol" })), 5);
    assert_eq!(hours(json!({ "turnTimeoutHours": 8 })), 8);
    // A settings file edited by hand still gets a limit Chat defaults offers.
    assert_eq!((hours(json!({ "turnTimeoutHours": 0 })), hours(json!({ "turnTimeoutHours": 99 }))), (1, MAX_TURN_HOURS));
  }
}
