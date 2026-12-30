//! Shared GitHub Copilot SDK client + per-(project, thread) session manager.
//!
//! Replaces the one-shot `copilot -p … --output-format json` exec path. A single
//! long-lived [`Client`] spawns the bundled `copilot --server` (JSON-RPC); each
//! project/thread keeps a persistent [`Session`] keyed by its stored
//! `copilot_session_id`. On the first turn of a thread the session is **resumed**
//! by the runtime when available, else **created** with that id — preserving
//! conversation context across turns *and*
//! across app restarts, exactly like the old `--session-id <uuid>` reuse did.
//!
//! The Copilot CLI itself is shipped by the SDK's default `bundled-cli` feature
//! (embedded at build time, self-extracted on first use), so the app needs no
//! separate global install — users sign in through Fabricator.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use github_copilot_sdk::handler::{
  ApproveAllHandler, ExitPlanModeHandler, ExitPlanModeResult, PermissionHandler, PermissionResult, UserInputHandler,
  UserInputResponse,
};
use github_copilot_sdk::rpc::{
  AccountLogoutRequest, AuthInfo, AutoTierMetadata, PermissionDecision, PermissionDecisionDeniedByPermissionRequestHook,
};
use github_copilot_sdk::session::Session;
use github_copilot_sdk::types::{DeferMode, GetAuthStatusResponse, McpServerConfig};
use github_copilot_sdk::{
  CliProgram, Client, ClientOptions, Error as SdkError, ExitPlanModeData, IndexMap, MemoryConfiguration, Model,
  PermissionRequestData, PermissionRequestKind, RequestId, ResumeSessionConfig, SessionConfig, SessionEvent, SessionId,
  Tool, Transport,
};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use tauri::AppHandle;
use tokio::sync::{Mutex, OnceCell};

use crate::services::agent_skills::{self, Guidance};
use crate::services::emit::emit_chat_event;
use crate::services::exec;
use crate::services::iq::{Iq, IqConfig};
use crate::services::mcp::{self, McpServers};
use crate::services::store;
use crate::services::supporting_items::InChat;
use crate::state::PlanGate;
use crate::types::{ChatEvent, CopilotAuthStatus};

/// Application name reported to the CLI as User-Agent context.
const CLIENT_NAME: &str = "rayfin-fabricator";

/// The SDK's "auto" router pseudo-model id. Selecting Auto (no explicit project
/// model) resolves to this when creating a session, which otherwise starts on
/// the runtime's default model, and when switching a live or resumed session,
/// which otherwise keeps its last concrete model.
const AUTO_MODEL_ID: &str = "auto";
/// Runtime features every session turns on. Copilot lists what Auto can
/// optimize for, Copilot Fusion's effort levels among them, only with
/// `DYNAMIC_AUTO_TIERS`, and runs Fusion Max only with `HYDRAFUSION_PLAN_V2`.
/// The Copilot CLI gets both from GitHub's rollout, which reaches only a
/// trusted host, so Fabricator asks for them itself.
const FEATURE_FLAGS: [&str; 2] = ["DYNAMIC_AUTO_TIERS", "HYDRAFUSION_PLAN_V2"];
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);
const AUTH_RETRY_DELAY: Duration = Duration::from_millis(600);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// The runtime keeps a chat session's MCP sign-ins in memory only: the Fabric
/// IQ and Work IQ tokens Fabricator hands it (see `iq::IqAuth`), and the
/// sign-ins to MCP servers the user added (see `mcp::SessionAuth`).
const MCP_TOKEN_STORAGE: &str = "in-memory";

/// Stays English: the chat (copilotAuth.ts) and the security check match it.
pub const COPILOT_SIGN_IN_REQUIRED: &str =
  "GitHub Copilot is not signed in. Sign in to Copilot in Fabricator, then retry your message.";

/// A live session plus the model choice currently applied to it, so a turn only
/// issues a `set_model` RPC when the user actually changed it.
struct Entry {
  session: Arc<Session>,
  cwd: String,
  choice: ModelChoice,
  /// Revision of the provider registry (Your own API keys) the session was
  /// opened with; a different one (a key replaced, a model added) reopens it.
  registry_rev: Option<String>,
  /// The guidance the session was opened with; a different one (the app's
  /// backend moved between this computer and Fabric) reopens it.
  guidance: Option<Guidance>,
  /// The Fabric IQ and Work IQ plugins the session was opened with; turning one
  /// on or off reopens it.
  iq: IqConfig,
  /// The fingerprint of the user's MCP servers the session was opened with
  /// (see `McpServers::revision`); turning one on or off, or changing it,
  /// reopens it.
  mcp: String,
  /// The user's custom instructions the session was opened with; changing
  /// them reopens it, so each chat follows them from its next message.
  custom_instructions: Option<String>,
  /// What the session was opened with of supporting items (their tools and
  /// guidance, or the tool that asks to turn them on); a change reopens it.
  supporting_items: InChat,
}

/// Context window tiers (SDK `ContextTier`).
const CONTEXT_TIERS: [&str; 2] = ["default", "long_context"];

/// What a session runs: a model (`None` is Copilot's Auto router), its
/// reasoning effort, and, with Auto, what routing optimizes for, or, with a
/// model that offers several, its context window. Always normalized: on Auto,
/// Copilot also decides how hard the model thinks, so there's no effort.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModelChoice {
  pub model: Option<String>,
  pub effort: Option<String>,
  pub auto_tier: Option<String>,
  pub context_tier: Option<String>,
}

impl ModelChoice {
  pub fn new(
    model: Option<String>,
    effort: Option<String>,
    auto_tier: Option<String>,
    context_tier: Option<String>,
  ) -> Self {
    let model = concrete_model(&model);
    let context = context_tier
      .map(|t| t.trim().to_ascii_lowercase())
      .filter(|t| CONTEXT_TIERS.contains(&t.as_str()));
    ModelChoice {
      effort: if model.is_some() { norm_effort(&effort) } else { None },
      auto_tier: if model.is_none() { auto_tier_id(auto_tier) } else { None },
      context_tier: if model.is_some() { context } else { None },
      model,
    }
  }

  /// A model and effort, with no tiers.
  pub fn of(model: Option<String>, effort: Option<String>) -> Self {
    Self::new(model, effort, None, None)
  }
}

/// An Auto routing tier as Copilot advertises it (`"balance"`): an opaque id,
/// passed through unchanged when it looks like one.
fn auto_tier_id(tier: Option<String>) -> Option<String> {
  let tier = tier?.trim().to_string();
  let valid = !tier.is_empty()
    && tier.len() <= 64
    && tier.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
  valid.then_some(tier)
}

/// Lazily-started shared client and the per-thread session cache. Held in
/// [`crate::state::AppState`] for the app's lifetime; the spawned CLI server is
/// killed when the client drops at shutdown.
#[derive(Default)]
pub struct CopilotManager {
  engine: Mutex<Engine>,
  changing_auth: AtomicBool,
}

#[derive(Default)]
struct Engine {
  client: Option<Client>,
  sessions: HashMap<String, Entry>,
  generation: u64,
  /// The runtime said Copilot isn't signed in, so a session meant for Copilot
  /// runs on the user's own model without waiting on the account each time.
  /// Cleared when it says otherwise, and for a new runtime.
  signed_out: bool,
  #[cfg(test)]
  mock: bool,
}

pub struct TurnSession {
  pub session: Arc<Session>,
  pub recreated: bool,
}

pub struct CopilotAuthGuard<'a>(&'a AtomicBool);

impl Drop for CopilotAuthGuard<'_> {
  fn drop(&mut self) {
    self.0.store(false, Ordering::SeqCst);
  }
}

pub fn is_session_not_found(error: &str) -> bool {
  static RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\bsession(?:\s+[^\s:]+)?\s+(?:not found|does not exist)\b|\bunknown session\b").unwrap()
  });
  RE.is_match(error)
}

pub fn is_session_auth_missing(error: &str) -> bool {
  error.to_ascii_lowercase().contains("session was not created with authentication info")
}

pub fn is_recoverable_session_error(error: &str) -> bool {
  is_session_not_found(error) || is_session_auth_missing(error)
}

struct StopClientOnDrop(Client);

impl Drop for StopClientOnDrop {
  fn drop(&mut self) {
    self.0.force_stop();
  }
}

/// Normalize the project model: treat empty / `"auto"` as "no explicit model".
fn concrete_model(model: &Option<String>) -> Option<String> {
  model
    .as_deref()
    .map(str::trim)
    .filter(|m| !m.is_empty() && *m != "auto")
    .map(str::to_string)
}

/// The model id to create a session with or hand `set_model` for a live one:
/// the concrete model, or the SDK's `"auto"` router when the project has no
/// explicit model. Auto has to be named — a new session starts on the runtime's
/// default model otherwise, and a resumed one keeps its last concrete model.
fn set_model_target(model: &Option<String>) -> String {
  concrete_model(model).unwrap_or_else(|| AUTO_MODEL_ID.to_string())
}

/// Whether `choice` runs on one of the user's own models (Your own API keys),
/// which needs no Copilot sign-in.
fn is_own_model(choice: &ModelChoice) -> bool {
  choice.model.as_deref().is_some_and(crate::services::byok::is_provider_selection)
}

/// Whether a cached session can be reused as-is, or needs `set_model` re-applied.
#[derive(Debug, PartialEq, Eq)]
enum Sync {
  Reuse,
  Apply,
}

/// Decide how to reconcile a cached session against the choice a turn wants.
/// Any change — crucially including switching *to* Auto — needs [`Sync::Apply`],
/// because a live/resumed session keeps its last concrete model until `set_model`
/// says otherwise (see [`apply_options`]).
fn session_sync(current: &ModelChoice, wanted: &ModelChoice) -> Sync {
  if current == wanted { Sync::Reuse } else { Sync::Apply }
}

/// Normalize the effort string: treat empty as unset.
fn norm_effort(effort: &Option<String>) -> Option<String> {
  effort
    .as_deref()
    .map(str::trim)
    .filter(|e| !e.is_empty())
    .map(str::to_string)
}

/// Copilot's reasoning efforts, from the least thinking to the most.
const EFFORT_ORDER: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];

/// The effort for a model that offers some but names no default of its own:
/// Medium, or else the middle of what it offers. Left unset, Copilot runs such
/// a model with no reasoning effort at all. The model pickers show the same
/// default (`defaultEffort` in the renderer's copilotModels.ts).
pub fn fallback_effort(supported: &[String]) -> Option<String> {
  let mut offered: Vec<&str> = supported.iter().map(String::as_str).filter(|e| *e != "none").collect();
  if offered.contains(&"medium") {
    return Some("medium".to_string());
  }
  offered.sort_by_key(|e| EFFORT_ORDER.iter().position(|o| o == e).unwrap_or(EFFORT_ORDER.len()));
  offered.get(offered.len() / 2).map(|e| e.to_string())
}

/// `choice` with the effort it runs at: a Copilot model chosen without one,
/// that offers efforts but names no default, runs at [`fallback_effort`]. The
/// SDK caches Copilot's catalog, so this asks Copilot once per client. A model
/// on the user's own key gets its effort from its registry instead (see
/// [`with_own_key_effort`]).
async fn with_default_effort(client: &Client, choice: &ModelChoice) -> ModelChoice {
  let Some(model) = choice.model.as_deref().filter(|m| !m.contains('/')) else {
    return choice.clone();
  };
  if choice.effort.is_some() {
    return choice.clone();
  }
  let Ok(models) = client.list_models().await else {
    return choice.clone();
  };
  let Some(m) = models.iter().find(|m| m.id == model) else {
    return choice.clone();
  };
  if m.default_reasoning_effort.as_deref().is_some_and(|e| !e.trim().is_empty()) {
    return choice.clone();
  }
  let supported = m.supported_reasoning_efforts.clone().unwrap_or_default();
  ModelChoice { effort: fallback_effort(&supported), ..choice.clone() }
}

/// `choice` with the effort a model on the user's own key runs at: chosen
/// without one, a model that offers efforts but names no default runs at
/// [`fallback_effort`], as Copilot's own models do. Its registry knows them.
fn with_own_key_effort(choice: ModelChoice, byok: Option<&crate::services::byok::registry::ByokRegistry>) -> ModelChoice {
  if choice.effort.is_some() {
    return choice;
  }
  match choice.model.as_deref().and_then(|model| byok?.fallback_efforts.get(model)).cloned() {
    Some(effort) => ModelChoice { effort: Some(effort), ..choice },
    None => choice,
  }
}

/// Apply a model choice to a live session. Always switches — to the concrete
/// model, or back to the `"auto"` router — so returning to Auto after using a
/// named model actually takes effect (a live/resumed session keeps its last
/// model otherwise). The effort and tiers ride along on the switch.
///
/// A switch to a model always carries `reasoningEffort`, as `null` when unset:
/// omitting it keeps the session's previous effort, so moving from a model run
/// at "low" to one without reasoning effort failed ("Reasoning effort 'low' is
/// not supported"). Null resets it to the new model's default, which is what
/// the picker's default effort means. A switch to Auto carries none: Copilot
/// decides how hard Auto thinks, the switch drops the session's previous
/// effort, and Copilot Fusion's tiers refuse one, even `null` ("HydraFusion
/// models do not support reasoning effort"). On Auto, `autoTier` is always
/// sent, as `null` for Copilot's default routing: omitted, the runtime reuses
/// the tier chosen last. A runtime that rejects a tier (Auto routing tiers must
/// be enabled for the account) still gets the model switch. A model that names
/// no default effort gets Medium (see [`with_default_effort`]).
async fn apply_options(session: &Session, choice: &ModelChoice) -> Result<(), SdkError> {
  let choice = &with_default_effort(session.client(), choice).await;
  let mut params = serde_json::json!({
    "sessionId": session.id().as_str(),
    "modelId": set_model_target(&choice.model),
  });
  if choice.model.is_some() {
    params["reasoningEffort"] = serde_json::json!(choice.effort);
  } else {
    params["autoTier"] = serde_json::json!(choice.auto_tier);
  }
  if let Some(tier) = &choice.context_tier {
    params["contextTier"] = serde_json::json!(tier);
  }
  let tiered = params.get("autoTier").is_some() || params.get("contextTier").is_some();
  match session.client().call("session.model.switchTo", Some(params.clone())).await {
    Ok(_) => Ok(()),
    Err(e) if tiered && !e.is_transport_failure() => {
      log::warn!("switching the model with a tier failed ({e}); switching without it");
      if let Some(o) = params.as_object_mut() {
        o.remove("autoTier");
        o.remove("contextTier");
      }
      session.client().call("session.model.switchTo", Some(params)).await.map(|_| ())
    }
    Err(e) => Err(e),
  }
}

/// Bridges the SDK's `exit_plan_mode` and `ask_user` callbacks to the renderer.
/// When the agent (in Plan mode) finishes a plan and calls `exit_plan_mode`, the
/// SDK invokes [`handle`](ExitPlanModeHandler::handle): we emit a `plan-proposed`
/// chat event to the active turn's conversation, then block on a oneshot until
/// the user picks an action (via `chat_resolve_plan`) or the turn ends. The same
/// bridge answers `ask_user` questions via [`UserInputHandler`]. Plan-mode
/// turns (`TurnRoute::plan_context`) surface the question inside their Plan
/// artifact (`plan-question`); Agent-mode turns have no Plan card, so they
/// surface it as a standalone question card (`agent-question`). Either way it
/// emits the event and blocks until `chat_resolve_question` answers it or the
/// turn ends.
pub struct PlanModeHandler {
  app: AppHandle,
  gate: Arc<PlanGate>,
}

impl PlanModeHandler {
  pub fn new(app: AppHandle, gate: Arc<PlanGate>) -> Self {
    Self { app, gate }
  }
}

#[async_trait]
impl ExitPlanModeHandler for PlanModeHandler {
  async fn handle(&self, session_id: SessionId, data: ExitPlanModeData) -> ExitPlanModeResult {
    // No active turn for this session → approve so the agent isn't left hanging.
    let Some(route) = self.gate.route(session_id.as_str()) else {
      return ExitPlanModeResult::default();
    };
    let request_id = uuid::Uuid::new_v4().to_string();
    let rx = self.gate.register_pending_plan(session_id.as_str(), &request_id);
    emit_chat_event(
      &self.app,
      &route.project_id,
      &route.turn_id,
      ChatEvent::PlanProposed {
        request_id,
        summary: data.summary,
        plan_content: data.plan_content.unwrap_or_default(),
        actions: data.actions,
        recommended_action: data.recommended_action,
      },
    );
    // Block the runtime's RPC until the user decides (or the turn ends and the
    // sender is dropped, which we treat as "not approved").
    rx.await.unwrap_or(ExitPlanModeResult {
      approved: false,
      selected_action: None,
      feedback: None,
    })
  }
}

#[async_trait]
impl UserInputHandler for PlanModeHandler {
  async fn handle(
    &self,
    session_id: SessionId,
    question: String,
    choices: Option<Vec<String>>,
    allow_freeform: Option<bool>,
  ) -> Option<UserInputResponse> {
    // No active turn for this session → no answer available.
    let route = self.gate.route(session_id.as_str())?;
    // The CLI's `allowFreeform` is optional on the wire; default to allowed.
    let allow_freeform = allow_freeform.unwrap_or(true);
    let request_id = uuid::Uuid::new_v4().to_string();
    let rx = self.gate.register_pending_question(session_id.as_str(), &request_id, allow_freeform);
    // Plan-mode questions attach to the turn's Plan artifact card; Agent-mode
    // questions have no Plan card, so they surface as a standalone question card
    // (`agent-question`). Both block on the same gate and are answered by
    // `chat_resolve_question` (routed by `request_id`), so declining to bridge an
    // Agent-mode question — which left `ask_user` resolving to "no response" and
    // the agent guessing — is no longer necessary.
    let event = if route.plan_context {
      ChatEvent::PlanQuestion { request_id, question, choices, allow_freeform }
    } else {
      ChatEvent::AgentQuestion { request_id, question, choices, allow_freeform }
    };
    emit_chat_event(&self.app, &route.project_id, &route.turn_id, event);
    // Block until the user answers (via `chat_resolve_question`) or the turn
    // ends and the sender is dropped/rejected, which we treat as "no answer".
    rx.await.ok().flatten()
  }
}

/// Extras layered on top of the common session config (streaming, client name,
/// working directory, model, effort).
#[derive(Clone, Default)]
pub struct SessionOptions {
  /// Installed so Plan-mode turns surface their plan for approval (harmless for
  /// non-plan turns).
  pub exit_plan: Option<Arc<dyn ExitPlanModeHandler>>,
  /// Answers `ask_user` questions.
  pub user_input: Option<Arc<dyn UserInputHandler>>,
  /// Client-defined tools (Fabricator's in-process `fabricator_*` capabilities).
  pub tools: Vec<Tool>,
  /// Fabricator's build guidance for the session, as the set that fits the app
  /// (see `agent_skills::guidance_for`): the product-scoped skill and
  /// instruction directories, materialized under app-data and never in the
  /// repo, so it only ever appears in Fabricator-driven Build chat sessions.
  /// `None` for every other session.
  pub guidance: Option<Guidance>,
  /// Answers tool permission requests; `None` approves everything.
  pub permission: Option<Arc<dyn PermissionHandler>>,
  /// Built-in tools the agent must not use.
  pub excluded_tools: Vec<String>,
  /// Allowlist of built-in tools; `Some(vec![])` makes a tool-less session for
  /// one-shot generation, where tool schemas only add prompt size and latency.
  pub available_tools: Option<Vec<String>>,
  /// Providers on the user's own keys and their models, which the session can
  /// switch to. The runtime doesn't persist them, so they are re-supplied on
  /// every resume.
  pub byok: Option<crate::services::byok::registry::ByokRegistry>,
  /// The Fabric IQ and Work IQ plugins on in a Build chat: the MCP servers the
  /// session gets. Like the providers, they're re-supplied on every resume.
  pub iq: IqConfig,
  /// The MCP servers the user added that are on in a Build chat, or the one a
  /// check connects to. Re-supplied on every resume too.
  pub mcp: McpServers,
  /// The working directory holds someone else's files, such as a package being
  /// checked before it's imported: the session reads none of them as its own
  /// instructions, skills, hooks or settings, and keeps git and memory off.
  pub untrusted: bool,
  /// The user's custom instructions (Settings → Custom instructions). A Build
  /// chat (with `guidance`) gets them as one more instruction directory (see
  /// `agent_skills::custom_instructions_dir`).
  pub custom_instructions: Option<String>,
  /// A Build chat (with `guidance`) with supporting items on gets their
  /// instructions and skill too (see `agent_skills::supporting_items_dir`).
  pub supporting_items: InChat,
}

/* ----------------------------- Build chat sandbox ----------------------------- */

/// The folder where a project's local backend (rayfin-local) keeps its state:
/// the app's local database, its signing keys and the local values of its secrets.
const LOCAL_STATE_DIR: &str = ".rayfin-local";

/// The Build chat's local backend tool the denial points the agent at (see `agent_tools`).
const LOCAL_STATUS_TOOL: &str = "fabricator_local_status";

/// Git commands that only inspect or change the index, never a file's contents:
/// `git rm --cached` is how a tracked `.rayfin-local` leaves git (an Advisor fix).
static GIT_INDEX_ONLY: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)^\s*git(?:\.exe)?(?:\s+-[cC]\s+\S+|\s+--?[a-z][\w-]*(?:=\S+)?)*\s+(?:rm\s(?:.*\s)?--cached(?:\s|$)|check-ignore\b|ls-files\b|status\b)",
  )
  .unwrap()
});

/// Where one command of a shell line ends and the next begins.
static COMMAND_BREAK: Lazy<Regex> = Lazy::new(|| Regex::new(r"&&|\|\||[;|\r\n]").unwrap());

/// Whether `path` is in a `.rayfin-local` folder (the Advisor's and Help's
/// read-only sandboxes keep out of it the same way).
pub(crate) fn in_local_state(path: &str) -> bool {
  path.split(['/', '\\']).any(|part| part.eq_ignore_ascii_case(LOCAL_STATE_DIR))
}

/// Whether a command's text names something in a `.rayfin-local` folder.
fn names_local_state(command: &str) -> bool {
  command
    .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '=' | '(' | ')' | '<' | '>' | ',' | '{' | '}'))
    .any(in_local_state)
}

/// The permission request itself: nested under `permissionRequest` by current
/// runtimes, flat in older ones.
fn request_body(data: &PermissionRequestData) -> &Value {
  data.extra.get("permissionRequest").filter(|v| v.is_object()).unwrap_or(&data.extra)
}

fn request_kind(data: &PermissionRequestData) -> Option<String> {
  if let Some(kind) = request_body(data).get("kind").and_then(Value::as_str) {
    return Some(kind.to_string());
  }
  let kind = match data.kind.as_ref()? {
    PermissionRequestKind::Read => "read",
    PermissionRequestKind::Write => "write",
    PermissionRequestKind::Shell => "shell",
    _ => "other",
  };
  Some(kind.to_string())
}

/// The commands of a shell line: as the runtime parsed them, else split at
/// command breaks.
fn shell_segments(body: &Value) -> Vec<&str> {
  let full = body.get("fullCommandText").and_then(Value::as_str).unwrap_or_default();
  let parsed: Vec<&str> = body
    .get("commandSegments")
    .and_then(Value::as_array)
    .map(|segments| segments.iter().filter_map(|s| s.get("fullCommandText").and_then(Value::as_str)).collect())
    .unwrap_or_default();
  if parsed.is_empty() {
    COMMAND_BREAK.split(full).collect()
  } else {
    parsed
  }
}

/// Whether a shell command reaches into a `.rayfin-local` folder, by its text or
/// by the paths the runtime found in it (a glob, say). Git commands that only
/// touch the index may name the folder.
fn shell_reaches_local_state(body: &Value) -> bool {
  let segments = shell_segments(body);
  let (index_only, others): (Vec<&str>, Vec<&str>) = segments.into_iter().partition(|s| GIT_INDEX_ONLY.is_match(s));
  if others.iter().any(|s| names_local_state(s)) {
    return true;
  }
  let strings = |key: &str| -> Vec<String> {
    match body.get(key) {
      Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).map(str::to_string).collect(),
      Some(Value::Object(map)) => {
        map.iter().flat_map(|(k, v)| std::iter::once(k.clone()).chain(v.as_str().map(str::to_string))).collect()
      }
      _ => Vec::new(),
    }
  };
  let paths = strings("possiblePaths").into_iter().chain(strings("resolvedPaths"));
  paths.into_iter().any(|p| in_local_state(&p)) && !index_only.iter().any(|s| names_local_state(s))
}

/// Whether a permission request reads, writes or runs a command on something in
/// a `.rayfin-local` folder.
fn reaches_local_state(data: &PermissionRequestData) -> bool {
  let body = request_body(data);
  let text = |key: &str| body.get(key).and_then(Value::as_str);
  match request_kind(data).as_deref() {
    Some("read") => [text("path"), text("resolvedPath")].into_iter().flatten().any(in_local_state),
    Some("write") => [text("fileName"), text("resolvedPath")].into_iter().flatten().any(in_local_state),
    Some("shell") => shell_reaches_local_state(body),
    _ => false,
  }
}

/// The Fabric and Power BI REST APIs: their public hosts, and the regional
/// clusters long-running operations send callers to; and OneLake, where
/// lakehouses' files and tables are, on its global host or an organization's.
static FABRIC_API: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)\b(?:api\.fabric\.microsoft\.com|api\.powerbi\.com|[a-z0-9-]+\.analysis(?:-df)?\.windows\.net|(?:[a-z0-9-]+-)?onelake\.(?:dfs|blob)\.fabric\.microsoft\.com)\b",
  )
  .unwrap()
});

/// Tools that write to storage, which OneLake is: AzCopy, and the Azure CLI's
/// storage commands that upload, change or delete.
static STORAGE_WRITE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)^\s*(?:&\s*)?\S*?azcopy(?:\.exe)?\s+(?:copy|cp|sync|rm|remove|make)\b|\baz(?:\.cmd|\.exe)?\s+storage\s+(?:fs|blob|file|directory)\b.*\b(?:upload|upload-batch|delete|delete-batch|create|move|rename|set|sync)\b",
  )
  .unwrap()
});

/// A command aimed at OneLake.
static ONELAKE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\bonelake\b").unwrap());

/// Calls to those APIs that only read, though they're POSTs: a definition, a DAX query.
static READ_ONLY_POST: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"(?i)/(?:getDefinition|executeQueries|executeDaxQueries)\b").unwrap());

/// How shell commands send a request that changes something: the tool, and
/// what makes its request change something.
static WRITE_REQUESTS: Lazy<Vec<(Regex, Regex)>> = Lazy::new(|| {
  let write = "(?:post|put|patch|delete)";
  [
    (r"(?i)\baz(?:\.cmd|\.exe)?\s+rest\b", format!(r#"(?i)(?:^|\s)(?:--method|-m)(?:\s+|=)["']?{write}\b"#)),
    (
      r"(?i)\bcurl(?:\.exe)?\b",
      format!(
        r#"(?i)(?:^|\s)(?:-X|--request)(?:\s*|=)["']?{write}\b|(?:^|\s)-[dFT](?:\s|=|@|'|"|\{{|$)|(?:^|\s)--(?:data(?:-raw|-binary|-urlencode|-ascii)?|json|form|upload-file)(?:\s|=|$)"#
      ),
    ),
    (r"(?i)\bwget(?:\.exe)?\b", format!(r#"(?i)--(?:post|body)-(?:data|file)\b|--method[=\s]+["']?{write}\b"#)),
    (
      r"(?i)\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b",
      format!(r#"(?i)(?:^|\s)-(?:Me|Met|Meth|Metho|Method)(?:\s+|:)["']?{write}\b"#),
    ),
    // A script one-liner (`python -c`, `node -e`).
    (
      r".",
      format!(r#"(?i)\b(?:requests|httpx|session|axios|client|http)\.{write}\s*\(|\bmethod\s*[:=]\s*["']{write}["']"#),
    ),
  ]
  .into_iter()
  .map(|(tool, how)| (Regex::new(tool).unwrap(), Regex::new(&how).unwrap()))
  .collect()
});

/// The Fabric CLI's commands that change something.
static FABRIC_CLI_WRITE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r#"(?i)^\s*(?:&\s*)?["']?fab(?:\.exe)?["']?\s+(?:(?:mkdir|create|rm|del|delete|set|import|mv|move|cp|copy|ln|assign|unassign|start|stop)\b|(?:label|acl)\s+set\b|api\b.*(?:-X|--method)\s+["']?(?:post|put|patch|delete)\b)"#,
  )
  .unwrap()
});

/// Whether a shell command creates, changes or deletes something in Fabric or
/// Power BI itself: a request that writes to their APIs, from `az rest`,
/// `curl`, `wget`, PowerShell or a script one-liner, or a Fabric CLI command
/// that changes something. Requests that only read pass, the POSTs that only
/// read (a definition, a DAX query) among them. Chat creates and changes
/// supporting items only through their tools, after the user approves.
fn shell_writes_fabric(body: &Value) -> bool {
  let segments = shell_segments(body);
  if segments.iter().any(|s| FABRIC_CLI_WRITE.is_match(s)) {
    return true;
  }
  let full = body.get("fullCommandText").and_then(Value::as_str).unwrap_or_default();
  if ONELAKE.is_match(full) && segments.iter().any(|s| STORAGE_WRITE.is_match(s)) {
    return true;
  }
  if !FABRIC_API.is_match(full) || READ_ONLY_POST.is_match(full) {
    return false;
  }
  segments.iter().any(|s| WRITE_REQUESTS.iter().any(|(tool, how)| tool.is_match(s) && how.is_match(s)))
}

/// What the agent is told when it tries to write to Fabric from the shell.
fn fabric_write_denial(supporting: InChat) -> PermissionResult {
  let message = match supporting {
    InChat::On => {
      "Fabricator doesn't let chat create, change, run or delete Fabric or Power BI items, or OneLake files, with \
       commands, scripts or API calls. To create or change a supporting semantic model, lakehouse or notebook, or \
       load files into a lakehouse's tables, define it in supporting-items/ and apply it with \
       fabricator_apply_supporting_items; to run a supporting notebook, call fabricator_run_supporting_notebook. Both \
       ask the user first. Requests that only read are fine."
    }
    InChat::Off => {
      "Fabricator doesn't let chat create, change, run or delete Fabric or Power BI items, or OneLake files, with \
       commands, scripts or API calls, so don't try it another way. To build a semantic model, lakehouse or notebook \
       the app relies on, call fabricator_turn_on_supporting_items, which asks the user to turn on supporting items; \
       chat then creates it with their approval. Requests that only read are fine."
    }
    InChat::Unavailable => {
      "Fabricator doesn't let chat create, change, run or delete Fabric or Power BI items, or OneLake files, with \
       commands, scripts or API calls, so don't try it another way. Tell the user what the item should be. \
       Fabricator's Supporting items, which create the semantic models, lakehouses and notebooks an app relies on \
       with the user's approval, aren't available in team apps."
    }
  };
  PermissionDecision::DeniedByPermissionRequestHook(PermissionDecisionDeniedByPermissionRequestHook {
    // Fails only this call: the turn carries on.
    interrupt: Some(false),
    message: Some(message.into()),
    ..Default::default()
  })
  .into()
}

/// What the agent is told when it reaches into `.rayfin-local`.
fn local_state_denial(local_tools: bool) -> PermissionResult {
  let mut message = String::from(
    "Fabricator keeps this app's local data in `.rayfin-local`: its database, signing keys and the local values of \
     its secrets. That folder is off limits, so don't read, change or delete anything in it.",
  );
  if local_tools {
    message.push_str(
      " Use `fabricator_local_status` for the local backend's state, errors and output, and `fabricator_local_call` \
       to read or change the app's data through its own API.",
    );
  }
  PermissionDecision::DeniedByPermissionRequestHook(PermissionDecisionDeniedByPermissionRequestHook {
    // Fails only this call: the turn carries on.
    interrupt: Some(false),
    message: Some(message),
    ..Default::default()
  })
  .into()
}

/// What the agent is told when it calls a Fabric IQ or Work IQ tool it may not use.
fn iq_denial() -> PermissionResult {
  PermissionDecision::DeniedByPermissionRequestHook(PermissionDecisionDeniedByPermissionRequestHook {
    // Fails only this call: the turn carries on.
    interrupt: Some(false),
    message: Some(
      "Fabricator lets this chat use Fabric IQ and Work IQ only to read, and only while their plugins are on in \
       the chat, so this tool isn't available. Don't try to do this another way."
        .into(),
    ),
    ..Default::default()
  })
  .into()
}

/// What the agent is told when it calls a tool of an MCP server the user added
/// that doesn't only read, where chat may only read: a server the user made
/// read-only, or any in a team app.
fn mcp_denial(team: bool) -> PermissionResult {
  let why = if team {
    "In a team app, Fabricator lets chat use only the tools of an MCP server that only read"
  } else {
    "The user lets this chat use only the tools of this MCP server that only read"
  };
  PermissionDecision::DeniedByPermissionRequestHook(PermissionDecisionDeniedByPermissionRequestHook {
    // Fails only this call: the turn carries on.
    interrupt: Some(false),
    message: Some(format!(
      "{why}, and this one can change things, so it isn't available. Don't try to do this another way."
    )),
    ..Default::default()
  })
  .into()
}

/// The Build chat's permission policy. The chat never reads or changes the
/// local backend's state in `.rayfin-local`, which Fabricator manages, never
/// writes to Fabric or Power BI from the shell (supporting items have their own
/// tools), uses Fabric IQ and Work IQ only to read, and uses only the read-only
/// tools of an MCP server the user made read-only, and of every MCP server in a
/// team app. Every other request goes to `inner`: a team project's guardrails,
/// or approval.
struct BuildChatPolicy {
  inner: Arc<dyn PermissionHandler>,
  /// The session has the local backend tools, for the denial to point at.
  local_tools: bool,
  /// What the session has of supporting items, for the denial to point at.
  supporting_items: InChat,
  /// The plugins on in the project's chat now: chat can turn Fabric IQ on as it
  /// works, and its tools are then there in the same session. `None` once the
  /// project is gone.
  plugins_now: PluginsNow,
  /// The plugins that were on when the session opened.
  iq: IqConfig,
  mcp: mcp::Permits,
}

/// Reads the plugins on in a project's chat.
type PluginsNow = Arc<dyn Fn() -> Option<IqConfig> + Send + std::marker::Sync>;

impl BuildChatPolicy {
  fn iq_now(&self) -> IqConfig {
    (self.plugins_now)().unwrap_or(self.iq)
  }
}

#[async_trait]
impl PermissionHandler for BuildChatPolicy {
  async fn handle(&self, session_id: SessionId, request_id: RequestId, data: PermissionRequestData) -> PermissionResult {
    if request_kind(&data).as_deref() == Some("mcp") {
      let body = request_body(&data);
      let field = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or_default();
      if self.iq_now().permits(field("serverName"), field("toolName")) == Some(false) {
        log::info!("Build chat: declined {} tool {}", field("serverName"), field("toolName"));
        return iq_denial();
      }
      let read_only = body.get("readOnly").and_then(Value::as_bool).unwrap_or(false);
      if self.mcp.permits(field("serverName"), read_only) == Some(false) {
        log::info!("Build chat: declined {} tool {}, which isn't read-only", field("serverName"), field("toolName"));
        return mcp_denial(self.mcp.team);
      }
    }
    if reaches_local_state(&data) {
      log::info!("Build chat: declined a {} request in .rayfin-local", request_kind(&data).unwrap_or_else(|| "unknown".into()));
      return local_state_denial(self.local_tools);
    }
    if request_kind(&data).as_deref() == Some("shell") && shell_writes_fabric(request_body(&data)) {
      log::info!("Build chat: declined a shell command that writes to Fabric");
      return fabric_write_denial(self.supporting_items);
    }
    self.inner.handle(session_id, request_id, data).await
  }
}

/// The permission policy of a project's Build chat session with `tools`.
fn build_chat_policy(project_id: &str, tools: &[Tool], iq: IqConfig, mcp: mcp::Permits) -> Arc<dyn PermissionHandler> {
  // Team projects may not deploy, push or merge from chat (see team::guard).
  let inner = crate::services::team::guard::chat_policy(project_id).unwrap_or_else(|| Arc::new(ApproveAllHandler));
  let local_tools = tools.iter().any(|t| t.name == LOCAL_STATUS_TOOL);
  let has = |name: &str| tools.iter().any(|t| t.name == name);
  let supporting_items = if has(crate::services::supporting_items::tools::APPLY_TOOL) {
    InChat::On
  } else if has(crate::services::supporting_items::tools::TURN_ON_TOOL) {
    InChat::Off
  } else {
    InChat::Unavailable
  };
  let project_id = project_id.to_string();
  let plugins_now: PluginsNow = Arc::new(move || {
    store::find_project(&project_id).map(|project| IqConfig::for_project(&project, &store::get_settings()))
  });
  Arc::new(BuildChatPolicy { inner, local_tools, supporting_items, plugins_now, iq, mcp })
}

/// The project folders that hold its own skills (`<skill>/SKILL.md`): the
/// templates' `.agents/skills`, and `.github/skills`.
const PROJECT_SKILL_DIRS: [&str; 2] = [".agents/skills", ".github/skills"];
const USER_SKILL_DIRS: [&str; 2] = [".agents/skills", ".copilot/skills"];

/// The skill directories of a Build chat session in `cwd`: Fabricator's set
/// first, so its guidance comes before a project skill of the same name, with
/// the supporting items set when they're on, then the project's own and the
/// user's home-folder skills that exist.
/// A session that names its skill directories loads only those, so without them
/// the project's skills (such as the templates' capability router) aren't found.
fn skill_directories(guidance: Guidance, supporting_items: bool, cwd: &Path) -> Vec<PathBuf> {
  skill_directories_with_home(guidance, supporting_items, cwd, &crate::services::paths::home_dir())
}

fn skill_directories_with_home(guidance: Guidance, supporting_items: bool, cwd: &Path, home: &Path) -> Vec<PathBuf> {
  let mut dirs = vec![agent_skills::skills_dir(guidance)];
  if supporting_items {
    dirs.push(agent_skills::supporting_items_dir().join("skills"));
  }
  dirs.extend(PROJECT_SKILL_DIRS.iter().map(|dir| cwd.join(dir)).filter(|dir| dir.is_dir()));
  for dir in USER_SKILL_DIRS.iter().map(|dir| home.join(dir)).filter(|dir| dir.is_dir()) {
    if !dirs.contains(&dir) {
      dirs.push(dir);
    }
  }
  dirs
}

/// The instruction directories of a Build chat session: Fabricator's set, the
/// supporting items set when they're on, and the user's custom instructions
/// when they have some.
fn instruction_directories(guidance: Guidance, supporting_items: bool, custom: Option<&str>) -> Vec<PathBuf> {
  let mut dirs = vec![agent_skills::instructions_dir(guidance)];
  if supporting_items {
    dirs.push(agent_skills::supporting_items_dir().join("instructions"));
  }
  dirs.extend(agent_skills::custom_instructions_dir(custom));
  dirs
}

/// The MCP servers a session gets: Fabric IQ and Work IQ while their plugins
/// are on, and the servers the user added that are on.
fn session_mcp_servers(opts: &SessionOptions) -> IndexMap<String, McpServerConfig> {
  let mut servers = opts.iq.servers();
  servers.extend(opts.mcp.servers());
  servers
}

/// Whether Fabricator answers the session's MCP sign-ins: when it has servers,
/// and in every Build chat, which can turn Fabric IQ on as it works.
fn answers_mcp_sign_in(opts: &SessionOptions, servers: &IndexMap<String, McpServerConfig>) -> bool {
  !servers.is_empty() || opts.guidance.is_some()
}

/// The runtime features a session turns on ([`FEATURE_FLAGS`]). They go with
/// every resume too: a runtime that restarted doesn't remember them.
fn feature_flags() -> HashMap<String, bool> {
  FEATURE_FLAGS.iter().map(|flag| (flag.to_string(), true)).collect()
}

/// A Build chat's own tools, each in the agent's tool list from the start. A
/// deferred tool is only found by searching for it, and tool search puts it in
/// a namespace that the runtime can drop when it sends the conversation again
/// on a later turn; every turn after that fails with "Missing namespace for
/// function_call" (issue #103, github/copilot-cli#5400). A listed tool has no
/// namespace, so the calls a chat already made to one go through again too.
fn always_listed(tools: Vec<Tool>) -> Vec<Tool> {
  tools.into_iter().map(|tool| tool.with_defer(DeferMode::Never)).collect()
}

/// Ask the runtime to resume, or create a session bound to `session_id`,
/// streaming enabled, scoped to `cwd`, with the extras in `opts`.
async fn open_session(
  client: &Client,
  cwd: &str,
  session_id: &str,
  choice: &ModelChoice,
  opts: &SessionOptions,
  resume: bool,
) -> Result<TurnSession, SdkError> {
  let choice = &with_default_effort(client, choice).await;
  let handler: Arc<dyn PermissionHandler> = opts.permission.clone().unwrap_or_else(|| Arc::new(ApproveAllHandler));
  let sid = SessionId::new(session_id.to_string());
  let cwd_pb = PathBuf::from(cwd);
  let mcp_servers = session_mcp_servers(opts);

  let mut recreated = false;
  if resume {
    let mut cfg = ResumeSessionConfig::new(sid.clone())
      .with_streaming(true)
      .with_client_name(CLIENT_NAME)
      .with_working_directory(cwd_pb.clone())
      .with_permission_handler(handler.clone())
      .with_feature_flags(feature_flags());
    if !mcp_servers.is_empty() {
      cfg = cfg.with_mcp_servers(mcp_servers.clone());
    }
    if answers_mcp_sign_in(opts, &mcp_servers) {
      cfg = cfg.with_mcp_oauth_token_storage(MCP_TOKEN_STORAGE).with_mcp_auth_handler(Arc::new(mcp::SessionAuth));
    }
    if let Some(guidance) = opts.guidance {
      cfg = cfg
        .with_enable_skills(true)
        .with_skill_directories(skill_directories(guidance, opts.supporting_items.on(), &cwd_pb))
        .with_instruction_directories(instruction_directories(guidance, opts.supporting_items.on(), opts.custom_instructions.as_deref()));
    }
    if !opts.tools.is_empty() {
      cfg = cfg.with_tools(opts.tools.clone());
    }
    if !opts.excluded_tools.is_empty() {
      cfg = cfg.with_excluded_tools(opts.excluded_tools.clone());
    }
    if let Some(tools) = &opts.available_tools {
      cfg = cfg.with_available_tools(tools.clone());
    }
    if let Some(h) = opts.exit_plan.clone() {
      cfg = cfg.with_exit_plan_mode_handler(h);
    }
    if let Some(h) = opts.user_input.clone() {
      cfg = cfg.with_user_input_handler(h);
    }
    if let Some(byok) = &opts.byok {
      cfg = cfg.with_providers(byok.providers.clone()).with_models(byok.models.clone());
    }
    if opts.untrusted {
      cfg = cfg
        .with_skip_custom_instructions(true)
        .with_enable_config_discovery(false)
        .with_enable_on_demand_instruction_discovery(false)
        .with_enable_skills(false)
        .with_enable_file_hooks(false)
        .with_enable_host_git_operations(false)
        .with_memory(MemoryConfiguration::disabled());
    }
    // No effort here: the runtime checks one against the model the session
    // last ran on, which may take none or be gone (a provider since removed).
    // The effort goes with the model in `apply_options`, just below.
    match client.resume_session(cfg).await {
      Ok(session) => {
        if let Err(e) = apply_options(&session, choice).await {
          if e.is_transport_failure() || is_session_not_found(&e.to_string()) {
            return Err(e);
          }
          log::warn!("failed to reconcile model on resumed Copilot session: {e}");
        }
        return Ok(TurnSession { session: Arc::new(session), recreated: false });
      }
      Err(e) if is_session_not_found(&e.to_string()) => {
        // Directory existence is not authoritative: the CLI may have pruned
        // state, changed its storage layout, or use a custom config directory.
        log::info!("Copilot session {session_id} is unavailable; creating it");
        recreated = true;
      }
      Err(e) => return Err(e),
    }
  }
  let mut cfg = SessionConfig::default()
    .with_session_id(sid)
    .with_streaming(true)
    .with_client_name(CLIENT_NAME)
    .with_working_directory(cwd_pb)
    .with_permission_handler(handler)
    .with_feature_flags(feature_flags());
  if !mcp_servers.is_empty() {
    cfg = cfg.with_mcp_servers(mcp_servers.clone());
  }
  if answers_mcp_sign_in(opts, &mcp_servers) {
    cfg = cfg.with_mcp_oauth_token_storage(MCP_TOKEN_STORAGE).with_mcp_auth_handler(Arc::new(mcp::SessionAuth));
  }
  if let Some(guidance) = opts.guidance {
    cfg = cfg
      .with_enable_skills(true)
      .with_skill_directories(skill_directories(guidance, opts.supporting_items.on(), Path::new(cwd)))
      .with_instruction_directories(instruction_directories(guidance, opts.supporting_items.on(), opts.custom_instructions.as_deref()));
  }
  if !opts.tools.is_empty() {
    cfg = cfg.with_tools(opts.tools.clone());
  }
  if !opts.excluded_tools.is_empty() {
    cfg = cfg.with_excluded_tools(opts.excluded_tools.clone());
  }
  if let Some(tools) = &opts.available_tools {
    cfg = cfg.with_available_tools(tools.clone());
  }
  if let Some(h) = opts.exit_plan.clone() {
    cfg = cfg.with_exit_plan_mode_handler(h);
  }
  if let Some(h) = opts.user_input.clone() {
    cfg = cfg.with_user_input_handler(h);
  }
  if let Some(byok) = &opts.byok {
    cfg = cfg.with_providers(byok.providers.clone()).with_models(byok.models.clone());
  }
  if opts.untrusted {
    cfg = cfg
      .with_skip_custom_instructions(true)
      .with_enable_config_discovery(false)
      .with_enable_on_demand_instruction_discovery(false)
      .with_enable_skills(false)
      .with_enable_file_hooks(false)
      .with_enable_host_git_operations(false)
      .with_memory(MemoryConfiguration::disabled());
  }
  cfg.reasoning_effort = choice.effort.clone();
  // Auto is named too: a session created without a model starts on the
  // runtime's default model, not the Auto router, and keeps it for the thread.
  cfg = cfg.with_model(set_model_target(&choice.model));
  let session = match client.create_session(cfg.clone()).await {
    Ok(session) => session,
    // The runtime checks the model on create; one without Auto for this
    // account still opens the session, on its default model.
    Err(e) if choice.model.is_none() && !e.is_transport_failure() => {
      log::warn!("Copilot couldn't start a session on Auto ({e}); starting it on its default model");
      cfg.model = None;
      client.create_session(cfg).await?
    }
    Err(e) => return Err(e),
  };
  // Tiers go on with a switch rather than in the config, so a runtime that
  // rejects one still opens the session (see `apply_options`).
  if choice.auto_tier.is_some() || choice.context_tier.is_some() {
    if let Err(e) = apply_options(&session, choice).await {
      if e.is_transport_failure() {
        return Err(e);
      }
      log::warn!("failed to apply the model tier on a new Copilot session: {e}");
    }
  }
  Ok(TurnSession { session: Arc::new(session), recreated })
}
/// Map an SDK [`Model`] to the renderer DTO, dropping models disabled by org
/// policy. The policy state enum isn't re-exported by the SDK, so we compare its
/// serialized wire string (`"disabled"`) instead of naming the variant.
fn map_model(m: &Model) -> Option<crate::types::CopilotModel> {
  // Copilot returns an `auto` pseudo-model first; the renderer already offers a
  // synthetic "Auto (recommended)" entry, so drop this to avoid a duplicate.
  if m.id.eq_ignore_ascii_case("auto") {
    return None;
  }
  let disabled = m.policy.as_ref().is_some_and(|p| {
    serde_json::to_value(&p.state)
      .ok()
      .and_then(|v| v.as_str().map(|s| s == "disabled"))
      .unwrap_or(false)
  });
  if disabled {
    return None;
  }
  Some(crate::types::CopilotModel {
    id: m.id.clone(),
    name: m.name.clone(),
    supported_reasoning_efforts: m.supported_reasoning_efforts.clone().unwrap_or_default(),
    default_reasoning_effort: m.default_reasoning_effort.clone(),
    category: m.model_picker_category.as_ref().and_then(wire_str),
    price_category: m.model_picker_price_category.as_ref().and_then(wire_str),
    vision: m.capabilities.supports.as_ref().and_then(|s| s.vision).unwrap_or(false),
    vendor: m.vendor.clone(),
    context_tiers: context_tiers(m),
    byok: None,
  })
}

/// The context windows a model offers, with their sizes (prompt budget plus
/// output), when there is more than one. Copilot models carry the long-context
/// tier in their token pricing; other providers advertise their tiers.
fn context_tiers(m: &Model) -> Vec<crate::types::ContextTierOption> {
  let prices = m.billing.as_ref().and_then(|b| b.token_prices.as_ref());
  let long = prices.and_then(|p| p.long_context.as_ref());
  let names: Vec<String> = match &m.supported_context_tiers {
    Some(tiers) => tiers.clone(),
    None if long.is_some() => vec!["default".into(), "long_context".into()],
    None => Vec::new(),
  };
  let output = m.capabilities.limits.as_ref().and_then(|l| l.max_output_tokens).unwrap_or(0).max(0) as u64;
  let prompt = |tier: &str| -> Option<i64> {
    match tier {
      "default" => prices
        .and_then(|p| p.max_prompt_tokens)
        .or_else(|| m.capabilities.limits.as_ref().and_then(|l| l.max_prompt_tokens)),
      "long_context" => long.and_then(|l| l.max_prompt_tokens),
      _ => None,
    }
  };
  let tiers: Vec<crate::types::ContextTierOption> = names
    .iter()
    .filter_map(|tier| {
      let tokens = prompt(tier).filter(|p| *p > 0)? as u64 + output;
      Some(crate::types::ContextTierOption { tier: tier.clone(), tokens })
    })
    .collect();
  if tiers.len() > 1 { tiers } else { Vec::new() }
}

/// Copilot's Auto routing metadata as the picker's options: its `auto`
/// preferences and Copilot Fusion's effort levels, in Copilot's order, less
/// those Copilot keeps out of pickers. `None` when it offers none.
fn map_auto_tiers(meta: AutoTierMetadata) -> Option<crate::types::AutoTiers> {
  let tiers: Vec<crate::types::AutoTierOption> = meta
    .tiers
    .into_iter()
    .filter(|t| matches!(t.r#type.as_str(), "auto" | "fusion") && t.status.picker_visible != Some(false))
    .filter(|t| auto_tier_id(Some(t.id.clone())).as_deref() == Some(t.id.as_str()))
    .map(|t| crate::types::AutoTierOption {
      name: if t.display_name.trim().is_empty() { t.id.clone() } else { t.display_name },
      id: t.id,
      description: t.description,
      enabled: t.status.enabled,
      note: t.status.message.filter(|m| !m.trim().is_empty()),
      fusion: t.fusion_tier.is_some(),
    })
    .collect();
  (!tiers.is_empty()).then(|| crate::types::AutoTiers { default_tier: meta.default_tier, tiers })
}

/// Whether `event` is a Copilot Fusion draft: an answer Fusion stages while it
/// works, which a review may revise or discard. The answer Fusion settles on
/// comes again, kept, so a draft is never shown, as Copilot shows only the
/// final response.
pub fn is_fusion_draft(event: &SessionEvent) -> bool {
  event.ephemeral == Some(true)
    && event.event_type == "assistant.message"
    && event.data.get("fusion").is_some_and(|fusion| !fusion.is_null())
}

/// The wire string of an SDK enum (`"lightweight"`, `"low"`…), or `None` for the
/// SDK's forward-compatible `Unknown` variant.
fn wire_str<T: serde::Serialize>(value: &T) -> Option<String> {
  match serde_json::to_value(value).ok()? {
    serde_json::Value::String(s) if !s.eq_ignore_ascii_case("unknown") => Some(s),
    _ => None,
  }
}

fn remaining_auth_error(auth_type: Option<&str>) -> String {
  match auth_type {
    Some("user") => t!("services.copilot.stillSignedIn"),
    Some("gh-cli") => t!("services.copilot.signedInWithGhCli"),
    Some("env" | "token" | "copilot-api-token") => t!("services.copilot.signedInWithToken"),
    _ => t!("services.copilot.signedInElsewhere"),
  }
}

async fn current_account(client: &Client) -> Result<Option<AuthInfo>, String> {
  let current = client.rpc().account().get_current_auth().await
    .map_err(|e| t!("services.copilot.accountUnreadable", error = e))?;
  // Stays English: the setup screen reads "could not resolve" in a failed sign-out (setupProblems.ts).
  if current.auth_errors.as_ref().is_some_and(|errors| !errors.is_empty()) {
    return Err("Copilot could not resolve its credentials. Re-check your account status before signing out.".into());
  }
  Ok(current.auth_info)
}

impl Engine {
  async fn ensure_client(&mut self) -> Result<Client, String> {
    if let Some(c) = self.client.as_ref() {
      return Ok(c.clone());
    }
    #[cfg(test)]
    if self.mock {
      return Err("The mock Copilot engine disconnected; refusing to start the user's CLI.".into());
    }
    let path = bundled_cli_path().ok_or_else(|| t!("services.copilot.cliMissing"))?;
    // Do not let SDK environment overrides select a different runtime from the
    // binary used by sign-in and the version check.
    let options = ClientOptions::default()
      .with_program(CliProgram::Path(path))
      .with_transport(Transport::Stdio);
    let client = Client::start(options)
      .await
      .map_err(|e| t!("services.copilot.engineFailed", error = e))?;
    self.client = Some(client.clone());
    Ok(client)
  }

  async fn authenticated_client(&mut self) -> Result<(Client, GetAuthStatusResponse), String> {
    let client = self.ensure_client().await?;
    match client.get_auth_status().await {
      Ok(auth) if auth.is_authenticated => {
        self.signed_out = false;
        Ok((client, auth))
      }
      Ok(auth) => {
        self.signed_out = true;
        let detail = auth.status_message.as_deref().map(str::trim).filter(|s| !s.is_empty());
        Err(match detail {
          Some(detail) => format!("{COPILOT_SIGN_IN_REQUIRED} {detail}"),
          None => COPILOT_SIGN_IN_REQUIRED.to_string(),
        })
      }
      Err(error) => {
        let detail = t!("services.copilot.authCheckFailed", error = error);
        if error.is_transport_failure() {
          self.reset_client().await;
        }
        Err(detail)
      }
    }
  }

  async fn remove_current_account(&mut self) -> Result<(), String> {
    let client = self.ensure_client().await?;
    let Some(auth_info) = current_account(&client).await? else {
      return Ok(());
    };
    let auth = client.get_auth_status().await
      .map_err(|e| t!("services.copilot.sourceUnknown", error = e))?;
    if auth.auth_type.as_deref() != Some("user") {
      return Err(remaining_auth_error(auth.auth_type.as_deref()));
    }
    // Keep the credential payload in the backend and let the CLI remove its
    // own keychain/config entries, rather than editing shared credential files.
    client.rpc().account().logout(AccountLogoutRequest { auth_info: Some(auth_info), ..Default::default() }).await
      .map_err(|e| t!("services.copilot.removeFailed", error = e))?;
    Ok(())
  }

  async fn verify_signed_out(&mut self, retry_delay: Duration) -> Result<(), String> {
    let client = self.ensure_client().await?;
    for attempt in 0..3 {
      if attempt > 0 {
        tokio::time::sleep(retry_delay).await;
      }
      let account = current_account(&client).await?;
      let auth = client.get_auth_status().await
        .map_err(|e| t!("services.copilot.signOutUnverified", error = e))?;
      if account.is_some() || auth.is_authenticated {
        return Err(remaining_auth_error(auth.auth_type.as_deref()));
      }
    }
    Ok(())
  }

  /// Tear down the shared client (e.g. after a transport failure) so the next
  /// call restarts a fresh CLI server.
  async fn reset_client(&mut self) {
    self.generation += 1;
    // A new runtime (after a sign-in or sign-out) checks the account afresh.
    self.signed_out = false;
    let sessions: Vec<Entry> = self.sessions.drain().map(|(_, entry)| entry).collect();
    if let Some(client) = self.client.take() {
      let client = StopClientOnDrop(client);
      let shutdown = async {
        for entry in sessions {
          if let Err(e) = entry.session.disconnect().await {
            log::warn!("Failed to disconnect a stale Copilot session: {e}");
          }
        }
        if let Err(e) = client.0.stop().await {
          log::warn!("Failed to stop the Copilot engine cleanly: {e}");
        }
      };
      if tokio::time::timeout(STOP_TIMEOUT, shutdown).await.is_err() {
        log::warn!("Timed out stopping the Copilot engine");
      }
    }
  }
}

impl CopilotManager {
  pub fn begin_auth_change(&self) -> Result<CopilotAuthGuard<'_>, String> {
    // Stays English: the setup screen reads "already in progress" in a failed sign-in (setupProblems.ts).
    self.changing_auth.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
      .map_err(|_| "A Copilot sign-in or sign-out is already in progress.".to_string())?;
    Ok(CopilotAuthGuard(&self.changing_auth))
  }

  fn check_available(&self) -> Result<(), String> {
    if self.changing_auth.load(Ordering::SeqCst) {
      return Err(t!("services.copilot.authChanging"));
    }
    Ok(())
  }

  async fn wait_for_auth(engine: &mut Engine) -> Result<Client, String> {
    let wait = async {
      let mut last_error = COPILOT_SIGN_IN_REQUIRED.to_string();
      for attempt in 0..3 {
        if attempt > 0 {
          tokio::time::sleep(AUTH_RETRY_DELAY).await;
        }
        match engine.authenticated_client().await {
          Ok((client, _)) => return Ok(client),
          Err(error) => last_error = error,
        }
      }
      Err(last_error)
    };
    tokio::time::timeout(AUTH_TIMEOUT, wait).await
      .map_err(|_| t!("services.copilot.authTimedOut"))?
  }

  /// The client a session on `choice` runs in: one of the user's own models
  /// needs no Copilot sign-in, so it doesn't wait on the account.
  async fn client_for(engine: &mut Engine, choice: &ModelChoice) -> Result<Client, String> {
    if is_own_model(choice) {
      engine.ensure_client().await
    } else {
      Self::wait_for_auth(engine).await
    }
  }

  /// The model a session on `choice` runs on. One of the user's own models
  /// runs as chosen, and so does Auto or a Copilot model while Copilot is
  /// signed in. When Copilot isn't, a session meant for it runs on the user's
  /// own default model instead (see `ByokManager::default_own_model`) at that
  /// model's own effort; without one, Copilot's sign-in error stands. So does
  /// a model of their own that can't run anymore (its provider removed, or the
  /// model turned off), as the model pickers show it.
  pub async fn resolve_choice(&self, choice: ModelChoice) -> Result<ModelChoice, String> {
    let mut engine = self.engine.lock().await;
    self.check_available()?;
    let byok = crate::services::byok::ByokManager;
    Ok(Self::resolve_in(&mut engine, choice, |m| byok.ensure_ready(m).is_ok(), || byok.default_own_model()).await?.1)
  }

  /// [`Self::resolve_choice`], with the client the session runs in. `runs`
  /// says whether one of the user's own models can run, and `own` is their
  /// default model; each is asked only when it's needed.
  async fn resolve_in(
    engine: &mut Engine,
    choice: ModelChoice,
    runs: impl FnOnce(&str) -> bool,
    own: impl FnOnce() -> Option<String>,
  ) -> Result<(Client, ModelChoice), String> {
    if is_own_model(&choice) {
      let model = choice.model.as_deref().unwrap_or_default();
      if engine.signed_out && !runs(model) {
        if let Some(own) = own().filter(|own| own != model) {
          log::info!("{model} can't run anymore, so the session runs on the user's own default model");
          return Ok((engine.ensure_client().await?, ModelChoice::of(Some(own), None)));
        }
      }
      return Ok((engine.ensure_client().await?, choice));
    }
    let own = own();
    if own.is_none() || !engine.signed_out {
      match Self::wait_for_auth(engine).await {
        Ok(client) => return Ok((client, choice)),
        Err(e) if own.is_none() || !e.starts_with(COPILOT_SIGN_IN_REQUIRED) => return Err(e),
        Err(_) => {}
      }
    }
    log::info!("Copilot isn't signed in, so the session runs on the user's own model");
    Ok((engine.ensure_client().await?, ModelChoice::of(own, None)))
  }

  /// Verify credentials in the same runtime that serves chat, without sending a
  /// prompt. A remembered account (or a cached model list) is not proof of access.
  pub async fn auth_status(&self) -> CopilotAuthStatus {
    self.check_auth(AUTH_TIMEOUT, AUTH_RETRY_DELAY).await
  }

  async fn check_auth(&self, timeout: Duration, retry_delay: Duration) -> CopilotAuthStatus {
    let probe = async {
      let mut last = Err(COPILOT_SIGN_IN_REQUIRED.to_string());
      for attempt in 0..3 {
        if attempt > 0 {
          tokio::time::sleep(retry_delay).await;
        }
        last = self.probe_auth().await;
        if last.is_ok() {
          break;
        }
      }
      last
    };
    let result = match tokio::time::timeout(timeout, probe).await {
      Ok(result) => result,
      Err(_) => Err(t!("services.copilot.authCheckTimedOut")),
    };
    match result {
      Ok(status) => status,
      Err(error) => {
        log::warn!("Copilot authentication check failed: {error}");
        CopilotAuthStatus { error: Some(error), ..Default::default() }
      }
    }
  }

  /// Discard the old runtime's credentials and live session handles after an account change.
  /// Detach rather than destroy sessions so their persisted conversations resume.
  pub async fn reload_auth(&self) {
    self.engine.lock().await.reset_client().await;
  }

  pub async fn logout(&self) -> Result<(), String> {
    let removal = tokio::time::timeout(AUTH_TIMEOUT, async {
      self.engine.lock().await.remove_current_account().await
    }).await.unwrap_or_else(|_| Err(t!("services.copilot.signOutTimedOut")));
    // Even a failed removal may have partially changed persisted credentials.
    self.reload_auth().await;
    removal?;
    tokio::time::timeout(AUTH_TIMEOUT, async {
      self.engine.lock().await.verify_signed_out(AUTH_RETRY_DELAY).await
    }).await.map_err(|_| t!("services.copilot.signOutCheckTimedOut"))?
  }

  /// List the Copilot models available to the signed-in user. The SDK caches the
  /// underlying `models.list` RPC, so repeated calls are cheap. Models disabled
  /// by org policy are dropped; ordering (most-preferred first) is preserved.
  ///
  /// Right after the CLI server starts, auth can momentarily report "not
  /// authenticated" before it resolves; the SDK doesn't cache that failure, so we
  /// give it a couple of brief retries before giving up.
  pub async fn list_models(&self) -> Result<Vec<crate::types::CopilotModel>, String> {
    Ok(self.list_sdk_models().await?.iter().filter_map(map_model).collect())
  }

  /// Copilot's catalog as the SDK reports it (see [`Self::list_models`]).
  pub async fn list_sdk_models(&self) -> Result<Vec<Model>, String> {
    let (client, generation) = {
      let mut engine = self.engine.lock().await;
      self.check_available()?;
      // Copilot's catalog needs a sign-in: don't wait on one the runtime said is missing.
      if engine.signed_out {
        return Err(COPILOT_SIGN_IN_REQUIRED.to_string());
      }
      (engine.ensure_client().await?, engine.generation)
    };
    let mut last_err = String::new();
    let mut transport_failed = false;
    for attempt in 0..3u8 {
      if attempt > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
      }
      match client.list_models().await {
        Ok(models) => return Ok(models),
        Err(e) => {
          transport_failed = e.is_transport_failure();
          last_err = e.to_string();
        }
      }
    }
    // An auth/network/model error must not kill healthy, in-flight sessions.
    // Only reset the failed transport, and never a newer engine from sign-in.
    if transport_failed {
      let mut engine = self.engine.lock().await;
      if engine.generation == generation {
        engine.reset_client().await;
      }
    }
    Err(t!("services.copilot.modelsFailed", error = last_err))
  }

  /// The runtime's built-in tools for `model`, with its model-specific
  /// overrides, as a session's tool metadata gives them (`name`,
  /// `description`, `input_schema`): for training data recorded without the
  /// tools its model was offered.
  pub async fn builtin_tools(&self, model: &str) -> Result<Vec<Value>, String> {
    let client = {
      let mut engine = self.engine.lock().await;
      self.check_available()?;
      engine.ensure_client().await?
    };
    let request = github_copilot_sdk::rpc::ToolsListRequest { model: Some(model.to_string()), ..Default::default() };
    let listed = client.rpc().tools().list(request).await.map_err(|e| e.to_string())?;
    Ok(
      listed
        .tools
        .into_iter()
        .map(|t| serde_json::json!({ "name": t.name, "description": t.description, "input_schema": t.parameters }))
        .collect(),
    )
  }

  /// What Auto can optimize for, for the signed-in account. Copilot only lists
  /// it per session, so this reads it from a short-lived one, then deletes that
  /// session so the probe leaves nothing in Copilot's saved sessions. `None`
  /// when Copilot offers no choice.
  pub async fn auto_tiers(&self) -> Result<Option<crate::types::AutoTiers>, String> {
    // Auto is Copilot's: signed out, with models of their own to run instead,
    // the user has nothing to choose.
    if self.engine.lock().await.signed_out && crate::services::byok::ByokManager.has_ready_model() {
      return Ok(None);
    }
    let cwd = std::env::temp_dir();
    let session = self.transient_session(&cwd.to_string_lossy(), ModelChoice::default()).await?;
    let listed = session.rpc().model().list().await;
    let _ = session.disconnect().await;
    if let Err(e) = session.client().delete_session(session.id()).await {
      log::debug!("couldn't delete the session that read Auto's options: {e}");
    }
    let listed = listed.map_err(|e| t!("services.copilot.autoOptionsFailed", error = e))?;
    Ok(listed.auto.and_then(map_auto_tiers))
  }

  /// The signed-in account's Copilot allowance, read fresh from GitHub. Read
  /// raw: the SDK's typed quota leaves out whether it counts AI credits.
  /// `None` when the account has no premium quota, or when no one is signed
  /// in to Copilot (chats run on the user's own models).
  pub async fn account_quota(&self) -> Result<Option<crate::types::CopilotQuota>, String> {
    let client = {
      let mut engine = self.engine.lock().await;
      self.check_available()?;
      if engine.signed_out {
        return Ok(None);
      }
      engine.ensure_client().await?
    };
    let raw = client
      .call("account.getQuota", Some(serde_json::json!({})))
      .await
      .map_err(|e| t!("services.copilot.planFailed", error = e))?;
    Ok(crate::services::usage::parse_quota(&raw))
  }

  async fn probe_auth(&self) -> Result<CopilotAuthStatus, String> {
    let (client, auth) = {
      let mut engine = self.engine.lock().await;
      self.check_available()?;
      engine.authenticated_client().await?
    };
    // Unlike Client::list_models, this issues a fresh RPC on every check, so a
    // previously successful model lookup cannot mask revoked/expired credentials.
    client.rpc().models().list().await.map_err(|e| t!("services.copilot.accessUnverified", error = e))?;
    Ok(CopilotAuthStatus { signed_in: true, user: auth.login, host: auth.host, ..Default::default() })
  }

  /// Get the persistent, cached session for a project turn, creating or
  /// resuming it as needed and reconciling the current model choice. `tools`
  /// are Fabricator's own, each in the agent's tool list from the start
  /// ([`always_listed`]). `byok` is the registry of providers on the user's
  /// own keys, `guidance` the set of Fabricator's guidance that fits the app,
  /// `iq` the Fabric IQ and Work IQ servers it gets, `mcp` the user's MCP
  /// servers that are on, `custom_instructions` the user's own, and
  /// `supporting_items` whether the app's chat has supporting items on; a
  /// cached session opened with a different one of these is reopened, since the
  /// runtime only takes them (with `tools`) when a session is created or
  /// resumed.
  #[allow(clippy::too_many_arguments)]
  pub async fn turn_session(
    &self,
    project_id: &str,
    cwd: &str,
    session_id: &str,
    choice: ModelChoice,
    exit_plan: Option<Arc<dyn ExitPlanModeHandler>>,
    user_input: Option<Arc<dyn UserInputHandler>>,
    tools: Vec<Tool>,
    guidance: Option<Guidance>,
    byok: Option<crate::services::byok::registry::ByokRegistry>,
    iq: IqConfig,
    mcp: McpServers,
    custom_instructions: Option<String>,
    supporting_items: InChat,
  ) -> Result<TurnSession, String> {
    let choice = with_own_key_effort(choice, byok.as_ref());
    let key = project_id.to_string();
    let registry_rev = byok.as_ref().map(|r| r.revision.clone());
    let mcp_rev = mcp.revision();
    let mut engine = self.engine.lock().await;
    self.check_available()?;
    let client = Self::client_for(&mut engine, &choice).await?;

    // Decide reuse vs reopen without holding a borrow across the await points.
    enum Action {
      Reuse(Arc<Session>),
      ApplyThenReuse(Arc<Session>),
      Reopen,
    }
    let action = match engine.sessions.get(&key) {
      Some(e)
        if e.cwd == cwd
          && e.session.id().as_str() == session_id
          && e.registry_rev == registry_rev
          && e.iq == iq
          && e.mcp == mcp_rev
          && e.guidance == guidance
          && e.custom_instructions == custom_instructions
          && e.supporting_items == supporting_items =>
      {
        match session_sync(&e.choice, &choice) {
          // The choice changed — apply it on the live session. `set_model`
          // switches back to the "auto" router too, so returning to Auto takes
          // effect (previously it reopened → resumed → kept the old model).
          Sync::Apply => Action::ApplyThenReuse(e.session.clone()),
          Sync::Reuse => Action::Reuse(e.session.clone()),
        }
      }
      _ => Action::Reopen,
    };

    match action {
      Action::Reuse(session) => return Ok(TurnSession { session, recreated: false }),
      Action::ApplyThenReuse(s) => match apply_options(&s, &choice).await {
        Ok(()) => {
          if let Some(e) = engine.sessions.get_mut(&key) {
            e.choice = choice;
          }
          return Ok(TurnSession { session: s, recreated: false });
        }
        Err(err) => {
          log::warn!("set_model failed ({err}); reopening Copilot session");
        }
      },
      Action::Reopen => {}
    }

    // Reopen path: drop any stale session, then resume/create fresh.
    if let Some(old) = engine.sessions.remove(&key) {
      disconnect_session(&old.session).await;
    }

    let permission = Some(build_chat_policy(project_id, &tools, iq, mcp.permits()));
    let opts = SessionOptions {
      exit_plan,
      user_input,
      guidance,
      tools: always_listed(tools),
      permission,
      byok,
      iq,
      mcp,
      custom_instructions: custom_instructions.clone(),
      supporting_items,
      ..Default::default()
    };
    let opened = match open_session(&client, cwd, session_id, &choice, &opts, true).await {
      Ok(s) => s,
      Err(e) if e.is_transport_failure() => {
        // The CLI server died — restart it and try once more.
        engine.reset_client().await;
        let client = Self::client_for(&mut engine, &choice).await?;
        open_session(&client, cwd, session_id, &choice, &opts, true)
          .await
          .map_err(|e| e.to_string())?
      }
      Err(e) => return Err(e.to_string()),
    };

    engine.sessions.insert(
      key,
      Entry {
        session: opened.session.clone(),
        cwd: cwd.to_string(),
        choice,
        registry_rev,
        guidance,
        iq,
        mcp: mcp_rev,
        custom_instructions,
        supporting_items,
      },
    );
    // The session starts the user's MCP servers afresh: try each one again.
    mcp::MEMORY.session_opened(project_id);
    Ok(opened)
  }

  /// Open a one-off, uncached session (used by starter suggestions). The caller
  /// is responsible for [`Session::disconnect`]ing it when done.
  pub async fn transient_session(&self, cwd: &str, choice: ModelChoice) -> Result<Arc<Session>, String> {
    self.transient_session_with(cwd, choice, SessionOptions::default()).await
  }

  /// Open a one-off, uncached session with custom tools, permissions, and tool
  /// restrictions (used by the Advisor). The caller is responsible for
  /// [`Session::disconnect`]ing it when done. Without a Copilot sign-in, a
  /// session meant for Copilot runs on the user's own model (see
  /// [`Self::resolve_choice`]).
  pub async fn transient_session_with(
    &self,
    cwd: &str,
    choice: ModelChoice,
    mut opts: SessionOptions,
  ) -> Result<Arc<Session>, String> {
    let mut engine = self.engine.lock().await;
    self.check_available()?;
    let byok = crate::services::byok::ByokManager;
    let (client, choice) =
      Self::resolve_in(&mut engine, choice, |m| byok.ensure_ready(m).is_ok(), || byok.default_own_model()).await?;
    if is_own_model(&choice) && opts.byok.is_none() {
      opts.byok = crate::services::byok::ByokManager.session_registry();
    }
    let choice = with_own_key_effort(choice, opts.byok.as_ref());
    let id = uuid::Uuid::new_v4().to_string();
    let opened = match open_session(&client, cwd, &id, &choice, &opts, false).await {
      Ok(s) => s,
      Err(e) if e.is_transport_failure() => {
        engine.reset_client().await;
        let client = Self::client_for(&mut engine, &choice).await?;
        open_session(&client, cwd, &id, &choice, &opts, false)
          .await
          .map_err(|e| e.to_string())?
      }
      Err(e) => return Err(e.to_string()),
    };
    Ok(opened.session)
  }

  /// Return the cached live session for a project **without** creating,
  /// resuming, or re-applying model/effort. Used by conversation steering, which
  /// must interject into the exact session a turn is already running on.
  pub async fn peek_session(&self, project_id: &str) -> Option<Arc<Session>> {
    self.engine.lock().await.sessions.get(project_id).map(|e| e.session.clone())
  }

  /// Records that a project's live `session` runs `iq` now: chat turned Fabric IQ
  /// on in it. The next message keeps the session rather than opening it again
  /// for it. The session's other servers stay as it opened with them.
  pub async fn plugins_started(&self, project_id: &str, session: &Arc<Session>, iq: Iq) {
    if let Some(entry) = self.engine.lock().await.sessions.get_mut(project_id) {
      if Arc::ptr_eq(&entry.session, session) {
        entry.iq = entry.iq.with(iq);
      }
    }
  }

  /// Forget (and disconnect) the cached session for a project. Used by
  /// `chat_reset`, which also clears the stored session id so the next turn
  /// starts a brand-new conversation.
  pub async fn forget(&self, project_id: &str) {
    let mut engine = self.engine.lock().await;
    let old = engine.sessions.remove(project_id);
    if let Some(old) = old {
      disconnect_session(&old.session).await;
    }
  }

  pub async fn invalidate_transport(&self, project_id: &str, session: &Arc<Session>) {
    let mut engine = self.engine.lock().await;
    if engine.sessions.get(project_id).is_some_and(|entry| Arc::ptr_eq(&entry.session, session)) {
      engine.reset_client().await;
    }
  }
}

async fn disconnect_session(session: &Session) {
  match tokio::time::timeout(STOP_TIMEOUT, session.disconnect()).await {
    Ok(Ok(())) => {}
    Ok(Err(e)) => log::warn!("Failed to disconnect Copilot session: {e}"),
    Err(_) => log::warn!("Timed out disconnecting Copilot session"),
  }
}

/// Path to the bundled Copilot CLI binary, extracting it from the embedded
/// archive on first call. `None` only if the platform isn't bundled or
/// extraction failed. Used by the `login` flow and the doctor/version probes so
/// they reach the same binary the SDK runs — without spinning up a [`Client`].
pub fn bundled_cli_path() -> Option<PathBuf> {
  github_copilot_sdk::install_bundled_cli()
}

/// The bundled Copilot CLI's self-reported version (e.g. `"1.0.64-3"`), probed
/// once via `copilot --version` and cached for the process lifetime. `None` when
/// the platform isn't bundled or the probe fails. We ask the binary directly
/// because its reported version can differ from the SDK's release-tag/install dir.
pub async fn bundled_cli_version() -> Option<String> {
  static CACHE: OnceCell<Option<String>> = OnceCell::const_new();
  CACHE
    .get_or_init(|| async {
      let path = bundled_cli_path()?;
      let raw = exec::try_version_path(path, &["--version"]).await?;
      parse_cli_version(&raw)
    })
    .await
    .clone()
}

/// The SDK's *pinned* bundled CLI version, read from the install directory name
/// (`.../github-copilot-sdk/cli/<version>/copilot[.exe]`). This is what the SDK
/// baked in at build time — the floor the CLI self-updates from — so it can lag
/// the running binary's self-reported `--version` (see [`bundled_cli_version`]).
/// `None` when the platform isn't bundled or the path carries no version.
pub fn bundled_cli_pinned_version() -> Option<String> {
  let path = bundled_cli_path()?;
  let name = path.parent()?.file_name()?.to_string_lossy().to_string();
  (!name.is_empty() && name != "unversioned").then_some(name)
}

/// Pull a clean semver-ish token out of `copilot --version` output such as
/// `"GitHub Copilot CLI 1.0.64-3.\nRun 'copilot update'…"`.
fn parse_cli_version(raw: &str) -> Option<String> {
  static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\d+\.\d+\.\d+(?:-[\w.]+)?").unwrap());
  RE.find(raw)
    .map(|m| m.as_str().trim_end_matches('.').to_string())
}

#[cfg(test)]
pub(crate) mod tests {
  use super::*;
  use serde_json::{json, Value};
  use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

  /// A client whose runtime answers the requests `steps` names, in order, and
  /// hands back the requests it got.
  pub(crate) fn fake_client(steps: Vec<(&'static str, Value)>) -> (Client, tokio::task::JoinHandle<Vec<Value>>) {
    let (client_stream, server_stream) = tokio::io::duplex(65536);
    let (reader, writer) = tokio::io::split(client_stream);
    let client = Client::from_streams(reader, writer, PathBuf::from(".")).unwrap();
    let server = tokio::spawn(async move {
      let (reader, mut writer) = tokio::io::split(server_stream);
      let mut reader = BufReader::new(reader);
      let mut requests = Vec::new();
      for (method, payload) in steps {
        let mut length = None;
        loop {
          let mut line = String::new();
          assert!(reader.read_line(&mut line).await.unwrap() > 0, "missing {method}");
          if line.trim().is_empty() {
            break;
          }
          if let Some(value) = line.strip_prefix("Content-Length:") {
            length = Some(value.trim().parse::<usize>().unwrap());
          }
        }
        let mut body = vec![0; length.expect("frame length")];
        reader.read_exact(&mut body).await.unwrap();
        let request: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(request["method"], method);
        let mut reply = json!({ "jsonrpc": "2.0", "id": request["id"] });
        reply.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
        // A session the code names itself (a random id): answer with its id.
        if reply["result"]["sessionId"] == "<requested>" {
          reply["result"]["sessionId"] = request["params"]["sessionId"].clone();
        }
        let body = serde_json::to_vec(&reply).unwrap();
        writer.write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes()).await.unwrap();
        writer.write_all(&body).await.unwrap();
        writer.flush().await.unwrap();
        requests.push(request);
      }
      requests
    });
    (client, server)
  }

  fn manager_with(client: Client) -> CopilotManager {
    CopilotManager {
      engine: Mutex::new(Engine { client: Some(client), mock: true, ..Default::default() }),
      ..Default::default()
    }
  }

  fn rpc_error(message: &str) -> Value {
    json!({ "error": { "code": -32000, "message": message } })
  }

  /// The current-account payload the CLI reports for a credential source. The SDK
  /// types it, so every field the source requires has to be present.
  fn auth_info(auth_type: &str) -> Value {
    let mut info = json!({ "type": auth_type, "host": "https://github.com", "login": "octocat", "token": "t" });
    if auth_type == "env" {
      info["envVar"] = json!("COPILOT_GITHUB_TOKEN");
    }
    info
  }

  #[tokio::test]
  async fn remembered_account_without_runtime_credentials_is_not_signed_in() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false, "login": "remembered-user" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false, "login": "remembered-user" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false, "login": "remembered-user" } })),
    ]);
    let manager = manager_with(client);
    let status = manager.check_auth(Duration::from_secs(2), Duration::ZERO).await;
    assert!(!status.signed_in);
    assert!(status.user.is_none());
    assert!(status.error.unwrap().contains("Sign in to Copilot in Fabricator"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn token_auth_does_not_require_a_remembered_username() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "authType": "env" } })),
      ("models.list", json!({ "result": { "models": [] } })),
    ]);
    let status = manager_with(client).check_auth(Duration::from_secs(2), Duration::ZERO).await;
    assert!(status.signed_in);
    assert!(status.error.is_none());
    server.await.unwrap();
  }

  #[tokio::test]
  async fn enterprise_auth_reports_the_host_used_by_the_chat_engine() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": {
        "isAuthenticated": true, "login": "enterprise-user", "host": "https://company.ghe.com"
      } })),
      ("models.list", json!({ "result": { "models": [] } })),
    ]);
    let status = manager_with(client).check_auth(Duration::from_secs(2), Duration::ZERO).await;
    assert!(status.signed_in);
    assert_eq!(status.host.as_deref(), Some("https://company.ghe.com"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn logout_removes_only_the_current_account_using_the_sdk() {
    let account = json!({ "type": "user", "login": "enterprise-user", "host": "https://company.ghe.com" });
    let (client, server) = fake_client(vec![
      ("account.getCurrentAuth", json!({ "result": { "authInfo": account } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "authType": "user" } })),
      ("account.logout", json!({ "result": { "hasMoreUsers": true } })),
    ]);
    manager_with(client).engine.lock().await.remove_current_account().await.unwrap();
    let requests = server.await.unwrap();
    assert_eq!(requests[2]["params"]["authInfo"], account);
    assert_eq!(requests.len(), 3);
  }

  #[tokio::test]
  async fn logout_refuses_to_remove_credentials_owned_by_other_tools() {
    for (auth_type, hint) in [("env", "COPILOT_GITHUB_TOKEN"), ("gh-cli", "gh auth logout"), ("token", "SDK token")] {
      let (client, server) = fake_client(vec![
        ("account.getCurrentAuth", json!({ "result": { "authInfo": auth_info(auth_type) } })),
        ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "authType": auth_type } })),
      ]);
      let error = manager_with(client).engine.lock().await.remove_current_account().await.unwrap_err();
      assert!(error.contains(hint), "{error}");
      assert_eq!(server.await.unwrap().len(), 2);
    }
  }

  #[tokio::test]
  async fn failed_logout_discards_the_old_runtime_without_reporting_success() {
    let (client, server) = fake_client(vec![
      ("account.getCurrentAuth", json!({ "result": { "authInfo": auth_info("user") } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "authType": "user" } })),
      ("account.logout", rpc_error("Credential store is unavailable")),
    ]);
    let manager = manager_with(client);
    let _guard = manager.begin_auth_change().unwrap();
    let error = manager.logout().await.unwrap_err();
    assert!(error.contains("Credential store is unavailable"));
    let engine = manager.engine.lock().await;
    assert!(engine.client.is_none());
    assert_eq!(engine.generation, 1);
    server.await.unwrap();
  }

  #[tokio::test]
  async fn logout_does_not_treat_credential_resolution_errors_as_an_empty_account() {
    let (client, server) = fake_client(vec![
      ("account.getCurrentAuth", json!({ "result": { "authErrors": ["Credential store is unavailable"] } })),
    ]);
    let error = manager_with(client).engine.lock().await.remove_current_account().await.unwrap_err();
    assert!(error.contains("could not resolve"));
    assert_eq!(server.await.unwrap().len(), 1);
  }

  #[tokio::test]
  async fn logout_verification_requires_an_explicit_stable_signed_out_state() {
    let mut steps = Vec::new();
    for _ in 0..3 {
      steps.push(("account.getCurrentAuth", json!({ "result": {} })));
      steps.push(("auth.getStatus", json!({ "result": { "isAuthenticated": false } })));
    }
    let (client, server) = fake_client(steps);
    manager_with(client).engine.lock().await.verify_signed_out(Duration::ZERO).await.unwrap();
    assert_eq!(server.await.unwrap().len(), 6);
  }

  #[tokio::test]
  async fn logout_verification_catches_fallback_credentials_after_initialization() {
    let (client, server) = fake_client(vec![
      ("account.getCurrentAuth", json!({ "result": {} })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false } })),
      ("account.getCurrentAuth", json!({ "result": { "authInfo": auth_info("gh-cli") } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "authType": "gh-cli" } })),
    ]);
    let error = manager_with(client).engine.lock().await.verify_signed_out(Duration::ZERO).await.unwrap_err();
    assert!(error.contains("GitHub CLI"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn logout_verification_does_not_mistake_rpc_failure_for_signed_out() {
    let (client, server) = fake_client(vec![
      ("account.getCurrentAuth", json!({ "result": {} })),
      ("auth.getStatus", rpc_error("Authentication service unavailable")),
    ]);
    let error = manager_with(client).engine.lock().await.verify_signed_out(Duration::ZERO).await.unwrap_err();
    assert!(error.contains("Could not verify"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn auth_waits_for_runtime_initialization() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true, "login": "current-user" } })),
      ("models.list", json!({ "result": { "models": [] } })),
    ]);
    let status = manager_with(client).check_auth(Duration::from_secs(2), Duration::ZERO).await;
    assert!(status.signed_in);
    assert_eq!(status.user.as_deref(), Some("current-user"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn cached_models_cannot_mask_revoked_credentials() {
    let mut steps = vec![("models.list", json!({ "result": { "models": [] } }))];
    for _ in 0..3 {
      steps.push(("auth.getStatus", json!({ "result": { "isAuthenticated": true, "login": "stale-user" } })));
      steps.push(("models.list", rpc_error("401: token expired")));
    }
    let (client, server) = fake_client(steps);
    client.list_models().await.unwrap();
    let status = manager_with(client).check_auth(Duration::from_secs(2), Duration::ZERO).await;
    assert!(!status.signed_in);
    assert!(status.error.unwrap().contains("token expired"));
    server.await.unwrap();
  }

  #[tokio::test]
  async fn an_unresponsive_auth_probe_fails_closed_with_a_reason() {
    let (client_stream, _unresponsive_server) = tokio::io::duplex(65536);
    let (reader, writer) = tokio::io::split(client_stream);
    let client = Client::from_streams(reader, writer, PathBuf::from(".")).unwrap();
    let manager = manager_with(client.clone());
    let status = manager.check_auth(Duration::from_millis(20), Duration::ZERO).await;
    assert!(!status.signed_in);
    assert!(status.error.unwrap().contains("timed out"));
    client.force_stop();
  }

  #[tokio::test]
  async fn resetting_credentials_evicts_all_session_handles_without_deleting_history() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "saved-session" } })),
      ("session.detach", json!({ "result": {} })),
    ]);
    let session = client.create_session(
      SessionConfig::default().with_session_id(SessionId::new("saved-session")),
    ).await.unwrap();
    let manager = manager_with(client);
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(session), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None, guidance: None, iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    manager.reload_auth().await;
    let engine = manager.engine.lock().await;
    assert!(engine.client.is_none());
    assert!(engine.sessions.is_empty());
    assert_eq!(engine.generation, 1);
    let requests = server.await.unwrap();
    assert_eq!(requests[1]["params"]["sessionId"], "saved-session");
    assert!(requests.iter().all(|r| r["method"] != "session.delete"));
  }

  #[tokio::test]
  async fn missing_persisted_session_is_recreated_with_the_same_id() {
    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Session not found saved-session")),
      ("session.create", json!({ "result": { "sessionId": "saved-session" } })),
    ]);
    let opened = open_session(
      &client, ".", "saved-session", &ModelChoice::default(), &SessionOptions::default(), true,
    ).await.unwrap();
    assert!(opened.recreated);
    assert_eq!(opened.session.id().as_str(), "saved-session");
    let requests = server.await.unwrap();
    assert_eq!(requests[1]["params"]["sessionId"], "saved-session");
    // With Fabric IQ and Work IQ off, a session gets no MCP servers.
    assert!(requests.iter().all(|r| r["params"].get("mcpServers").is_none()), "{requests:?}");
    client.force_stop();
  }

  /// A session over someone else's files, such as a package checked before it's
  /// imported, runs on Auto and takes none of those files as its own
  /// instructions, skills, hooks or settings.
  #[tokio::test]
  async fn a_session_over_someone_elses_files_takes_none_of_them_as_its_own_setup() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.options.update", json!({ "result": { "success": true } })),
    ]);
    let opts = SessionOptions { untrusted: true, ..Default::default() };
    open_session(&client, ".", "s", &ModelChoice::default(), &opts, false).await.unwrap();
    let requests = server.await.unwrap();
    let create = &requests[0]["params"];
    assert_eq!(create["model"], "auto", "{create}");
    for flag in [
      "enableConfigDiscovery",
      "enableOnDemandInstructionDiscovery",
      "enableSkills",
      "enableFileHooks",
      "enableHostGitOperations",
    ] {
      assert_eq!(create[flag], false, "{flag}: {create}");
    }
    assert_eq!(create["memory"]["enabled"], false, "{create}");
    assert_eq!(requests[1]["params"]["skipCustomInstructions"], true, "{}", requests[1]);
    client.force_stop();
  }

  /// A session created without a model starts on the runtime's default model,
  /// not the Auto router, so Auto is named on create like any model.
  #[tokio::test]
  async fn a_new_session_is_created_on_its_model_auto_included() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "on-auto" } })),
      ("models.list", json!({ "result": { "models": [
        { "id": "gpt-6-astra", "name": "GPT-6 Astra", "capabilities": {},
          "supportedReasoningEfforts": ["low", "medium", "high"], "defaultReasoningEffort": "high" }
      ] } })),
      ("session.create", json!({ "result": { "sessionId": "on-a-model" } })),
    ]);
    let none = SessionOptions::default();
    open_session(&client, ".", "on-auto", &ModelChoice::default(), &none, false).await.unwrap();
    open_session(&client, ".", "on-a-model", &ModelChoice::of(m("gpt-6-astra"), None), &none, false).await.unwrap();
    let requests = server.await.unwrap();
    assert_eq!(requests[0]["params"]["model"], "auto");
    assert_eq!(requests[2]["params"]["model"], "gpt-6-astra");
    // Its own default effort is Copilot's to apply.
    assert!(requests[2]["params"].get("reasoningEffort").is_none_or(Value::is_null), "{}", requests[2]);
    client.force_stop();
  }

  /// Copilot runs a model that names no default effort with none at all, so
  /// one chosen without an effort runs at Medium, as the pickers show; a
  /// switch to it asks Copilot's catalog only once.
  #[tokio::test]
  async fn a_model_without_a_default_effort_runs_at_medium() {
    let (client, server) = fake_client(vec![
      ("models.list", json!({ "result": { "models": [
        { "id": "claude-sonnet-5.5", "name": "Claude Sonnet 5.5", "capabilities": {},
          "supportedReasoningEfforts": ["low", "medium", "high", "xhigh", "max"] }
      ] } })),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.model.switchTo", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let sonnet = ModelChoice::of(m("claude-sonnet-5.5"), None);
    let opened = open_session(&client, ".", "s", &sonnet, &SessionOptions::default(), false).await.unwrap();
    apply_options(&opened.session, &sonnet).await.unwrap();
    apply_options(&opened.session, &ModelChoice::of(m("claude-sonnet-5.5"), m("high"))).await.unwrap();
    let requests = server.await.unwrap();
    assert_eq!(requests[1]["params"]["reasoningEffort"], "medium", "{}", requests[1]);
    assert_eq!(requests[2]["params"]["reasoningEffort"], "medium", "{}", requests[2]);
    assert_eq!(requests[3]["params"]["reasoningEffort"], "high", "{}", requests[3]);
    client.force_stop();
  }

  #[test]
  fn a_model_without_a_default_effort_falls_back_to_medium_or_the_middle() {
    let efforts = |list: &[&str]| list.iter().map(|e| e.to_string()).collect::<Vec<_>>();
    assert_eq!(fallback_effort(&efforts(&["none", "low", "medium", "high"])).as_deref(), Some("medium"));
    assert_eq!(fallback_effort(&efforts(&["high", "low"])).as_deref(), Some("high"));
    assert_eq!(fallback_effort(&efforts(&["low", "high", "xhigh"])).as_deref(), Some("high"));
    assert_eq!(fallback_effort(&efforts(&["none"])), None);
    assert_eq!(fallback_effort(&[]), None);
  }

  /// A model on your own key that names no default effort runs at Medium too,
  /// chosen before efforts defaulted or not; one with a default keeps it.
  #[test]
  fn a_model_on_your_own_key_without_a_default_effort_runs_at_medium() {
    let model = |id: &str, default: Option<&str>| crate::types::ByokModelInfo {
      id: id.into(),
      name: id.into(),
      efforts: vec!["low".into(), "medium".into(), "high".into()],
      default_effort: default.map(str::to_string),
      ..Default::default()
    };
    let mut settings = crate::types::ByokSettings::default();
    settings.providers.insert("google".into(), crate::types::ByokProviderSettings {
      models: vec![model("gemini-3.8-flash", None), model("gemini-3.9-pro", Some("high"))],
      enabled: vec!["gemini-3.8-flash".into(), "gemini-3.9-pro".into()],
      ..Default::default()
    });
    let keys = HashMap::from([("google".to_string(), "AIza-test".to_string())]);
    let registry = crate::services::byok::registry::build(&settings, &keys);
    let effort = |model: &str, effort: &str| {
      with_own_key_effort(ModelChoice::of(m(model), Some(effort.to_string()).filter(|e| !e.is_empty())), Some(&registry)).effort
    };
    assert_eq!(effort("google/gemini-3.8-flash", "").as_deref(), Some("medium"));
    assert_eq!(effort("google/gemini-3.8-flash", "low").as_deref(), Some("low"));
    assert_eq!(effort("google/gemini-3.9-pro", ""), None, "its own default is the provider's to apply");
    assert_eq!(with_own_key_effort(ModelChoice::of(m("google/gemini-3.8-flash"), None), None).effort, None);
  }

  /// Copilot lists Copilot Fusion's effort levels, and runs Fusion Max, only for
  /// a session with these features, so they go with every resume and create.
  #[tokio::test]
  async fn copilot_fusion_is_on_for_every_resume_and_create() {
    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Session not found s")),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
    ]);
    open_session(&client, ".", "s", &ModelChoice::default(), &SessionOptions::default(), true).await.unwrap();
    let requests = server.await.unwrap();
    for request in &requests[..2] {
      let flags = &request["params"]["featureFlags"];
      assert_eq!(flags, &json!({ "DYNAMIC_AUTO_TIERS": true, "HYDRAFUSION_PLAN_V2": true }), "{request}");
    }
    client.force_stop();
  }

  /// The runtime checks the model on create; one without Auto for the account
  /// still opens the session, on its default model.
  #[tokio::test]
  async fn a_runtime_without_auto_still_opens_a_new_session() {
    let (client, server) = fake_client(vec![
      ("session.create", rpc_error("Model \"auto\" is not available.")),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
    ]);
    let opened = open_session(&client, ".", "s", &ModelChoice::default(), &SessionOptions::default(), false).await.unwrap();
    assert_eq!(opened.session.id().as_str(), "s");
    let requests = server.await.unwrap();
    assert_eq!(requests[0]["params"]["model"], "auto");
    assert!(requests[1]["params"].get("model").is_none(), "{}", requests[1]);
    assert_eq!(requests[1]["params"]["sessionId"], "s");
    client.force_stop();
  }

  /// Fabric IQ and Work IQ are the session's own servers: the runtime only
  /// keeps them while the session is loaded, so they go with every resume, as
  /// does the handler that gives the runtime their tokens.
  #[tokio::test]
  async fn iq_servers_go_with_every_resume_and_create() {
    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Session not found s")),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
    ]);
    let opts = SessionOptions { iq: IqConfig { fabric: true, work: true }, ..Default::default() };
    open_session(&client, ".", "s", &ModelChoice::default(), &opts, true).await.unwrap();
    let requests = server.await.unwrap();
    for request in &requests[..2] {
      let params = &request["params"];
      assert_eq!(params["mcpServers"]["FabricIQ"]["type"], "http", "{request}");
      assert_eq!(params["mcpServers"]["workiq"]["type"], "http", "{request}");
      assert_eq!(params["mcpOAuthTokenStorage"], MCP_TOKEN_STORAGE, "{request}");
    }
    assert_eq!(requests[2]["params"]["eventType"], "mcp.oauth_required");
    client.force_stop();
  }

  /// The servers the user added go with the session too, beside Fabric IQ, with
  /// the values saved for them, and sign in through the same handler.
  #[tokio::test]
  async fn the_users_mcp_servers_go_with_every_resume_and_create_beside_iq() {
    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Session not found s")),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
    ]);
    let chart: crate::types::McpServerEntry = serde_json::from_value(json!({
      "id": "chart", "name": "Chart", "transport": "stdio", "command": "npx", "args": ["-y", "@antv/mcp-server-chart"],
      "env": ["TOKEN"]
    }))
    .unwrap();
    let values = mcp::Values { env: [("TOKEN".to_string(), "t0ken".to_string())].into(), ..Default::default() };
    let opts = SessionOptions {
      iq: IqConfig { fabric: true, work: false },
      mcp: McpServers::only(chart, values, Some("C:\\apps\\app".into())),
      ..Default::default()
    };
    open_session(&client, ".", "s", &ModelChoice::default(), &opts, true).await.unwrap();
    let requests = server.await.unwrap();
    for request in &requests[..2] {
      let servers = &request["params"]["mcpServers"];
      assert_eq!(servers.as_object().unwrap().keys().collect::<Vec<_>>(), ["FabricIQ", "chart"], "{request}");
      assert_eq!(servers["chart"]["command"], "npx", "{request}");
      assert_eq!(servers["chart"]["env"]["TOKEN"], "t0ken", "{request}");
      assert_eq!(servers["chart"]["cwd"], "C:\\apps\\app", "{request}");
      assert_eq!(request["params"]["mcpOAuthTokenStorage"], MCP_TOKEN_STORAGE, "{request}");
    }
    assert_eq!(requests[2]["params"]["eventType"], "mcp.oauth_required");
    client.force_stop();
  }

  /// Resuming replaces a session's MCP servers, so turning a plugin off
  /// reopens the session without its server.
  #[tokio::test]
  async fn turning_an_iq_plugin_off_reopens_the_session_without_its_server() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "thread" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.detach", json!({ "result": {} })),
      ("session.resume", json!({ "result": { "sessionId": "thread" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let cached = client.create_session(SessionConfig::default().with_session_id(SessionId::new("thread"))).await.unwrap();
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(cached), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None, guidance: None,
      iq: IqConfig { fabric: true, work: true },
      mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    let fabric = IqConfig { fabric: true, work: false };
    manager.turn_session(
      "project", ".", "thread", ModelChoice::default(), None, None, Vec::new(), None, None, fabric, McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    let requests = server.await.unwrap();
    let servers = requests[3]["params"]["mcpServers"].as_object().unwrap();
    assert_eq!(servers.keys().collect::<Vec<_>>(), ["FabricIQ"]);
    assert_eq!(manager.engine.lock().await.sessions["project"].iq, fabric);
    client.force_stop();
  }

  /// After chat turns Fabric IQ on in its live session, the next message keeps
  /// that session, which runs Fabric IQ already. Its other servers stay as the
  /// session opened with them.
  #[tokio::test]
  async fn a_session_that_started_fabric_iq_is_kept_for_the_next_message() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "thread" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
    ]);
    let cached = client.create_session(SessionConfig::default().with_session_id(SessionId::new("thread"))).await.unwrap();
    let cached = Arc::new(cached);
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: cached.clone(), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None,
      guidance: Some(Guidance::Local), iq: IqConfig { fabric: false, work: true }, mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    manager.plugins_started("project", &cached, Iq::Fabric).await;
    let both = IqConfig { fabric: true, work: true };
    assert_eq!(manager.engine.lock().await.sessions["project"].iq, both);
    let opened = manager.turn_session(
      "project", ".", "thread", ModelChoice::default(), None, None, Vec::new(), Some(Guidance::Local), None, both, McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    assert!(Arc::ptr_eq(&opened.session, &cached), "the same session");
    server.await.unwrap();
    client.force_stop();
  }

  #[test]
  fn user_skill_folders_follow_project_skills_without_duplicates() {
    let root = std::env::temp_dir().join(format!("fab-user-skills-{}", uuid::Uuid::new_v4()));
    let project = root.join("project");
    let home = root.join("home");
    let agents = home.join(".agents/skills");
    let copilot = home.join(".copilot/skills");
    let project_skills = project.join(".agents/skills");
    std::fs::create_dir_all(&project_skills).unwrap();
    std::fs::create_dir_all(agents.parent().unwrap()).unwrap();
    std::fs::write(&agents, "not a folder").unwrap();
    let mut expected = vec![agent_skills::skills_dir(Guidance::Local), project_skills];
    assert_eq!(skill_directories_with_home(Guidance::Local, false, &project, &home), expected);

    std::fs::remove_file(&agents).unwrap();
    for dir in [&agents, &copilot] {
      std::fs::create_dir_all(dir.join("example")).unwrap();
      std::fs::write(dir.join("example/SKILL.md"), "---\nname: example\n---\n").unwrap();
    }
    expected.extend([agents.clone(), copilot.clone()]);
    assert_eq!(skill_directories_with_home(Guidance::Local, false, &project, &home), expected);
    assert_eq!(
      skill_directories_with_home(Guidance::Local, false, &home, &home),
      vec![agent_skills::skills_dir(Guidance::Local), agents, copilot]
    );
    std::fs::remove_dir_all(&root).unwrap();
  }

  /// A session that names its skill directories loads only those, so the
  /// project's own skills go after Fabricator's, on resume and create alike.
  #[tokio::test]
  async fn a_build_chat_also_gets_the_projects_own_skills_after_fabricators() {
    let project = std::env::temp_dir().join(format!("fab-skills-{}", uuid::Uuid::new_v4()));
    for skill in [".agents/skills/capability-router", ".github/skills/release-notes"] {
      std::fs::create_dir_all(project.join(skill)).unwrap();
      std::fs::write(project.join(skill).join("SKILL.md"), "---\nname: x\n---\n").unwrap();
    }
    let fabricator = agent_skills::skills_dir(Guidance::Local);
    let home = project.join("home");
    let expected = vec![fabricator.clone(), project.join(".agents/skills"), project.join(".github/skills")];
    assert_eq!(skill_directories_with_home(Guidance::Local, false, &project, &home), expected);
    std::fs::remove_dir_all(project.join(".github")).unwrap();
    assert_eq!(skill_directories_with_home(Guidance::Local, false, &project, &home), expected[..2]);
    std::fs::remove_dir_all(project.join(".agents")).unwrap();
    std::fs::write(project.join(".agents"), "not a folder").unwrap();
    assert_eq!(skill_directories_with_home(Guidance::Local, false, &project, &home), [fabricator.clone()]);
    std::fs::remove_file(project.join(".agents")).unwrap();
    std::fs::create_dir_all(project.join(".agents/skills")).unwrap();

    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Session not found s")),
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
    ]);
    let opts = SessionOptions { guidance: Some(Guidance::Local), ..Default::default() };
    open_session(&client, project.to_str().unwrap(), "s", &ModelChoice::default(), &opts, true).await.unwrap();
    let requests = server.await.unwrap();
    // A Build chat answers MCP sign-ins without servers: chat can turn Fabric IQ on as it works.
    assert_eq!(requests[2]["params"]["eventType"], "mcp.oauth_required");
    for request in &requests[..2] {
      assert_eq!(request["params"]["mcpOAuthTokenStorage"], MCP_TOKEN_STORAGE, "{request}");
      assert!(request["params"].get("mcpServers").is_none(), "{request}");
      let dirs: Vec<PathBuf> = request["params"]["skillDirectories"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(PathBuf::from)).collect())
        .unwrap_or_default();
      assert_eq!(dirs, skill_directories(Guidance::Local, false, &project), "{request}");
      assert_eq!(request["params"]["instructionDirectories"], json!([agent_skills::instructions_dir(Guidance::Local)]));
      // Fabricator adds no agents of its own.
      assert!(request["params"].get("customAgents").is_none(), "{request}");
    }
    client.force_stop();
    let _ = std::fs::remove_dir_all(&project);
  }

  /// Changing the custom instructions reopens a Build chat's session with
  /// their directory after Fabricator's.
  #[tokio::test]
  async fn changed_custom_instructions_reopen_a_build_chat_with_them() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "thread" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.detach", json!({ "result": {} })),
      ("session.resume", json!({ "result": { "sessionId": "thread" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let cached = client.create_session(SessionConfig::default().with_session_id(SessionId::new("thread"))).await.unwrap();
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(cached), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None,
      guidance: Some(Guidance::Local), iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    let theirs = "Use the system theme by default.";
    manager.turn_session(
      "project", ".", "thread", ModelChoice::default(), None, None, Vec::new(), Some(Guidance::Local), None, IqConfig::default(), McpServers::default(), Some(theirs.into()), InChat::Unavailable,
    ).await.unwrap();
    let requests = server.await.unwrap();
    assert_eq!(
      requests[3]["params"]["instructionDirectories"],
      json!([agent_skills::instructions_dir(Guidance::Local), agent_skills::custom_instructions_dir(Some(theirs)).unwrap()])
    );
    assert_eq!(manager.engine.lock().await.sessions["project"].custom_instructions.as_deref(), Some(theirs));
    client.force_stop();
  }

  #[tokio::test]
  async fn a_model_auth_error_does_not_discard_healthy_chat_sessions() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "healthy-session" } })),
      ("models.list", rpc_error("Not authenticated")),
      ("models.list", rpc_error("Not authenticated")),
      ("models.list", rpc_error("Not authenticated")),
    ]);
    let session = client.create_session(
      SessionConfig::default().with_session_id(SessionId::new("healthy-session")),
    ).await.unwrap();
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(session), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None, guidance: None, iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    assert!(manager.list_models().await.is_err());
    let engine = manager.engine.lock().await;
    assert!(engine.client.is_some());
    assert!(engine.sessions.contains_key("project"));
    assert_eq!(engine.generation, 0);
    server.await.unwrap();
    client.force_stop();
  }

  #[tokio::test]
  async fn transport_invalidation_clears_current_handles_but_ignores_stale_ones() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "current-session" } })),
      ("session.create", json!({ "result": { "sessionId": "stale-session" } })),
      ("session.detach", json!({ "result": {} })),
      ("session.detach", json!({ "result": {} })),
    ]);
    let current = Arc::new(client.create_session(
      SessionConfig::default().with_session_id(SessionId::new("current-session")),
    ).await.unwrap());
    let stale = Arc::new(client.create_session(
      SessionConfig::default().with_session_id(SessionId::new("stale-session")),
    ).await.unwrap());
    let manager = manager_with(client);
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: current.clone(), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None, guidance: None, iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    manager.invalidate_transport("project", &stale).await;
    assert!(manager.engine.lock().await.client.is_some());
    manager.invalidate_transport("project", &current).await;
    let engine = manager.engine.lock().await;
    assert!(engine.client.is_none());
    assert!(engine.sessions.is_empty());
    assert_eq!(engine.generation, 1);
    server.await.unwrap();
  }

  #[tokio::test]
  async fn resume_auth_failure_does_not_create_a_replacement_session() {
    let (client, server) = fake_client(vec![
      ("session.resume", rpc_error("Not authenticated")),
    ]);
    let result = open_session(
      &client, ".", "saved-session", &ModelChoice::default(), &SessionOptions::default(), true,
    ).await;
    assert!(result.is_err());
    assert_eq!(server.await.unwrap().len(), 1);
    client.force_stop();
  }

  #[tokio::test]
  async fn cached_session_must_match_the_current_session_id() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "old-session" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.detach", json!({ "result": {} })),
      ("session.resume", json!({ "result": { "sessionId": "new-session" } })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let old = client.create_session(
      SessionConfig::default().with_session_id(SessionId::new("old-session")),
    ).await.unwrap();
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(old), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None, guidance: None, iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    let opened = manager.turn_session(
      "project", ".", "new-session", ModelChoice::default(), None, None, Vec::new(), None, None, IqConfig::default(), McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    assert_eq!(opened.session.id().as_str(), "new-session");
    assert!(!opened.recreated);
    server.await.unwrap();
    client.force_stop();
  }

  /// The runtime only takes the provider registry on create/resume, and a
  /// resume without it silently runs a provider selection on a Copilot model.
  /// So a changed registry (a key replaced, a model added) reopens the cached
  /// session with it; and switching with no effort clears the previous one
  /// (explicit null). A turn on the user's own model doesn't wait on a Copilot
  /// sign-in, so the runtime isn't asked about one.
  #[tokio::test]
  async fn a_changed_provider_registry_reopens_the_session_with_it() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "thread" } })),
      ("session.detach", json!({ "result": {} })),
      ("session.resume", json!({ "result": { "sessionId": "thread" } })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let cached = client.create_session(SessionConfig::default().with_session_id(SessionId::new("thread"))).await.unwrap();
    let manager = manager_with(client.clone());
    let choice = ModelChoice::of(m("anthropic/claude-opus-5-5"), None);
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(cached), cwd: ".".into(), choice: choice.clone(),
      registry_rev: Some("before-the-new-key".into()), guidance: None, iq: IqConfig::default(), mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    let mut settings = crate::types::ByokSettings::default();
    settings.providers.insert("anthropic".into(), crate::types::ByokProviderSettings {
      models: vec![crate::types::ByokModelInfo {
        id: "claude-opus-5-5".into(), name: "Claude Opus 5.5".into(), context_window: 1_000_000, max_output: 128_000,
        ..Default::default()
      }],
      enabled: vec!["claude-opus-5-5".into()],
      ..Default::default()
    });
    let keys = HashMap::from([("anthropic".to_string(), "sk-ant-test".to_string())]);
    let registry = crate::services::byok::registry::build(&settings, &keys);
    manager.turn_session(
      "project", ".", "thread", choice, None, None, Vec::new(), None, Some(registry.clone()), IqConfig::default(), McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    let requests = server.await.unwrap();
    assert!(requests.iter().all(|r| r["method"] != "auth.getStatus"));
    let resume = &requests[2]["params"];
    assert_eq!(resume["providers"][0]["name"], "anthropic");
    assert!(resume["models"].as_array().unwrap().iter().any(|m| m["id"] == "claude-opus-5-5"));
    let switch = requests[4]["params"].as_object().unwrap();
    assert_eq!(switch["modelId"], "anthropic/claude-opus-5-5");
    assert!(switch.contains_key("reasoningEffort") && switch["reasoningEffort"].is_null());
    assert!(!switch.contains_key("autoTier") && !switch.contains_key("contextTier"));
    assert_eq!(manager.engine.lock().await.sessions["project"].registry_rev, Some(registry.revision));
    client.force_stop();
  }

  /// The guidance follows where the app's backend runs (see
  /// `agent_skills::guidance_for`). When that changes, the cached session is
  /// resumed again with the other set's skills and instructions.
  #[tokio::test]
  async fn a_changed_guidance_reopens_the_session_with_its_directories() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "thread" } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.detach", json!({ "result": {} })),
      ("session.resume", json!({ "result": { "sessionId": "thread" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let cached = client.create_session(SessionConfig::default().with_session_id(SessionId::new("thread"))).await.unwrap();
    let manager = manager_with(client.clone());
    manager.engine.lock().await.sessions.insert("project".into(), Entry {
      session: Arc::new(cached), cwd: ".".into(), choice: ModelChoice::default(), registry_rev: None,
      guidance: Some(Guidance::Local),
      iq: IqConfig::default(),
      mcp: String::new(), custom_instructions: None, supporting_items: InChat::Unavailable,
    });
    manager.turn_session(
      "project", ".", "thread", ModelChoice::default(), None, None, Vec::new(), Some(Guidance::FabricBacked), None, IqConfig::default(), McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    let requests = server.await.unwrap();
    let resume = &requests[3]["params"];
    let dirs = |key: &str| -> Vec<PathBuf> {
      resume[key].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(PathBuf::from)).collect()).unwrap_or_default()
    };
    assert_eq!(dirs("instructionDirectories"), [agent_skills::instructions_dir(Guidance::FabricBacked)], "{resume}");
    assert_eq!(dirs("skillDirectories"), skill_directories(Guidance::FabricBacked, false, Path::new(".")), "{resume}");
    assert_eq!(manager.engine.lock().await.sessions["project"].guidance, Some(Guidance::FabricBacked));
    client.force_stop();
  }

  /// A Build chat's own tools never wait behind tool search, whose namespace
  /// the runtime can drop on a later turn (issue #103).
  #[tokio::test]
  async fn a_build_chats_own_tools_are_always_in_its_tool_list() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.resume", json!({ "result": { "sessionId": "thread" } })),
      ("session.eventLog.registerInterest", json!({ "result": {} })),
      ("session.skills.reload", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let manager = manager_with(client.clone());
    let tools = vec![Tool::new("fabricator_local_call"), Tool::new("fabricator_local_status").with_defer(DeferMode::Auto)];
    manager.turn_session(
      "project", ".", "thread", ModelChoice::default(), None, None, tools, Some(Guidance::Local), None, IqConfig::default(), McpServers::default(), None, InChat::Unavailable,
    ).await.unwrap();
    let requests = server.await.unwrap();
    let sent = requests[1]["params"]["tools"].as_array().expect("tools");
    assert_eq!(sent.iter().map(|tool| &tool["defer"]).collect::<Vec<_>>(), [&json!("never"), &json!("never")], "{sent:?}");
    client.force_stop();
  }

  #[tokio::test]
  async fn an_explicit_effort_rides_along_on_the_switch() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let session = client.create_session(SessionConfig::default().with_session_id(SessionId::new("s"))).await.unwrap();
    apply_options(&session, &ModelChoice::of(m("anthropic/claude-opus-5-5"), m("low"))).await.unwrap();
    let requests = server.await.unwrap();
    assert_eq!(requests[1]["params"]["reasoningEffort"], "low");
    client.force_stop();
  }

  /// Auto routing tiers must be enabled for the account; a runtime that
  /// rejects one still switches the model.
  #[tokio::test]
  async fn tiers_ride_along_and_a_rejected_tier_still_switches_the_model() {
    let (client, server) = fake_client(vec![
      ("session.create", json!({ "result": { "sessionId": "s" } })),
      ("session.model.switchTo", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "error": { "code": -32602, "message": "Auto tier 'intelligence' is not enabled" } })),
      ("session.model.switchTo", json!({ "result": {} })),
      ("session.model.switchTo", json!({ "result": {} })),
    ]);
    let session = client.create_session(SessionConfig::default().with_session_id(SessionId::new("s"))).await.unwrap();
    apply_options(&session, &ModelChoice::new(m("gpt-6-astra"), m("high"), m("balance"), m("long_context"))).await.unwrap();
    apply_options(&session, &ModelChoice::new(None, None, m("intelligence"), m("long_context"))).await.unwrap();
    apply_options(&session, &ModelChoice::default()).await.unwrap();
    let requests = server.await.unwrap();
    let concrete = requests[1]["params"].as_object().unwrap();
    // A model takes a context tier; an Auto tier only goes with Auto.
    assert_eq!((concrete["modelId"].as_str(), concrete["contextTier"].as_str()), (Some("gpt-6-astra"), Some("long_context")));
    assert!(!concrete.contains_key("autoTier"));
    assert_eq!(concrete["reasoningEffort"], "high");
    let auto = requests[2]["params"].as_object().unwrap();
    assert_eq!((auto["modelId"].as_str(), auto["autoTier"].as_str()), (Some("auto"), Some("intelligence")));
    assert!(!auto.contains_key("contextTier"));
    let retried = requests[3]["params"].as_object().unwrap();
    assert_eq!(retried["modelId"], "auto");
    assert!(!retried.contains_key("autoTier"));
    // Plain Auto says so, or the runtime would keep the tier chosen before.
    let plain = requests[4]["params"].as_object().unwrap();
    assert_eq!((plain["modelId"].as_str(), plain.get("autoTier")), (Some("auto"), Some(&Value::Null)));
    // Auto names no effort: Copilot Fusion's tiers refuse one, even null.
    assert!([auto, retried, plain].iter().all(|params| !params.contains_key("reasoningEffort")));
    client.force_stop();
  }

  #[tokio::test]
  async fn reading_autos_options_leaves_no_session_behind() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": true } })),
      ("session.create", json!({ "result": { "sessionId": "<requested>" } })),
      ("session.model.list", json!({ "result": { "list": [], "auto": { "defaultTier": "balance", "tiers": [
        { "id": "balance", "displayName": "Balance", "description": "A mix", "status": { "enabled": true }, "type": "auto" }
      ] } } })),
      ("session.detach", json!({ "result": {} })),
      ("session.delete", json!({ "result": {} })),
    ]);
    let manager = manager_with(client.clone());
    let tiers = manager.auto_tiers().await.unwrap().unwrap();
    assert_eq!((tiers.default_tier.as_str(), tiers.tiers[0].name.as_str()), ("balance", "Balance"));
    let requests = server.await.unwrap();
    let probe = &requests[1]["params"]["sessionId"];
    assert!(probe.is_string());
    assert_eq!(&requests[4]["params"]["sessionId"], probe);
    client.force_stop();
  }

  /// Signed out of Copilot, a session meant for it (Auto, or one of its models)
  /// runs on the user's own model, waiting on the account only until the
  /// runtime has said it's signed out; with no model of their own, Copilot's
  /// sign-in error stands. Their own model never waits on the account, and one
  /// that can't run anymore gives way to their default, as the pickers show.
  #[tokio::test]
  async fn signed_out_of_copilot_a_session_runs_on_the_users_own_model() {
    let signed_out = || ("auth.getStatus", json!({ "result": { "isAuthenticated": false } }));
    let (client, server) = fake_client(vec![signed_out(), signed_out(), signed_out(), signed_out(), signed_out(), signed_out()]);
    let manager = manager_with(client.clone());
    let own = || Some("ollama/gpt-oss:20b".to_string());
    let resolve = |choice: ModelChoice, runs: bool, own: Option<String>| {
      let manager = &manager;
      async move {
        let mut engine = manager.engine.lock().await;
        tokio::time::timeout(Duration::from_secs(10), CopilotManager::resolve_in(&mut engine, choice, |_| runs, || own))
          .await
          .expect("resolving waited on a request the runtime never got")
          .map(|(_, choice)| choice.model)
      }
    };
    assert_eq!(resolve(ModelChoice::default(), true, own()).await.unwrap().as_deref(), Some("ollama/gpt-oss:20b"));
    // Now known to be signed out: no more waiting on the account.
    assert_eq!(resolve(ModelChoice::of(m("gpt-6-astra"), m("high")), true, own()).await.unwrap().as_deref(), Some("ollama/gpt-oss:20b"));
    assert_eq!(resolve(ModelChoice::of(m("anthropic/claude-opus-5-5"), None), true, None).await.unwrap().as_deref(), Some("anthropic/claude-opus-5-5"));
    // A server that was removed: its model gives way, unless there's nothing to run instead.
    assert_eq!(resolve(ModelChoice::of(m("custom/qwen3"), None), false, own()).await.unwrap().as_deref(), Some("ollama/gpt-oss:20b"));
    assert_eq!(resolve(ModelChoice::of(m("custom/qwen3"), None), false, None).await.unwrap().as_deref(), Some("custom/qwen3"));
    let error = resolve(ModelChoice::default(), true, None).await.unwrap_err();
    assert!(error.starts_with(COPILOT_SIGN_IN_REQUIRED), "{error}");
    assert_eq!(server.await.unwrap().len(), 6, "the account was asked about only while it wasn't known");
    client.force_stop();
  }

  #[test]
  fn auto_offers_copilots_routing_preferences_in_its_order() {
    let meta: AutoTierMetadata = serde_json::from_value(json!({
      "defaultTier": "balance",
      "tiers": [
        { "id": "efficiency", "displayName": "Efficiency", "description": "Faster, lighter models", "status": { "enabled": true }, "type": "auto" },
        { "id": "balance", "displayName": "Balance", "description": "A mix", "status": { "enabled": true, "message": " " }, "type": "auto" },
        { "id": "intelligence", "displayName": "Intelligence", "description": "The most capable models", "status": { "enabled": false, "message": "Not on your plan" }, "type": "auto" },
        { "id": "fast", "displayName": "Fast", "description": "", "status": { "enabled": true }, "type": "latency" },
        { "id": "a b", "displayName": "Odd", "description": "", "status": { "enabled": true }, "type": "auto" }
      ]
    }))
    .unwrap();
    let tiers = map_auto_tiers(meta).unwrap();
    assert_eq!(tiers.default_tier, "balance");
    let shown: Vec<(&str, &str, bool, Option<&str>)> =
      tiers.tiers.iter().map(|t| (t.id.as_str(), t.name.as_str(), t.enabled, t.note.as_deref())).collect();
    assert_eq!(shown, [
      ("efficiency", "Efficiency", true, None),
      ("balance", "Balance", true, None),
      ("intelligence", "Intelligence", false, Some("Not on your plan")),
    ]);
    let none: AutoTierMetadata = serde_json::from_value(json!({ "defaultTier": "balance", "tiers": [] })).unwrap();
    assert!(map_auto_tiers(none).is_none());
  }

  /// Copilot offers Copilot Fusion's effort levels as Auto's tiers, beside a
  /// tier it keeps out of pickers.
  #[test]
  fn auto_offers_copilot_fusions_effort_levels() {
    let meta: AutoTierMetadata = serde_json::from_value(json!({
      "defaultTier": "balance",
      "providerId": "copilot",
      "tiers": [
        { "id": "balance", "displayName": "Standard", "description": "Everyday coding.", "type": "auto", "fusionTier": "standard", "status": { "enabled": true, "pickerVisible": true } },
        { "id": "hydrafusion", "displayName": "High", "description": "Challenging tasks.", "type": "fusion", "fusionTier": "high", "status": { "enabled": true, "pickerVisible": true } },
        { "id": "hydrafusion-max", "displayName": "Max", "description": "The hardest tasks.", "type": "fusion", "fusionTier": "max", "status": { "enabled": false, "message": "Not on your plan" } },
        { "id": "fast", "displayName": "Fast", "description": "Latency.", "type": "auto", "status": { "enabled": true, "pickerVisible": false } }
      ]
    }))
    .unwrap();
    let tiers = map_auto_tiers(meta).unwrap();
    let shown: Vec<(&str, &str, bool, bool)> =
      tiers.tiers.iter().map(|t| (t.id.as_str(), t.name.as_str(), t.enabled, t.fusion)).collect();
    assert_eq!(shown, [
      ("balance", "Standard", true, true),
      ("hydrafusion", "High", true, true),
      ("hydrafusion-max", "Max", false, true),
    ]);
  }

  /// A Fusion draft is staged, and the answer Fusion settles on comes again,
  /// kept, under the same message id: only that one is the answer.
  #[test]
  fn only_the_answer_fusion_settles_on_is_shown() {
    let event = |ephemeral: Option<bool>, data: Value| -> SessionEvent {
      serde_json::from_value(json!({ "id": "e", "timestamp": "t", "ephemeral": ephemeral, "type": "assistant.message", "data": data }))
        .unwrap()
    };
    let fusion = json!({ "fusionId": "f", "pattern": "critique", "policy": "standard" });
    let answer = json!({ "messageId": "m", "content": "ok", "fusion": fusion });
    assert!(is_fusion_draft(&event(Some(true), answer.clone())));
    assert!(!is_fusion_draft(&event(None, answer)));
    assert!(!is_fusion_draft(&event(Some(true), json!({ "messageId": "m", "content": "ok" }))));
  }

  #[test]
  fn only_explicit_missing_session_errors_allow_recreation() {
    for error in ["Session not found abc", "session not found: abc", "Session abc does not exist", "Unknown session abc"] {
      assert!(is_session_not_found(error), "{error}");
    }
    for error in ["File not found", "Not authenticated", "Connection closed", "Permission denied", "Session timed out"] {
      assert!(!is_session_not_found(error), "{error}");
    }
  }

  #[tokio::test]
  async fn sessions_cannot_be_created_before_runtime_auth_is_ready() {
    let (client, server) = fake_client(vec![
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false } })),
      ("auth.getStatus", json!({ "result": { "isAuthenticated": false } })),
    ]);
    let manager = manager_with(client);
    let result = manager.turn_session(
      "project", ".", "unauthenticated-session", ModelChoice::default(), None, None, Vec::new(), None, None, IqConfig::default(), McpServers::default(), None, InChat::Unavailable,
    ).await;
    assert!(result.err().unwrap().contains("Sign in to Copilot"));
    assert!(manager.engine.lock().await.sessions.is_empty());
    assert_eq!(server.await.unwrap().len(), 3);
  }

  #[test]
  fn missing_session_auth_info_is_recoverable_but_general_auth_errors_are_not_replayed() {
    assert!(is_recoverable_session_error(
      "Execution failed: Error: Session was not created with authentication info or custom provider"
    ));
    assert!(!is_recoverable_session_error("Not authenticated"));
    assert!(!is_recoverable_session_error("401 Unauthorized"));
  }

  #[test]
  fn account_changes_exclude_new_engine_work_until_the_guard_is_dropped() {
    let manager = CopilotManager::default();
    let guard = manager.begin_auth_change().unwrap();
    assert!(manager.begin_auth_change().is_err());
    assert!(manager.check_available().is_err());
    drop(guard);
    assert!(manager.check_available().is_ok());
  }

  /// Shorthand for an `Option<String>` from a string literal.
  fn m(v: &str) -> Option<String> {
    Some(v.to_string())
  }

  #[test]
  fn parses_prerelease_and_strips_trailing_period() {
    let raw = "GitHub Copilot CLI 1.0.64-3.\nRun 'copilot update' to check for updates.";
    assert_eq!(parse_cli_version(raw).as_deref(), Some("1.0.64-3"));
  }

  #[test]
  fn parses_plain_semver() {
    assert_eq!(parse_cli_version("copilot version 2.10.0").as_deref(), Some("2.10.0"));
  }

  #[test]
  fn returns_none_when_absent() {
    assert_eq!(parse_cli_version("no version here"), None);
  }

  #[test]
  fn set_model_target_falls_back_to_auto() {
    // No explicit model (or the pseudo "auto"/blank) → the SDK's "auto" router.
    assert_eq!(set_model_target(&None), "auto");
    assert_eq!(set_model_target(&m("")), "auto");
    assert_eq!(set_model_target(&m("   ")), "auto");
    assert_eq!(set_model_target(&m("auto")), "auto");
    // A concrete model passes through verbatim.
    assert_eq!(set_model_target(&m("gpt-5.4-mini")), "gpt-5.4-mini");
  }

  #[test]
  fn switching_to_auto_from_a_named_model_re_applies() {
    // The bug: a session on a concrete model, switched back to Auto, must
    // re-apply (set_model "auto") — not silently reuse the old model.
    assert_eq!(session_sync(&c("gpt-5.4-mini", ""), &c("", "")), Sync::Apply);
    assert_eq!(session_sync(&c("gpt-5.4-mini", ""), &c("auto", "")), Sync::Apply);
  }

  /// A model choice from a model and effort ("" for none).
  fn c(model: &str, effort: &str) -> ModelChoice {
    ModelChoice::of(m(model), m(effort))
  }

  #[test]
  fn models_carry_their_picker_tier_price_and_vision() {
    let flash: Model = serde_json::from_value(json!({
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "capabilities": { "supports": { "vision": true } },
      "modelPickerCategory": "versatile",
      "modelPickerPriceCategory": "low",
      "supportedReasoningEfforts": ["low", "medium", "high"]
    }))
    .unwrap();
    let dto = map_model(&flash).unwrap();
    assert_eq!(dto.category.as_deref(), Some("versatile"));
    assert_eq!(dto.price_category.as_deref(), Some("low"));
    assert!(dto.vision);
    // A tier this SDK doesn't know yet, and no capabilities, map to "unknown".
    let bare: Model = serde_json::from_value(json!({
      "id": "next-model",
      "name": "Next",
      "capabilities": {},
      "modelPickerCategory": "experimental"
    }))
    .unwrap();
    let dto = map_model(&bare).unwrap();
    assert_eq!(dto.category, None);
    assert_eq!(dto.price_category, None);
    assert!(!dto.vision);
  }

  #[test]
  fn unchanged_model_and_effort_reuses() {
    assert_eq!(session_sync(&c("", ""), &c("", "")), Sync::Reuse);
    assert_eq!(session_sync(&c("x", "high"), &c("x", "high")), Sync::Reuse);
    // None and "auto" (and blank) are equivalent, so auto→auto reuses.
    assert_eq!(session_sync(&c("", ""), &c("auto", "")), Sync::Reuse);
    assert_eq!(session_sync(&c("auto", ""), &c("", "")), Sync::Reuse);
  }

  #[test]
  fn model_effort_or_tier_change_applies() {
    assert_eq!(session_sync(&c("a", ""), &c("b", "")), Sync::Apply);
    assert_eq!(session_sync(&c("a", "low"), &c("a", "high")), Sync::Apply);
    // Auto → a concrete model also needs applying.
    assert_eq!(session_sync(&c("", ""), &c("gpt", "")), Sync::Apply);
    let auto = |tier: &str| ModelChoice::new(None, None, m(tier), None);
    assert_eq!(session_sync(&auto("balance"), &auto("intelligence")), Sync::Apply);
    let long = ModelChoice::new(m("gpt-6-astra"), None, None, m("long_context"));
    assert_eq!(session_sync(&c("gpt-6-astra", ""), &long), Sync::Apply);
  }

  #[test]
  fn tiers_only_stick_where_they_apply() {
    // An Auto tier needs Auto; a context tier needs a model; unknown ones drop.
    let choice = ModelChoice::new(m("gpt-6-astra"), m(" high "), m("balance"), m("LONG_CONTEXT"));
    assert_eq!((choice.effort.as_deref(), choice.auto_tier, choice.context_tier.as_deref()), (Some("high"), None, Some("long_context")));
    let auto = ModelChoice::new(m("auto"), None, m("efficiency"), m("long_context"));
    assert_eq!((auto.model, auto.auto_tier.as_deref(), auto.context_tier), (None, Some("efficiency"), None));
    assert_eq!(ModelChoice::new(None, None, m("not a tier!"), None).auto_tier, None);
    assert_eq!(ModelChoice::new(m("gpt-6-astra"), None, None, m("huge")).context_tier, None);
    // On Auto, Copilot decides how hard the model thinks too.
    assert_eq!(ModelChoice::new(None, m("high"), None, None).effort, None);
  }

  #[test]
  fn long_context_models_offer_both_windows_with_their_sizes() {
    let astra: Model = serde_json::from_value(json!({
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "vendor": "OpenAI",
      "capabilities": { "limits": { "max_output_tokens": 128000, "max_prompt_tokens": 272000 } },
      "billing": { "tokenPrices": { "maxPromptTokens": 272000, "longContext": { "maxPromptTokens": 922000 } } }
    }))
    .unwrap();
    let dto = map_model(&astra).unwrap();
    assert_eq!(dto.vendor.as_deref(), Some("OpenAI"));
    let tiers: Vec<(&str, u64)> = dto.context_tiers.iter().map(|t| (t.tier.as_str(), t.tokens)).collect();
    assert_eq!(tiers, [("default", 400_000), ("long_context", 1_050_000)]);
    let plain: Model = serde_json::from_value(json!({
      "id": "gpt-6-luna", "name": "GPT-6 Luna", "capabilities": { "limits": { "max_output_tokens": 128000 } }
    }))
    .unwrap();
    assert!(map_model(&plain).unwrap().context_tiers.is_empty());
  }

  /// A `permission.requested` payload as the runtime sends it: the request nested.
  fn permission(body: Value) -> PermissionRequestData {
    serde_json::from_value(json!({ "requestId": "r1", "permissionRequest": body })).unwrap()
  }

  #[test]
  fn the_build_chat_never_reaches_into_the_local_backends_state() {
    let read = |path: &str| reaches_local_state(&permission(json!({ "kind": "read", "path": path })));
    for state in [".rayfin-local", ".rayfin-local/secrets.json", "C:\\apps\\notes\\.rayfin-local\\db.sqlite", ".Rayfin-Local/keys/signing.json"] {
      assert!(read(state), "{state} must be blocked");
    }
    for fine in ["rayfin-local.toml", "src/App.tsx", "rayfin/rayfin.yml", "C:\\apps\\notes\\.gitignore"] {
      assert!(!read(fine), "{fine} must stay readable");
    }
    let write = |file: &str| reaches_local_state(&permission(json!({ "kind": "write", "fileName": file })));
    assert!(write(".rayfin-local/.gitignore"));
    assert!(!write(".gitignore"));
    let typed = PermissionRequestData {
      kind: Some(PermissionRequestKind::Write),
      extra: json!({ "fileName": "C:/apps/notes/.rayfin-local/secrets.json" }),
      ..Default::default()
    };
    assert!(reaches_local_state(&typed), "older runtimes send the request flat");

    let shell = |command: &str, paths: Value| {
      reaches_local_state(&permission(json!({ "kind": "shell", "fullCommandText": command, "possiblePaths": paths })))
    };
    for blocked in [
      "Get-Content .rayfin-local\\secrets.json",
      "sqlite3 ./.rayfin-local/db.sqlite \"select * from Note\"",
      "rm -rf .rayfin-local",
      "npm run build && type \".\\.rayfin-local\\keys\\signing.json\"",
      "git rm .rayfin-local/secrets.json",
    ] {
      assert!(shell(blocked, json!([])), "{blocked} must be blocked");
    }
    assert!(shell("cat .rayfin*/secrets.json", json!([".rayfin-local/secrets.json"])), "the paths the runtime found count");
    for fine in ["npm run build", "npx vitest run", "git status", "node scripts/check.mjs rayfin-local.toml"] {
      assert!(!shell(fine, json!([])), "{fine} must run");
    }
    // Untracking the folder only changes git's index, as the Advisor's fix asks.
    for untrack in ["git rm -r --cached .rayfin-local", "git rm -r --cached .rayfin-local && git add .gitignore"] {
      assert!(!shell(untrack, json!([".rayfin-local"])), "{untrack} must run");
    }
    let segments = json!({
      "kind": "shell",
      "fullCommandText": "git status; Get-Content .rayfin-local/secrets.json",
      "commandSegments": [
        { "fullCommandText": "git status", "identifier": "git" },
        { "fullCommandText": "Get-Content .rayfin-local/secrets.json", "identifier": "Get-Content" }
      ]
    });
    assert!(reaches_local_state(&permission(segments)));
    assert!(!reaches_local_state(&permission(json!({ "kind": "url", "url": "https://rayfin.ai/.rayfin-local" }))));
  }

  #[tokio::test]
  async fn a_denial_says_what_to_do_instead_and_fails_only_the_call() {
    async fn decide(policy: &dyn PermissionHandler, body: Value) -> PermissionResult {
      policy.handle(SessionId::from("s"), RequestId::new("1"), permission(body)).await
    }
    let message = |result: PermissionResult| match result {
      PermissionResult::Decision { decision: PermissionDecision::DeniedByPermissionRequestHook(denied), .. } => {
        assert_eq!(denied.interrupt, Some(false), "the turn carries on");
        denied.message.unwrap()
      }
      other => panic!("expected a denial, got {other:?}"),
    };
    let read_secrets = json!({ "kind": "read", "path": ".rayfin-local/secrets.json" });
    let local = build_chat_policy("a-personal-project", &[Tool::new(LOCAL_STATUS_TOOL), Tool::new("fabricator_local_call")], IqConfig::default(), mcp::Permits::default());
    let said = message(decide(local.as_ref(), read_secrets.clone()).await);
    assert!(said.contains("Fabricator keeps this app's local data in `.rayfin-local`"), "{said}");
    assert!(said.contains("`fabricator_local_status`") && said.contains("`fabricator_local_call`"), "{said}");
    // Without the local backend tools (a Fabric-backed session), it doesn't point at them.
    let fabric_backed = build_chat_policy("a-personal-project", &[Tool::new("fabricator_connect_fabric_iq")], IqConfig::default(), mcp::Permits::default());
    assert!(!message(decide(fabric_backed.as_ref(), read_secrets).await).contains("fabricator_local"));
    assert!(matches!(
      decide(local.as_ref(), json!({ "kind": "write", "fileName": "src/App.tsx" })).await,
      PermissionResult::Decision { decision: PermissionDecision::ApproveOnce(_), .. }
    ));
    // A team project keeps its own guardrails as well.
    let team = BuildChatPolicy { inner: Arc::new(crate::services::team::guard::TeamChatPolicy), local_tools: false, supporting_items: InChat::Unavailable, plugins_now: Arc::new(|| None), iq: IqConfig::default(), mcp: mcp::Permits::default() };
    assert!(matches!(
      decide(&team, json!({ "kind": "shell", "fullCommandText": "npx rayfin up --yes" })).await,
      PermissionResult::Decision { decision: PermissionDecision::UserNotAvailable(_), .. }
    ));
    message(decide(&team, json!({ "kind": "shell", "fullCommandText": "del .rayfin-local\\db.sqlite" })).await);
  }

  /// Chat never creates, changes or deletes Fabric items from the shell, in any
  /// of the usual ways; it reads, and a session with supporting items is told
  /// to use their tools.
  #[tokio::test]
  async fn a_build_chat_never_writes_to_fabric_from_the_shell() {
    let writes = |command: &str| shell_writes_fabric(&json!({ "kind": "shell", "fullCommandText": command }));
    for command in [
      "az rest --method post --url https://api.fabric.microsoft.com/v1/workspaces/w/semanticModels --body @model.json",
      "az rest -m PATCH --uri \"https://api.fabric.microsoft.com/v1/workspaces/w/items/i\"",
      "az.cmd rest --method=delete --url https://api.fabric.microsoft.com/v1/workspaces/w/items/i",
      "curl -X POST https://api.powerbi.com/v1.0/myorg/groups/g/datasets/d/refreshes",
      "curl -s https://api.fabric.microsoft.com/v1/workspaces/w/items -H \"Authorization: Bearer $t\" -d @item.json",
      "curl.exe --request put https://api.fabric.microsoft.com/v1/x --data '{}'",
      "Invoke-RestMethod -Method Post -Uri https://api.fabric.microsoft.com/v1/workspaces/w/items -Body $b",
      "$u = 'https://api.fabric.microsoft.com/v1/workspaces/w/items'; irm $u -Method:Delete",
      "python -c \"import requests; requests.post('https://api.fabric.microsoft.com/v1/workspaces/w/items', json=b)\"",
      "node -e \"fetch('https://wabi-west-us3-a-primary-redirect.analysis.windows.net/v1/x', { method: 'PUT' })\"",
      "curl -X PUT \"https://onelake.dfs.fabric.microsoft.com/w/l/Files/data/a.csv?resource=file\"",
      "curl -X PATCH https://msit-onelake.dfs.fabric.microsoft.com/w/l/Files/a.csv?action=append --data-binary @a.csv",
      "azcopy copy ./data/orders.csv \"https://onelake.blob.fabric.microsoft.com/w/l/Files/\" --trusted-microsoft-suffixes=onelake.blob.fabric.microsoft.com",
      "az storage fs file upload --account-name onelake --file-system w --path l/Files/a.csv --source a.csv --auth-mode login",
      "wget --post-data='{}' https://api.powerbi.com/v1.0/myorg/datasets",
      "fab mkdir ws.Workspace/Sales.SemanticModel",
      "fab rm ws.Workspace/Sales.SemanticModel -f",
      "fab api -X post workspaces/w/items",
    ] {
      assert!(writes(command), "{command}");
    }
    for command in [
      "az rest --url https://api.fabric.microsoft.com/v1/workspaces/w/items",
      "az rest --method get --url https://api.fabric.microsoft.com/v1/workspaces",
      "az rest --method post --url https://api.fabric.microsoft.com/v1/workspaces/w/semanticModels/m/getDefinition",
      "curl https://api.powerbi.com/v1.0/myorg/groups",
      "curl -X POST https://api.powerbi.com/v1.0/myorg/datasets/d/executeQueries -d @query.json",
      "curl -X POST http://localhost:4000/api/items -d '{}'",
      "npx rayfin connector add --type fabric-semanticmodel --workspace-id w --item-id i --name sales",
      "curl https://onelake.dfs.fabric.microsoft.com/w/l/Files/data/a.csv -o a.csv",
      "azcopy list \"https://onelake.blob.fabric.microsoft.com/w/l/Files/\"",
      "azcopy copy ./a.csv ./b.csv",
      "fab ls ws.Workspace",
      "git commit -m \"post the sales model\"",
    ] {
      assert!(!writes(command), "{command}");
    }

    let message = |result: PermissionResult| match result {
      PermissionResult::Decision { decision: PermissionDecision::DeniedByPermissionRequestHook(denied), .. } => {
        assert_eq!(denied.interrupt, Some(false), "the turn carries on");
        denied.message.unwrap()
      }
      other => panic!("expected a denial, got {other:?}"),
    };
    let post = json!({ "kind": "shell", "fullCommandText": "curl -X POST https://api.fabric.microsoft.com/v1/workspaces/w/items" });
    let decide = |policy: Arc<dyn PermissionHandler>, body: Value| async move {
      policy.handle(SessionId::from("s"), RequestId::new("1"), permission(body)).await
    };
    let tools = [Tool::new(crate::services::supporting_items::tools::APPLY_TOOL)];
    let with = build_chat_policy("a-personal-project", &tools, IqConfig::default(), mcp::Permits::default());
    let said = message(decide(with, post.clone()).await);
    assert!(said.contains("fabricator_apply_supporting_items"), "{said}");
    // Off in the app's chat: chat can ask the user to turn them on.
    let tools = [Tool::new(crate::services::supporting_items::tools::TURN_ON_TOOL)];
    let off = build_chat_policy("a-personal-project", &tools, IqConfig::default(), mcp::Permits::default());
    let said = message(decide(off, post.clone()).await);
    assert!(said.contains("fabricator_turn_on_supporting_items") && !said.contains("fabricator_apply"), "{said}");
    let without = build_chat_policy("a-personal-project", &[], IqConfig::default(), mcp::Permits::default());
    let said = message(decide(without.clone(), post).await);
    assert!(said.contains("Supporting items") && !said.contains("fabricator_apply"), "{said}");
    let read = json!({ "kind": "shell", "fullCommandText": "az rest --url https://api.fabric.microsoft.com/v1/workspaces" });
    assert!(matches!(
      decide(without, read).await,
      PermissionResult::Decision { decision: PermissionDecision::ApproveOnce(_), .. }
    ));
  }

  #[tokio::test]
  async fn build_chat_uses_iq_tools_only_to_read_and_only_while_they_are_on() {
    let policy = build_chat_policy("a-personal-project", &[], IqConfig { fabric: false, work: true }, mcp::Permits::default());
    let call = |server: &str, tool: &str| {
      permission(json!({ "kind": "mcp", "serverName": server, "toolName": tool, "toolTitle": tool, "readOnly": false }))
    };
    let approved = |result: PermissionResult| {
      matches!(result, PermissionResult::Decision { decision: PermissionDecision::ApproveOnce(_), .. })
    };
    let decide = |data| policy.handle(SessionId::from("s"), RequestId::new("1"), data);
    assert!(approved(decide(call("workiq", "fetch")).await));
    // Other servers keep the chat's usual policy.
    assert!(approved(decide(call("rayfin", "search_docs")).await));
    for (server, tool) in [("workiq", "do_action"), ("workiq", "delete_entity"), ("FabricIQ", "ExecuteQuery")] {
      match decide(call(server, tool)).await {
        PermissionResult::Decision { decision: PermissionDecision::DeniedByPermissionRequestHook(denied), .. } => {
          assert_eq!(denied.interrupt, Some(false), "the turn carries on");
          assert!(denied.message.unwrap().contains("only to read"));
        }
        other => panic!("{server} {tool} must be declined, got {other:?}"),
      }
    }
  }

  /// Turning Fabric IQ on as the chat works lets the same session use it, and
  /// turning it off stops that straight away.
  #[tokio::test]
  async fn build_chat_follows_the_plugins_as_they_are_turned_on_and_off() {
    let on = Arc::new(std::sync::Mutex::new(IqConfig::default()));
    let plugins_now: PluginsNow = {
      let on = on.clone();
      Arc::new(move || Some(*on.lock().unwrap()))
    };
    let policy = BuildChatPolicy {
      inner: Arc::new(ApproveAllHandler),
      local_tools: false,
      supporting_items: InChat::Unavailable,
      plugins_now,
      iq: IqConfig::default(),
      mcp: mcp::Permits::default(),
    };
    let query = || {
      permission(json!({ "kind": "mcp", "serverName": "FabricIQ", "toolName": "ExecuteQuery", "toolTitle": "ExecuteQuery", "readOnly": false }))
    };
    let approved = |result: PermissionResult| {
      matches!(result, PermissionResult::Decision { decision: PermissionDecision::ApproveOnce(_), .. })
    };
    let decide = |data| policy.handle(SessionId::from("s"), RequestId::new("1"), data);
    assert!(!approved(decide(query()).await));
    *on.lock().unwrap() = IqConfig { fabric: true, work: false };
    assert!(approved(decide(query()).await));
    *on.lock().unwrap() = IqConfig::default();
    assert!(!approved(decide(query()).await));
  }
  #[tokio::test]
  async fn build_chat_uses_only_tools_that_read_of_a_read_only_mcp_server_and_in_a_team_app() {
    let server = |id: &str, read_only: bool| -> crate::types::McpServerEntry {
      serde_json::from_value(json!({ "id": id, "name": id, "transport": "http", "url": "https://x.dev/mcp", "readOnly": read_only }))
        .unwrap()
    };
    let call = |server: &str, read_only: bool| {
      permission(json!({ "kind": "mcp", "serverName": server, "toolName": "do_it", "toolTitle": "Do it", "readOnly": read_only }))
    };
    async fn decide(policy: &dyn PermissionHandler, data: PermissionRequestData) -> PermissionResult {
      policy.handle(SessionId::from("s"), RequestId::new("1"), data).await
    }
    let approved = |result: &PermissionResult| {
      matches!(result, PermissionResult::Decision { decision: PermissionDecision::ApproveOnce(_), .. })
    };
    let declined = |result: PermissionResult| match result {
      PermissionResult::Decision { decision: PermissionDecision::DeniedByPermissionRequestHook(denied), .. } => {
        assert_eq!(denied.interrupt, Some(false), "the turn carries on");
        denied.message.unwrap()
      }
      other => panic!("expected a denial, got {other:?}"),
    };
    let only = |entry| McpServers::only(entry, Default::default(), None).permits();
    let open = build_chat_policy("a-personal-project", &[], IqConfig::default(), only(server("chart", false)));
    assert!(approved(&decide(open.as_ref(), call("chart", false)).await));
    let read_only = build_chat_policy("a-personal-project", &[], IqConfig::default(), only(server("learn", true)));
    assert!(approved(&decide(read_only.as_ref(), call("learn", true)).await));
    let said = declined(decide(read_only.as_ref(), call("learn", false)).await);
    assert!(said.starts_with("The user lets this chat use only the tools of this MCP server that only read"), "{said}");
    // In a team app, no server's tools that change things, before the team's own guardrails.
    let project: crate::types::StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "App", "path": "C:\\apps\\app", "addedAt": "2026-01-01T00:00:00.000Z", "plugins": ["mcp:chart"],
      "team": { "workspaceId": "w", "folder": "app", "worktree": "C:\\team\\app" }
    }))
    .unwrap();
    let mut settings: crate::types::AppSettings = serde_json::from_value(json!({ "theme": "dark" })).unwrap();
    settings.mcp_servers = vec![server("chart", false)];
    let team = BuildChatPolicy {
      inner: Arc::new(crate::services::team::guard::TeamChatPolicy),
      local_tools: false,
      supporting_items: InChat::Unavailable,
      plugins_now: Arc::new(|| None),
      iq: IqConfig::default(),
      mcp: McpServers::for_project(&project, &settings).permits(),
    };
    assert!(declined(decide(&team, call("chart", false)).await).starts_with("In a team app"));
    assert!(approved(&decide(&team, call("chart", true)).await));
  }
}
