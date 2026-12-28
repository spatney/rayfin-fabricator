//! JSON-file persistence for app state — the Rust counterpart to
//! `src/main/services/store.ts`. State lives in `studio.json` under the per-user
//! data directory and is cached in memory. Several Fabricator windows, each its
//! own process, can share the file: each use of the store holds a lock file
//! beside it and reads the file again when another window changed it, and each
//! change replaces the file whole, so no window overwrites another's changes.
//! Credentials are never persisted here (each CLI owns its own credential store).

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use once_cell::sync::Lazy;
use serde::Deserialize;
use serde_json::Value;

use super::paths;
use crate::types::{
  AppSettings, ByokProviderSettings, ByokSettings, ChatDefaults, ExperimentFlags, McpServerEntry, ProjectsState,
  StudioProject, TeamWorkspace,
};

struct Cache {
  /// The file this copy was read from, and is saved to.
  path: PathBuf,
  /// The file as this window last read or wrote it.
  seen: Seen,
  /// `persist` saved it since the store was last locked.
  written: bool,
  state: ProjectsState,
  settings: AppSettings,
}

/// How a window tells that the store changed since it last read it: another
/// window wrote a new generation into the lock file, or the file itself changed.
#[derive(Clone, Debug, PartialEq)]
struct Seen {
  generation: Option<String>,
  modified: Option<SystemTime>,
  len: Option<u64>,
}

static CACHE: Lazy<Mutex<Option<Cache>>> = Lazy::new(|| Mutex::new(None));

fn default_state() -> ProjectsState {
  ProjectsState {
    workspace_root: paths::home_dir()
      .join("RayfinProjects")
      .to_string_lossy()
      .to_string(),
    active_project_id: None,
    projects: vec![],
    team_workspaces: vec![],
    recent_locations: vec![],
  }
}

fn default_flags() -> ExperimentFlags {
  ExperimentFlags {
    team_workspaces: Some(false),
    work_iq: Some(false),
    training_data: Some(false),
    ask_apps: Some(false),
    publish_pipelines: Some(false),
    kaizen: Some(false),
    newer: serde_json::Map::new(),
  }
}

/// The flags of experiments that ended, which no Fabricator reads anymore.
const RETIRED_FLAGS: &[&str] = &[
  "advisorAutoRun",
  "compatibilityRendering",
  "chatModeSelector",
  "localDevPreview",
  "designStudio",
  "manualDeploy",
  "byok",
  "localDevelopment",
  "fabricIq",
  "proWorkspaces",
  "appGallery",
  "mcpServers",
  "appExport",
  "goals",
  "mascot",
  "parallelUi",
  "previewDesignMode",
  "reportMigration",
  "sideThreads",
  "supportingItems",
  "customTools",
];

fn default_settings() -> AppSettings {
  AppSettings {
    theme: "system".to_string(),
    ui_scale: Some(1.0),
    language: None,
    experiments: Some(default_flags()),
    full_diagnostics: Some(false),
    deploy_mode: None,
    byok: None,
    mcp_servers: Vec::new(),
    chat_defaults: None,
    custom_instructions: None,
  }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawStore {
  workspace_root: Option<String>,
  #[serde(default)]
  projects: Vec<StudioProject>,
  #[serde(default)]
  team_workspaces: Vec<TeamWorkspace>,
  #[serde(default)]
  recent_locations: Vec<String>,
  /// Read as JSON first, so settings that can't be read fall back to the
  /// defaults without losing the projects (see [`settings_from`]).
  #[serde(default)]
  settings: Option<Value>,
}

/// The saved settings. Settings that can't be read fall back to the defaults
/// without losing the projects. Retired experiments' flags are dropped, and
/// the flags of experiments a newer Fabricator added are kept.
fn settings_from(saved: Option<Value>) -> AppSettings {
  let mut settings: AppSettings =
    saved.and_then(|settings| serde_json::from_value(settings).ok()).unwrap_or_else(default_settings);
  if let Some(flags) = settings.experiments.as_mut() {
    flags.newer.retain(|flag, on| on.is_boolean() && !RETIRED_FLAGS.contains(&flag.as_str()));
  }
  settings
}

/// Add to `theirs`, the experiment flags in the store another window saved,
/// the ones in `ours` it leaves out. A window that knows a flag saves it, on
/// or off, so one that's gone was dropped by an older Fabricator that doesn't
/// know it, such as an installed release beside a newer one. Whether any was.
fn keep_dropped_flags(ours: Option<&ExperimentFlags>, theirs: &mut Option<ExperimentFlags>) -> bool {
  let Some(Value::Object(ours)) = ours.and_then(|flags| serde_json::to_value(flags).ok()) else { return false };
  let mut flags = match theirs.as_ref().and_then(|flags| serde_json::to_value(flags).ok()) {
    Some(Value::Object(flags)) => flags,
    _ => serde_json::Map::new(),
  };
  let mut kept = false;
  for (flag, on) in ours {
    if !flags.contains_key(&flag) {
      flags.insert(flag, on);
      kept = true;
    }
  }
  if kept {
    match serde_json::from_value(Value::Object(flags)) {
      Ok(flags) => *theirs = Some(flags),
      Err(_) => return false,
    }
  }
  kept
}

/// The projects a saved store holds. The project that was open when
/// Fabricator closed isn't opened again (the store still records it): a
/// launch opens on Home.
fn state_from(parsed: RawStore) -> ProjectsState {
  let mut state = default_state();
  if let Some(root) = parsed.workspace_root {
    state.workspace_root = root;
  }
  state.projects = parsed.projects;
  state.team_workspaces = parsed.team_workspaces;
  state.recent_locations = parsed.recent_locations;
  state
}

/// The store saved at `path`: the defaults when there's none yet, and `None`
/// when it can't be read or parsed (another program may have it open).
fn read(path: &Path) -> Option<(ProjectsState, AppSettings)> {
  match std::fs::read_to_string(path) {
    Ok(raw) => {
      let mut parsed = serde_json::from_str::<RawStore>(&raw).ok()?;
      let settings = settings_from(parsed.settings.take());
      Some((state_from(parsed), settings))
    }
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some((default_state(), default_settings())),
    Err(_) => None,
  }
}

impl Cache {
  /// The first read of the store. One that can't be read starts from the defaults.
  fn load(path: &Path, seen: Seen) -> Cache {
    let (state, settings) = read(path).unwrap_or_else(|| (default_state(), default_settings()));
    Cache { path: path.to_path_buf(), seen, written: false, state, settings }
  }

  /// Take in the store another window changed. The project open in this window
  /// stays open, unless the other window removed it, and so do the experiments
  /// on here that an older Fabricator, which doesn't know them, left out: they
  /// go back into the store. A store that can't be read for a moment keeps this
  /// copy, and is read again on the next use.
  fn reload(&mut self, seen: Seen) {
    let Some((mut state, mut settings)) = read(&self.path) else {
      log::warn!("couldn't read the project store at {} again", self.path.display());
      return;
    };
    let open = self.state.active_project_id.take();
    state.active_project_id = open.filter(|id| state.projects.iter().any(|p| &p.id == id));
    let kept = keep_dropped_flags(self.settings.experiments.as_ref(), &mut settings.experiments);
    self.state = state;
    self.settings = settings;
    self.seen = seen;
    if kept {
      log::info!("kept the experiment flags another Fabricator window left out of the project store");
      persist(self);
    }
  }
}

/// How long a window waits for another to finish with the store before it
/// goes ahead anyway, rather than freeze.
const LOCK_WAIT: Duration = Duration::from_secs(10);

/// The lock file beside the store, held while a window reads or changes it. Its
/// content is the store's generation, which each change replaces. Without a
/// lock file (it can't be created), windows only notice changes to the store
/// itself.
struct StoreLock(Option<File>);

impl StoreLock {
  fn take(store: &Path) -> StoreLock {
    if let Some(dir) = store.parent() {
      let _ = std::fs::create_dir_all(dir);
    }
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(store.with_extension("json.lock"));
    let file = match file {
      Ok(file) => file,
      Err(e) => {
        log::warn!("couldn't open the project store's lock file: {e}");
        return StoreLock(None);
      }
    };
    let deadline = Instant::now() + LOCK_WAIT;
    loop {
      match file.try_lock() {
        Ok(()) => return StoreLock(Some(file)),
        Err(TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
        Err(e) => {
          log::warn!("going ahead without the project store's lock: {e}");
          return StoreLock(None);
        }
      }
    }
  }

  fn generation(&mut self) -> Option<String> {
    let file = self.0.as_mut()?;
    let mut generation = String::new();
    file.rewind().ok()?;
    file.read_to_string(&mut generation).ok()?;
    Some(generation)
  }

  /// Tell the other windows the store changed.
  fn bump(&mut self) -> Option<String> {
    let file = self.0.as_mut()?;
    let generation = uuid::Uuid::new_v4().simple().to_string();
    file.set_len(0).ok()?;
    file.rewind().ok()?;
    file.write_all(generation.as_bytes()).ok()?;
    Some(generation)
  }

  fn seen(&mut self, store: &Path) -> Seen {
    let meta = std::fs::metadata(store).ok();
    Seen {
      generation: self.generation(),
      modified: meta.as_ref().and_then(|m| m.modified().ok()),
      len: meta.map(|m| m.len()),
    }
  }
}

fn with_cache<R>(f: impl FnOnce(&mut Cache) -> R) -> R {
  with_store(&CACHE, &paths::store_file(), f)
}

/// Run `f` on `slot`, this window's copy of the store at `path`, holding the
/// store's lock, after reading the store again if another window changed it.
fn with_store<R>(slot: &Mutex<Option<Cache>>, path: &Path, f: impl FnOnce(&mut Cache) -> R) -> R {
  let mut guard = slot.lock().unwrap();
  let mut lock = StoreLock::take(path);
  let seen = lock.seen(path);
  match guard.as_mut() {
    Some(cache) if cache.path == path => {
      if cache.seen != seen {
        cache.reload(seen);
      }
    }
    _ => *guard = Some(Cache::load(path, seen)),
  }
  let cache = guard.as_mut().unwrap();
  let out = f(cache);
  if std::mem::take(&mut cache.written) {
    let generation = lock.bump();
    cache.seen = Seen { generation, ..lock.seen(path) };
  }
  out
}

/// Save the cache as `{ ...state, settings }`, replacing the file whole so a
/// window never reads half of it.
fn persist(cache: &mut Cache) {
  let mut value = match serde_json::to_value(&cache.state) {
    Ok(v) => v,
    Err(_) => return,
  };
  if let Value::Object(ref mut map) = value {
    if let Ok(s) = serde_json::to_value(&cache.settings) {
      map.insert("settings".to_string(), s);
    }
  }
  match serde_json::to_string_pretty(&value) {
    Ok(text) => match replace_file(&cache.path, &text) {
      Ok(()) => cache.written = true,
      Err(e) => log::error!("failed to persist project store to {}: {e}", cache.path.display()),
    },
    Err(e) => log::error!("failed to serialize project store: {e}"),
  }
}

/// Write `path` through a temporary file beside it. Antivirus or a backup tool
/// can hold the file for a moment; if it keeps it, the file is written in place.
pub(crate) fn replace_file(path: &Path, text: &str) -> std::io::Result<()> {
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir)?;
  }
  let tmp = path.with_extension("json.tmp");
  std::fs::write(&tmp, text)?;
  for attempt in 0..4 {
    match std::fs::rename(&tmp, path) {
      Ok(()) => return Ok(()),
      Err(_) if attempt < 3 => std::thread::sleep(Duration::from_millis(25)),
      Err(_) => break,
    }
  }
  let _ = std::fs::remove_file(&tmp);
  std::fs::write(path, text)
}

pub fn get_state() -> ProjectsState {
  with_cache(|c| c.state.clone())
}

pub fn get_settings() -> AppSettings {
  with_cache(|c| c.settings.clone())
}

/// Patch fields of the settings (deep-merging experiment flags) and persist.
/// A `language` Fabricator doesn't come in, such as "system", leaves it to the
/// computer.
pub fn set_settings(
  theme: Option<String>,
  ui_scale: Option<f64>,
  language: Option<String>,
  experiments: Option<ExperimentFlags>,
  full_diagnostics: Option<bool>,
  deploy_mode: Option<String>,
) -> AppSettings {
  with_cache(|c| {
    if let Some(t) = theme {
      c.settings.theme = t;
    }
    if let Some(s) = ui_scale {
      c.settings.ui_scale = Some(s.clamp(0.5, 2.0));
    }
    if let Some(language) = language {
      c.settings.language = crate::i18n::LANGUAGES.contains(&language.as_str()).then_some(language);
    }
    if let Some(v) = full_diagnostics {
      c.settings.full_diagnostics = Some(v);
    }
    if let Some(mode) = deploy_mode.filter(|m| m == "auto" || m == "manual") {
      c.settings.deploy_mode = Some(mode);
    }
    if let Some(patch) = experiments {
      merge_experiments(&mut c.settings.experiments, patch);
    }
    persist(c);
    c.settings.clone()
  })
}

fn merge_experiments(experiments: &mut Option<ExperimentFlags>, patch: ExperimentFlags) {
  let current = experiments.get_or_insert_with(default_flags);
  if let Some(v) = patch.team_workspaces { current.team_workspaces = Some(v); }
  if let Some(v) = patch.work_iq { current.work_iq = Some(v); }
  if let Some(v) = patch.training_data { current.training_data = Some(v); }
  if let Some(v) = patch.ask_apps { current.ask_apps = Some(v); }
  if let Some(v) = patch.publish_pipelines { current.publish_pipelines = Some(v); }
  if let Some(v) = patch.kaizen { current.kaizen = Some(v); }
}

/// Each provider's models and the ones shown in the model pickers.
pub fn byok_settings() -> ByokSettings {
  with_cache(|c| c.settings.byok.clone().unwrap_or_default())
}

/// Replace one provider's settings (or, with `None`, forget the provider).
pub fn set_byok_provider(provider: &str, value: Option<ByokProviderSettings>) {
  with_cache(|c| {
    let byok = c.settings.byok.get_or_insert_with(Default::default);
    match value {
      Some(v) => {
        byok.providers.insert(provider.to_string(), v);
      }
      None => {
        byok.providers.remove(provider);
      }
    }
    persist(c);
  })
}

/// True when the Team workspaces experiment is on.
pub fn team_workspaces_enabled() -> bool {
  with_cache(|c| {
    c.settings
      .experiments
      .as_ref()
      .and_then(|e| e.team_workspaces)
      .unwrap_or(false)
  })
}

/// True when the Collect training data experiment is on.
pub fn training_data_enabled() -> bool {
  with_cache(|c| c.settings.experiments.as_ref().and_then(|e| e.training_data).unwrap_or(false))
}

/// True when the Ask your apps experiment is on.
pub fn ask_apps_enabled() -> bool {
  with_cache(|c| c.settings.experiments.as_ref().and_then(|e| e.ask_apps).unwrap_or(false))
}

/// True when the experiment for GitHub and Azure DevOps steps in publish pipelines is on.
pub fn pipeline_providers_enabled() -> bool {
  with_cache(|c| c.settings.experiments.as_ref().and_then(|e| e.publish_pipelines).unwrap_or(false))
}

/// True when the Kaizen experiment is on.
pub fn kaizen_enabled() -> bool {
  with_cache(|c| c.settings.experiments.as_ref().and_then(|e| e.kaizen).unwrap_or(false))
}

/// The MCP servers the user added, in the order they were added.
pub fn mcp_servers() -> Vec<McpServerEntry> {
  with_cache(|c| c.settings.mcp_servers.clone())
}

/// Add an MCP server, or replace the one with its id, and return them all.
pub fn upsert_mcp_server(server: McpServerEntry) -> Vec<McpServerEntry> {
  with_cache(|c| {
    match c.settings.mcp_servers.iter_mut().find(|s| s.id == server.id) {
      Some(saved) => *saved = server,
      None => c.settings.mcp_servers.push(server),
    }
    persist(c);
    c.settings.mcp_servers.clone()
  })
}

/// Forget an MCP server, and turn it off in every chat that has it on, and in
/// the chat defaults. Returns the servers left.
pub fn remove_mcp_server(id: &str) -> Vec<McpServerEntry> {
  let plugin = format!("mcp:{id}");
  with_cache(|c| {
    c.settings.mcp_servers.retain(|s| s.id != id);
    for project in &mut c.state.projects {
      project.plugins.retain(|p| *p != plugin);
    }
    if let Some(defaults) = c.settings.chat_defaults.as_mut() {
      defaults.plugins.retain(|p| *p != plugin);
    }
    persist(c);
    c.settings.mcp_servers.clone()
  })
}

/// Save what a new project's chat starts with (already checked: see
/// `commands::chat::chat_defaults`), and return the settings.
pub fn set_chat_defaults(defaults: ChatDefaults) -> AppSettings {
  with_cache(|c| {
    c.settings.chat_defaults = Some(defaults);
    persist(c);
    c.settings.clone()
  })
}

/// Save the user's custom instructions (already checked: see
/// `agent_skills::custom_instructions`), none clearing them, and return the
/// settings.
pub fn set_custom_instructions(instructions: Option<String>) -> AppSettings {
  with_cache(|c| {
    c.settings.custom_instructions = instructions;
    persist(c);
    c.settings.clone()
  })
}

/// True when chat turns don't publish personal apps: the changes stay on this
/// computer until the user publishes them. The published apps panel's "Publish
/// after each chat turn" saves the user's choice ("auto" or "manual"), which
/// always wins. Without one, turns don't publish: the app runs on this computer,
/// and publishing is the user's choice.
fn is_manual_deploy(settings: &AppSettings) -> bool {
  settings.deploy_mode.as_deref() != Some("auto")
}

/// True when chat turns don't publish (see [`is_manual_deploy`]). Every decision
/// the backend makes about publishing after a turn goes through this.
pub fn manual_deploy_enabled() -> bool {
  with_cache(|c| is_manual_deploy(&c.settings))
}

pub fn team_workspaces() -> Vec<TeamWorkspace> {
  with_cache(|c| c.state.team_workspaces.clone())
}

pub fn find_team_workspace(id: &str) -> Option<TeamWorkspace> {
  with_cache(|c| c.state.team_workspaces.iter().find(|w| w.id == id).cloned())
}

/// Insert or replace a team workspace (matched by id).
pub fn upsert_team_workspace(workspace: TeamWorkspace) -> ProjectsState {
  with_cache(|c| {
    match c.state.team_workspaces.iter_mut().find(|w| w.id == workspace.id) {
      Some(existing) => *existing = workspace,
      None => c.state.team_workspaces.push(workspace),
    }
    persist(c);
    c.state.clone()
  })
}

/// Mutate a team workspace in place (id preserved) and persist.
pub fn mutate_team_workspace(id: &str, f: impl FnOnce(&mut TeamWorkspace)) -> Option<TeamWorkspace> {
  with_cache(|c| {
    let updated = c.state.team_workspaces.iter_mut().find(|w| w.id == id).map(|w| {
      let keep = w.id.clone();
      f(w);
      w.id = keep;
      w.clone()
    });
    persist(c);
    updated
  })
}

/// Forget a team workspace and every local project bound to it.
pub fn remove_team_workspace(id: &str) -> ProjectsState {
  with_cache(|c| {
    c.state.team_workspaces.retain(|w| w.id != id);
    let removed: Vec<String> = c
      .state
      .projects
      .iter()
      .filter(|p| p.team.as_ref().is_some_and(|t| t.workspace_id == id))
      .map(|p| p.id.clone())
      .collect();
    c.state.projects.retain(|p| !removed.contains(&p.id));
    if c.state.active_project_id.as_ref().is_some_and(|a| removed.contains(a)) {
      c.state.active_project_id = None;
    }
    persist(c);
    c.state.clone()
  })
}

pub fn set_workspace_root(path: String) -> ProjectsState {
  with_cache(|c| {
    c.state.workspace_root = path;
    persist(c);
    c.state.clone()
  })
}

/// How many folders New project remembers.
const RECENT_LOCATIONS: usize = 5;

/// `recent` with `path` first, without another spelling of it, keeping the
/// most recent [`RECENT_LOCATIONS`].
fn with_recent(mut recent: Vec<String>, path: &str) -> Vec<String> {
  recent.retain(|known| !crate::commands::util::same_path(known, path));
  recent.insert(0, path.to_string());
  recent.truncate(RECENT_LOCATIONS);
  recent
}

/// Remember a folder, other than the projects folder, that a new project went in.
pub fn remember_location(path: &str) -> ProjectsState {
  with_cache(|c| {
    c.state.recent_locations = with_recent(std::mem::take(&mut c.state.recent_locations), path);
    persist(c);
    c.state.clone()
  })
}

pub fn set_active(id: Option<String>) -> ProjectsState {
  with_cache(|c| {
    if let Some(ref want) = id {
      // Bump the selected project to the front so Home shows true
      // most-recently-used order (matches how upsert_project front-loads
      // newly created / opened projects), and note when it was opened.
      if let Some(pos) = c.state.projects.iter().position(|p| &p.id == want) {
        c.state.projects[pos].last_opened_at = Some(crate::commands::util::now_iso());
        if pos != 0 {
          let p = c.state.projects.remove(pos);
          c.state.projects.insert(0, p);
        }
      } else {
        return c.state.clone();
      }
    }
    c.state.active_project_id = id;
    persist(c);
    c.state.clone()
  })
}

/// Pin a project to the top of Home's recent projects, or unpin it.
pub fn set_pinned(id: &str, pinned: bool) -> ProjectsState {
  mutate_project(id, |p| p.pinned = pinned)
}

/// Insert or update a project (matched by id), keeping it at the front.
pub fn upsert_project(project: StudioProject) -> ProjectsState {
  with_cache(|c| {
    c.state.projects.retain(|p| p.id != project.id);
    c.state.projects.insert(0, project);
    persist(c);
    c.state.clone()
  })
}

/// Add a batch to Home in one store update. Another window may have added
/// some of these paths while the picker was open; keep its records and IDs.
pub fn add_projects(projects: Vec<StudioProject>) -> usize {
  with_cache(|c| add_new_projects(c, projects))
}

fn add_new_projects(c: &mut Cache, mut projects: Vec<StudioProject>) -> usize {
  use crate::commands::util::path_key;
  let mut known: std::collections::HashSet<_> = c.state.projects.iter().map(|p| path_key(&p.path)).collect();
  projects.retain(|p| known.insert(path_key(&p.path)));
  let added = projects.len();
  if added > 0 {
    c.state.projects.splice(..0, projects);
    persist(c);
  }
  added
}

pub fn remove_project(id: &str) -> ProjectsState {
  let state = with_cache(|c| {
    c.state.projects.retain(|p| p.id != id);
    if c.state.active_project_id.as_deref() == Some(id) {
      c.state.active_project_id = None;
    }
    persist(c);
    c.state.clone()
  });
  crate::services::thumbnails::forget(id);
  state
}

/// Mutate a tracked project in place (id preserved) and persist.
pub fn mutate_project(id: &str, f: impl FnOnce(&mut StudioProject)) -> ProjectsState {
  with_cache(|c| {
    if let Some(p) = c.state.projects.iter_mut().find(|p| p.id == id) {
      let keep = p.id.clone();
      f(p);
      p.id = keep;
    }
    persist(c);
    c.state.clone()
  })
}

pub fn find_project(id: &str) -> Option<StudioProject> {
  with_cache(|c| c.state.projects.iter().find(|p| p.id == id).cloned())
}

/// The currently-active project (resolved from `active_project_id`), if any. Used
/// to locate the project-local Rayfin CLI for Fabric auth / REST calls.
pub fn active_project() -> Option<StudioProject> {
  with_cache(|c| {
    let id = c.state.active_project_id.clone()?;
    c.state.projects.iter().find(|p| p.id == id).cloned()
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  /// A folder for a test's store, removed afterwards even when the test fails.
  struct Folder(PathBuf);

  impl Folder {
    fn new() -> Folder {
      let dir = std::env::temp_dir().join(format!("fab-store-{}", uuid::Uuid::new_v4()));
      std::fs::create_dir_all(&dir).unwrap();
      Folder(dir)
    }

    fn store(&self) -> PathBuf {
      self.0.join("studio.json")
    }
  }

  impl Drop for Folder {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  /// A Fabricator window's copy of the store.
  fn window() -> Mutex<Option<Cache>> {
    Mutex::new(None)
  }

  fn project(id: &str) -> StudioProject {
    serde_json::from_value(serde_json::json!({
      "id": id, "name": id, "path": format!("C:/x/{id}"), "addedAt": "2026-01-01T00:00:00.000Z"
    }))
    .unwrap()
  }

  fn ids(cache: &Cache) -> Vec<String> {
    cache.state.projects.iter().map(|p| p.id.clone()).collect()
  }

  #[test]
  fn adding_apps_preserves_the_open_project_and_skips_known_folders() {
    let folder = Folder::new();
    let path = folder.store();
    with_store(&window(), &path, |c| {
      c.state.projects.push(project("open"));
      c.state.active_project_id = Some("open".into());
      let mut duplicate = project("duplicate");
      duplicate.path = "C:/x/OPEN/".into();
      assert_eq!(add_new_projects(c, vec![project("a"), duplicate, project("b")]), 2);
      assert_eq!(c.state.active_project_id.as_deref(), Some("open"));
    });
    with_store(&window(), &path, |c| assert_eq!(ids(c), ["a", "b", "open"]));
  }

  #[test]
  fn windows_sharing_the_store_keep_each_others_changes() {
    let folder = Folder::new();
    let path = folder.store();
    let (a, b) = (window(), window());
    with_store(&a, &path, |c| {
      c.state.projects.push(project("old"));
      persist(c)
    });
    assert_eq!(with_store(&b, &path, |c| ids(c)), ["old"]);
    // B adds a project, then A, which read the store before that, changes a setting.
    with_store(&b, &path, |c| {
      c.state.projects.insert(0, project("new"));
      persist(c)
    });
    with_store(&a, &path, |c| {
      c.settings.theme = "dark".into();
      persist(c)
    });
    let (state, settings) = read(&path).unwrap();
    assert_eq!(state.projects.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["new", "old"]);
    assert_eq!(settings.theme, "dark");
    assert_eq!(with_store(&b, &path, |c| c.settings.theme.clone()), "dark");
  }

  #[test]
  fn a_change_that_leaves_the_file_looking_the_same_is_still_seen() {
    // Another window can save in the same clock tick, at the same length.
    let folder = Folder::new();
    let path = folder.store();
    let (a, b) = (window(), window());
    with_store(&a, &path, |c| {
      c.settings.theme = "dark".into();
      persist(c)
    });
    let written = std::fs::metadata(&path).unwrap().modified().unwrap();
    with_store(&b, &path, |c| {
      c.settings.theme = "lite".into();
      persist(c)
    });
    File::options().write(true).open(&path).unwrap().set_modified(written).unwrap();
    assert_eq!(with_store(&a, &path, |c| c.settings.theme.clone()), "lite");
  }

  #[test]
  fn a_window_keeps_its_open_project_when_another_saves() {
    let folder = Folder::new();
    let path = folder.store();
    let (a, b) = (window(), window());
    with_store(&a, &path, |c| {
      c.state.projects = vec![project("p1"), project("p2")];
      c.state.active_project_id = Some("p1".into());
      persist(c)
    });
    with_store(&b, &path, |c| {
      c.state.active_project_id = Some("p2".into());
      persist(c)
    });
    assert_eq!(with_store(&a, &path, |c| c.state.active_project_id.clone()).as_deref(), Some("p1"));
    // A project another window removed isn't open anymore.
    with_store(&b, &path, |c| {
      c.state.projects.retain(|p| p.id != "p1");
      persist(c)
    });
    assert_eq!(with_store(&a, &path, |c| c.state.active_project_id.clone()), None);
  }

  #[test]
  fn a_store_that_cant_be_read_for_a_moment_doesnt_empty_a_window() {
    let folder = Folder::new();
    let path = folder.store();
    let a = window();
    with_store(&a, &path, |c| {
      c.state.projects.push(project("p1"));
      persist(c)
    });
    std::fs::write(&path, "{ \"projects\": [ half a sto").unwrap();
    assert_eq!(with_store(&a, &path, |c| ids(c)), ["p1"]);
    // Its next change saves the projects again.
    with_store(&a, &path, |c| {
      c.settings.theme = "dark".into();
      persist(c)
    });
    assert_eq!(read(&path).unwrap().0.projects.len(), 1);
  }

  #[test]
  fn other_windows_wait_while_one_uses_the_store() {
    let folder = Folder::new();
    let path = folder.store();
    with_store(&window(), &path, |_| {
      let other = File::options().read(true).write(true).open(path.with_extension("json.lock")).unwrap();
      assert!(matches!(other.try_lock(), Err(TryLockError::WouldBlock)));
    });
  }
  #[test]
  fn new_project_locations_are_remembered_newest_first_once_each() {
    let recent = (1..=5).fold(vec![], |list, n| with_recent(list, &format!("/work/apps/{n}")));
    assert_eq!(recent[0], "/work/apps/5");
    // Used again, under another spelling, it moves to the front rather than repeating.
    let recent = with_recent(recent, "/Work/Apps/2/");
    assert_eq!(recent[..2], ["/Work/Apps/2/", "/work/apps/5"]);
    assert_eq!(recent.len(), 5);
    // A new one pushes the oldest out.
    let recent = with_recent(recent, "/other");
    assert_eq!((recent.len(), recent[0].as_str()), (5, "/other"));
    assert!(!recent.contains(&"/work/apps/1".to_string()));
  }

  #[test]
  fn experiment_patch_preserves_unmentioned_flags() {
    let mut flags: Option<ExperimentFlags> = Some(serde_json::from_value(serde_json::json!({
      "teamWorkspaces":true
    })).unwrap());
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({})).unwrap());
    assert_eq!(flags.as_ref().unwrap().team_workspaces, Some(true));
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({"teamWorkspaces":false})).unwrap());
    assert_eq!(serde_json::to_value(flags.unwrap()).unwrap(), serde_json::json!({"teamWorkspaces":false}));
  }

  #[test]
  fn team_workspaces_flag_merges_and_defaults_off() {
    assert_eq!(default_settings().experiments.unwrap().team_workspaces, Some(false));
    let mut flags = None;
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({})).unwrap());
    assert_eq!(flags.as_ref().unwrap().team_workspaces, Some(false));
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({"teamWorkspaces":true})).unwrap());
    assert_eq!(flags.unwrap().team_workspaces, Some(true));
  }

  #[test]
  fn work_iq_flag_merges_and_defaults_off() {
    assert_eq!(default_settings().experiments.unwrap().work_iq, Some(false));
    let mut flags: Option<ExperimentFlags> =
      Some(serde_json::from_value(serde_json::json!({"teamWorkspaces":true})).unwrap());
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({"workIq":true})).unwrap());
    assert_eq!(
      serde_json::to_value(flags.unwrap()).unwrap(),
      serde_json::json!({"teamWorkspaces":true,"workIq":true})
    );
  }

  #[test]
  fn training_data_flag_merges_and_defaults_off() {
    assert_eq!(default_settings().experiments.unwrap().training_data, Some(false));
    let mut flags: Option<ExperimentFlags> =
      Some(serde_json::from_value(serde_json::json!({"workIq":true})).unwrap());
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({"trainingData":true})).unwrap());
    assert_eq!(
      serde_json::to_value(flags.unwrap()).unwrap(),
      serde_json::json!({"workIq":true,"trainingData":true})
    );
  }

  #[test]
  fn pipeline_providers_are_opt_in_and_merge_independently() {
    let mut flags = default_settings().experiments;
    assert_eq!(flags.as_ref().unwrap().publish_pipelines, Some(false));
    let patch = |value| serde_json::from_value(value).unwrap();
    merge_experiments(&mut flags, patch(serde_json::json!({"publishPipelines":true})));
    merge_experiments(&mut flags, patch(serde_json::json!({"askApps":true})));
    assert_eq!(flags.as_ref().unwrap().publish_pipelines, Some(true));
    merge_experiments(&mut flags, patch(serde_json::json!({"publishPipelines":false})));
    let flags = flags.unwrap();
    assert_eq!((flags.publish_pipelines, flags.ask_apps), (Some(false), Some(true)));
  }

  #[test]
  fn ask_apps_and_kaizen_flags_merge() {
    let mut flags: Option<ExperimentFlags> =
      Some(serde_json::from_value(serde_json::json!({"workIq":true})).unwrap());
    merge_experiments(&mut flags, serde_json::from_value(serde_json::json!({"askApps":true,"kaizen":true})).unwrap());
    assert_eq!(serde_json::to_value(flags.unwrap()).unwrap(), serde_json::json!({"workIq":true,"askApps":true,"kaizen":true}));
  }

  /// Settings saved with flags for graduated or removed experiments still load,
  /// and the obsolete flags are gone once they're saved.
  #[test]
  fn obsolete_experiment_flags_still_load_and_are_dropped() {
    let settings = settings_from(Some(serde_json::json!({ "experiments": {
      "appGallery":true,"mcpServers":true,"appExport":true,"goals":true,"parallelUi":true,"supportingItems":true,
      "reportMigration":true,"customTools":true,"workIq":true
    } })));
    assert_eq!(serde_json::to_value(settings.experiments.unwrap()).unwrap(), serde_json::json!({"workIq":true}));
  }

  #[test]
  fn saved_mcp_servers_load_and_settings_without_them_still_do() {
    let settings = settings_from(Some(serde_json::json!({
      "theme":"dark",
      "mcpServers":[{"id":"chart","name":"Chart","transport":"stdio","command":"npx","args":["-y","@antv/mcp-server-chart"],"env":["TOKEN"],"addedAt":"2026-10-31T00:00:00Z"}]
    })));
    assert_eq!(settings.mcp_servers.len(), 1);
    assert_eq!(settings.mcp_servers[0].env, ["TOKEN"]);
    assert!(!settings.mcp_servers[0].read_only);
    assert!(settings_from(Some(serde_json::json!({"theme":"dark"}))).mcp_servers.is_empty());
    // Without any, settings are saved as before.
    assert!(serde_json::to_value(default_settings()).unwrap().get("mcpServers").is_none());
  }

  #[test]
  fn an_explicit_choice_decides_whether_turns_publish_and_unset_keeps_changes_here() {
    let manual = |saved: serde_json::Value| is_manual_deploy(&settings_from(Some(saved)));
    assert!(is_manual_deploy(&default_settings()));
    assert!(manual(serde_json::json!({})));
    // The retired Local development experiment's flag no longer decides, either way.
    assert!(manual(serde_json::json!({"experiments":{"localDevelopment":false}})));
    assert!(manual(serde_json::json!({"experiments":{"localDevelopment":true}})));
    assert!(manual(serde_json::json!({"deployMode":"manual"})));
    assert!(!manual(serde_json::json!({"deployMode":"auto"})));
    assert!(!manual(serde_json::json!({"experiments":{"localDevelopment":false},"deployMode":"auto"})));
    // A value the switch never saves counts as no choice.
    assert!(manual(serde_json::json!({"deployMode":"sometimes"})));
  }

  #[test]
  fn unreadable_settings_fall_back_to_the_defaults() {
    let settings = settings_from(Some(serde_json::json!({"theme":5})));
    assert_eq!(settings.theme, "system");
    assert!(settings_from(None).deploy_mode.is_none());
  }

  #[test]
  fn stores_without_team_workspaces_still_load() {
    let raw: RawStore = serde_json::from_value(serde_json::json!({
      "workspaceRoot": "C:/x", "activeProjectId": null,
      "projects": [{"id":"p","name":"App","path":"C:/x/app","addedAt":"2026-01-01T00:00:00.000Z"}]
    })).unwrap();
    assert!(raw.team_workspaces.is_empty());
    assert!(raw.projects[0].team.is_none());
  }

  #[test]
  fn a_launch_opens_on_home_not_the_project_open_at_closing() {
    let raw: RawStore = serde_json::from_value(serde_json::json!({
      "workspaceRoot": "C:/x", "activeProjectId": "p",
      "projects": [{"id":"p","name":"App","path":"C:/x/app","addedAt":"2026-01-01T00:00:00.000Z","pinned":true}]
    })).unwrap();
    let state = state_from(raw);
    assert_eq!(state.active_project_id, None);
    assert_eq!(state.workspace_root, "C:/x");
    assert_eq!(state.projects.len(), 1);
    assert!(state.projects[0].pinned, "the projects themselves come back as they were");
  }

  #[test]
  fn retired_experiment_flags_are_dropped_and_newer_ones_kept() {
    for enabled in [false, true] {
      let settings = settings_from(Some(serde_json::json!({
        "theme":"dark",
        "uiScale":1.25,
        "fullDiagnostics":true,
        "experiments":{
          "compatibilityRendering":enabled,
          "chatModeSelector":enabled,
          "localDevPreview":enabled,
          "designStudio":enabled,
          "manualDeploy":enabled,
          "byok":enabled,
          "localDevelopment":enabled,
          "fabricIq":enabled,
          "proWorkspaces":enabled,
          "appGallery":enabled,
          "supportingItems":enabled,
          "teamWorkspaces":true,
          "aNewerExperiment":enabled,
          "notAFlag":"on"
        }
      })));
      assert_eq!(serde_json::to_value(settings).unwrap(), serde_json::json!({
        "theme":"dark",
        "uiScale":1.25,
        "fullDiagnostics":true,
        "experiments":{"teamWorkspaces":true,"aNewerExperiment":enabled}
      }));
    }
  }

  #[test]
  fn a_window_keeps_the_experiments_an_older_fabricator_left_out() {
    let folder = Folder::new();
    let path = folder.store();
    let a = window();
    with_store(&a, &path, |c| {
      merge_experiments(&mut c.settings.experiments, serde_json::from_value(serde_json::json!({"askApps":true})).unwrap());
      c.settings.experiments.as_mut().unwrap().newer.insert("aNewerExperiment".into(), serde_json::json!(true));
      persist(c)
    });
    // An older Fabricator, which knows neither flag, changes a setting and saves the store without them.
    let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let flags = saved["settings"]["experiments"].as_object_mut().unwrap();
    flags.remove("askApps");
    flags.remove("aNewerExperiment");
    saved["settings"]["theme"] = serde_json::json!("dark");
    std::fs::write(&path, serde_json::to_string_pretty(&saved).unwrap()).unwrap();

    let (ask, theme) = with_store(&a, &path, |c| (c.settings.experiments.as_ref().and_then(|e| e.ask_apps), c.settings.theme.clone()));
    assert_eq!((ask, theme.as_str()), (Some(true), "dark"), "its change is taken in, and the flags stay");
    let flags = read(&path).unwrap().1.experiments.unwrap();
    assert_eq!((flags.ask_apps, flags.newer.get("aNewerExperiment")), (Some(true), Some(&serde_json::json!(true))), "and go back into the store");

    // A window that knows the flag turning it off is another matter.
    let b = window();
    with_store(&b, &path, |c| {
      merge_experiments(&mut c.settings.experiments, serde_json::from_value(serde_json::json!({"askApps":false})).unwrap());
      persist(c)
    });
    assert_eq!(with_store(&a, &path, |c| c.settings.experiments.as_ref().and_then(|e| e.ask_apps)), Some(false));
  }
}
