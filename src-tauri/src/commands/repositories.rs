//! Providers resolve a trusted remote and check it out. From there both clones
//! and Open folder use the same Rayfin app discovery and selection.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::util::{linked, normalize, path_key};
use super::{azure_repos, github, github_repo, projects, projects_impl};
use crate::services::emit::proc_streamer;
use crate::services::exec::{self, CancelToken, OnData, RunOptions, Stream};
use crate::services::team::gh;
use crate::services::{git, store};
use crate::state::AppState;
use crate::types::{AzureRepoAccount, ProjectActionResult, StudioProject};

const CLONE_CHANNEL: &str = "clone:project";

/// The clone in progress, if any, for the user to stop: this window clones one
/// repository at a time.
static CURRENT: Lazy<Mutex<Option<CancelToken>>> = Lazy::new(Default::default);

fn current() -> MutexGuard<'static, Option<CancelToken>> {
  CURRENT.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CloneProvider {
  Github,
  AzureDevOps,
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CloneOptions {
  account: Option<String>,
  azure_account: Option<AzureRepoAccount>,
  folder: Option<String>,
  use_existing: bool,
}

impl CloneOptions {
  pub(super) fn bind(&self, project: &mut StudioProject) {
    if project.team.is_none() && (self.account.is_some() || self.azure_account.is_some()) {
      project.github_account = self.account.clone();
      project.azure_repo_account = self.azure_account.clone();
    }
  }

  fn target(&self, provider: CloneProvider, input: &str) -> Result<(String, String), String> {
    match provider {
      CloneProvider::Github if self.azure_account.is_none() => github::clone_target(input, self.account.as_deref()),
      CloneProvider::AzureDevOps if self.account.is_none() => {
        azure_repos::clone_target(input).ok_or_else(|| t!("commands.clone.enterAzureRepo"))
      }
      _ => Err(t!("commands.clone.selectionChanged")),
    }
  }

  /// Open folder can add another app from the same working tree later. Don't
  /// guess when the selection spans checkouts or their saved accounts differ.
  fn from_checkout(dirs: &[PathBuf], known: &[StudioProject]) -> Self {
    fn root(dir: &Path) -> Option<&Path> {
      dir.ancestors().find(|d| d.join(".git").exists())
    }
    let Some(repo) = dirs.first().and_then(|dir| root(dir)) else { return Self::default() };
    if dirs.iter().skip(1).any(|dir| root(dir) != Some(repo)) {
      return Self::default();
    }
    let mut siblings = known.iter().filter(|p| {
      let dir = Path::new(&p.path);
      p.team.is_none() && dir.starts_with(repo) && root(dir) == Some(repo)
    });
    let Some(first) = siblings.next() else { return Self::default() };
    if siblings.any(|p| p.github_account != first.github_account || p.azure_repo_account != first.azure_repo_account) {
      return Self::default();
    }
    Self { account: first.github_account.clone(), azure_account: first.azure_repo_account.clone(), ..Self::default() }
  }
}

#[derive(Serialize, Clone)]
struct AppFolder {
  /// Slash-separated from the checkout, or "." for the root app.
  path: String,
  name: String,
  known: bool,
}

#[derive(Serialize, Clone)]
pub struct AppSelection {
  id: String,
  root: PathBuf,
  apps: Vec<AppFolder>,
  cloned: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  repository: Option<String>,
  #[serde(skip)]
  source: CloneOptions,
}

pub(super) struct Checkout {
  url: String,
  options: CloneOptions,
}

#[derive(Serialize)]
pub struct Conflict {
  folder: String,
  matching: bool,
  suggestion: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum OpenResult {
  Action(ProjectActionResult),
  Choose { choices: AppSelection },
  Conflict { conflict: Conflict },
  Added { added: usize },
  /// The user stopped the clone, and what it downloaded is gone.
  Cancelled { cancelled: bool },
}

fn err(message: String) -> OpenResult {
  OpenResult::Action(ProjectActionResult { ok: false, error: Some(message), project: None })
}

/// A single portable directory name, even after decoding a provider's URL.
pub(super) fn sanitize_repo_name(name: &str) -> Option<String> {
  if name.is_empty()
    || name.trim() != name
    || name.ends_with('.')
    || name.eq_ignore_ascii_case(".git")
    || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
    || name.chars().any(char::is_control)
  {
    return None;
  }
  let stem = name.split('.').next()?.trim_end().to_ascii_uppercase();
  if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
    || stem
      .strip_prefix("COM")
      .or_else(|| stem.strip_prefix("LPT"))
      .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
  {
    return None;
  }
  Some(name.to_string())
}

fn reserve(root: &Path, name: &str) -> Result<PathBuf, String> {
  let problem = |error| t!("commands.projects.cantCreateWorkspaceFolder", error = error);
  fs::create_dir_all(root).map_err(problem)?;
  let dir = root.join(name);
  // Git accepts an empty destination. Reserve it atomically so a second
  // window losing the race can never remove the first one's checkout.
  match fs::create_dir(&dir) {
    Ok(()) => Ok(dir),
    Err(e) if e.kind() == ErrorKind::AlreadyExists => Err(t!("commands.clone.folderExists", name = name)),
    Err(e) => Err(problem(e)),
  }
}

fn discard_checkout(dir: &Path) {
  if let Err(e) = fs::remove_dir_all(dir) {
    if e.kind() != ErrorKind::NotFound {
      log::warn!("Couldn't discard fresh checkout {}: {e}", dir.display());
    }
  }
}

/// [`discard_checkout`] for a clone that was stopped: Windows can keep its files
/// in use for a moment after git ends.
async fn discard_stopped(dir: &Path) {
  for _ in 0..30 {
    match fs::remove_dir_all(dir) {
      Ok(()) => return,
      Err(e) if e.kind() == ErrorKind::NotFound => return,
      Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
    }
  }
  discard_checkout(dir);
}

pub(super) fn needs_sso(detail: &str) -> bool {
  let text = detail.to_ascii_lowercase();
  ["saml enforcement", "saml sso", "single sign-on", "single sign on", "/sso?", "authorization_request="]
    .iter()
    .any(|pattern| text.contains(pattern))
}

/// Only show a diagnosis, never a server's OAuth authorization request, a
/// credential-helper trace or a raw HTML response. A 403 is not a 401.
fn git_problem(provider: CloneProvider, options: &CloneOptions, res: &exec::RunResult) -> String {
  let text = res
    .stderr
    .split(['\n', '\r'])
    .filter(|line| !line.starts_with("Cloning into ") && !line.contains("% ("))
    .collect::<Vec<_>>()
    .join("\n")
    .to_ascii_lowercase();
  let has = |patterns: &[&str]| patterns.iter().any(|s| text.contains(s));
  let http = |code| text.contains(&format!("http {code}")) || text.contains(&format!("returned error: {code}"));
  if res.not_found {
    t!("commands.clone.gitMissing")
  } else if provider == CloneProvider::Github && needs_sso(&text) {
    t!("commands.clone.sso")
  } else if has(&[
    "certificate problem",
    "certificate verify",
    "certificate verification",
    "ssl connect",
    "schannel:",
    "tls handshake",
  ]) {
    t!("commands.clone.certificate")
  } else if has(&["rate limit", "too many requests"]) || http(429) {
    t!("commands.clone.rateLimit")
  } else if has(&[
    "could not resolve",
    "failed to connect",
    "timed out",
    "network is unreachable",
    "connection reset",
    "connection was aborted",
    "early eof",
    "proxy connect",
    "rpc failed",
  ]) || (res.exit_code.is_none() && text.is_empty())
  {
    t!("commands.clone.network")
  } else if has(&[
    "unable to checkout",
    "unable to create",
    "invalid path",
    "filename too long",
    "no space left",
    "disk full",
    "unable to write",
    "smudge filter",
    "checkout failed",
  ]) {
    t!("commands.clone.files")
  } else if has(&["remote head refers to nonexistent", "empty repository"]) {
    t!("commands.clone.noBranch")
  } else if provider == CloneProvider::AzureDevOps {
    if options.azure_account.is_some()
      && (http(401) || http(403) || has(&["authentication failed", "tf401019", "tf400813"]))
    {
      t!("commands.clone.azureSignIn")
    } else {
      t!("commands.clone.azureCloneFailed")
    }
  } else if options.account.is_none() {
    t!("commands.clone.publicAccess")
  } else if http(401) || has(&["bad credentials", "authentication failed", "expired"]) {
    t!("commands.clone.githubSignIn")
  } else if http(403) || http(404) || has(&["repository not found", "not found", "denied", "terminal prompts disabled"])
  {
    t!("commands.clone.githubAccess", account = options.account.as_deref().unwrap_or_default())
  } else {
    t!("commands.clone.cloneFailed")
  }
}

fn git_options(dir: &Path) -> RunOptions {
  RunOptions {
    cwd: Some(dir.to_path_buf()),
    env: vec![("GIT_TERMINAL_PROMPT".into(), "0".into())],
    env_remove: [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GH_DEBUG",
      "GH_REPO",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "GIT_TRACE",
      "GIT_TRACE_CURL",
      "GIT_CURL_VERBOSE",
    ]
    .into_iter()
    .map(String::from)
    .collect(),
    timeout_ms: Some(20_000),
    ..Default::default()
  }
}

async fn same_checkout(dir: &Path, url: &str) -> bool {
  if !real_dir(dir) || !real_dir(&dir.join(".git")) {
    return false;
  }
  let remote = git::run(&["config", "--local", "--get", "remote.origin.url"], git_options(dir)).await;
  remote.ok && remote.stdout.trim().eq_ignore_ascii_case(url)
}

/// Use Git's HTTPS protocol for the exact remote. `gh repo clone` asks
/// GraphQL for repository.parent *even with --no-upstream*, so a public
/// fork can otherwise require SAML authorization for a different repository.
async fn checkout(
  provider: CloneProvider,
  url: &str,
  dir: &Path,
  options: &CloneOptions,
  on: &OnData,
  cancel: &CancelToken,
) -> Result<(), String> {
  let parent = dir.parent().ok_or_else(|| t!("commands.clone.badFolder"))?;
  let mut opts = git_options(parent);
  let mut args: Vec<String> = [
    "-c",
    "http.followRedirects=false",
    "-c",
    "http.extraHeader=",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "submodule.recurse=false",
  ]
  .into_iter()
  .map(String::from)
  .collect();
  if url.starts_with("https://") {
    // Respect local proxy and certificate settings, but never follow an
    // insteadOf rule to a different protocol or destination with a sign-in.
    let actual = git::run(&["ls-remote", "--get-url", "--", url], git_options(parent)).await;
    if !actual.ok {
      return Err(git_problem(provider, options, &actual));
    }
    if actual.stdout.trim() != url {
      return Err(t!("commands.clone.rewrite"));
    }
    opts.env.push(("GIT_ALLOW_PROTOCOL".into(), "https".into()));
  }
  let auth = match provider {
    CloneProvider::Github => {
      opts.env.push(("GCM_INTERACTIVE".into(), "Never".into()));
      if let Some(account) = &options.account {
        Some(
          gh::as_account(Some(account.clone()), github_repo::account_auth())
            .await
            .map_err(|_| t!("commands.clone.githubSignIn"))?,
        )
      } else {
        args.extend(["-c".into(), "credential.helper=".into(), "-c".into(), "core.askPass=".into()]);
        None
      }
    }
    CloneProvider::AzureDevOps => {
      args.extend(["-c".into(), "credential.useHttpPath=true".into()]);
      match &options.azure_account {
        Some(account) => Some(azure_repos::account_auth(url, account).await?),
        None => None, // Leave interactive browser sign-in to Git Credential Manager.
      }
    }
  };
  if let Some(auth) = auth {
    args.extend(auth.args);
    opts.env.extend(auth.env);
  }
  opts.timeout_ms = Some(600_000);
  let progress = on.clone();
  opts.on_data = Some(std::sync::Arc::new(move |_, chunk| {
    // Only relay Git's numeric transfer progress, never remote-supplied text.
    for line in chunk.split(['\n', '\r']) {
      if let Some((percent, _)) = line.strip_prefix("Receiving objects:").and_then(|s| s.split_once('%')) {
        if let Ok(n @ 0..=100) = percent.trim().parse::<u8>() {
          progress(Stream::Stdout, &format!("Receiving objects: {n}%\n"));
        }
      }
    }
  }));
  args.extend(["clone", "--progress", "--origin", "origin", "--no-recurse-submodules"].map(String::from));
  // Some report resources already have 198-character relative paths. Use
  // long paths on checkout and later pulls without changing global settings.
  #[cfg(windows)]
  args.extend(["--config".into(), "core.longpaths=true".into()]);
  args.extend(["--".into(), url.to_string()]);
  args.push(dir.to_string_lossy().into_owned());
  let refs: Vec<_> = args.iter().map(String::as_str).collect();
  opts.cancel = Some(cancel.clone());
  let result = git::run(&refs, opts).await;
  if !result.ok {
    return Err(git_problem(provider, options, &result));
  }
  // Git succeeds for empty repos and for a deleted default branch.
  let head = git::run(&["rev-parse", "--verify", "--quiet", "HEAD"], git_options(dir)).await;
  if !head.ok {
    return Err(t!("commands.clone.noBranch"));
  }
  Ok(())
}

#[tauri::command]
pub async fn repositories_clone(
  app: AppHandle,
  provider: CloneProvider,
  input: String,
  options: CloneOptions,
) -> OpenResult {
  let (url, name) = match options.target(provider, &input) {
    Ok(target) => target,
    Err(e) => return err(e),
  };
  let root = PathBuf::from(store::get_state().workspace_root);
  let Some(folder) = sanitize_repo_name(options.folder.as_deref().unwrap_or(&name)) else {
    return err(t!("commands.clone.badFolder"));
  };
  let dir = root.join(&folder);
  if options.use_existing {
    if !same_checkout(&dir, &url).await {
      return err(t!("commands.clone.selectionChanged"));
    }
    return open_folder(&app.state::<AppState>(), dir, Some(Checkout { url, options })).await;
  }
  if fs::symlink_metadata(&dir).is_ok() {
    let suggestion = (2..).map(|n| format!("{name}-{n}")).find(|n| !root.join(n).exists()).unwrap();
    let matching = same_checkout(&dir, &url).await;
    return OpenResult::Conflict { conflict: Conflict { folder, matching, suggestion } };
  }
  let dir = match reserve(&root, &folder) {
    Ok(dir) => dir,
    Err(e) => return err(e),
  };
  let on = proc_streamer(&app, CLONE_CHANNEL);
  on(Stream::Stdout, &format!("Cloning {url} …\n"));
  let cancel = CancelToken::new();
  *current() = Some(cancel.clone());
  let done = checkout(provider, &url, &dir, &options, &on, &cancel).await;
  let state = app.state::<AppState>();
  let result = match done {
    Ok(()) if !cancel.is_cancelled() => {
      on(Stream::Stdout, "\nVerifying Rayfin apps…\n");
      open_folder(&state, dir.clone(), Some(Checkout { url, options })).await
    }
    Ok(()) => OpenResult::Cancelled { cancelled: true },
    Err(e) => {
      if !cancel.is_cancelled() {
        discard_checkout(&dir);
      }
      err(e)
    }
  };
  current().take_if(|clone| clone.same(&cancel));
  if cancel.is_cancelled() {
    // Stopping wins even when the download finished in the same moment.
    *state.app_selection.lock().unwrap() = None;
    discard_stopped(&dir).await;
    return OpenResult::Cancelled { cancelled: true };
  }
  result
}

/// Stop the clone in progress. `repositories_clone` then answers that it was
/// cancelled, once what it downloaded is gone. False when nothing is cloning.
#[tauri::command(async)]
pub fn repositories_clone_cancel() -> bool {
  let clone = current();
  if let Some(cancel) = clone.as_ref() {
    cancel.cancel();
  }
  clone.is_some()
}

fn real_dir(path: &Path) -> bool {
  fs::symlink_metadata(path).is_ok_and(|m| !linked(&m) && m.is_dir())
}

fn real_file(path: &Path) -> bool {
  fs::symlink_metadata(path).is_ok_and(|m| !linked(&m) && m.is_file())
}

fn app_marker(dir: &Path) -> bool {
  let rayfin = dir.join("rayfin");
  real_dir(&rayfin) && real_file(&rayfin.join("rayfin.yml"))
}

fn skip(name: &str) -> bool {
  matches!(
    name.to_ascii_lowercase().as_str(),
    ".git"
      | ".rayfin-local"
      | ".rayfin"
      | ".fabricator"
      | ".micro-fabric"
      | "node_modules"
      | ".venv"
      | ".cache"
      | ".next"
      | ".turbo"
      | ".vite"
      | "out"
      | "dist"
      | "build"
      | "target"
      | "coverage"
      | "__pycache__"
  )
}

fn discover(root: &Path) -> Result<Vec<PathBuf>, String> {
  if !real_dir(root) {
    return Err(t!("commands.projects.folderGone"));
  }
  let mut found = Vec::new();
  let mut pending = vec![root.to_path_buf()];
  let mut visited = 0;
  while let Some(dir) = pending.pop() {
    // Open folder may point at a whole drive. Never act on a partial list.
    visited += 1;
    if visited > 50_000 {
      return Err(t!("commands.clone.narrowFolder"));
    }
    if app_marker(&dir) {
      found.push(dir.clone());
    }
    let problem = |error| t!("commands.clone.scanFailed", path = dir.display(), error = error);
    for entry in fs::read_dir(&dir).map_err(problem)? {
      let entry = entry.map_err(problem)?;
      if !entry.file_type().map_err(problem)?.is_dir() || skip(&entry.file_name().to_string_lossy()) {
        continue;
      }
      let path = entry.path();
      if real_dir(&path) && path.to_str().is_some() {
        pending.push(path);
      }
    }
  }
  found.sort();
  Ok(found)
}

pub(super) async fn open_folder(state: &AppState, root: PathBuf, checkout: Option<Checkout>) -> OpenResult {
  let root = normalize(&root);
  let fresh = checkout.as_ref().is_some_and(|c| !c.options.use_existing);
  let scan = root.clone();
  let found = match tokio::task::spawn_blocking(move || discover(&scan)).await {
    Ok(Ok(found)) => found,
    Ok(Err(e)) => return err(e),
    Err(e) => return err(t!("commands.clone.scanFailed", path = root.display(), error = e)),
  };
  match found.as_slice() {
    [] if fresh => {
      discard_checkout(&root);
      err(t!("commands.clone.notRayfin"))
    }
    [] => err(t!("commands.projects.notRayfinProject")),
    [dir] if checkout.is_none() => {
      let source = CloneOptions::from_checkout(&found, &store::get_state().projects);
      open_one(dir, None, &source).await
    }
    _ => {
      let projects = store::get_state().projects;
      let known = projects.iter().map(|p| path_key(&p.path)).collect();
      let mut choices = AppSelection::new(root, &found, &known, fresh);
      if let Some(checkout) = checkout {
        choices.repository = Some(checkout.url);
        choices.source = checkout.options;
      } else {
        choices.source = CloneOptions::from_checkout(&found, &projects);
      }
      *state.app_selection.lock().unwrap() = Some(choices.clone());
      OpenResult::Choose { choices }
    }
  }
}

impl AppSelection {
  fn new(root: PathBuf, found: &[PathBuf], known: &HashSet<String>, cloned: bool) -> Self {
    let apps = found
      .iter()
      .map(|dir| {
        let path = dir.strip_prefix(&root).unwrap().iter().map(|s| s.to_string_lossy()).collect::<Vec<_>>().join("/");
        let abs = dir.to_string_lossy();
        AppFolder {
          path: if path.is_empty() { ".".into() } else { path },
          name: projects_impl::read_project_name(&abs),
          known: known.contains(&path_key(&abs)),
        }
      })
      .collect();
    Self { id: uuid::Uuid::new_v4().to_string(), root, apps, cloned, repository: None, source: CloneOptions::default() }
  }

  /// Use only paths we discovered, rechecking every component after the
  /// picker was open. Validate the entire batch before adding the first app.
  fn resolve(&self, paths: &[String]) -> Option<Vec<PathBuf>> {
    let wanted: HashSet<_> = paths.iter().collect();
    if wanted.is_empty() || wanted.len() != paths.len() || !real_dir(&self.root) {
      return None;
    }
    let mut selected = Vec::new();
    for app in self.apps.iter().filter(|app| wanted.contains(&app.path)) {
      let mut dir = self.root.clone();
      if app.path != "." {
        for part in app.path.split('/') {
          dir.push(part);
          if !real_dir(&dir) {
            return None;
          }
        }
      }
      if !app_marker(&dir) {
        return None;
      }
      selected.push(dir);
    }
    (selected.len() == wanted.len()).then_some(selected)
  }
}

#[tauri::command]
pub async fn projects_select_apps(app: AppHandle, id: String, paths: Vec<String>) -> OpenResult {
  let state = app.state::<AppState>();
  let selection = {
    let mut pending = state.app_selection.lock().unwrap();
    pending.take_if(|s| s.id == id)
  };
  let Some(selection) = selection else {
    return err(t!("commands.clone.selectionChanged"));
  };
  if let Some(url) = &selection.repository {
    if !same_checkout(&selection.root, url).await {
      return err(t!("commands.clone.selectionChanged"));
    }
  }
  let Some(dirs) = selection.resolve(&paths) else {
    return err(t!("commands.clone.selectionChanged"));
  };
  if let [dir] = dirs.as_slice() {
    let result = open_one(dir, selection.cloned.then(|| proc_streamer(&app, CLONE_CHANNEL)), &selection.source).await;
    if matches!(&result, OpenResult::Action(r) if !r.ok) {
      state.app_selection.lock().unwrap().get_or_insert(selection);
    }
    return result;
  }
  // Keep the current project active. The normal dependency guard prepares
  // each selected app the first time the user opens it from Home.
  match projects_impl::register_apps(&dirs, &selection.source) {
    0 => err(t!("commands.clone.selectionChanged")),
    added => OpenResult::Added { added },
  }
}

async fn open_one(dir: &Path, on: Option<OnData>, source: &CloneOptions) -> OpenResult {
  if let Some(on) = on {
    if let Err(e) = install(dir, &on).await {
      return err(e);
    }
  }
  let mut opened = projects::open_project(dir.to_string_lossy().into_owned()).await;
  if let Some(project) = &mut opened.project {
    if project.github_account.is_none()
      && project.azure_repo_account.is_none()
      && (source.account.is_some() || source.azure_account.is_some())
    {
      source.bind(project);
      store::mutate_project(&project.id, |p| source.bind(p));
    }
  }
  OpenResult::Action(opened)
}

async fn install(dir: &Path, on: &OnData) -> Result<(), String> {
  // Without a manifest npm could install the parent repository instead.
  if !real_file(&dir.join("package.json")) {
    return Err(t!("services.exec.noPackageJson"));
  }
  on(Stream::Stdout, "\nInstalling dependencies (npm install)…\n");
  let install = exec::npm_install(
    &["install"],
    RunOptions {
      cwd: Some(dir.to_path_buf()),
      on_data: Some(on.clone()),
      timeout_ms: Some(600_000),
      ..Default::default()
    },
  )
  .await;
  if install.not_found {
    return Err(t!("commands.clone.npmMissing", path = dir.display()));
  }
  if !install.ok {
    return Err(match exec::npm_error_summary(&install) {
      Some(cause) => t!("commands.clone.installFailed", path = dir.display(), cause = cause.trim_end_matches(['.', '。'])),
      None => {
        let code = install.exit_code.map(|c| c.to_string()).unwrap_or_else(|| t!("commands.shared.unknown"));
        t!("commands.clone.installExited", path = dir.display(), code = code)
      }
    });
  }
  if let Err(e) = projects_impl::ensure_functions_dependencies(dir, Some(on.clone())).await {
    on(Stream::Stdout, &format!("\n⚠️ {e}\n{}\n", t!("commands.shared.retryOnOpen")));
  }
  on(Stream::Stdout, "\n✅ Cloned and dependencies installed. Opening…\n");
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  struct Repo(PathBuf);

  impl Repo {
    fn new() -> Self {
      let root = std::env::temp_dir().join(format!("fab-clone-{}", uuid::Uuid::new_v4()));
      fs::create_dir(&root).unwrap();
      Self(root)
    }

    fn app(&self, path: &str) -> PathBuf {
      let dir = self.0.join(path);
      fs::create_dir_all(dir.join("rayfin")).unwrap();
      fs::write(dir.join("rayfin/rayfin.yml"), "name: Sales\n").unwrap();
      dir
    }
  }

  impl Drop for Repo {
    fn drop(&mut self) {
      let _ = fs::remove_dir_all(&self.0);
    }
  }

  #[test]
  fn finds_root_and_deep_apps_but_not_packages_metadata_or_output() {
    let repo = Repo::new();
    for skip in ["node_modules/lib", "app/dist/example", ".git/tmp", ".rayfin-local/cache"] {
      repo.app(skip);
    }
    fs::create_dir_all(repo.0.join("not-a-file/rayfin/rayfin.yml")).unwrap();
    assert!(discover(&repo.0).unwrap().is_empty());
    let nested = repo.app("apps/east/reports");
    assert_eq!(discover(&repo.0).unwrap(), [nested.clone()]);
    repo.app("");
    let found = discover(&repo.0).unwrap();
    assert_eq!(found, [repo.0.clone(), nested.clone()]);
    let known = HashSet::from([path_key(&repo.0.to_string_lossy())]);
    let choices = AppSelection::new(repo.0.clone(), &found, &known, false);
    assert_eq!(choices.apps[0].path, ".");
    assert!(choices.apps[0].known);
    assert_eq!(choices.apps[1].name, "Sales");
    assert!(!choices.apps[1].known);
    assert_eq!(choices.resolve(&["apps/east/reports".into()]).unwrap(), [nested]);
  }

  #[test]
  fn only_accepts_distinct_offered_apps_that_still_exist() {
    let repo = Repo::new();
    repo.app("a");
    let b = repo.app("b");
    let choices = AppSelection::new(repo.0.clone(), &discover(&repo.0).unwrap(), &HashSet::new(), true);
    assert_eq!(choices.resolve(&["b".into(), "a".into()]).unwrap(), [repo.0.join("a"), b.clone()]);
    repo.app("c");
    for paths in [vec![], vec!["c".into()], vec!["../a".into()], vec!["a".into(), "a".into()]] {
      assert!(choices.resolve(&paths).is_none());
    }
    fs::remove_file(b.join("rayfin/rayfin.yml")).unwrap();
    assert!(choices.resolve(&["a".into(), "b".into()]).is_none());
  }

  #[test]
  fn errors_distinguish_account_access_sso_and_connectivity_without_echoing_the_server() {
    let signed = CloneOptions { account: Some("octo@sample.ghe.com".into()), ..Default::default() };
    let error = |options: &CloneOptions, text: &str| {
      git_problem(
        CloneProvider::Github,
        options,
        &exec::RunResult {
          ok: false,
          exit_code: Some(128),
          not_found: false,
          stopped: false,
          stdout: String::new(),
          stderr: text.into(),
        },
      )
    };
    let sso = error(
      &signed,
      "remote: SAML enforcement\nhttps://github.com/enterprises/sample/sso?authorization_request=private-value",
    );
    assert_eq!(sso, t!("commands.clone.sso"));
    assert!(!sso.contains("private-value"));
    assert_eq!(error(&signed, "fatal: authentication failed"), t!("commands.clone.githubSignIn"));
    assert_eq!(
      error(&signed, "remote: Repository not found."),
      t!("commands.clone.githubAccess", account = "octo@sample.ghe.com")
    );
    assert_eq!(error(&CloneOptions::default(), "fatal: terminal prompts disabled"), t!("commands.clone.publicAccess"));
    assert_eq!(error(&signed, "fatal: Could not resolve host"), t!("commands.clone.network"));
    assert_eq!(error(&signed, "SSL certificate problem"), t!("commands.clone.certificate"));
    assert_eq!(
      error(&signed, "Receiving objects: 80% (429/535)\rerror: Filename too long"),
      t!("commands.clone.files")
    );
    assert_eq!(error(&signed, "error: RPC failed; HTTP 429"), t!("commands.clone.rateLimit"));
  }

  #[test]
  fn a_later_app_uses_only_the_account_of_its_own_checkout() {
    let repo = Repo::new();
    fs::create_dir(repo.0.join(".git")).unwrap();
    let east = repo.app("east");
    let west = repo.app("west");
    let known = serde_json::from_value(serde_json::json!({
      "id":"a", "name":"Sales", "path":east, "addedAt":"2026-01-01T00:00:00Z", "githubAccount":"octo@contoso.ghe.com"
    }))
    .unwrap();
    let dirs = [west.clone()];
    let projects = [known];
    assert_eq!(CloneOptions::from_checkout(&dirs, &projects).account.as_deref(), Some("octo@contoso.ghe.com"));
    fs::create_dir(west.join(".git")).unwrap();
    assert!(CloneOptions::from_checkout(&dirs, &projects).account.is_none());
  }

  #[cfg(unix)]
  #[test]
  fn does_not_follow_linked_folders_or_markers_even_after_discovery() {
    use std::os::unix::fs::symlink;
    let repo = Repo::new();
    let outside = Repo::new();
    outside.app("");
    symlink(&outside.0, repo.0.join("linked")).unwrap();
    symlink(outside.0.join("rayfin"), repo.0.join("rayfin")).unwrap();
    assert!(discover(&repo.0).unwrap().is_empty());
    let app = repo.app("a");
    let choices = AppSelection::new(repo.0.clone(), &discover(&repo.0).unwrap(), &HashSet::new(), true);
    fs::rename(&app, repo.0.join("moved")).unwrap();
    symlink(&outside.0, &app).unwrap();
    assert!(choices.resolve(&["a".into()]).is_none());
  }

  #[tokio::test]
  async fn git_checks_out_into_the_reserved_folder_without_overwriting_an_existing_checkout() {
    if which::which("git").is_err() {
      return;
    }
    let repo = Repo::new();
    repo.app("apps/sales");
    for args in [
      &["init", "-q", "-b", "main"][..],
      &["add", "."],
      &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first"],
    ] {
      let result = std::process::Command::new("git").args(args).current_dir(&repo.0).output().unwrap();
      assert!(result.status.success());
    }
    let workspace = Repo::new();
    let quiet: OnData = std::sync::Arc::new(|_, _| {});
    for (name, provider) in [("Two apps", CloneProvider::AzureDevOps), ("my-fork", CloneProvider::Github)] {
      let dir = reserve(&workspace.0, name).unwrap();
      let cancel = CancelToken::new();
      checkout(provider, repo.0.to_str().unwrap(), &dir, &CloneOptions::default(), &quiet, &cancel).await.unwrap();
      assert!(reserve(&workspace.0, name).is_err());
      assert!(!same_checkout(&dir, "https://github.com/someone/other.git").await);
      let remotes = git::run(&["remote"], git_options(&dir)).await;
      assert_eq!(remotes.stdout.trim(), "origin");
      #[cfg(windows)]
      assert_eq!(git::run(&["config", "--local", "core.longpaths"], git_options(&dir)).await.stdout.trim(), "true");
      assert_eq!(discover(&dir).unwrap(), [dir.join("apps/sales")]);
    }
  }

  #[tokio::test]
  async fn stopping_a_clone_that_waits_on_its_server_ends_it_and_frees_the_folder() {
    if which::which("git").is_err() {
      return;
    }
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/sales.git", server.local_addr().unwrap());
    let workspace = Repo::new();
    let dir = reserve(&workspace.0, "sales").unwrap();
    let quiet: OnData = std::sync::Arc::new(|_, _| {});
    let cancel = CancelToken::new();
    let stop = cancel.clone();
    std::thread::spawn(move || {
      // It takes git's connection and never answers, like a sign-in nobody finishes.
      let _connection = server.accept();
      stop.cancel();
      std::thread::park();
    });
    let waiting = std::time::Instant::now();
    let result = checkout(CloneProvider::Github, &url, &dir, &CloneOptions::default(), &quiet, &cancel).await;
    assert!(result.is_err() && cancel.is_cancelled());
    assert!(waiting.elapsed() < Duration::from_secs(20), "{:?}", waiting.elapsed());
    discard_stopped(&dir).await;
    assert!(!dir.exists(), "the name is free to clone into again");
  }
}
