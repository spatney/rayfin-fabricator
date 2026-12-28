//! Cross-platform process runner — the Rust counterpart to `src/main/services/exec.ts`.
//!
//! On Windows the npm-distributed `rayfin` CLI is a `.cmd` shim. Spawning a
//! `.cmd` through `std`/`tokio` routes it via `cmd.exe`, which mangles arguments
//! containing `&` `|` `^` `<` `>` and *rejects* arguments containing newlines
//! outright. We therefore resolve the shim to its underlying `node <script>`
//! invocation and spawn `node.exe` (a real executable) directly, so arbitrary
//! argument text is delivered verbatim. Other tools are resolved on `PATH` via
//! the `which` crate (which also yields a clean "not found" signal). The Copilot
//! CLI no longer goes through here — the GitHub Copilot SDK drives its own
//! bundled binary (see [`crate::services::copilot`]); only `login` and the
//! version probe still spawn it, by absolute path via [`run_program`].

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};

use crate::services::local_backend::process;
use crate::services::paths;

/// Serialize recovery installs per project. Fabric can request workspaces and
/// capacities close together; running two `npm install`s in one project would
/// corrupt its lockfile, while separate projects can prepare independently.
static PROJECT_DEPENDENCY_INSTALL_LOCKS: Lazy<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
  Lazy::new(|| Mutex::new(HashMap::new()));

/// The turn to install `project_dir`'s packages: waits for an install in
/// progress there, and holds others back until it's dropped.
pub async fn install_turn(project_dir: &Path) -> tokio::sync::OwnedMutexGuard<()> {
  let lock = PROJECT_DEPENDENCY_INSTALL_LOCKS.lock().await.entry(project_dir.to_path_buf()).or_default().clone();
  lock.lock_owned().await
}

/// Each project's packages: read while a command from there works in another folder, written by
/// an install.
static PACKAGES_IN_USE: Lazy<Mutex<HashMap<PathBuf, Arc<tokio::sync::RwLock<()>>>>> =
  Lazy::new(|| Mutex::new(HashMap::new()));

async fn packages_of(project_dir: &Path) -> Arc<tokio::sync::RwLock<()>> {
  PACKAGES_IN_USE.lock().await.entry(project_dir.to_path_buf()).or_default().clone()
}

/// Keeps Fabricator from installing packages in `project_dir` until it's dropped, for a command
/// from there that works in another folder. Waits for an install under way.
pub async fn use_packages(project_dir: &Path) -> tokio::sync::OwnedRwLockReadGuard<()> {
  packages_of(project_dir).await.read_owned().await
}

/// Which output stream a chunk came from.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stream {
  Stdout,
  Stderr,
  System,
}

impl Stream {
  pub fn as_str(self) -> &'static str {
    match self {
      Stream::Stdout => "stdout",
      Stream::Stderr => "stderr",
      Stream::System => "system",
    }
  }
}

/// Streaming callback invoked with each output chunk.
pub type OnData = Arc<dyn Fn(Stream, &str) + Send + Sync>;

/// Callback invoked with the process id of each process a run starts.
pub type OnSpawn = Arc<dyn Fn(u32) + Send + Sync>;

/// Cooperative cancel handle for an in-flight process (e.g. a chat turn's stop
/// button). Cloneable; cancelling kills the spawned child.
#[derive(Clone, Default)]
pub struct CancelToken {
  cancelled: Arc<AtomicBool>,
  notify: Arc<Notify>,
}

impl CancelToken {
  pub fn new() -> Self {
    Self::default()
  }

  pub fn cancel(&self) {
    self.cancelled.store(true, Ordering::SeqCst);
    self.notify.notify_waiters();
  }

  pub fn is_cancelled(&self) -> bool {
    self.cancelled.load(Ordering::SeqCst)
  }

  /// True when both handles refer to the *same* underlying token. Used by the
  /// per-project cancel maps so a stale run that is finishing up can't clear a
  /// newer run's slot (which would otherwise leave the newer run uncancellable).
  pub fn same(&self, other: &CancelToken) -> bool {
    Arc::ptr_eq(&self.cancelled, &other.cancelled)
  }

  /// Resolves when this token is cancelled (or immediately if already
  /// cancelled). Lets async consumers `select!` on cancellation — e.g. the
  /// chat turn loop aborts the live Copilot session when the user hits stop.
  pub async fn wait_cancelled(&self) {
    // Listening before it looks, it can't miss a cancel that comes in between.
    let cancelled = self.notify.notified();
    if self.is_cancelled() {
      return;
    }
    cancelled.await;
  }
}

#[derive(Default, Clone)]
pub struct RunOptions {
  pub cwd: Option<PathBuf>,
  pub env: Vec<(String, String)>,
  /// Environment variables to remove from the child process. This is useful
  /// when a CLI gives ambient variables precedence over its persisted login.
  pub env_remove: Vec<String>,
  pub on_data: Option<OnData>,
  pub timeout_ms: Option<u64>,
  pub cancel: Option<CancelToken>,
  /// Text written to the child's stdin, which is then closed. Use it for
  /// sensitive input (a secret's value) that must not appear in the arguments,
  /// which other processes on the machine can read. Without it stdin is empty.
  pub stdin: Option<String>,
  /// Told the child's process id once it starts.
  pub on_spawn: Option<OnSpawn>,
  /// Once the command is done, end what it left running, such as a server a
  /// script started: it would keep the command's output open and work in its
  /// folder for good.
  pub alone: bool,
}

impl RunOptions {
  pub fn timeout(ms: u64) -> Self {
    RunOptions {
      timeout_ms: Some(ms),
      ..Default::default()
    }
  }
}

pub struct RunResult {
  pub ok: bool,
  pub exit_code: Option<i32>,
  pub stdout: String,
  pub stderr: String,
  /// True when the executable could not be found on PATH.
  pub not_found: bool,
  /// True when Fabricator ended it before it was done: it was cancelled or took
  /// too long.
  pub stopped: bool,
}

/// A resolved program plus any prefix args (e.g. the node script for a shim).
struct Resolved {
  program: PathBuf,
  prefix: Vec<PathBuf>,
  not_found: bool,
}

/// Extract the `node` target script from an npm cmd-shim (`*.cmd`). The shim's
/// final line is `... & "%_prog%"  "%dp0%\node_modules\...\entry.js" %*`.
static SHIM_RE: Lazy<Regex> =
  Lazy::new(|| Regex::new(r#""%~?dp0%\\?([^"]+)"\s+%\*"#).unwrap());

fn parse_shim(cmd_path: &Path) -> Option<PathBuf> {
  let content = std::fs::read_to_string(cmd_path).ok()?;
  let caps = SHIM_RE.captures(&content)?;
  let rel = caps.get(1)?.as_str().replace('/', "\\");
  let dir = cmd_path.parent()?;
  Some(dir.join(rel))
}

fn is_batch(path: &Path) -> bool {
  matches!(
    path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()),
    Some(ref e) if e == "cmd" || e == "bat"
  )
}

/// Resolve the npm-installed `rayfin` CLI to a direct `node <script>`
/// invocation, bypassing the fragile `.cmd` shim.
fn node_bypass(name: &str) -> Option<Resolved> {
  let cmd = which::which(name).ok()?;
  if is_batch(&cmd) {
    let script = parse_shim(&cmd)?;
    let node = which::which("node").ok()?;
    Some(Resolved {
      program: node,
      prefix: vec![script],
      not_found: false,
    })
  } else {
    // Already a real executable on this platform — run it directly.
    Some(Resolved {
      program: cmd,
      prefix: vec![],
      not_found: false,
    })
  }
}

fn which_resolved(file: &str) -> Resolved {
  match which::which(file) {
    Ok(p) => Resolved {
      program: p,
      prefix: vec![],
      not_found: false,
    },
    Err(_) => Resolved {
      program: PathBuf::from(file),
      prefix: vec![],
      not_found: true,
    },
  }
}

fn resolve_program(file: &str) -> Resolved {
  match file {
    "rayfin" => node_bypass(file).unwrap_or_else(|| which_resolved(file)),
    _ => which_resolved(file),
  }
}

/// Resolve the global rayfin-cli's auth entry module (`dist/auth/index.js`),
/// reusing the same CLI the app already drives. Derives the global package root
/// from the `rayfin` bin on PATH so we never have to spawn the non-bypassable
/// `npm` cmd-shim. Handles the Windows layout (`<binDir>/node_modules/...`), the
/// Unix layout (`<prefix>/lib/node_modules/...`), and symlinked bins (macOS/Linux
/// nvm/Homebrew). Returns the first existing candidate, or `None` when the CLI
/// can't be located.
pub fn global_rayfin_auth_module() -> Option<PathBuf> {
  let shim = which::which("rayfin").ok()?;
  let mut candidates: Vec<PathBuf> = Vec::new();
  if let Some(bin_dir) = shim.parent() {
    // Windows npm global layout: <binDir>/node_modules/@microsoft/rayfin-cli/...
    candidates.push(
      bin_dir
        .join("node_modules")
        .join("@microsoft")
        .join("rayfin-cli")
        .join("dist")
        .join("auth")
        .join("index.js"),
    );
    // Unix npm global layout: the bin lives in <prefix>/bin while the package is
    // installed under <prefix>/lib/node_modules (covers nvm, Homebrew, system).
    if let Some(prefix) = bin_dir.parent() {
      candidates.push(
        prefix
          .join("lib")
          .join("node_modules")
          .join("@microsoft")
          .join("rayfin-cli")
          .join("dist")
          .join("auth")
          .join("index.js"),
      );
    }
  }
  // Or derive from the cmd-shim's node target (<pkgRoot>/scripts/main.js).
  if is_batch(&shim) {
    if let Some(script) = parse_shim(&shim) {
      if let Some(pkg_root) = script.parent().and_then(|p| p.parent()) {
        candidates.push(pkg_root.join("dist").join("auth").join("index.js"));
      }
    }
  }
  // On macOS/Linux the bin is a symlink into the package (e.g.
  // <pkgRoot>/scripts/main); resolve it to the real script and walk up to the
  // package root, then locate the auth entry module.
  if let Ok(real) = std::fs::canonicalize(&shim) {
    if let Some(pkg_root) = real.parent().and_then(|p| p.parent()) {
      candidates.push(pkg_root.join("dist").join("auth").join("index.js"));
    }
  }
  candidates.into_iter().find(|p| p.exists())
}

fn local_rayfin_cli_dir(project_dir: &Path) -> PathBuf {
  project_dir
    .join("node_modules")
    .join("@microsoft")
    .join("rayfin-cli")
}

fn local_rayfin_auth_module(project_dir: &Path) -> PathBuf {
  local_rayfin_cli_dir(project_dir)
    .join("dist")
    .join("auth")
    .join("index.js")
}

/// True when the project has the local CLI pieces Fabricator needs for both
/// `rayfin` commands and silent Fabric authentication.
pub fn project_rayfin_cli_installed(project_dir: &Path) -> bool {
  let cli_dir = local_rayfin_cli_dir(project_dir);
  local_rayfin_auth_module(project_dir).is_file()
    && ["main.js", "main"]
      .iter()
      .any(|entry| cli_dir.join("scripts").join(entry).is_file())
}

/// Deeper than any real npm tree; stops a folder that loops back on itself
/// from being walked forever.
const MAX_PACKAGE_NESTING: usize = 12;

/// npm's record of the packages its last install placed on disk. npm writes
/// `node_modules/.package-lock.json` when an install finishes.
#[derive(Deserialize)]
struct InstalledPackages {
  #[serde(default)]
  packages: HashMap<String, serde::de::IgnoredAny>,
}

/// The project's installed packages that can't load, as locations like
/// `node_modules/commander` or `node_modules/a/node_modules/@scope/b`:
///
/// - package folders without a `package.json`. npm creates every package's
///   folder before it unpacks any of them, so an install stopped part way (a
///   timeout, a closed app) leaves empty folders behind, and a sync or
///   antivirus tool that deletes files can do the same. Node reports these as
///   "Cannot find package '<folder>\index.js'".
/// - packages npm recorded installing whose folder is gone, which Node reports
///   as "Cannot find package '<name>'".
///
/// `npm install` repairs both: it unpacks a package again when its folder has
/// no manifest, and adds a missing one back.
fn incomplete_packages(project_dir: &Path) -> Vec<String> {
  let mut found = Vec::new();
  collect_packages(&project_dir.join("node_modules"), "node_modules", 0, &mut found);
  let mut incomplete: BTreeSet<String> =
    found.iter().filter(|(_, complete)| !complete).map(|(location, _)| location.clone()).collect();
  let present: HashSet<&str> =
    found.iter().filter(|(_, complete)| *complete).map(|(location, _)| location.as_str()).collect();
  for location in recorded_packages(project_dir) {
    // The walk doesn't reach every recorded location (a workspace keeps its
    // own node_modules), so check the rest directly.
    if !present.contains(location.as_str()) && !project_dir.join(&location).join("package.json").is_file() {
      incomplete.insert(location);
    }
  }
  incomplete.into_iter().collect()
}

/// [`incomplete_packages`] off the async runtime, since it walks the whole tree.
async fn find_incomplete_packages(project_dir: &Path) -> Vec<String> {
  let dir = project_dir.to_path_buf();
  tokio::task::spawn_blocking(move || incomplete_packages(&dir))
    .await
    .unwrap_or_default()
}

/// How long a project's incomplete packages must go untouched before
/// [`ensure_project_dependencies`] repairs them, how often it looks again, and
/// how long it waits at most.
const QUIET_FOR: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 30 });
const QUIET_CHECK: Duration = Duration::from_secs(2);
const QUIET_LIMIT: Duration = Duration::from_secs(300);

/// The package folders Fabricator marked for reinstall itself, and when.
/// Removing a `package.json` changes its folder, which mustn't read as an
/// install at work; a change after that still does.
static MARKED_FOR_REINSTALL: Lazy<std::sync::Mutex<HashMap<PathBuf, SystemTime>>> =
  Lazy::new(|| std::sync::Mutex::new(HashMap::new()));

/// Leeway for a file system that rounds its times (FAT keeps two seconds).
const MARK_LEEWAY: Duration = Duration::from_secs(2);

/// The project's incomplete packages once nothing has touched them for
/// [`QUIET_FOR`]. An install that's running (Copilot's, or one in a terminal)
/// creates every package folder first and fills them as it goes, writing each
/// `package.json` near the end, and a second npm working in the same tree would
/// undo its work. The leftovers of an install that stopped are quiet already.
async fn quiet_incomplete_packages(project_dir: &Path, on_data: Option<&OnData>) -> Result<Vec<String>, String> {
  let started = tokio::time::Instant::now();
  let mut announced = false;
  loop {
    let dir = project_dir.to_path_buf();
    let (incomplete, untouched) = tokio::task::spawn_blocking(move || {
      let incomplete = incomplete_packages(&dir);
      let untouched = untouched_for(&dir, &incomplete);
      (incomplete, untouched)
    })
    .await
    .unwrap_or_default();
    if incomplete.is_empty() || untouched >= QUIET_FOR {
      return Ok(incomplete);
    }
    if started.elapsed() >= QUIET_LIMIT {
      return Err(t!("services.exec.installRunning"));
    }
    if !announced {
      announced = true;
      if let Some(on) = on_data {
        // Stays English: the deploy screen's progress (deployProgress.ts) reads it.
        on(Stream::System, "Waiting for changes to this project's packages to finish...\n");
      }
    }
    tokio::time::sleep(QUIET_CHECK.min(QUIET_FOR - untouched)).await;
  }
}

/// How long it's been since anything changed in the folders of the
/// `incomplete` packages, or, for one that's gone, in the folder that held it.
fn untouched_for(project_dir: &Path, incomplete: &[String]) -> Duration {
  let marked = MARKED_FOR_REINSTALL.lock().map(|marked| marked.clone()).unwrap_or_default();
  let mut budget = 20_000;
  let newest = incomplete
    .iter()
    .filter_map(|location| {
      let dir = project_dir.join(location);
      let changed = if dir.is_dir() {
        last_change_within(&dir, &mut budget)
      } else {
        dir.parent().and_then(last_change)
      };
      match (changed, marked.get(&dir)) {
        (Some(changed), Some(&at)) if changed <= at + MARK_LEEWAY => None,
        _ => changed,
      }
    })
    .max();
  // A time in the future is a skewed clock, not activity.
  newest
    .and_then(|time| SystemTime::now().duration_since(time).ok())
    .unwrap_or(Duration::MAX)
}

/// When `path` was last written or created.
fn last_change(path: &Path) -> Option<SystemTime> {
  let meta = std::fs::symlink_metadata(path).ok()?;
  meta.modified().ok().max(meta.created().ok())
}

/// The latest [`last_change`] of `dir` and everything in it, looking at no
/// more than `budget` entries and without following links.
fn last_change_within(dir: &Path, budget: &mut usize) -> Option<SystemTime> {
  let mut newest = last_change(dir);
  let Ok(entries) = std::fs::read_dir(dir) else {
    return newest;
  };
  for entry in entries.flatten() {
    if *budget == 0 {
      break;
    }
    *budget -= 1;
    let path = entry.path();
    let changed = match entry.file_type() {
      Ok(kind) if kind.is_dir() => last_change_within(&path, budget),
      _ => last_change(&path),
    };
    newest = newest.max(changed);
  }
  newest
}

/// Add each package folder in the `node_modules` folder `dir` (at `location`
/// in the project) to `found`, with whether it has a `package.json`, then the
/// packages nested in it.
fn collect_packages(dir: &Path, location: &str, depth: usize, found: &mut Vec<(String, bool)>) {
  if depth > MAX_PACKAGE_NESTING {
    return;
  }
  for (name, path, linked) in package_folders(dir) {
    if name.starts_with('@') {
      for (scoped, path, linked) in package_folders(&path) {
        collect_package(&path, &format!("{location}/{name}/{scoped}"), linked, depth, found);
      }
    } else {
      collect_package(&path, &format!("{location}/{name}"), linked, depth, found);
    }
  }
}

fn collect_package(dir: &Path, location: &str, linked: bool, depth: usize, found: &mut Vec<(String, bool)>) {
  found.push((location.to_string(), dir.join("package.json").is_file()));
  // A linked package (an npm workspace) keeps its dependencies with its source.
  if !linked {
    collect_packages(&dir.join("node_modules"), &format!("{location}/node_modules"), depth + 1, found);
  }
}

/// The folders in `dir` that can hold a package or a scope, with whether each
/// is a link. Names starting with `.` never do: they're npm's own (`.bin`),
/// tool caches (`.vite`, `.cache`) or folders an interrupted npm install set
/// aside (`.name-1a2b3c4d`).
fn package_folders(dir: &Path) -> Vec<(String, PathBuf, bool)> {
  let Ok(entries) = std::fs::read_dir(dir) else {
    return Vec::new();
  };
  entries
    .flatten()
    .filter_map(|entry| {
      let name = entry.file_name().into_string().ok()?;
      let file_type = entry.file_type().ok()?;
      let path = entry.path();
      let linked = file_type.is_symlink();
      let folder = file_type.is_dir() || (linked && path.is_dir());
      (folder && !name.starts_with('.')).then_some((name, path, linked))
    })
    .collect()
}

/// The package locations npm recorded at the end of its last install.
fn recorded_packages(project_dir: &Path) -> Vec<String> {
  let record = project_dir.join("node_modules").join(".package-lock.json");
  let Some(installed) = std::fs::read_to_string(record)
    .ok()
    .and_then(|text| serde_json::from_str::<InstalledPackages>(&text).ok())
  else {
    return Vec::new();
  };
  installed
    .packages
    .into_keys()
    .filter(|location| is_installed_location(location))
    .collect()
}

/// Whether an npm lockfile location, like `node_modules/x` or
/// `packages/app/node_modules/@s/x`, is a package installed inside the project,
/// rather than the project itself, a workspace's source folder or a path that
/// leaves the project.
fn is_installed_location(location: &str) -> bool {
  let parts: Vec<&str> = location.split('/').collect();
  parts.len() >= 2
    && parts[..parts.len() - 1].contains(&"node_modules")
    && parts
      .iter()
      .all(|part| !part.is_empty() && *part != "." && *part != ".." && !part.contains(['\\', ':']))
}

/// The first few package locations as names, and how many more there are.
fn first_packages(locations: &[String]) -> (String, usize) {
  const SHOWN: usize = 4;
  let names = locations
    .iter()
    .take(SHOWN)
    .map(|location| location.strip_prefix("node_modules/").unwrap_or(location))
    .collect::<Vec<_>>()
    .join(", ");
  (names, locations.len().saturating_sub(SHOWN))
}

/// Package locations as names for a message, like `commander, @azure/msal-node
/// and 3 more`. In English, for the progress line the deploy screen reads.
fn package_names(locations: &[String]) -> String {
  match first_packages(locations) {
    (names, 0) => names,
    (names, more) => format!("{names} and {more} more"),
  }
}

/// [`package_names`] for a translated message.
fn package_list(locations: &[String]) -> String {
  match first_packages(locations) {
    (names, 0) => names,
    (names, more) => t!("services.exec.andMore", names = names, count = more),
  }
}

/// Node's report of a module it couldn't load: what it looked for, then the
/// file that asked for it (`imported from <file>` for an ES module, the first
/// `Require stack` entry for CommonJS).
static MODULE_NOT_FOUND_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(concat!(
    r"Cannot find (?:package|module) '([^'\r\n]+)'",
    r"(?: imported from ([^\r\n]+)|[^\r\n]*\r?\n[ \t]*Require stack:[ \t]*\r?\n[ \t]*- ([^\r\n]+))?",
  ))
  .unwrap()
});

/// When `output` shows Node failing to load a file of a package installed in
/// `project_dir`, mark each such package incomplete, so the next
/// [`ensure_project_dependencies`] reinstalls it. Returns their locations.
///
/// A package folder without a `package.json` is already incomplete. One that
/// lost other files (to a sync or antivirus tool, say) still looks installed,
/// and `npm install` would leave it as it is; removing its `package.json` makes
/// npm unpack it again. A package missing outright, which Node names rather
/// than a file in it, is for [`incomplete_packages`] to find.
fn invalidate_unloadable_packages(project_dir: &Path, output: &str) -> Vec<String> {
  let mut marked = BTreeSet::new();
  for caps in MODULE_NOT_FOUND_RE.captures_iter(output) {
    let importer = caps.get(2).or_else(|| caps.get(3)).map(|m| m.as_str());
    // A file the project's own code asked for is that code's mistake, not the install's.
    if importer.is_some_and(|importer| installed_package_of(project_dir, &reported_path(importer)).is_none()) {
      continue;
    }
    let Some(file) = unloadable_file(&caps[1], importer) else {
      continue;
    };
    let Some((dir, location)) = installed_package_of(project_dir, &file) else {
      continue;
    };
    // Never reach through a link: behind a linked package (an npm workspace, a
    // `file:` dependency or `npm link`) is the user's own source, which npm
    // can't put back.
    if !installed_in_place(project_dir, &location) {
      continue;
    }
    let manifest = dir.join("package.json");
    if manifest.is_file() {
      if let Err(error) = std::fs::remove_file(&manifest) {
        log::warn!("Couldn't mark {location} for reinstall: {error}");
        continue;
      }
      if let Ok(mut marks) = MARKED_FOR_REINSTALL.lock() {
        marks.insert(dir, SystemTime::now());
      }
    }
    marked.insert(location);
  }
  marked.into_iter().collect()
}

/// Whether every folder from the project's `node_modules` down to the package
/// at `location` is a real folder, not a link.
fn installed_in_place(project_dir: &Path, location: &str) -> bool {
  let mut path = project_dir.to_path_buf();
  location.split('/').all(|part| {
    path.push(part);
    std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir())
  })
}

/// The file Node couldn't load: the path it reported, or a relative import
/// resolved against the file that made it. `None` for a package name.
fn unloadable_file(specifier: &str, importer: Option<&str>) -> Option<PathBuf> {
  let path = reported_path(specifier);
  if path.is_absolute() {
    return Some(path);
  }
  let relative = ["./", "../", ".\\", "..\\"].iter().any(|start| specifier.starts_with(start));
  if !relative {
    return None;
  }
  Some(reported_path(importer?).parent()?.join(specifier))
}

/// A path as Node printed it, without the `\\?\` prefix Windows paths can carry.
fn reported_path(text: &str) -> PathBuf {
  let text = text.trim();
  let unprefixed = text
    .strip_prefix(r"\\?\")
    .filter(|rest| rest.as_bytes().get(1) == Some(&b':'));
  PathBuf::from(unprefixed.unwrap_or(text))
}

/// The package installed in `project_dir`'s `node_modules` that `file` belongs
/// to: its folder and its location, like `node_modules/@scope/name`.
fn installed_package_of(project_dir: &Path, file: &Path) -> Option<(PathBuf, String)> {
  // Node prints real paths: try the project's too (no 8.3 names or links).
  let inside = parts_within(project_dir, file).or_else(|| {
    let real = std::fs::canonicalize(project_dir).ok()?;
    parts_within(&reported_path(&real.to_string_lossy()), file)
  })?;
  if inside.first().map(String::as_str) != Some("node_modules") {
    return None;
  }
  // The innermost node_modules folder holds the package.
  let at = inside.iter().rposition(|part| part == "node_modules")?;
  let name_parts = if inside.get(at + 1)?.starts_with('@') { 2 } else { 1 };
  let package = inside.get(..at + 1 + name_parts)?;
  if package.iter().any(|part| part.starts_with('.')) {
    return None;
  }
  let location = package.join("/");
  Some((project_dir.join(&location), location))
}

/// The names in `path` after `dir`, with `.` and `..` resolved, or `None` when
/// `path` isn't inside `dir`. Node may print a path in another case than the
/// project's (`c:` for `C:`).
fn parts_within(dir: &Path, path: &Path) -> Option<Vec<String>> {
  let mut parts = path.components();
  for expected in dir.components() {
    if !parts.next()?.as_os_str().eq_ignore_ascii_case(expected.as_os_str()) {
      return None;
    }
  }
  let mut inside = Vec::new();
  for part in parts {
    match part {
      Component::Normal(name) => inside.push(name.to_str()?.to_string()),
      Component::CurDir => {}
      Component::ParentDir => {
        inside.pop()?;
      }
      _ => return None,
    }
  }
  Some(inside)
}

/// Whether a dependency install can use the faster, deterministic `npm ci` (a
/// committed lockfile and no `node_modules` yet, as in a fresh clone) instead of
/// `npm install`. `npm ci` skips dependency resolution and installs exactly the
/// locked tree.
fn use_npm_ci(has_lockfile: bool, has_node_modules: bool) -> bool {
  has_lockfile && !has_node_modules
}

fn npm_install_args(subcommand: &str) -> [&str; 4] {
  [
    subcommand,
    if subcommand == "ci" { "--prefer-offline" } else { "--prefer-offline=false" },
    "--no-audit",
    "--no-fund",
  ]
}

const LEGACY_PEER_DEPS: &str = "--legacy-peer-deps";

/// What npm printed after `npm error` (`npm ERR!` before npm 9), in order.
fn npm_error_lines(result: &RunResult) -> Vec<&str> {
  [result.stderr.as_str(), result.stdout.as_str()]
    .into_iter()
    .flat_map(str::lines)
    .filter_map(|line| {
      let line = line.trim();
      line.strip_prefix("npm error").or_else(|| line.strip_prefix("npm ERR!")).map(str::trim)
    })
    .collect()
}

/// Whether npm couldn't work out the packages' peer dependencies: it found a
/// conflict (`ERESOLVE`), or its resolver crashed. npm 10, the npm that comes
/// with Node.js 22, crashes with "Cannot read properties of null (reading
/// 'edgesOut')" on a package whose optional peers were published out of step,
/// as vitest 4.1.12's were, and every new Universal App depends on vitest.
fn peer_resolution_failed(result: &RunResult) -> bool {
  npm_error_lines(result)
    .iter()
    .any(|line| line.contains("ERESOLVE") || line.starts_with("Cannot read properties of"))
}

/// Run an npm install with `run_npm`, and when npm couldn't work out the
/// packages' peer dependencies, once more with `--legacy-peer-deps`, which is
/// what npm itself suggests. That installs the packages a working npm installs,
/// and a plain `npm ci` accepts the lockfile it writes.
async fn retry_with_legacy_peers<F, Fut>(args: &[&str], on_data: Option<&OnData>, mut run_npm: F) -> RunResult
where
  F: FnMut(Vec<String>) -> Fut,
  Fut: std::future::Future<Output = RunResult>,
{
  let mut args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
  let first = run_npm(args.clone()).await;
  if first.ok
    || first.not_found
    || first.stopped
    || args.iter().any(|arg| arg == LEGACY_PEER_DEPS)
    || !peer_resolution_failed(&first)
  {
    return first;
  }
  if let Some(on) = on_data {
    on(Stream::System, &format!("\n{}\n", t!("services.exec.legacyPeers")));
  }
  args.push(LEGACY_PEER_DEPS.to_string());
  run_npm(args).await
}

/// npm's `replace-registry-host` setting, for the npm runs that need it.
const REPLACE_REGISTRY_HOST: &str = "npm_config_replace_registry_host";

/// Where this session's npm registry serves its packages from, once npm
/// refused to download them from there and getting them through the registry
/// worked. Later npm runs start that way.
static REGISTRY_DOWNLOADS: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Where the registry serves the package npm refused to download for coming
/// from a web address (`EALLOWREMOTE`): the address before
/// `/<name>/-/<file>.tgz`, such as
/// `https://ms-feed-25.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry`.
/// `None` when npm refused something else, or an address that isn't a
/// registry's download of the package npm named, such as a package that is a
/// web address or an `npm:` alias.
fn refused_registry_download(result: &RunResult) -> Option<String> {
  if result.ok {
    return None;
  }
  let lines = npm_error_lines(result);
  if !lines.contains(&"code EALLOWREMOTE") {
    return None;
  }
  let refused = lines.iter().find_map(|line| line.strip_prefix("Refusing to fetch \"")?.strip_suffix('"'))?;
  // `<name>@<address>`, where a scoped name starts with `@` too.
  let at = refused.get(1..)?.find('@')? + 1;
  let (name, address) = (&refused[..at], &refused[at + 1..]);
  let address = address.split(['?', '#']).next()?;
  let host_at = ["https://", "http://"].into_iter().find(|scheme| address.starts_with(*scheme))?.len();
  let package = format!("/{name}/-/");
  let package_at = address.rfind(&package)?;
  let host = address.get(host_at..package_at)?.split('/').next()?;
  let file = &address[package_at + package.len()..];
  (!host.is_empty() && file.ends_with(".tgz")).then(|| address[..package_at].to_string())
}

/// The host of a web address: `ms-feed-25.pkgs.visualstudio.com` for
/// `https://ms-feed-25.pkgs.visualstudio.com/1es-public`.
fn host_of(address: &str) -> &str {
  let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
  rest.split('/').next().unwrap_or(rest)
}

/// Run npm with `run_npm`, which takes where the registry serves its packages
/// from when npm should get them through the registry instead. When npm
/// refuses to download a registry's packages from where it serves them, run it
/// once more getting them through the registry, saying so; once that works,
/// later runs start that way (`learned`). A run refused somewhere else than
/// where it started, such as a lockfile's addresses on registry.npmjs.org that
/// npm's own `replace-registry-host` covers, tries that instead.
///
/// npm 12 doesn't download packages from web addresses (`allow-remote=none`)
/// and tells a registry's own downloads apart only by the registry's address,
/// so it refuses every package of a registry that serves them from another
/// host, as packagefeedproxy.microsoft.io/npm does from
/// ms-feed-25.pkgs.visualstudio.com (issue #102). npm's
/// `replace-registry-host`, set to where they are, has npm download them from
/// the registry's address instead. It still refuses packages that are web
/// addresses.
async fn retry_through_the_registry<F, Fut>(
  learned: &std::sync::Mutex<Option<String>>,
  on_data: Option<&OnData>,
  mut run_npm: F,
) -> RunResult
where
  F: FnMut(Option<String>) -> Fut,
  Fut: std::future::Future<Output = RunResult>,
{
  let known = learned.lock().map(|known| known.clone()).unwrap_or_default();
  let first = run_npm(known.clone()).await;
  let Some(downloads) = refused_registry_download(&first).filter(|downloads| known.as_ref() != Some(downloads)) else {
    return first;
  };
  if let Some(on) = on_data {
    let said = t!("services.exec.registryDownloads", host = host_of(&downloads), prefix = downloads);
    on(Stream::System, &format!("\n{said}\n"));
  }
  let retried = run_npm(Some(downloads.clone())).await;
  if retried.ok {
    if let Ok(mut known) = learned.lock() {
      *known = Some(downloads);
    }
  }
  retried
}

/// `npm <args>`, getting the registry's packages through the registry when npm
/// refuses to download them from where the registry serves them (see
/// [`retry_through_the_registry`]). Creating a project and every npm install
/// Fabricator runs go through it.
pub async fn run_npm(args: &[&str], options: RunOptions) -> RunResult {
  let on_data = options.on_data.clone();
  retry_through_the_registry(&REGISTRY_DOWNLOADS, on_data.as_ref(), |downloads| {
    let mut options = options.clone();
    options.env.extend(downloads.map(|downloads| (REPLACE_REGISTRY_HOST.to_string(), downloads)));
    run("npm", args, options)
  })
  .await
}

/// `npm <args>` for an install (`install`, `ci` or `dedupe`) with [`run_npm`],
/// retried with `--legacy-peer-deps` when npm couldn't work out the packages'
/// peer dependencies. Every npm install Fabricator runs in a project goes
/// through it, noted on disk until npm ends (see [`InstallUnderWay`]). One that
/// was stopped left packages part way: the next has to start from scratch, so
/// don't try another way on top of it.
pub async fn npm_install(args: &[&str], mut options: RunOptions) -> RunResult {
  let _nobody_else = match &options.cwd {
    Some(dir) => Some(packages_of(dir).await.write_owned().await),
    None => None,
  };
  let under_way = options.cwd.clone().map(|dir| {
    // `npm ci` removes `node_modules` first; any install starts afresh without one.
    let from_scratch = args.first() == Some(&"ci") || !dir.join("node_modules").exists();
    let install = InstallUnderWay::start(&dir, from_scratch);
    let (note, caller) = (install.on_spawn(&dir), options.on_spawn.take());
    options.on_spawn = Some(Arc::new(move |pid| {
      note(pid);
      if let Some(caller) = &caller {
        caller(pid);
      }
    }));
    install
  });
  let on_data = options.on_data.clone();
  let result = retry_with_legacy_peers(args, on_data.as_ref(), |args| {
    let options = options.clone();
    async move {
      let mut args: Vec<&str> = args.iter().map(String::as_str).collect();
      // npm otherwise walks up to a parent workspace and installs there.
      // Keep the selected app's own workspaces and project-local Rayfin CLI.
      if options.cwd.is_some() {
        args.extend(["--prefix", "."]);
      }
      run_npm(&args, options).await
    }
  })
  .await;
  match under_way {
    Some(install) if result.stopped => install.stopped(),
    Some(install) => install.ended(result.ok),
    None => {}
  }
  result
}

/// The folders Fabricator is installing npm packages in, by [`install_key`],
/// with how many of its installs are under way in each.
static INSTALLS_UNDER_WAY: Lazy<std::sync::Mutex<HashMap<String, usize>>> = Lazy::new(Default::default);

/// Fabricator's note that it's installing a folder's npm packages, kept until
/// it sees npm end: the folder, the npm process, and when npm last wrote its
/// record of the folder's packages before the install.
#[derive(Serialize, Deserialize, Default)]
struct InstallNote {
  dir: PathBuf,
  pid: Option<u32>,
  record: Option<u128>,
  /// An install in the folder stopped part way, and none from scratch has
  /// worked since: one that runs on top of what it left keeps its broken files.
  #[serde(default)]
  cut_off: bool,
}

/// An npm install Fabricator runs in a folder. Its note stays on disk until npm
/// ends, so a Fabricator that closed part way (to update, say), or stopped an
/// npm that took too long, knows next time that the install may have been cut
/// off in the middle of writing a file: npm
/// writes a package's `package.json` before the rest of it, so a package can
/// look installed with a file cut short, which `npm install` then keeps
/// (issue #98). Once an install was cut off, the note stays until an install
/// from scratch works.
struct InstallUnderWay {
  key: String,
  note: PathBuf,
  from_scratch: bool,
  /// What the note says: an earlier install was cut off.
  cut_off: bool,
  /// npm ended, and whether it worked.
  ended: Option<bool>,
}

impl InstallUnderWay {
  fn start(dir: &Path, from_scratch: bool) -> Self {
    let key = install_key(dir);
    let note = install_note_file(&key);
    let first = {
      let mut under_way = INSTALLS_UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
      let count = under_way.entry(key.clone()).or_default();
      *count += 1;
      *count == 1
    };
    let mut cut_off = false;
    if first {
      // Fabricator runs none here, so a note is an earlier install's: one npm
      // didn't get to the end of leaves broken files under this one.
      cut_off = read_install_note(&note).is_some_and(|earlier| earlier.cut_off || !finished_since(&earlier, dir));
      write_install_note(&note, &InstallNote { dir: dir.to_path_buf(), pid: None, record: npm_record_time(dir), cut_off });
    }
    Self { key, note, from_scratch, cut_off, ended: None }
  }

  /// Notes each npm process the install starts.
  fn on_spawn(&self, dir: &Path) -> OnSpawn {
    let (note, dir) = (self.note.clone(), dir.to_path_buf());
    Arc::new(move |pid| {
      let mut noted = read_install_note(&note).unwrap_or_else(|| InstallNote { dir: dir.clone(), ..Default::default() });
      noted.pid = Some(pid);
      write_install_note(&note, &noted);
    })
  }

  /// npm ended, however it did.
  fn ended(mut self, worked: bool) {
    self.ended = Some(worked);
  }

  /// Fabricator ended npm. Unless it had got to the end, its note says it was cut
  /// off, or the next npm to run there (Copilot's, say) would seem to finish it.
  fn stopped(self) {
    if let Some(mut noted) = read_install_note(&self.note).filter(|noted| !finished_since(noted, &noted.dir)) {
      noted.cut_off = true;
      write_install_note(&self.note, &noted);
    }
  }
}

impl Drop for InstallUnderWay {
  fn drop(&mut self) {
    let last = {
      let mut under_way = INSTALLS_UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
      let count = under_way.entry(self.key.clone()).or_default();
      *count = count.saturating_sub(1);
      let last = *count == 0;
      if last {
        under_way.remove(&self.key);
      }
      last
    };
    // One dropped before npm ended was cut off, and one on top of a cut-off
    // install keeps its broken files: their notes stay.
    let done = match self.ended {
      Some(worked) => !self.cut_off || (self.from_scratch && worked),
      None => false,
    };
    if last && done {
      let _ = std::fs::remove_file(&self.note);
    }
  }
}

/// A folder as [`INSTALLS_UNDER_WAY`] and the notes know it: its full path, in
/// lowercase, since Windows and macOS don't tell names apart by case.
fn install_key(dir: &Path) -> String {
  std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()).to_string_lossy().to_lowercase()
}

/// The note of the folder with `key`.
fn install_note_file(key: &str) -> PathBuf {
  let digest = Sha256::digest(key.as_bytes());
  let name: String = digest[..16].iter().map(|byte| format!("{byte:02x}")).collect();
  let dir = if cfg!(test) { std::env::temp_dir().join("fabricator-test-npm-installs") } else { paths::npm_installs_dir() };
  dir.join(format!("{name}.json"))
}

fn write_install_note(file: &Path, note: &InstallNote) {
  let written = file
    .parent()
    .map_or(Ok(()), std::fs::create_dir_all)
    .and_then(|()| std::fs::write(file, serde_json::to_vec(note).unwrap_or_default()));
  if let Err(error) = written {
    log::warn!("Couldn't note the npm install in {}: {error}", note.dir.display());
  }
}

fn read_install_note(file: &Path) -> Option<InstallNote> {
  serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// When npm last wrote its record of the packages installed in `dir`
/// (`node_modules/.package-lock.json`, written as an install ends), in
/// milliseconds.
fn npm_record_time(dir: &Path) -> Option<u128> {
  let written = std::fs::metadata(dir.join("node_modules").join(".package-lock.json")).ok()?.modified().ok()?;
  Some(written.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_millis())
}

/// What became of the last npm install Fabricator started in a folder.
#[derive(Debug, PartialEq)]
enum EarlierInstall {
  /// It ended, one of Fabricator's runs now, or there wasn't one.
  Settled,
  /// Its npm still runs, left behind by a Fabricator that closed.
  Running,
  /// It stopped part way.
  CutOff,
}

fn earlier_install(dir: &Path) -> EarlierInstall {
  let key = install_key(dir);
  if INSTALLS_UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&key) {
    return EarlierInstall::Settled;
  }
  let file = install_note_file(&key);
  let Some(note) = read_install_note(&file) else {
    return EarlierInstall::Settled;
  };
  if note.cut_off {
    return EarlierInstall::CutOff;
  }
  if finished_since(&note, dir) {
    let _ = std::fs::remove_file(&file);
    return EarlierInstall::Settled;
  }
  if note.pid.is_some_and(npm_alive) {
    return EarlierInstall::Running;
  }
  EarlierInstall::CutOff
}

/// Whether npm wrote its record of `dir`'s packages since `note`, as an npm
/// that carried on after Fabricator closed does when it gets to the end.
fn finished_since(note: &InstallNote, dir: &Path) -> bool {
  let record = npm_record_time(dir);
  record.is_some() && record != note.record
}

/// Whether process `pid` runs Node.js, as npm does. A process id the system
/// gave to another program since doesn't count.
fn npm_alive(pid: u32) -> bool {
  use crate::services::local_backend::process;
  process::is_alive(pid)
    && process::image_path(pid)
      .and_then(|path| path.file_stem().map(|stem| stem.to_string_lossy().to_lowercase()))
      .is_some_and(|stem| stem == "node")
}

/// Whether the last npm install Fabricator started in `dir` stopped part way,
/// so `dir`'s packages need installing again from scratch. When the npm a
/// Fabricator that closed left behind still runs, it waits for it to end.
pub async fn earlier_install_cut_off(dir: &Path, on_data: Option<&OnData>) -> Result<bool, String> {
  let started = tokio::time::Instant::now();
  let mut announced = false;
  loop {
    let probe = dir.to_path_buf();
    match tokio::task::spawn_blocking(move || earlier_install(&probe)).await.unwrap_or(EarlierInstall::Settled) {
      EarlierInstall::Settled => return Ok(false),
      EarlierInstall::CutOff => return Ok(true),
      EarlierInstall::Running => {}
    }
    if started.elapsed() >= QUIET_LIMIT {
      return Err(t!("services.exec.installRunning"));
    }
    if !announced {
      announced = true;
      if let Some(on) = on_data {
        // Stays English: the deploy screen's progress (deployProgress.ts) reads it.
        on(Stream::System, "Waiting for changes to this project's packages to finish...\n");
      }
    }
    tokio::time::sleep(QUIET_CHECK).await;
  }
}

/// Have the next [`ensure_project_dependencies`] install `dir`'s packages
/// again from scratch, as after an install that was cut off: for a package
/// that's installed but broken, which `npm install` would leave as it is.
pub fn reinstall_from_scratch(dir: &Path) {
  let note = InstallNote { dir: dir.to_path_buf(), pid: None, record: npm_record_time(dir), cut_off: true };
  write_install_note(&install_note_file(&install_key(dir)), &note);
}

/// Wait, up to `limit`, until no npm install Fabricator runs is under way.
pub async fn wait_for_installs(limit: Duration) {
  let started = tokio::time::Instant::now();
  while !INSTALLS_UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner()).is_empty() && started.elapsed() < limit {
    tokio::time::sleep(Duration::from_millis(500)).await;
  }
}

/// Forget the notes of folders that are gone, such as the folder of a spare
/// whose install stopped part way, which startup deletes. For startup.
pub fn clean_up() {
  let Ok(entries) = std::fs::read_dir(paths::npm_installs_dir()) else {
    return;
  };
  for entry in entries.flatten() {
    if read_install_note(&entry.path()).is_none_or(|note| !note.dir.exists()) {
      let _ = std::fs::remove_file(entry.path());
    }
  }
}

/// Lines npm prints with every failure that don't say what went wrong.
const NPM_BOOKKEEPING: [&str; 10] = [
  "code ",
  "errno ",
  "syscall ",
  "path ",
  "dest ",
  "command ",
  "signal ",
  "A complete log of this run",
  "For a full report see",
  "Log files were not written",
];

/// npm's own words for why it failed: the first line of its error that isn't
/// bookkeeping, such as "Cannot read properties of null (reading 'edgesOut')",
/// or else the last line it printed. One Fabricator stopped didn't get to say.
pub fn npm_error_summary(result: &RunResult) -> Option<String> {
  if result.stopped {
    return Some(t!("services.exec.tookTooLong"));
  }
  let lines = npm_error_lines(result);
  let cause = lines
    .iter()
    .position(|line| !line.is_empty() && !NPM_BOOKKEEPING.iter().any(|skip| line.starts_with(skip)))
    .map(|at| {
      // A line that ends in a colon introduces the next one.
      let next = lines[at + 1..].iter().find(|line| !line.is_empty()).filter(|_| lines[at].ends_with(':'));
      next.map_or_else(|| lines[at].to_string(), |next| format!("{} {next}", lines[at]))
    })
    .or_else(|| {
      let output = if result.stderr.trim().is_empty() { &result.stdout } else { &result.stderr };
      output.lines().map(str::trim).rfind(|line| !line.is_empty()).map(String::from)
    })?;
  Some(cause.chars().take(300).collect())
}

/// Why an npm install failed, with npm's error and where its full log is:
/// "npm install failed in packages/api (exit code 1): Cannot read properties of
/// null (reading 'edgesOut'). npm's full log: C:\…\debug-0.log".
pub fn npm_install_failure(result: &RunResult, folder: Option<&str>) -> String {
  npm_failure("install", result, folder)
}

/// Why `npm <command>` failed, the way [`npm_install_failure`] says it.
pub fn npm_failure(command: &str, result: &RunResult, folder: Option<&str>) -> String {
  let code = result.exit_code.map(|code| code.to_string()).unwrap_or_else(|| t!("services.exec.unknownExitCode"));
  let mut message = match (folder, npm_error_summary(result)) {
    (None, None) => t!("services.exec.npmFailed", command = command, code = code),
    (Some(folder), None) => t!("services.exec.npmFailedIn", command = command, folder = folder, code = code),
    (None, Some(cause)) => t!("services.exec.npmFailedWhy", command = command, code = code, cause = cause),
    (Some(folder), Some(cause)) => {
      t!("services.exec.npmFailedInWhy", command = command, folder = folder, code = code, cause = cause)
    }
  };
  if !message.ends_with(['.', '!', '?', '。']) {
    message.push('.');
  }
  let log = npm_error_lines(result)
    .into_iter()
    .find_map(|line| line.strip_prefix("A complete log of this run can be found in:"))
    .map(str::trim)
    .filter(|path| !path.is_empty());
  if let Some(log) = log {
    message.push(' ');
    message.push_str(&t!("services.exec.npmLog", log = log));
  }
  message
}

/// Reuse npm's cache for both install modes, but only skip metadata freshness
/// checks when `ci` installs a locked tree. `install` may need published versions
/// that a cached packument doesn't know about yet.
async fn run_npm_install(project_dir: &Path, subcommand: &str, on_data: Option<OnData>) -> RunResult {
  npm_install(
    &npm_install_args(subcommand),
    RunOptions {
      cwd: Some(project_dir.to_path_buf()),
      on_data,
      timeout_ms: Some(600_000),
      ..Default::default()
    },
  )
  .await
}

/// Install a Rayfin project's dependencies when its local CLI is absent or its
/// packages are incomplete.
///
/// A cloned project normally has no `node_modules`; relying on a global CLI in
/// that case hides the problem until another local package is needed. An
/// install that stopped part way is just as broken while the CLI's own files
/// look ready: its commands fail with "Cannot find package" until npm fills in
/// the rest. This makes the project's pinned CLI the source of truth and is a
/// no-op once it is ready.
pub async fn ensure_project_dependencies(project_dir: &Path, on_data: Option<OnData>) -> Result<(), String> {
  let cut_off = earlier_install_cut_off(project_dir, on_data.as_ref()).await?;
  if !cut_off && project_rayfin_cli_installed(project_dir) && find_incomplete_packages(project_dir).await.is_empty() {
    return Ok(());
  }

  let _install = install_turn(project_dir).await;
  // Another request may have completed the install while this one waited.
  let cut_off = earlier_install_cut_off(project_dir, on_data.as_ref()).await?;
  let incomplete = if cut_off { Vec::new() } else { quiet_incomplete_packages(project_dir, on_data.as_ref()).await? };
  if !cut_off && incomplete.is_empty() && project_rayfin_cli_installed(project_dir) {
    return Ok(());
  }

  if !project_dir.join("package.json").is_file() {
    return Err(t!("services.exec.noPackageJson"));
  }

  // Stays English: the deploy screen's progress (deployProgress.ts) reads these lines.
  if cut_off {
    log::warn!("An npm install in {} stopped part way; installing its packages again", project_dir.display());
    if let Some(on) = &on_data {
      on(
        Stream::System,
        "Project dependencies are missing or incomplete (an earlier install stopped part way); reinstalling them with npm...\n",
      );
    }
  } else if incomplete.is_empty() {
    if let Some(on) = &on_data {
      on(Stream::System, "Project dependencies are missing; installing them with npm...\n");
    }
  } else {
    log::warn!("Reinstalling incomplete packages in {}: {}", project_dir.display(), incomplete.join(", "));
    if let Some(on) = &on_data {
      on(
        Stream::System,
        &format!(
          "Project dependencies are missing or incomplete ({}); reinstalling them with npm...\n",
          package_names(&incomplete)
        ),
      );
    }
  }

  // An install that stopped part way can leave any package with a file cut
  // short, which `npm install` keeps, so it starts again from scratch.
  let has_lockfile = project_dir.join("package-lock.json").is_file();
  let node_modules = project_dir.join("node_modules");
  if cut_off && node_modules.exists() {
    let doomed = node_modules.clone();
    if let Ok(Err(error)) = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(doomed)).await {
      log::warn!("Couldn't remove {}: {error}", node_modules.display());
    }
  }

  // A lockfile and no `node_modules` (a fresh clone) → `npm ci` is fastest and
  // fully deterministic (skips resolution and installs the locked tree).
  // Otherwise (no lockfile, or a partial `node_modules`) fall back to
  // `npm install`, allowing stale registry metadata to refresh.
  // Both skip the slow audit/fund passes.
  let use_ci = use_npm_ci(has_lockfile, node_modules.exists());
  let mut result = run_npm_install(project_dir, if use_ci { "ci" } else { "install" }, on_data.clone()).await;

  // `npm ci` aborts when the lockfile and package.json are out of sync (e.g. a
  // package.json edited without updating the lock). Fall back to a plain install
  // rather than failing the whole deploy.
  if use_ci && !result.ok && !result.not_found && !result.stopped {
    if let Some(on) = &on_data {
      on(Stream::System, &format!("{}\n", t!("services.exec.ciRejected")));
    }
    result = run_npm_install(project_dir, "install", on_data.clone()).await;
  }

  if result.not_found {
    return Err(t!("services.exec.npmMissing"));
  }
  if !result.ok {
    return Err(npm_install_failure(&result, None));
  }
  if !project_rayfin_cli_installed(project_dir) {
    return Err(t!("services.exec.cliStillMissing"));
  }
  let still_incomplete = find_incomplete_packages(project_dir).await;
  if !still_incomplete.is_empty() {
    return Err(t!("services.exec.stillIncomplete", packages = package_list(&still_incomplete)));
  }
  Ok(())
}

/// Resolve the Fabric auth entry module (`dist/auth/index.js`), preferring a
/// project's *locally-installed* `@microsoft/rayfin-cli` so Fabric auth no longer
/// requires a global CLI. Falls back to [`global_rayfin_auth_module`] when the
/// project has no local copy (or `project_dir` is `None`), keeping existing global
/// installs working. The MSAL token cache is shared across installs, so a
/// project-local module reads the same signed-in session.
pub fn project_rayfin_auth_module(project_dir: Option<&Path>) -> Option<PathBuf> {
  if let Some(dir) = project_dir {
    let local = local_rayfin_auth_module(dir);
    if local.is_file() {
      return Some(local);
    }
  }
  global_rayfin_auth_module()
}

/// Build the `node <script>` invocation for a project's locally-installed Rayfin
/// CLI (the `npx rayfin` equivalent, honoring the project-pinned version).
/// Falls back to the global `rayfin` shim, then to `npx`.
pub fn project_rayfin(project_dir: &Path) -> (PathBuf, Vec<PathBuf>) {
  let local = local_rayfin_cli_dir(project_dir).join("scripts");
  for entry in ["main.js", "main"] {
    let script = local.join(entry);
    if script.exists() {
      if let Ok(node) = which::which("node") {
        return (node, vec![script]);
      }
    }
  }
  // Fall back to the global rayfin shim (node-bypassed), then npx.
  let g = resolve_program("rayfin");
  if !g.not_found {
    return (g.program, g.prefix);
  }
  (PathBuf::from("npx"), vec![PathBuf::from("rayfin")])
}

async fn pump<R>(mut reader: R, stream: Stream, on_data: Option<OnData>, buf: Arc<Mutex<String>>)
where
  R: AsyncReadExt + Unpin,
{
  let mut tmp = [0u8; 8192];
  // The first bytes of a character whose others come with the next read.
  let mut held: Vec<u8> = Vec::new();
  loop {
    let n = reader.read(&mut tmp).await.unwrap_or(0);
    held.extend_from_slice(&tmp[..n]);
    let whole = if n == 0 { held.len() } else { whole_characters(&held) };
    if whole > 0 {
      let chunk = String::from_utf8_lossy(&held[..whole]).to_string();
      held.drain(..whole);
      buf.lock().await.push_str(&chunk);
      if let Some(cb) = &on_data {
        cb(stream, &chunk);
      }
    }
    if n == 0 {
      break;
    }
  }
}

/// How many of `bytes` can be decoded now: all but a last UTF-8 character that isn't whole yet.
fn whole_characters(bytes: &[u8]) -> usize {
  let len = bytes.len();
  for back in 1..=len.min(3) {
    let needs = match bytes[len - back] {
      0x80..=0xBF => continue,
      0xC2..=0xDF => 2,
      0xE0..=0xEF => 3,
      0xF0..=0xF4 => 4,
      _ => 1,
    };
    return if needs > back { len - back } else { len };
  }
  len
}

#[cfg(test)]
type StandIn = Arc<dyn Fn(&str, &[&str], &RunOptions) -> Option<RunResult> + Send + Sync>;

#[cfg(test)]
tokio::task_local! {
  /// Answers for the commands a test doesn't want run, such as the GitHub CLI.
  pub static STAND_IN: StandIn;
}

/// Run a command to completion, capturing (and optionally streaming) output.
/// Never returns Err — failures surface via [`RunResult`].
pub async fn run(file: &str, args: &[&str], opts: RunOptions) -> RunResult {
  #[cfg(test)]
  if let Ok(Some(answer)) = STAND_IN.try_with(|stand_in| stand_in(file, args, &opts)) {
    return answer;
  }
  spawn_and_run(resolve_program(file), args, opts).await
}

/// Run an already-resolved executable by absolute path, skipping PATH/shim
/// resolution. Used for the SDK-bundled Copilot CLI (`login` + version probe),
/// whose binary lives under `%LOCALAPPDATA%` and is never on `PATH`.
pub async fn run_program(program: PathBuf, args: &[&str], opts: RunOptions) -> RunResult {
  let missing = !program.is_file();
  spawn_and_run(Resolved { program, prefix: vec![], not_found: missing }, args, opts).await
}

/// Run a project's pinned Rayfin CLI (the `npx rayfin` equivalent) by resolving
/// the project-local `@microsoft/rayfin-cli` script and spawning node directly,
/// so deploys honor the version installed with the project.
///
/// The CLI locates the project by walking up from its working directory looking
/// for a `rayfin/` folder, so the child must run *inside* the project. We default
/// `cwd` to `project_dir` when the caller didn't set one — otherwise commands like
/// `up list` / `up status` exit with "Not inside a Rayfin project" and report no
/// deployments even when the project is deployed.
///
/// When the CLI fails because a package it loads is incomplete, that package is
/// marked for the next dependency check to reinstall (see
/// [`invalidate_unloadable_packages`]).
pub async fn run_project_rayfin(project_dir: &Path, args: &[&str], mut opts: RunOptions) -> RunResult {
  let (program, prefix) = project_rayfin(project_dir);
  if opts.cwd.is_none() {
    opts.cwd = Some(project_dir.to_path_buf());
  }
  let on_data = opts.on_data.clone();
  let result = spawn_and_run(Resolved { program, prefix, not_found: false }, args, opts).await;
  if !result.ok {
    let output = format!("{}\n{}", result.stderr, result.stdout);
    let incomplete = invalidate_unloadable_packages(project_dir, &output);
    if !incomplete.is_empty() {
      log::warn!("The Rayfin CLI couldn't load packages in {}: {}", project_dir.display(), incomplete.join(", "));
      if let Some(on) = on_data {
        on(
          Stream::System,
          &format!("\n{}\n", t!("services.exec.incompleteLater", packages = package_list(&incomplete))),
        );
      }
    }
  }
  result
}

/// How long a stopped command's output gets to end by itself.
const STOPPED_OUTPUT_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Stop a command, with what it started: the npm behind `npm.cmd`, say, would
/// otherwise go on changing the folder that the next one works in.
async fn stop(child: &mut tokio::process::Child) {
  if let Some(pid) = child.id() {
    let _ = tokio::task::spawn_blocking(move || process::kill_command(pid)).await;
  }
  let _ = child.start_kill();
}

async fn spawn_and_run(resolved: Resolved, args: &[&str], opts: RunOptions) -> RunResult {
  if resolved.not_found {
    return RunResult {
      ok: false,
      exit_code: None,
      stdout: String::new(),
      stderr: format!("{} was not found on PATH", resolved.program.display()),
      not_found: true,
      stopped: false,
    };
  }

  let mut cmd = tokio::process::Command::new(&resolved.program);
  for p in &resolved.prefix {
    cmd.arg(p);
  }
  cmd.args(args);
  if let Some(cwd) = &opts.cwd {
    cmd.current_dir(cwd);
  }
  cmd.env("NO_COLOR", "1").env("FORCE_COLOR", "0");
  for name in &opts.env_remove {
    cmd.env_remove(name);
  }
  for (k, v) in &opts.env {
    cmd.env(k, v);
  }
  cmd.stdin(if opts.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
  cmd.stdout(Stdio::piped());
  cmd.stderr(Stdio::piped());
  // A caller that stops waiting (an outer timeout, a `select!`, or a Copilot tool call
  // the SDK cancels by dropping its future) must not leave the child running.
  cmd.kill_on_drop(true);
  process::configure(&mut cmd);

  let mut child = match cmd.spawn() {
    Ok(c) => c,
    Err(e) => {
      let not_found = e.kind() == std::io::ErrorKind::NotFound;
      return RunResult {
        ok: false,
        exit_code: None,
        stdout: String::new(),
        stderr: e.to_string(),
        not_found,
        stopped: false,
      };
    }
  };
  let family = opts.alone.then(|| process::Family::of(&child));
  if let (Some(on_spawn), Some(pid)) = (&opts.on_spawn, child.id()) {
    on_spawn(pid);
  }

  let out_buf = Arc::new(Mutex::new(String::new()));
  let err_buf = Arc::new(Mutex::new(String::new()));
  // Write the input, then close stdin so the child sees the end of it. A child
  // that exits without reading it makes the write fail, which is fine.
  if let (Some(input), Some(mut pipe)) = (opts.stdin, child.stdin.take()) {
    tokio::spawn(async move {
      let _ = pipe.write_all(input.as_bytes()).await;
      let _ = pipe.shutdown().await;
    });
  }
  let out_handle = child
    .stdout
    .take()
    .map(|s| tokio::spawn(pump(s, Stream::Stdout, opts.on_data.clone(), out_buf.clone())));
  let err_handle = child
    .stderr
    .take()
    .map(|s| tokio::spawn(pump(s, Stream::Stderr, opts.on_data.clone(), err_buf.clone())));

  let timeout = opts.timeout_ms.map(std::time::Duration::from_millis);
  let cancel = opts.cancel.clone();

  let mut timed_out = false;
  let mut cancelled = false;

  let status = loop {
    tokio::select! {
      res = child.wait() => {
        break res.ok();
      }
      _ = async { if let Some(c) = &cancel { c.wait_cancelled().await } else { std::future::pending::<()>().await } } => {
        cancelled = true;
        stop(&mut child).await;
        break child.wait().await.ok();
      }
      _ = async { match timeout { Some(d) => tokio::time::sleep(d).await, None => std::future::pending::<()>().await } } => {
        timed_out = true;
        stop(&mut child).await;
        break child.wait().await.ok();
      }
    }
  };

  if let Some(family) = family {
    let _ = tokio::task::spawn_blocking(move || family.end()).await;
  }
  // One that was stopped can leave something it started holding its output open,
  // such as the browser it opened for a sign-in: don't wait for that.
  let stopped = cancelled || timed_out;
  let limit = (stopped || opts.alone).then_some(STOPPED_OUTPUT_WAIT);
  for mut handle in [out_handle, err_handle].into_iter().flatten() {
    match limit {
      Some(limit) => {
        if tokio::time::timeout(limit, &mut handle).await.is_err() {
          handle.abort();
        }
      }
      None => {
        let _ = handle.await;
      }
    }
  }

  let exit_code = status.and_then(|s| s.code());
  let stdout = out_buf.lock().await.clone();
  let stderr = err_buf.lock().await.clone();

  RunResult {
    ok: exit_code == Some(0) && !stopped,
    exit_code,
    stdout,
    stderr,
    not_found: false,
    stopped,
  }
}

/// Convenience: run a process and return trimmed stdout, or None on failure.
pub async fn try_version(file: &str, args: &[&str]) -> Option<String> {
  version_from(run(file, args, RunOptions::timeout(15_000)).await)
}

/// Like [`try_version`] but for an absolute executable path (e.g. the bundled
/// Copilot CLI under `%LOCALAPPDATA%`, which is never on `PATH`).
pub async fn try_version_path(program: PathBuf, args: &[&str]) -> Option<String> {
  version_from(run_program(program, args, RunOptions::timeout(15_000)).await)
}

fn version_from(res: RunResult) -> Option<String> {
  if !res.ok {
    return None;
  }
  let out = if res.stdout.trim().is_empty() {
    res.stderr.trim()
  } else {
    res.stdout.trim()
  };
  if out.is_empty() {
    None
  } else {
    Some(out.to_string())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[tokio::test]
  async fn a_character_split_across_two_reads_stays_whole() {
    let read = |bytes: Vec<u8>| async move {
      let buf = Arc::new(Mutex::new(String::new()));
      pump(bytes.as_slice(), Stream::Stdout, None, buf.clone()).await;
      let text = buf.lock().await.clone();
      text
    };
    for text in ["a".repeat(8191) + "経費", "a".repeat(8190) + "😀é", "é".to_string()] {
      assert_eq!(read(text.clone().into_bytes()).await, text);
    }
    // Output that ends in the middle of one, or isn't UTF-8.
    assert_eq!(read(vec![b'a', 0xE3, 0x81]).await, "a\u{fffd}");
    assert_eq!(read(vec![0x93, 0xFA, b'a']).await, "\u{fffd}\u{fffd}a");
  }

  #[tokio::test]
  async fn a_command_that_is_stopped_or_too_slow_ends_with_what_it_started() {
    if which::which("node").is_err() {
      return;
    }
    // As npm runs behind `npm.cmd`: a shell waits on a node that would go on without it.
    let script = "console.log(process.pid); setTimeout(() => {}, 60000)";
    let shell = |script: &str| if cfg!(windows) { ("cmd", vec!["/C".into(), "node".into(), "-e".into(), script.into()]) } else { ("sh", vec!["-c".into(), format!("node -e '{script}'; true")]) };
    let (program, args): (&str, Vec<String>) = shell(script);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    let cancel = CancelToken::new();
    let stop = cancel.clone();
    let on_data: OnData = Arc::new(move |_, _| stop.cancel());
    for options in [
      RunOptions { cancel: Some(cancel), on_data: Some(on_data), ..Default::default() },
      RunOptions::timeout(4_000),
    ] {
      let began = std::time::Instant::now();
      let res = run(program, &args, options).await;
      assert!(!res.ok && res.stopped);
      assert!(began.elapsed() < std::time::Duration::from_secs(20), "{:?}", began.elapsed());
      let node: u32 = res.stdout.trim().parse().expect("node said its id before it was stopped");
      assert_eq!(process::wait_for_exit(&[node], std::time::Duration::from_secs(5)), Vec::<u32>::new(), "node ended too");
    }
  }

  #[tokio::test]
  async fn what_a_script_left_running_ends_with_it_when_it_runs_alone() {
    if which::which("npm").is_err() {
      return;
    }
    let dir = std::env::temp_dir().join(format!("exec-alone-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    // As `vite preview & playwright test` does, which leaves the server.
    let server = "node -e \"console.log(process.pid); setTimeout(() => {}, 60000)\"";
    let script = if cfg!(windows) { format!("start /b {server} & ping -n 3 127.0.0.1 >nul") } else { format!("{server} & sleep 2") };
    std::fs::write(dir.join("package.json"), serde_json::json!({ "scripts": { "test": script } }).to_string()).unwrap();
    let began = std::time::Instant::now();
    let options = RunOptions { cwd: Some(dir.clone()), alone: true, ..RunOptions::timeout(50_000) };
    let res = run("npm", &["run", "--silent", "test"], options).await;
    assert!(res.ok && !res.stopped, "{}", res.stderr);
    assert!(began.elapsed() < std::time::Duration::from_secs(40), "{:?}", began.elapsed());
    let server: u32 = res.stdout.trim().parse().expect("the server said its id");
    assert_eq!(process::wait_for_exit(&[server], std::time::Duration::from_secs(5)), Vec::<u32>::new());
    std::fs::remove_dir_all(&dir).expect("nothing works in its folder anymore");
  }

  #[tokio::test]
  async fn a_run_its_caller_stops_awaiting_kills_the_child() {
    if which::which("node").is_err() {
      return;
    }
    let marker = std::env::temp_dir().join(format!("exec-dropped-{}", uuid::Uuid::new_v4()));
    let marker_arg = marker.to_string_lossy().into_owned();
    let script = "setTimeout(() => require('fs').writeFileSync(process.argv[1], 'still running'), 1000)";
    let args = ["-e", script, &marker_arg];
    let pending = run("node", &args, RunOptions::timeout(30_000));
    // Dropping the future is what the Copilot SDK does when it cancels a tool call.
    assert!(tokio::time::timeout(Duration::from_millis(300), pending).await.is_err());
    tokio::time::sleep(Duration::from_millis(2_000)).await;
    let survived = marker.exists();
    let _ = std::fs::remove_file(&marker);
    assert!(!survived, "the child kept running after its caller stopped waiting");
  }

  #[tokio::test]
  async fn stdin_reaches_the_child_but_not_its_arguments() {
    if which::which("node").is_err() {
      return;
    }
    let script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify({input:s,args:process.argv})))";
    let res = run(
      "node",
      &["-e", script],
      RunOptions { stdin: Some("s3cret & value\n".into()), timeout_ms: Some(30_000), ..Default::default() },
    )
    .await;
    assert!(res.ok, "{}", res.stderr);
    let out: serde_json::Value = serde_json::from_str(res.stdout.trim()).unwrap();
    assert_eq!(out["input"], "s3cret & value\n");
    assert!(!out["args"].to_string().contains("s3cret"));
    // Without input, stdin is empty: the child never waits on the terminal.
    let res = run("node", &["-e", script], RunOptions::timeout(30_000)).await;
    assert!(res.ok, "{}", res.stderr);
    let out: serde_json::Value = serde_json::from_str(res.stdout.trim()).unwrap();
    assert_eq!(out["input"], "");
  }

  #[test]
  fn project_rayfin_auth_module_prefers_local_then_falls_back() {
    // A project with the CLI installed locally resolves to its own auth module.
    let dir = std::env::temp_dir().join(format!("rayfin-auth-{}", uuid::Uuid::new_v4()));
    let module = dir
      .join("node_modules")
      .join("@microsoft")
      .join("rayfin-cli")
      .join("dist")
      .join("auth")
      .join("index.js");
    std::fs::create_dir_all(module.parent().unwrap()).unwrap();
    std::fs::write(&module, "// stub").unwrap();
    assert_eq!(project_rayfin_auth_module(Some(&dir)), Some(module));

    // A project without a local copy (or no project at all) falls back to the
    // global resolver — deterministically identical to calling it directly.
    let empty = std::env::temp_dir().join(format!("rayfin-empty-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&empty).unwrap();
    assert_eq!(
      project_rayfin_auth_module(Some(&empty)),
      global_rayfin_auth_module()
    );
    assert_eq!(project_rayfin_auth_module(None), global_rayfin_auth_module());

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&empty);
  }

  #[test]
  fn project_rayfin_cli_requires_a_complete_local_install() {
    let dir = std::env::temp_dir().join(format!("rayfin-cli-ready-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("package.json"), r#"{"name":"example"}"#).unwrap();

    // A fresh clone has neither node_modules nor the local CLI.
    assert!(!project_rayfin_cli_installed(&dir));

    let cli = local_rayfin_cli_dir(&dir);
    let auth = cli.join("dist").join("auth").join("index.js");
    std::fs::create_dir_all(auth.parent().unwrap()).unwrap();
    std::fs::write(&auth, "// auth").unwrap();
    // The auth entry alone is not enough: deploys also need the CLI command.
    assert!(!project_rayfin_cli_installed(&dir));

    let command = cli.join("scripts").join("main.js");
    std::fs::create_dir_all(command.parent().unwrap()).unwrap();
    std::fs::write(&command, "// cli").unwrap();
    assert!(project_rayfin_cli_installed(&dir));

    let _ = std::fs::remove_dir_all(&dir);
  }

  fn temp_project(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rayfin-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
  }

  /// Install a package (just its `package.json`) at each location in `dir`.
  fn install_packages(dir: &Path, locations: &[&str]) {
    for location in locations {
      std::fs::create_dir_all(dir.join(location)).unwrap();
      std::fs::write(dir.join(location).join("package.json"), "{}").unwrap();
    }
  }

  #[test]
  fn incomplete_packages_finds_what_an_interrupted_install_left_behind() {
    let dir = temp_project("incomplete");
    assert!(incomplete_packages(&dir).is_empty(), "nothing is installed yet");

    let packages = [
      "node_modules/commander",
      "node_modules/jsonwebtoken",
      "node_modules/@azure/msal-node",
      "node_modules/inquirer",
      "node_modules/inquirer/node_modules/rxjs",
      "packages/app/node_modules/lodash",
    ];
    install_packages(&dir, &packages);
    let mut record = serde_json::json!({ "": {}, "packages/app": {} });
    for location in packages {
      record[location] = serde_json::json!({});
    }
    let node_modules = dir.join("node_modules");
    std::fs::write(node_modules.join(".package-lock.json"), serde_json::json!({ "packages": record }).to_string()).unwrap();
    // npm's own folders, tool caches, a folder an interrupted install set aside
    // and an empty scope aren't packages.
    for folder in [".bin", ".vite/deps", ".commander-1a2b3c4d", "@types"] {
      std::fs::create_dir_all(node_modules.join(folder)).unwrap();
    }
    assert!(incomplete_packages(&dir).is_empty());

    // Emptied package folders, at the top, in a scope and nested, and a
    // recorded package that's gone.
    std::fs::remove_file(node_modules.join("commander").join("package.json")).unwrap();
    std::fs::remove_file(node_modules.join("@azure").join("msal-node").join("package.json")).unwrap();
    std::fs::write(node_modules.join("@azure").join("msal-node").join("index.mjs"), "").unwrap();
    std::fs::remove_file(node_modules.join("inquirer").join("node_modules").join("rxjs").join("package.json")).unwrap();
    std::fs::remove_dir_all(node_modules.join("jsonwebtoken")).unwrap();
    assert_eq!(
      incomplete_packages(&dir),
      [
        "node_modules/@azure/msal-node",
        "node_modules/commander",
        "node_modules/inquirer/node_modules/rxjs",
        "node_modules/jsonwebtoken",
      ]
    );

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[tokio::test]
  async fn a_half_installed_project_is_not_ready() {
    let dir = temp_project("half-installed");
    let cli = local_rayfin_cli_dir(&dir);
    for file in ["package.json", "dist/auth/index.js", "scripts/main.js"] {
      std::fs::create_dir_all(cli.join(file).parent().unwrap()).unwrap();
      std::fs::write(cli.join(file), "{}").unwrap();
    }
    install_packages(&dir, &["node_modules/commander"]);
    assert!(ensure_project_dependencies(&dir, None).await.is_ok());

    // An install that's still unpacking is left to finish.
    let manifest = dir.join("node_modules").join("commander").join("package.json");
    std::fs::remove_file(&manifest).unwrap();
    let unpacking = {
      let manifest = manifest.clone();
      tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        std::fs::write(manifest, "{}").unwrap();
      })
    };
    assert!(ensure_project_dependencies(&dir, None).await.is_ok());
    unpacking.await.unwrap();

    // One that stopped part way leaves the CLI's own files looking ready, but a
    // package it loads is empty, so ensure installs (and stops: this fixture has
    // no package.json).
    std::fs::remove_file(&manifest).unwrap();
    assert!(project_rayfin_cli_installed(&dir));
    let error = ensure_project_dependencies(&dir, None).await.unwrap_err();
    assert!(error.contains("no package.json"), "{error}");

    // So does one Fabricator never saw end, though every package looks installed.
    std::fs::write(&manifest, "{}").unwrap();
    assert!(ensure_project_dependencies(&dir, None).await.is_ok());
    drop(InstallUnderWay::start(&dir, false));
    let error = ensure_project_dependencies(&dir, None).await.unwrap_err();
    assert!(error.contains("no package.json"), "{error}");

    forget_install(&dir);
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// Forget `dir`'s install note, at the end of a test.
  fn forget_install(dir: &Path) {
    let _ = std::fs::remove_file(install_note_file(&install_key(dir)));
  }

  #[tokio::test]
  async fn an_install_fabricator_never_saw_end_was_cut_off() {
    let dir = temp_project("cut-off");
    install_packages(&dir, &["node_modules/commander"]);
    let record = dir.join("node_modules").join(".package-lock.json");
    std::fs::write(&record, "{}").unwrap();

    // An install whose npm ended leaves no note.
    InstallUnderWay::start(&dir, false).ended(true);
    assert_eq!(earlier_install(&dir), EarlierInstall::Settled);

    // One dropped before npm ended, as when Fabricator closes part way, was cut
    // off, though not while Fabricator installs there again.
    drop(InstallUnderWay::start(&dir, false));
    assert_eq!(earlier_install(&dir), EarlierInstall::CutOff);
    let again = InstallUnderWay::start(&dir, false);
    assert_eq!(earlier_install(&dir), EarlierInstall::Settled);
    // One on top of what it left keeps its broken files; one from scratch that works doesn't.
    again.ended(true);
    assert_eq!(earlier_install(&dir), EarlierInstall::CutOff);
    InstallUnderWay::start(&dir, true).ended(false);
    assert_eq!(earlier_install(&dir), EarlierInstall::CutOff);
    InstallUnderWay::start(&dir, true).ended(true);
    assert_eq!(earlier_install(&dir), EarlierInstall::Settled);

    // An npm left behind is waited for, and finished it once it writes its record.
    let mut npm = std::process::Command::new("node").args(["-e", "setTimeout(() => {}, 60000)"]).spawn().unwrap();
    let left_behind = |pid: u32| {
      let install = InstallUnderWay::start(&dir, false);
      (install.on_spawn(&dir))(pid);
      drop(install);
    };
    left_behind(npm.id());
    assert_eq!(earlier_install(&dir), EarlierInstall::Running);
    let later = SystemTime::now() + Duration::from_secs(5);
    std::fs::File::options().write(true).open(&record).unwrap().set_modified(later).unwrap();
    assert_eq!(earlier_install(&dir), EarlierInstall::Settled);
    // One that stops without writing it was cut off.
    left_behind(npm.id());
    let waiting = {
      let dir = dir.clone();
      tokio::spawn(async move { earlier_install_cut_off(&dir, None).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!waiting.is_finished(), "waits for it");
    npm.kill().unwrap();
    npm.wait().unwrap();
    assert_eq!(waiting.await.unwrap(), Ok(true));
    // A process id the system gave to another program isn't npm's.
    forget_install(&dir);
    left_behind(std::process::id());
    assert_eq!(earlier_install(&dir), EarlierInstall::CutOff);

    forget_install(&dir);
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[tokio::test]
  async fn an_install_that_took_too_long_was_cut_off() {
    if which::which("npm").is_err() {
      return;
    }
    let dir = temp_project("too-long");
    std::fs::write(dir.join("package.json"), "{}").unwrap();

    let options = RunOptions { cwd: Some(dir.clone()), ..RunOptions::timeout(1) };
    let result = npm_install(&["install", "--offline"], options).await;
    let why = npm_install_failure(&result, None);
    assert!(why.ends_with("it took too long, so Fabricator stopped it."), "{why}");
    // The packages it was writing can be broken, so the next install starts from
    // scratch, even when another npm has run on top of them since.
    install_packages(&dir, &["node_modules/commander"]);
    std::fs::write(dir.join("node_modules").join(".package-lock.json"), "{}").unwrap();
    assert_eq!(earlier_install(&dir), EarlierInstall::CutOff);

    forget_install(&dir);
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[tokio::test]
  async fn an_install_waits_for_a_command_that_uses_the_packages_from_elsewhere() {
    let dir = temp_project("in-use");
    let started = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = started.clone();
    let options = RunOptions {
      cwd: Some(dir.clone()),
      on_spawn: Some(Arc::new(move |pid| seen.lock().unwrap().push(pid))),
      ..Default::default()
    };
    let npm: StandIn = Arc::new(|_, _, options| {
      options.on_spawn.as_ref().unwrap()(4242);
      Some(RunResult { ok: true, exit_code: Some(0), stdout: String::new(), stderr: String::new(), not_found: false, stopped: false })
    });
    let publish = use_packages(&dir).await;
    let mut install = std::pin::pin!(STAND_IN.scope(npm, npm_install(&["ci"], options)));
    assert!(tokio::time::timeout(Duration::from_millis(100), &mut install).await.is_err());
    assert!(started.lock().unwrap().is_empty());
    drop(publish);
    assert!(install.await.ok);
    assert_eq!(*started.lock().unwrap(), [4242], "whoever installs can still end it");
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn node_load_failures_mark_only_this_projects_packages() {
    let dir = temp_project("unloadable");
    let other = temp_project("unloadable-other");
    install_packages(
      &dir,
      &["node_modules/inquirer", "node_modules/@azure/msal-node", "node_modules/a", "node_modules/a/node_modules/b"],
    );
    install_packages(&other, &["node_modules/inquirer"]);
    let node_modules = dir.join("node_modules");
    let list = node_modules.join("inquirer").join("lib").join("prompts").join("list.js");

    // A package Node names rather than a file in it is missing outright, a file
    // the project's own code asks for is that code's mistake, and another
    // folder's packages aren't this project's to repair.
    let untouched = format!(
      "Cannot find package 'rxjs' imported from {}\nCannot find module '{}' imported from {}\nCannot find module '{}' imported from {}",
      list.display(),
      node_modules.join("inquirer").join("missing.js").display(),
      dir.join("scripts").join("build.mjs").display(),
      other.join("node_modules").join("inquirer").join("index.js").display(),
      list.display(),
    );
    assert!(invalidate_unloadable_packages(&dir, &untouched).is_empty());
    assert!(other.join("node_modules").join("inquirer").join("package.json").is_file());
    assert!(incomplete_packages(&dir).is_empty());

    // An ES module reports the file's path, in whatever case it was typed.
    let esm = format!(
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '{}' imported from {}",
      node_modules.join("@azure").join("msal-node").join("dist").join("client.mjs").display().to_string().to_lowercase(),
      node_modules.join("@azure").join("msal-node").join("dist").join("index.mjs").display(),
    );
    assert_eq!(invalidate_unloadable_packages(&dir, &esm), ["node_modules/@azure/msal-node"]);
    // CommonJS reports a relative path and the module that required it.
    let cjs = format!(
      "Error: Cannot find module './prompts/list'\nRequire stack:\n- {}\n- {}",
      node_modules.join("inquirer").join("lib").join("inquirer.js").display(),
      node_modules.join("a").join("node_modules").join("b").join("index.js").display(),
    );
    assert_eq!(invalidate_unloadable_packages(&dir, &cjs), ["node_modules/inquirer"]);
    let nested = format!(
      "Cannot find package '{}' imported from {}",
      node_modules.join("a").join("node_modules").join("b").join("index.js").display(),
      node_modules.join("a").join("index.js").display(),
    );
    assert_eq!(invalidate_unloadable_packages(&dir, &nested), ["node_modules/a/node_modules/b"]);
    assert_eq!(
      incomplete_packages(&dir),
      ["node_modules/@azure/msal-node", "node_modules/a/node_modules/b", "node_modules/inquirer"]
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other);
  }

  /// Link `link` to the folder `target` the way npm links a workspace: a
  /// junction on Windows, a symlink elsewhere.
  fn link_folder(target: &Path, link: &Path) {
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
      .args(["/C", "mklink", "/J"])
      .arg(link)
      .arg(target)
      .output()
      .is_ok_and(|out| out.status.success());
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(target, link).is_ok();
    assert!(linked, "couldn't link {}", link.display());
  }

  #[test]
  fn node_load_failures_never_reach_through_a_linked_package() {
    // Behind a workspace's link in node_modules is the project's own source.
    let dir = temp_project("linked");
    install_packages(&dir, &["packages/shared"]);
    let link = dir.join("node_modules").join("@rayfin-app").join("shared");
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    link_folder(&dir.join("packages").join("shared"), &link);
    assert!(incomplete_packages(&dir).is_empty());

    let unbuilt = format!(
      "Cannot find module '{}' imported from {}",
      link.join("dist").join("index.js").display(),
      dir.join("node_modules").join("@microsoft").join("rayfin-cli").join("dist").join("index.js").display(),
    );
    assert!(invalidate_unloadable_packages(&dir, &unbuilt).is_empty());
    assert!(dir.join("packages").join("shared").join("package.json").is_file());

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[tokio::test]
  async fn a_cli_that_cannot_load_a_package_marks_it_for_reinstall() {
    if which::which("node").is_err() {
      return;
    }
    let dir = temp_project("cli-unloadable");
    let cli = local_rayfin_cli_dir(&dir);
    std::fs::create_dir_all(cli.join("scripts")).unwrap();
    std::fs::write(cli.join("package.json"), r#"{"name":"@microsoft/rayfin-cli","type":"module"}"#).unwrap();
    std::fs::write(cli.join("scripts").join("main.js"), "await import('commander')").unwrap();
    // commander looks installed, but lost a file its entry point imports.
    let commander = dir.join("node_modules").join("commander");
    std::fs::create_dir_all(&commander).unwrap();
    std::fs::write(commander.join("package.json"), r#"{"name":"commander","type":"module","main":"index.js"}"#).unwrap();
    std::fs::write(commander.join("index.js"), "import './lib/command.js'").unwrap();
    assert!(incomplete_packages(&dir).is_empty());

    let log = Arc::new(std::sync::Mutex::new(String::new()));
    let capture = log.clone();
    let on_data: OnData = Arc::new(move |_: Stream, chunk: &str| capture.lock().unwrap().push_str(chunk));
    let res = run_project_rayfin(
      &dir,
      &["up"],
      RunOptions { on_data: Some(on_data), timeout_ms: Some(30_000), ..Default::default() },
    )
    .await;
    assert!(!res.ok);
    assert!(res.stderr.contains("Cannot find module"), "{}", res.stderr);
    assert_eq!(incomplete_packages(&dir), ["node_modules/commander"]);
    assert!(log.lock().unwrap().contains("Fabricator reinstalls them"), "{}", log.lock().unwrap());

    // Marking it isn't mistaken for an install at work, so the retry the note
    // suggests repairs at once (and stops: this fixture has no package.json).
    log.lock().unwrap().clear();
    let capture = log.clone();
    let on_data: OnData = Arc::new(move |_: Stream, chunk: &str| capture.lock().unwrap().push_str(chunk));
    let error = ensure_project_dependencies(&dir, Some(on_data)).await.unwrap_err();
    assert!(error.contains("no package.json"), "{error}");
    assert!(!log.lock().unwrap().contains("Waiting"), "{}", log.lock().unwrap());

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn npm_ci_only_with_a_lockfile_and_no_node_modules() {
    // Committed lockfile + no node_modules (a fresh clone) → npm ci.
    assert!(use_npm_ci(true, false));
    // No lockfile → must resolve, so npm install.
    assert!(!use_npm_ci(false, false));
    // A partial/existing node_modules → npm install (ci would wipe it and is
    // strict about sync); let install reconcile instead.
    assert!(!use_npm_ci(true, true));
    assert!(!use_npm_ci(false, true));
  }

  #[test]
  fn npm_install_only_prefers_offline_for_a_locked_tree() {
    assert_eq!(
      npm_install_args("ci"),
      ["ci", "--prefer-offline", "--no-audit", "--no-fund"]
    );
    assert_eq!(
      npm_install_args("install"),
      ["install", "--prefer-offline=false", "--no-audit", "--no-fund"]
    );
  }

  fn npm_failed(stderr: &str) -> RunResult {
    RunResult { ok: false, exit_code: Some(1), stdout: String::new(), stderr: stderr.to_string(), not_found: false, stopped: false }
  }

  fn npm_ok() -> RunResult {
    RunResult { ok: true, exit_code: Some(0), stdout: "added 661 packages in 22s".into(), stderr: String::new(), not_found: false, stopped: false }
  }

  fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| arg.to_string()).collect()
  }

  /// What npm 10.9.7, the npm that comes with Node.js 22, prints when it
  /// installs a new Universal App (issue #66).
  const EDGES_OUT: &str = "npm error Cannot read properties of null (reading 'edgesOut')\n\
    npm error A complete log of this run can be found in: C:\\Users\\avery\\AppData\\Local\\npm-cache\\_logs\\2026-10-31T07_55_17_080Z-debug-0.log\n";

  /// Run `retry_with_legacy_peers` against canned npm results: what it returned,
  /// the arguments of each npm run, and what it said.
  async fn install_with(results: Vec<RunResult>, args: &[&str]) -> (RunResult, Vec<Vec<String>>, String) {
    let calls = std::sync::Mutex::new(Vec::new());
    let results = std::sync::Mutex::new(std::collections::VecDeque::from(results));
    let said = Arc::new(std::sync::Mutex::new(String::new()));
    let capture = said.clone();
    let on_data: OnData = Arc::new(move |_: Stream, chunk: &str| capture.lock().unwrap().push_str(chunk));
    let result = retry_with_legacy_peers(args, Some(&on_data), |args| {
      calls.lock().unwrap().push(args);
      let next = results.lock().unwrap().pop_front().expect("one npm run too many");
      async move { next }
    })
    .await;
    let said = said.lock().unwrap().clone();
    (result, calls.into_inner().unwrap(), said)
  }

  #[tokio::test]
  async fn npm_installs_retry_with_legacy_peers_when_npm_cannot_resolve_peers() {
    // npm 10's resolver crash, and a peer conflict npm reports, are tried once more
    // with --legacy-peer-deps, saying so.
    let conflict = "npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\n";
    for failure in [EDGES_OUT, conflict] {
      let (result, calls, said) = install_with(vec![npm_failed(failure), npm_ok()], &["install", "--no-audit"]).await;
      assert!(result.ok);
      assert_eq!(calls, [strings(&["install", "--no-audit"]), strings(&["install", "--no-audit", "--legacy-peer-deps"])]);
      assert!(said.contains("retrying with --legacy-peer-deps"), "{said}");
    }

    // A retry that fails too reports the retry's error.
    let (result, calls, _) = install_with(vec![npm_failed(EDGES_OUT), npm_failed(conflict)], &["install"]).await;
    assert_eq!((result.ok, calls.len()), (false, 2));
    assert!(result.stderr.contains("ERESOLVE"));

    // Anything else runs once: another failure, a success, no npm at all, an npm
    // that was stopped, and an install that already used the legacy resolver.
    let missing = "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope - Not found\n";
    let not_found = RunResult { not_found: true, ..npm_failed(EDGES_OUT) };
    let stopped = RunResult { stopped: true, ..npm_failed(EDGES_OUT) };
    let once: [(RunResult, &[&str]); 5] = [
      (npm_failed(missing), &["install"]),
      (npm_ok(), &["install"]),
      (not_found, &["install"]),
      (stopped, &["install"]),
      (npm_failed(EDGES_OUT), &["install", "--legacy-peer-deps"]),
    ];
    for (result, args) in once {
      let (_, calls, said) = install_with(vec![result], args).await;
      assert_eq!(calls.len(), 1, "{args:?}");
      assert!(said.is_empty(), "{said}");
    }
  }

  /// What npm 12.0.1 prints when it refuses every package of a registry that
  /// serves them from another host (issue #102).
  const REFUSED: &str = "npm error code EALLOWREMOTE\n\
    npm error Fetching packages of type \"remote\" have been disabled\n\
    npm error Refusing to fetch \"fs-constants@https://ms-feed-25.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry/fs-constants/-/fs-constants-1.0.0.tgz\"\n\
    npm error A complete log of this run can be found in: C:\\Users\\avery\\AppData\\Local\\npm-cache\\_logs\\2026-11-18T17_20_47_835Z-debug-0.log\n";

  /// Where that registry serves its packages from.
  const FEED: &str = "https://ms-feed-25.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry";

  /// npm refusing to download `spec` for coming from a web address.
  fn refusing(spec: &str) -> RunResult {
    npm_failed(&format!(
      "npm error code EALLOWREMOTE\nnpm error Fetching packages of type \"remote\" have been disabled\n\
       npm error Refusing to fetch \"{spec}\"\n"
    ))
  }

  #[test]
  fn npm_refusals_of_registry_downloads_say_where_the_registry_serves_them() {
    assert_eq!(refused_registry_download(&npm_failed(REFUSED)).as_deref(), Some(FEED));
    // A scoped package, and a registry at the root of its host.
    let scoped = format!("@microsoft/create-rayfin@{FEED}/@microsoft/create-rayfin/-/create-rayfin-2.0.0.tgz");
    assert_eq!(refused_registry_download(&refusing(&scoped)).as_deref(), Some(FEED));
    let npmjs = "is-number@https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz";
    assert_eq!(refused_registry_download(&refusing(npmjs)).as_deref(), Some("https://registry.npmjs.org"));
    // Not a registry's download of the package npm named: a package that is a web address, an
    // `npm:` alias, and a file that isn't a package. Nor npm refusing a git repository.
    for spec in [
      "foo@https://example.com/downloads/foo-1.0.0.tgz",
      "alias@https://example.com/@org/pkg/-/pkg-1.0.0.tgz",
      "foo@https://example.com/foo/-/foo-1.0.0.zip",
    ] {
      assert_eq!(refused_registry_download(&refusing(spec)), None, "{spec}");
    }
    let git = "npm error code EALLOWGIT\nnpm error Refusing to fetch \"x@git+https://github.com/x/x.git\"\n";
    assert_eq!(refused_registry_download(&npm_failed(git)), None);
    assert_eq!(refused_registry_download(&npm_failed(EDGES_OUT)), None);
  }

  /// Run `retry_through_the_registry` against canned npm results, starting
  /// from what the session `learned`: what it returned, where each npm run got
  /// the registry's packages through the registry from, what it said, and what
  /// the session learned.
  async fn npm_with(
    learned: Option<&str>,
    results: Vec<RunResult>,
  ) -> (RunResult, Vec<Option<String>>, String, Option<String>) {
    let learned = std::sync::Mutex::new(learned.map(String::from));
    let calls = std::sync::Mutex::new(Vec::new());
    let results = std::sync::Mutex::new(std::collections::VecDeque::from(results));
    let said = Arc::new(std::sync::Mutex::new(String::new()));
    let capture = said.clone();
    let on_data: OnData = Arc::new(move |_: Stream, chunk: &str| capture.lock().unwrap().push_str(chunk));
    let result = retry_through_the_registry(&learned, Some(&on_data), |downloads| {
      calls.lock().unwrap().push(downloads);
      let next = results.lock().unwrap().pop_front().expect("one npm run too many");
      async move { next }
    })
    .await;
    let said = said.lock().unwrap().clone();
    (result, calls.into_inner().unwrap(), said, learned.into_inner().unwrap())
  }

  #[tokio::test]
  async fn npm_runs_get_refused_registry_downloads_through_the_registry() {
    // A refused registry download runs once more through the registry, saying so and how to fix
    // npm itself, and later runs start that way.
    let (result, calls, said, learned) = npm_with(None, vec![npm_failed(REFUSED), npm_ok()]).await;
    assert!(result.ok);
    assert_eq!(calls, [None, Some(FEED.to_string())]);
    assert!(said.contains("from ms-feed-25.pkgs.visualstudio.com"), "{said}");
    assert!(said.contains(&format!("npm config set replace-registry-host {FEED}")), "{said}");
    assert_eq!(learned.as_deref(), Some(FEED));
    let (result, calls, said, _) = npm_with(Some(FEED), vec![npm_ok()]).await;
    assert!(result.ok && said.is_empty(), "{said}");
    assert_eq!(calls, [Some(FEED.to_string())]);

    // A retry npm refuses too reports that, and later runs don't start that way.
    let (result, calls, _, learned) = npm_with(None, vec![npm_failed(REFUSED), npm_failed(REFUSED)]).await;
    assert_eq!((result.ok, calls.len(), learned), (false, 2, None));
    assert!(result.stderr.contains("EALLOWREMOTE"));

    // Refused from somewhere else than where it started, such as a lockfile's addresses on
    // registry.npmjs.org, it tries that instead.
    let npmjs = refusing("is-number@https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz");
    let (result, calls, _, learned) = npm_with(Some(FEED), vec![npmjs, npm_ok()]).await;
    assert!(result.ok);
    assert_eq!(calls, [Some(FEED.to_string()), Some("https://registry.npmjs.org".to_string())]);
    assert_eq!(learned.as_deref(), Some("https://registry.npmjs.org"));

    // Anything else runs once: a success, another failure, a package that is a web address, and a
    // refusal of where it already got them through the registry from.
    let url = refusing("foo@https://example.com/downloads/foo-1.0.0.tgz");
    let once = [(None, npm_ok()), (None, npm_failed(EDGES_OUT)), (None, url), (Some(FEED), npm_failed(REFUSED))];
    for (learned, result) in once {
      let (_, calls, said, _) = npm_with(learned, vec![result]).await;
      assert_eq!(calls.len(), 1, "{learned:?}");
      assert!(said.is_empty(), "{said}");
    }
  }

  #[test]
  fn npm_install_failures_quote_npms_error_and_its_log() {
    assert_eq!(
      npm_install_failure(&npm_failed(EDGES_OUT), None),
      "npm install failed (exit code 1): Cannot read properties of null (reading 'edgesOut'). npm's full log: \
       C:\\Users\\avery\\AppData\\Local\\npm-cache\\_logs\\2026-10-31T07_55_17_080Z-debug-0.log"
    );
    // The line that says what went wrong, past npm's bookkeeping.
    let locked = "npm error code EPERM\nnpm error syscall rename\nnpm error path C:\\app\\node_modules\\.esbuild-x\n\
      npm error dest C:\\app\\node_modules\\esbuild\nnpm error errno -4048\n\
      npm error Error: EPERM: operation not permitted, rename 'a' -> 'b'\n";
    assert_eq!(
      npm_install_failure(&npm_failed(locked), Some("packages/api")),
      "npm install failed in packages/api (exit code 1): Error: EPERM: operation not permitted, rename 'a' -> 'b'."
    );
    // npm before 9 said `npm ERR!`.
    let old = "npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/nope - Not found\n";
    assert_eq!(
      npm_error_summary(&npm_failed(old)).as_deref(),
      Some("404 Not Found - GET https://registry.npmjs.org/nope - Not found")
    );
    // Without an npm error, its last line, or nothing.
    assert_eq!(npm_install_failure(&npm_failed("resolving\nkilled\n"), None), "npm install failed (exit code 1): killed.");
    assert_eq!(npm_install_failure(&npm_failed(""), None), "npm install failed (exit code 1).");
  }
}
