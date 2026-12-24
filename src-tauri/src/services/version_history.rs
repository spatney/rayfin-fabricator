//! Starting a version history for an app that git doesn't track yet, and saving
//! a version after each chat turn.
//!
//! Fabricator keeps every app's versions in git: History lists them, Restore
//! brings one back, each deploy records which one is live, and the check after
//! a chat turn compares the code with that live version to decide whether to
//! redeploy. A chat turn that changes a personal app also saves a version of it
//! ([`save_version`]), named after what the user asked ([`turn_message`]), so
//! History can go back turn by turn. Apps Fabricator creates get a repository
//! right away, but a folder opened from disk may have none, and then all of that
//! fails — the after-turn check with "fatal: not a git repository" after every
//! single turn.
//!
//! [`ensure_tracked`] gives such a folder a repository, carefully:
//!
//! * A folder inside another repository is left alone, so a monorepo never
//!   gets a second, nested one.
//! * Dependencies, build output, caches, local settings and secrets stay out
//!   even when the app's `.gitignore` misses them. They are listed in
//!   `.git/info/exclude`, which git honours like a `.gitignore` but keeps
//!   inside `.git`, so none of the app's own files change.
//! * Before anything is committed, the files git would add are inspected:
//!   nested repositories, Python environments (whatever their folder is
//!   called), very large files and an `.npmrc` holding a sign-in token are
//!   kept out too.
//! * What's left becomes the first version.

use std::io::Write;
use std::path::{Path, PathBuf};

use once_cell::sync::Lazy;

use super::exec::{RunOptions, RunResult};
use super::journal::{self, Area, Level};
use super::project_layout::ProjectLayout;
use super::{git, team};
use crate::types::{AppSnapshot, StudioProject};

/// Files larger than this stay out of the history (GitHub warns at 50 MB).
const LARGE_FILE_BYTES: u64 = 50 * 1024 * 1024;

/// The first version's message, as History shows it.
pub const FIRST_VERSION_MESSAGE: &str = "Start version history";

/// Never tracked, whatever the app's `.gitignore` says. Names that could also
/// be an ordinary source folder (`coverage`, `test-results`) only match at the
/// top of the app.
const DEFAULT_EXCLUDES: &str = "
# Added by Fabricator when it started this app's version history. These stay
# out of the history even when .gitignore doesn't list them.

# Dependencies and environments
node_modules/
bower_components/
jspm_packages/
.pnpm-store/
.yarn/cache/
.yarn/unplugged/
.venv/
__pycache__/
*.py[cod]

# Build output and caches
dist/
dist-ssr/
.vite/
.turbo/
.cache/
.parcel-cache/
.next/
/coverage/
*.tsbuildinfo
.pytest_cache/
.mypy_cache/
.ruff_cache/

# Test and browser-automation output
/test-results/
/playwright-report/
.playwright-cli/
.playwright-mcp/

# Logs, editors and the operating system
*.log
.idea/
.DS_Store
Thumbs.db
desktop.ini

# Local settings and secrets
.env
.env.*
!.env.example
!.env.sample
!.env.template
*.local
local.settings.json
*.pem
*.key
*.pfx
*.p12

# Rayfin's files for this computer
/rayfin/.deployments.json
/rayfin/.temp/
/rayfin/.*.tmp
rayfin.config.json
.rayfin/

# Fabricator's working files for this computer
.fabricator/
";

/// One start at a time, so two callers can't both create the repository.
static STARTING: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

/// Something the inspection kept out of the history, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptOut {
  /// Relative to the app's folder; a trailing `/` marks a folder.
  pub path: String,
  pub why: &'static str,
}

/// What starting a history did.
#[derive(Debug, Default)]
pub struct Started {
  /// Files in the first version.
  pub files: usize,
  /// What the inspection kept out, beyond the defaults.
  pub kept_out: Vec<KeptOut>,
  /// Why the first version couldn't be committed. The repository still exists,
  /// with everything staged, so Fabricator's next save can commit it.
  pub commit_error: Option<String>,
}

/// Whether git tracks `dir`: it, or a folder above it, holds a repository
/// (`.git` is a folder, or a file in worktrees and submodules).
pub fn is_tracked(dir: &Path) -> bool {
  dir.ancestors().any(|d| d.join(".git").exists())
}

/// Give `dir` a repository and a first version when git doesn't track it yet.
/// `Ok(None)` when it's tracked already. On `Err` the folder is left exactly as
/// it was.
pub async fn ensure_tracked(dir: &Path) -> Result<Option<Started>, String> {
  ensure_tracked_with(dir, LARGE_FILE_BYTES).await
}

async fn ensure_tracked_with(dir: &Path, large_file_bytes: u64) -> Result<Option<Started>, String> {
  if is_tracked(dir) {
    return Ok(None);
  }
  let _one_at_a_time = STARTING.lock().await;
  if is_tracked(dir) {
    return Ok(None);
  }
  if !dir.is_dir() {
    return Err(t!("services.versionHistory.folderMissing", path = dir.display()));
  }

  let init = run(dir, &["init", "--quiet"], 30_000).await;
  if !init.ok {
    return Err(failure(&init, |detail| t!("services.versionHistory.initFailed", detail = detail)));
  }
  match prepare_first_version(dir, large_file_bytes).await {
    Ok(started) => Ok(Some(started)),
    Err(error) => {
      undo_init(dir).await;
      Err(error)
    }
  }
}

/// Keep out what doesn't belong, then stage and commit the rest.
async fn prepare_first_version(dir: &Path, large_file_bytes: u64) -> Result<Started, String> {
  let exclude = exclude_file(dir).await;
  append(&exclude, DEFAULT_EXCLUDES)?;

  let listed = run(dir, &["ls-files", "--others", "--exclude-standard", "-z"], 120_000).await;
  if !listed.ok {
    return Err(failure(&listed, |detail| t!("services.versionHistory.listFailed", detail = detail)));
  }
  let candidates: Vec<&str> = listed.stdout.split('\0').filter(|p| !p.is_empty()).collect();
  let inspection = inspect(dir, &candidates, large_file_bytes);
  if !inspection.kept_out.is_empty() {
    let mut block = String::from("\n# Found in this folder when its history started.\n");
    for kept in &inspection.kept_out {
      block.push_str(&format!("# It {}.\n{}\n", kept.why, pattern_for(&kept.path)));
    }
    append(&exclude, &block)?;
  }

  let add = run(dir, &["add", "-A"], 300_000).await;
  if !add.ok {
    return Err(failure(&add, |detail| t!("services.versionHistory.addFilesFailed", detail = detail)));
  }
  ensure_identity(dir).await;
  let commit = run(dir, &["commit", "--quiet", "--allow-empty", "-m", FIRST_VERSION_MESSAGE], 120_000).await;
  // Only for the log and the activity journal, which stay English.
  let commit_error = (!commit.ok).then(|| {
    format!("Couldn't save the first version: {}", git_said(&commit).as_deref().unwrap_or("git gave no reason."))
  });
  if let Some(error) = &commit_error {
    log::warn!("{}: {error}", dir.display());
  }
  Ok(Started { files: inspection.files, kept_out: inspection.kept_out, commit_error })
}

/// Remove the repository [`ensure_tracked`] just created, so a failed start
/// leaves the folder as it was. A repository with commits isn't ours to delete.
async fn undo_init(dir: &Path) {
  if run(dir, &["rev-parse", "--verify", "--quiet", "HEAD"], 30_000).await.ok {
    return;
  }
  if let Err(error) = std::fs::remove_dir_all(dir.join(".git")) {
    log::warn!("Couldn't remove the unfinished repository in {}: {error}", dir.display());
  }
}

struct Inspection {
  files: usize,
  kept_out: Vec<KeptOut>,
}

/// Decide what else stays out, from the paths `git ls-files --others` lists
/// (relative and `/`-separated; a trailing `/` is a nested repository).
fn inspect(dir: &Path, candidates: &[&str], large_file_bytes: u64) -> Inspection {
  let mut kept_out: Vec<KeptOut> = Vec::new();
  for path in candidates {
    if path.ends_with('/') {
      kept_out.push(KeptOut { path: path.to_string(), why: "has its own git repository" });
    } else if let Some(env) = path.strip_suffix("pyvenv.cfg").filter(|p| p.ends_with('/')) {
      kept_out.push(KeptOut { path: env.to_string(), why: "is a Python environment" });
    }
  }
  let folders: Vec<String> = kept_out.iter().map(|k| k.path.clone()).collect();

  let mut files = 0;
  for path in candidates.iter().filter(|p| !p.ends_with('/')) {
    if folders.iter().any(|folder| path.starts_with(folder.as_str())) {
      continue;
    }
    let full = dir.join(path);
    let size = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
    if size > large_file_bytes {
      kept_out.push(KeptOut { path: path.to_string(), why: "is larger than 50 MB" });
    } else if file_name(path) == ".npmrc" && holds_registry_token(&full) {
      kept_out.push(KeptOut { path: path.to_string(), why: "holds a registry sign-in token" });
    } else {
      files += 1;
    }
  }
  Inspection { files, kept_out }
}

fn file_name(path: &str) -> &str {
  path.rsplit('/').next().unwrap_or(path)
}

/// Whether an `.npmrc` holds a literal registry credential. A reference to an
/// environment variable (`${NPM_TOKEN}`) is safe to keep, and usual to commit.
pub(crate) fn holds_registry_token(path: &Path) -> bool {
  let Ok(text) = std::fs::read_to_string(path) else {
    return false;
  };
  text.lines().map(str::trim).filter(|line| !line.starts_with('#') && !line.starts_with(';')).any(|line| {
    let Some((key, value)) = line.split_once('=') else {
      return false;
    };
    let key = key.trim().to_ascii_lowercase();
    let value = value.trim();
    let secret_key = ["_authtoken", "_auth", "_password"].iter().any(|k| key.ends_with(k));
    secret_key && !value.is_empty() && !value.starts_with("${")
  })
}

/// An exclude pattern that matches `path` and nothing else, from the top of the
/// app. Wildcards are escaped, as are trailing spaces (which git would drop).
fn pattern_for(path: &str) -> String {
  let mut out = String::with_capacity(path.len() + 2);
  out.push('/');
  for ch in path.chars() {
    if matches!(ch, '\\' | '*' | '?' | '[' | ']' | '!' | '#') {
      out.push('\\');
    }
    out.push(ch);
  }
  let kept = out.trim_end_matches(' ').len();
  let spaces = out.len() - kept;
  out.truncate(kept);
  out.push_str(&"\\ ".repeat(spaces));
  out
}

/// Where this repository keeps its private exclude list.
async fn exclude_file(dir: &Path) -> PathBuf {
  let res = run(dir, &["rev-parse", "--git-path", "info/exclude"], 30_000).await;
  let rel = res.stdout.trim();
  if res.ok && !rel.is_empty() {
    dir.join(rel)
  } else {
    dir.join(".git").join("info").join("exclude")
  }
}

fn append(file: &Path, text: &str) -> Result<(), String> {
  let write = || -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
      std::fs::create_dir_all(parent)?;
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file)?;
    f.write_all(text.as_bytes())
  };
  write().map_err(|e| t!("services.versionHistory.writeFailed", path = file.display(), error = e))
}

/// Commits need a name and email; use Fabricator's when git has none.
pub(crate) async fn ensure_identity(dir: &Path) {
  for (key, fallback) in [("user.email", "fabricator@rayfin.local"), ("user.name", "Fabricator")] {
    let current = run(dir, &["config", key], 15_000).await;
    if current.stdout.trim().is_empty() {
      let _ = run(dir, &["config", key, fallback], 15_000).await;
    }
  }
}

async fn run(dir: &Path, args: &[&str], timeout_ms: u64) -> RunResult {
  git::run(args, RunOptions { cwd: Some(dir.to_path_buf()), timeout_ms: Some(timeout_ms), ..Default::default() }).await
}

/// What git said about a failed run, clipped; `None` when it said nothing.
pub(crate) fn git_said(res: &RunResult) -> Option<String> {
  if res.stopped {
    return Some(t!("services.exec.tookTooLong"));
  }
  [res.stderr.trim(), res.stdout.trim()].into_iter().find(|s| !s.is_empty()).map(|detail| detail.chars().take(400).collect())
}

/// The error for a failed run: `what` with what git said.
fn failure(res: &RunResult, what: impl FnOnce(&str) -> String) -> String {
  what(&git_said(res).unwrap_or_else(|| t!("services.versionHistory.gitNoReason")))
}

/// [`ensure_tracked`] for a registered app. Team apps always live in their
/// workspace's repository and are left alone. A history that starts is noted
/// in the activity journal, so Help can explain the new `.git` folder.
pub async fn ensure_project_tracked(project: &StudioProject) -> Result<(), String> {
  if team::is_team_project(project) {
    return Ok(());
  }
  match ensure_tracked(Path::new(&project.path)).await {
    Ok(None) => Ok(()),
    Ok(Some(started)) => {
      journal::entry(Level::Info, Area::Git, "git.history-started", &started_message(&started))
        .detail(started.commit_error.clone())
        .project(Some(project.id.clone()))
        .write();
      Ok(())
    }
    Err(error) => {
      journal::entry(Level::Warn, Area::Git, "git.history-failed", &format!("Couldn't start this app's version history. {error}"))
        .project(Some(project.id.clone()))
        .write();
      Err(error)
    }
  }
}

fn started_message(started: &Started) -> String {
  let mut message = format!(
    "Started a version history for this app with git, so History, Restore and publishing after each chat turn work. \
     The first version has {} {}.",
    started.files,
    if started.files == 1 { "file" } else { "files" }
  );
  if !started.kept_out.is_empty() {
    let list: Vec<String> = started.kept_out.iter().map(|k| format!("{} ({})", k.path, k.why)).collect();
    message.push_str(&format!(" Kept out: {}.", list.join(", ")));
  }
  if started.commit_error.is_some() {
    message.push_str(" The first version couldn't be saved yet; it's saved the next time you publish or commit.");
  }
  message
}

/* ------------------------- a version per chat turn ------------------------- */

/// A saved version never takes the local backend's state (the app's local
/// database, its signing keys and the local values of its secrets), or the data
/// files Fabricator loads into the app's supporting lakehouses, even when
/// nothing ignores them.
pub(crate) const NEVER_SAVED: [&str; 2] = [":(glob,exclude)**/.rayfin-local/**", ":(glob,exclude)supporting-items/*.Lakehouse/data/**"];

/// The longest message a turn's version gets: a commit subject's usual limit.
const SUBJECT_CHARS: usize = 72;

/// Words a period ends without ending the sentence.
const ABBREVIATIONS: &[&str] = &["e.g", "i.e", "eg", "ie", "etc", "vs", "incl", "approx", "mr", "mrs", "ms", "dr", "st"];

/// Where the first sentence of `text` ends: after its `?` or `!`, before its `.`.
fn first_sentence(text: &str) -> &str {
  let chars: Vec<(usize, char)> = text.char_indices().collect();
  for (i, &(at, c)) in chars.iter().enumerate() {
    if !matches!(c, '.' | '?' | '!') || !chars.get(i + 1).is_some_and(|&(_, next)| next.is_whitespace()) {
      continue;
    }
    let word = text[..at].rsplit(char::is_whitespace).next().unwrap_or("");
    let abbreviation = c == '.'
      && (text[..at].ends_with('.') || word.chars().count() <= 1 || ABBREVIATIONS.contains(&word.to_lowercase().as_str()));
    if !abbreviation {
      return if c == '.' { &text[..at] } else { &text[..at + c.len_utf8()] };
    }
  }
  text
}

/// The message of the version a chat turn saves: the first sentence of what
/// the user asked (`request`), in the repository's commit style: sentence case,
/// no closing period, at most [`SUBJECT_CHARS`] characters. `fallback` when the
/// request has no words, such as Design changes sent without a note.
pub fn turn_message(request: &str, fallback: &str) -> String {
  let line = request.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
  let line = line.trim_start_matches(|c: char| matches!(c, '#' | '-' | '*' | '>') || c.is_whitespace());
  let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
  let mut subject = first_sentence(&line).trim_end().to_string();
  if subject.ends_with('.') && !subject.ends_with("..") {
    subject.pop();
  }
  if subject.chars().count() > SUBJECT_CHARS {
    let clipped: String = subject.chars().take(SUBJECT_CHARS - 1).collect();
    let cut = match clipped.rfind(' ') {
      Some(space) if space >= SUBJECT_CHARS / 2 => &clipped[..space],
      _ => clipped.as_str(),
    };
    subject = format!("{}…", cut.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ':' | '-')));
  }
  let mut chars = subject.chars();
  match chars.next() {
    None => fallback.to_string(),
    Some(first) => first.to_uppercase().chain(chars).collect(),
  }
}

/// Save the app in `dir` as a new version with `message`: every change in its
/// folder that git doesn't ignore, committed by the user's git identity
/// (Fabricator's when git has none). Changes elsewhere in a repository the app
/// shares stay as they are. `Ok(None)` when nothing changed. What's staged stays
/// as it was then, and when it can't be saved (a commit hook refuses it, say).
pub async fn save_version(dir: &Path, message: &str) -> Result<Option<String>, String> {
  let status = run(dir, &["status", "--porcelain", "--untracked-files=all", "--", ".", NEVER_SAVED[0], NEVER_SAVED[1]], 30_000).await;
  if !status.ok {
    return Err(failure(&status, |detail| t!("services.versionHistory.readChangesFailed", detail = detail)));
  }
  if status.stdout.trim().is_empty() {
    return Ok(None);
  }
  let (index, staged) = copy_index(dir).await;
  let committed = commit_changes(dir, message).await;
  if committed != Ok(true) {
    if let Err(error) = put_index_back(&index, &staged) {
      log::warn!("couldn't put back what was staged in {}: {error}", dir.display());
    }
  }
  Ok(if committed? { commit_at(dir, "HEAD").await } else { None })
}

/// Commit every change [`save_version`] saves. False when there was none after all.
async fn commit_changes(dir: &Path, message: &str) -> Result<bool, String> {
  let add = run(dir, &["add", "-A", "--", ".", NEVER_SAVED[0], NEVER_SAVED[1]], 300_000).await;
  if !add.ok {
    return Err(failure(&add, |detail| t!("services.versionHistory.addChangesFailed", detail = detail)));
  }
  ensure_identity(dir).await;
  let commit = commit(dir, message).await;
  if !commit.ok {
    let said = format!("{}\n{}", commit.stdout, commit.stderr).to_lowercase();
    if said.contains("nothing to commit") || said.contains("no changes added") {
      return Ok(false);
    }
    return Err(failure(&commit, |detail| t!("services.versionHistory.saveFailed", detail = detail)));
  }
  Ok(true)
}

/// Commit the app's changes git knows of, with time for the user's commit hooks.
pub(crate) async fn commit(dir: &Path, message: &str) -> RunResult {
  commit_within(dir, message, 120_000).await
}

async fn commit_within(dir: &Path, message: &str, timeout_ms: u64) -> RunResult {
  let commit = run(dir, &["commit", "--quiet", "-m", message, "--", ".", NEVER_SAVED[0], NEVER_SAVED[1]], timeout_ms).await;
  if commit.stopped {
    // Git holds the index's lock while hooks run, and didn't get to let go of it.
    let _ = std::fs::remove_file(index_of(dir).await.with_extension("lock"));
  }
  commit
}

/// The commit `rev` names, if it names one.
async fn commit_at(dir: &Path, rev: &str) -> Option<String> {
  if rev.starts_with('-') {
    return None;
  }
  let commit = run(dir, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")], 30_000).await;
  commit.ok.then(|| commit.stdout.trim().to_string()).filter(|sha| !sha.is_empty())
}

/// Whether a merge is waiting to be finished in the repository `dir` is in.
pub(crate) async fn merging(dir: impl AsRef<Path>) -> bool {
  run(dir.as_ref(), &["rev-parse", "-q", "--verify", "MERGE_HEAD"], 30_000).await.ok
}

/// A temporary git index, removed with what git leaves beside it.
struct TempIndex(PathBuf);

impl Drop for TempIndex {
  fn drop(&mut self) {
    let _ = std::fs::remove_file(&self.0);
    let _ = std::fs::remove_file(self.0.with_extension("index.lock"));
  }
}

/// Where the index of the repository `dir` is in is.
async fn index_of(dir: &Path) -> PathBuf {
  dir.join(run(dir, &["rev-parse", "--git-path", "index"], 30_000).await.stdout.trim())
}

/// The index of the repository `dir` is in, and a copy of it.
async fn copy_index(dir: &Path) -> (PathBuf, TempIndex) {
  let copy = TempIndex(std::env::temp_dir().join(format!("fabricator-{}.index", uuid::Uuid::new_v4())));
  let index = index_of(dir).await;
  let _ = std::fs::copy(&index, &copy.0);
  (index, copy)
}

/// Make `copy` the index again, the way git writes it: as its lock file first.
fn put_index_back(index: &Path, copy: &TempIndex) -> std::io::Result<()> {
  let lock = index.with_extension("lock");
  let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&lock)?;
  let written = std::fs::File::open(&copy.0).and_then(|mut copy| std::io::copy(&mut copy, &mut file));
  drop(file);
  let put = written.and_then(|_| std::fs::rename(&lock, index));
  if put.is_err() {
    let _ = std::fs::remove_file(&lock);
  }
  put
}

/// The tree of the files that commit `rev` has.
async fn tree_at(dir: &Path, rev: &str) -> Option<String> {
  let tree = run(dir, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{tree}}")], 30_000).await;
  tree.ok.then(|| tree.stdout.trim().to_string()).filter(|sha| !sha.is_empty())
}

/// The version the app in `dir` is at, and the tree of its files as they are
/// now, with the changes [`save_version`] would save. What's staged stays as it is.
async fn files_now(dir: &Path) -> Result<(String, String), String> {
  let read_failed = |res: &RunResult| failure(res, |detail| t!("services.versionHistory.readChangesFailed", detail = detail));
  let (Some(version), Some(saved)) = (commit_at(dir, "HEAD").await, tree_at(dir, "HEAD").await) else {
    return Err(t!("services.versionHistory.gitNoReason"));
  };
  let status = run(dir, &["status", "--porcelain", "--untracked-files=all", "--", ".", NEVER_SAVED[0], NEVER_SAVED[1]], 30_000).await;
  if !status.ok {
    return Err(read_failed(&status));
  }
  if status.stdout.trim().is_empty() {
    return Ok((version, saved));
  }

  // The real index keeps git from reading files it knows didn't change.
  let (_, index) = copy_index(dir).await;
  let in_index = |args: Vec<String>| {
    let env = vec![("GIT_INDEX_FILE".to_string(), index.0.to_string_lossy().into_owned())];
    let opts = RunOptions { cwd: Some(dir.to_path_buf()), env, timeout_ms: Some(300_000), ..Default::default() };
    async move { git::run(&args.iter().map(String::as_str).collect::<Vec<_>>(), opts).await }
  };
  let args = |args: &[&str]| args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
  let start = in_index(args(&["read-tree", "--reset", "HEAD"])).await;
  if !start.ok {
    return Err(read_failed(&start));
  }
  let add = in_index(args(&["add", "-A", "--", ".", NEVER_SAVED[0], NEVER_SAVED[1]])).await;
  if !add.ok {
    return Err(failure(&add, |detail| t!("services.versionHistory.addChangesFailed", detail = detail)));
  }
  let tree = in_index(args(&["write-tree"])).await;
  if !tree.ok {
    return Err(read_failed(&tree));
  }
  Ok((version, tree.stdout.trim().to_string()))
}

/// The app in `dir` as it is now. Nothing is saved: with changes that aren't,
/// its files are a commit named `message` that's on no branch.
pub async fn snapshot(dir: &Path, message: &str) -> Result<AppSnapshot, String> {
  let (version, tree) = files_now(dir).await?;
  if tree_at(dir, &version).await.as_ref() == Some(&tree) {
    return Ok(AppSnapshot { files: version.clone(), version });
  }
  ensure_identity(dir).await;
  let commit = run(dir, &["commit-tree", &tree, "-p", &version, "-m", message], 30_000).await;
  if !commit.ok {
    return Err(failure(&commit, |detail| t!("services.versionHistory.saveFailed", detail = detail)));
  }
  Ok(AppSnapshot { version, files: commit.stdout.trim().to_string() })
}

/// Save what a chat turn changed as a version named `message`, after what wasn't
/// saved when it started (`start`), which becomes a version of its own. Also says
/// whether the turn's changes could be told from the rest (see [`keep_snapshot`]).
/// When there's nothing to save, or it can't be saved, the history stays as it was.
pub async fn save_turn(dir: &Path, start: &AppSnapshot, message: &str) -> Result<(Option<String>, bool), String> {
  let apart = keep_snapshot(dir, start).await;
  let saved = save_version(dir, message).await;
  if apart && !matches!(saved, Ok(Some(_))) {
    if let (Some(version), Some(kept)) = (commit_at(dir, &start.version).await, commit_at(dir, &start.files).await) {
      // Only when that's still the latest version.
      run(dir, &["update-ref", "HEAD", &version, &kept], 30_000).await;
    }
  }
  saved.map(|commit| (commit, apart))
}

/// Before a chat turn's changes are saved: what wasn't saved when it started
/// (`start`) becomes a version of its own. False when the app isn't at the
/// version the turn started from any more, because something else used git
/// meanwhile, such as Copilot to commit, reset or switch branches. The branch is
/// then left alone, and what the turn changed can't be told from the rest.
async fn keep_snapshot(dir: &Path, start: &AppSnapshot) -> bool {
  let version = commit_at(dir, "HEAD").await;
  if version.is_none() || version != commit_at(dir, &start.version).await {
    return false;
  }
  if let Some(files) = commit_at(dir, &start.files).await.filter(|files| Some(files) != version.as_ref()) {
    if commit_at(dir, &format!("{files}^")).await == version {
      let kept = run(dir, &["reset", "--soft", &files], 30_000).await;
      if !kept.ok {
        log::warn!("couldn't keep {files} in {}: {}", dir.display(), kept.stderr.trim());
      }
    }
  }
  true
}

/// Names the commit with an app's files as a chat turn that didn't finish left
/// them. It's on no branch, so a commit with this name is never a version.
const UNFINISHED_TURN: &str = "After a chat turn that didn't finish";

/// After a chat turn that was stopped or failed: the commit with the app's files
/// as it left them, which stay unsaved. `None` when it changed nothing, or when
/// what it changed can't be told from the rest (see [`keep_snapshot`]).
pub async fn unfinished_turn(dir: &Path, start: &AppSnapshot) -> Option<String> {
  let end = match snapshot(dir, UNFINISHED_TURN).await {
    Ok(end) => end,
    Err(error) => {
      log::warn!("couldn't tell how a chat turn left {}: {error}", dir.display());
      return None;
    }
  };
  let changed = tree_at(dir, &end.files).await != tree_at(dir, &start.files).await;
  (end.version == start.version && changed).then_some(end.files)
}

/// How an app stands against a chat turn.
#[derive(Debug, PartialEq)]
pub enum SinceTurn {
  /// It changed since, or git was used in it.
  Changed,
  /// It's as the turn left it, in the version it's at.
  Saved,
  /// It's as the turn left it, with changes that aren't saved: the turn didn't finish.
  Unsaved,
}

/// Whether the app in `dir` has the same files in `one` commit and the `other`
/// tree, but for the types its local backend generates from the functions a moment
/// after they change, which can be after the turn that changed them.
async fn same_app(dir: &Path, one: &str, other: &str) -> bool {
  let functions = ProjectLayout::read(dir).functions_src();
  let types = format!(":(exclude,literal){functions}/types.ts");
  let secrets = format!(":(exclude,literal){functions}/secrets.generated.ts");
  run(dir, &["diff", "--quiet", "--no-ext-diff", one, other, "--", ".", &types, &secrets], 30_000).await.ok
}

/// How the app in `dir` stands against the turn that left its files as commit
/// `after` has them.
pub async fn since_turn(dir: &Path, after: &str) -> Result<SinceTurn, String> {
  let (version, tree) = files_now(dir).await?;
  let Some(after) = commit_at(dir, after).await else {
    return Ok(SinceTurn::Changed);
  };
  if !same_app(dir, &after, &tree).await {
    return Ok(SinceTurn::Changed);
  }
  if after == version {
    return Ok(SinceTurn::Saved);
  }
  let name = run(dir, &["log", "-1", "--pretty=%s", &after], 30_000).await;
  let unfinished = name.stdout.trim() == UNFINISHED_TURN && commit_at(dir, &format!("{after}^")).await == Some(version);
  Ok(if unfinished { SinceTurn::Unsaved } else { SinceTurn::Changed })
}

#[cfg(test)]
mod tests {
  use super::*;

  struct TempDir(PathBuf);

  impl TempDir {
    fn new() -> Self {
      let dir = std::env::temp_dir().join(format!("fabricator-history-{}", uuid::Uuid::new_v4()));
      std::fs::create_dir_all(&dir).unwrap();
      Self(dir)
    }

    fn write(&self, rel: &str, content: &str) {
      let path = self.0.join(rel);
      std::fs::create_dir_all(path.parent().unwrap()).unwrap();
      std::fs::write(path, content).unwrap();
    }

    fn git(&self, dir: &Path, args: &[&str]) -> String {
      let out = std::process::Command::new("git").args(args).current_dir(dir).output().expect("git runs");
      assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
      String::from_utf8_lossy(&out.stdout).to_string()
    }
  }

  impl Drop for TempDir {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  /// Git is installed, and the temp folder isn't inside a repository (where
  /// every folder counts as tracked).
  fn can_test() -> bool {
    which::which("git").is_ok() && !is_tracked(&std::env::temp_dir())
  }

  #[tokio::test]
  async fn an_untracked_app_gets_a_history_without_what_doesnt_belong_in_it() {
    if !can_test() {
      return;
    }
    let app = TempDir::new();
    app.write("rayfin/rayfin.yml", "id: app\n");
    app.write("src/App.tsx", "export default 1\n");
    app.write(".env.example", "API_URL=\n");
    app.write(".env", "SECRET=1\n");
    app.write("rayfin/.env", "RAYFIN_PUBLIC_KEY=1\n");
    app.write("rayfin/.deployments.json", "{}\n");
    app.write("node_modules/react/index.js", "x\n");
    app.write(".venv/pyvenv.cfg", "home = x\n");
    app.write(".venv/lib/site.py", "x\n");
    app.write("agent/env/pyvenv.cfg", "home = x\n");
    app.write("agent/env/lib/site.py", "x\n");
    app.write("agent/main.py", "print(1)\n");
    app.write("tsconfig.tsbuildinfo", "{}\n");
    app.write(".npmrc", "//registry.npmjs.org/:_authToken=npm_secret\n");
    app.write("public/video [1].mp4", &"v".repeat(256));
    app.write("vendor-lib/lib.js", "x\n");
    app.git(&app.0.join("vendor-lib"), &["init", "--quiet"]);

    let started = ensure_tracked_with(&app.0, 128).await.unwrap().expect("a history starts");
    assert_eq!(started.commit_error, None);

    let tracked = app.git(&app.0, &["ls-files"]);
    let tracked: Vec<&str> = tracked.lines().collect();
    assert_eq!(tracked, vec![".env.example", "agent/main.py", "rayfin/rayfin.yml", "src/App.tsx"]);
    assert_eq!(started.files, 4);
    assert_eq!(
      started.kept_out,
      vec![
        KeptOut { path: "agent/env/".into(), why: "is a Python environment" },
        KeptOut { path: "vendor-lib/".into(), why: "has its own git repository" },
        KeptOut { path: ".npmrc".into(), why: "holds a registry sign-in token" },
        KeptOut { path: "public/video [1].mp4".into(), why: "is larger than 50 MB" },
      ]
    );

    let log = app.git(&app.0, &["log", "--format=%s"]);
    assert_eq!(log.trim(), FIRST_VERSION_MESSAGE);
    assert!(app.git(&app.0, &["status", "--porcelain"]).trim().is_empty(), "everything else stays ignored");
    let gitignore_untouched = !app.0.join(".gitignore").exists();
    assert!(gitignore_untouched, "the app's own files don't change");

    assert!(ensure_tracked_with(&app.0, 128).await.unwrap().is_none(), "a tracked app is left alone");
  }

  #[tokio::test]
  async fn a_folder_inside_a_repository_is_left_alone() {
    if !can_test() {
      return;
    }
    let repo = TempDir::new();
    repo.git(&repo.0, &["init", "--quiet"]);
    repo.write("apps/one/rayfin/rayfin.yml", "id: one\n");
    let app = repo.0.join("apps").join("one");
    assert!(is_tracked(&app));
    assert!(ensure_tracked(&app).await.unwrap().is_none());
    assert!(!app.join(".git").exists(), "no nested repository");
  }

  #[tokio::test]
  async fn a_missing_folder_is_an_error_and_creates_nothing() {
    if !can_test() {
      return;
    }
    let dir = std::env::temp_dir().join(format!("fabricator-history-missing-{}", uuid::Uuid::new_v4()));
    assert!(ensure_tracked(&dir).await.is_err());
    assert!(!dir.exists());
  }

  #[test]
  fn npmrc_credentials_are_spotted_but_variable_references_are_not() {
    let dir = TempDir::new();
    let check = |text: &str| {
      dir.write(".npmrc", text);
      holds_registry_token(&dir.0.join(".npmrc"))
    };
    assert!(check("//registry.npmjs.org/:_authToken=npm_abc\n"));
    assert!(check("registry=https://x\n//x/:_password = c2VjcmV0\n"));
    assert!(check("_auth=dXNlcjpwYXNz\n"));
    assert!(!check("//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n"));
    assert!(!check("# //registry.npmjs.org/:_authToken=npm_abc\nregistry=https://x\n"));
    assert!(!check("save-exact=true\n"));
  }

  #[test]
  fn exclude_patterns_match_only_their_own_path() {
    assert_eq!(pattern_for("agent/env/"), "/agent/env/");
    assert_eq!(pattern_for("public/video [1].mp4"), "/public/video \\[1\\].mp4");
    assert_eq!(pattern_for("a*b?/#c!"), "/a\\*b\\?/\\#c\\!");
    assert_eq!(pattern_for("notes  "), "/notes\\ \\ ");
  }

  #[test]
  fn a_turns_version_is_named_after_what_the_user_asked() {
    let message = |request: &str| turn_message(request, "Update Team Tasks");
    assert_eq!(message("add a kanban board"), "Add a kanban board");
    assert_eq!(message("  \n- make the header blue.\nAnd the footer too."), "Make the header blue");
    assert_eq!(
      message("Build a task tracker for my team. Each task has a title and an assignee."),
      "Build a task tracker for my team"
    );
    assert_eq!(message("Why is the list empty? It worked yesterday."), "Why is the list empty?");
    assert_eq!(message("Add a status field, e.g. open or done"), "Add a status field, e.g. open or done");
    assert_eq!(message("Update Rayfin to 1.36.3"), "Update Rayfin to 1.36.3");
    assert_eq!(message("Fix: Unbounded text column"), "Fix: Unbounded text column");
    assert_eq!(message("## Hmm... the chart is blank"), "Hmm... the chart is blank");
    assert_eq!(message(""), "Update Team Tasks");
    assert_eq!(message(" \n  \n"), "Update Team Tasks");

    let long = message(
      "please add a dashboard page that shows this month's expenses by category, with a bar chart and a table under it",
    );
    assert!(long.chars().count() <= SUBJECT_CHARS, "{long}");
    assert_eq!(long, "Please add a dashboard page that shows this month's expenses by…");
  }

  #[tokio::test]
  async fn a_turns_version_saves_the_apps_changes_but_never_its_local_state() {
    if !can_test() {
      return;
    }
    let app = TempDir::new();
    app.git(&app.0, &["init", "--quiet"]);
    app.git(&app.0, &["config", "user.name", "Ana"]);
    app.git(&app.0, &["config", "user.email", "ana@example.com"]);
    app.git(&app.0, &["config", "core.autocrlf", "false"]);
    app.write("src/App.tsx", "export default 1\n");
    app.write(".rayfin-local/db.sqlite", "rows");

    // A first version, in a repository without one.
    let first = save_version(&app.0, "Start the app").await.unwrap().expect("a version");
    assert_eq!(app.git(&app.0, &["ls-files"]).trim(), "src/App.tsx");

    app.write("src/App.tsx", "export default 2\n");
    app.write("src/Task.ts", "export class Task {}\n");
    app.write(".rayfin-local/secrets.json", "{\"API_KEY\":\"secret\"}");
    let saved = save_version(&app.0, "Add a task list").await.unwrap().expect("a version");
    assert_ne!(saved, first);
    assert_eq!(app.git(&app.0, &["log", "-1", "--format=%s|%an"]).trim(), "Add a task list|Ana");
    let changed = app.git(&app.0, &["show", "--name-only", "--pretty=format:", "HEAD"]);
    assert_eq!(changed.trim().lines().collect::<Vec<_>>(), vec!["src/App.tsx", "src/Task.ts"]);
    assert!(
      app.git(&app.0, &["status", "--porcelain", "--untracked-files=all"]).lines().all(|l| l.contains(".rayfin-local/")),
      "only the local state is left out"
    );

    // Nothing else changed: no empty version.
    assert_eq!(save_version(&app.0, "Explain the app").await.unwrap(), None);
    assert_eq!(app.git(&app.0, &["rev-parse", "HEAD"]).trim(), saved);
  }

  #[tokio::test]
  async fn a_snapshot_has_your_changes_without_saving_them_until_its_kept() {
    if !can_test() {
      return;
    }
    let repo = TempDir::new();
    repo.git(&repo.0, &["init", "--quiet"]);
    repo.git(&repo.0, &["config", "core.autocrlf", "false"]);
    repo.write("apps/notes/src/App.tsx", "v1\n");
    repo.write("other/README.md", "v1\n");
    repo.git(&repo.0, &["add", "-A"]);
    repo.git(&repo.0, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "First"]);
    let first = repo.git(&repo.0, &["rev-parse", "HEAD"]).trim().to_string();
    let app = repo.0.join("apps").join("notes");
    let clean = snapshot(&app, "Before").await.unwrap();
    assert_eq!((clean.version, clean.files), (first.clone(), first.clone()), "nothing changed: it's the current version");

    // Someone's work: an edit, a staged file, a new one, and the local database.
    repo.write("apps/notes/src/App.tsx", "mine\n");
    repo.write("apps/notes/src/Staged.ts", "staged\n");
    repo.write("apps/notes/src/New.ts", "new\n");
    repo.write("apps/notes/.rayfin-local/db.sqlite", "rows");
    repo.write("other/README.md", "v2\n");
    repo.git(&repo.0, &["add", "apps/notes/src/Staged.ts", "other/README.md"]);
    let status = || repo.git(&repo.0, &["status", "--porcelain", "--untracked-files=all"]);
    let before = status();
    let taken = snapshot(&app, "Before").await.unwrap();
    assert_eq!(taken.version, first);
    assert_eq!(repo.git(&repo.0, &["rev-parse", "HEAD"]).trim(), first, "asking a question saves nothing");
    assert_eq!(status(), before, "what's staged stays staged");
    assert_eq!(unfinished_turn(&app, &taken).await, None, "a stopped turn that changed nothing has nothing to undo");
    let has = repo.git(&repo.0, &["show", "--name-only", "--pretty=format:%s", &taken.files]);
    assert_eq!(
      has.trim().lines().filter(|l| !l.is_empty()).collect::<Vec<_>>(),
      vec!["Before", "apps/notes/src/App.tsx", "apps/notes/src/New.ts", "apps/notes/src/Staged.ts"],
      "the app's changes, and no local data or other apps'"
    );

    // A turn that changed nothing in the end doesn't save your work either.
    assert_eq!(save_turn(&app, &taken, "Rename the notes").await.unwrap(), (None, true));
    assert_eq!((repo.git(&repo.0, &["rev-parse", "HEAD"]).trim(), status()), (first.as_str(), before));

    // The turn changes the app: your work goes in the history first, apart from it.
    repo.write("apps/notes/src/App.tsx", "copilot\n");
    let (saved, apart) = save_turn(&app, &taken, "Rename the notes").await.unwrap();
    assert!(saved.is_some() && apart);
    assert_eq!(repo.git(&repo.0, &["log", "--format=%s"]).trim(), "Rename the notes\nBefore\nFirst");
    assert_eq!(repo.git(&repo.0, &["show", "HEAD~1:apps/notes/src/App.tsx"]).trim(), "mine");
    let turn = repo.git(&repo.0, &["show", "--name-only", "--pretty=format:", "HEAD"]);
    assert_eq!(turn.trim(), "apps/notes/src/App.tsx");
    assert_eq!(repo.git(&repo.0, &["diff", "--cached", "--name-only"]).trim(), "other/README.md", "still staged");

    // Once the history has moved on, an old snapshot isn't put in it.
    assert!(!keep_snapshot(&app, &taken).await);
    assert_eq!(repo.git(&repo.0, &["log", "--format=%s"]).trim(), "Rename the notes\nBefore\nFirst");
  }

  #[tokio::test]
  async fn a_commit_whose_hook_takes_too_long_doesnt_leave_git_locked() {
    if !can_test() {
      return;
    }
    let app = TempDir::new();
    app.git(&app.0, &["init", "--quiet"]);
    app.git(&app.0, &["config", "core.hooksPath", ".git/hooks"]);
    app.write("src/App.tsx", "v1\n");
    save_version(&app.0, "Start the app").await.unwrap().expect("a version");
    // Git for Windows' sleep outlives the hook, so it keeps away from the app and our output.
    app.write(".git/hooks/pre-commit", "#!/bin/sh\ntouch .git/hook-ran\ncd / && sleep 15 >/dev/null 2>&1\n");
    #[cfg(unix)]
    std::fs::set_permissions(
      app.0.join(".git/hooks/pre-commit"),
      std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();

    app.write("src/App.tsx", "v2\n");
    let stopped = commit_within(&app.0, "Change the app", 4_000).await;
    assert!(app.0.join(".git/hook-ran").exists());
    assert_eq!(git_said(&stopped).as_deref(), Some("it took too long, so Fabricator stopped it"));
    assert!(!app.0.join(".git/index.lock").exists());
    assert_eq!(app.git(&app.0, &["log", "--format=%s"]).trim(), "Start the app");
  }

  #[tokio::test]
  async fn a_turn_that_used_git_itself_never_has_its_branch_moved() {
    if !can_test() {
      return;
    }
    let app = TempDir::new();
    let git = |args: &[&str]| app.git(&app.0, args).trim().to_string();
    let log = || git(&["log", "--format=%s"]);
    git(&["init", "--quiet", "-b", "main"]);
    git(&["config", "core.autocrlf", "false"]);
    git(&["config", "user.name", "Ana"]);
    git(&["config", "user.email", "ana@example.com"]);
    app.write("src/App.tsx", "v1\n");
    save_version(&app.0, "Start the app").await.unwrap();
    git(&["switch", "--quiet", "-c", "feature"]);
    app.write("keys.txt", "secret\n");
    save_version(&app.0, "Add the keys").await.unwrap();

    // Asked to take its last version back: that version stays gone, with or
    // without changes that weren't saved.
    for unsaved in [false, true] {
      if unsaved {
        app.write("notes.md", "mine\n");
      }
      let start = snapshot(&app.0, "Before").await.unwrap();
      git(&["reset", "--quiet", "--hard", "HEAD~1"]);
      app.write("src/App.tsx", "without the keys\n");
      assert!(!keep_snapshot(&app.0, &start).await, "{unsaved}");
      assert_eq!(log(), "Start the app", "{unsaved}");
      assert_eq!(unfinished_turn(&app.0, &start).await, None, "{unsaved}");
      git(&["reset", "--quiet", "--hard", &start.version]);
    }

    // Asked to go to main: it doesn't get what's only on the feature branch.
    let start = snapshot(&app.0, "Before").await.unwrap();
    git(&["switch", "--quiet", "main"]);
    app.write("src/App.tsx", "a new title\n");
    assert!(!keep_snapshot(&app.0, &start).await);
    save_version(&app.0, "Change the title").await.unwrap().expect("a version");
    assert_eq!(log(), "Change the title\nStart the app");
  }

  #[tokio::test]
  async fn a_turns_version_leaves_the_rest_of_a_shared_repository_alone() {
    if !can_test() {
      return;
    }
    let repo = TempDir::new();
    repo.git(&repo.0, &["init", "--quiet"]);
    repo.git(&repo.0, &["config", "core.autocrlf", "false"]);
    repo.write("apps/notes/src/App.tsx", "v1\n");
    repo.write("other/README.md", "v1\n");
    repo.git(&repo.0, &["add", "-A"]);
    repo.git(&repo.0, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "First"]);
    repo.write("other/README.md", "v2\n");
    repo.git(&repo.0, &["add", "other/README.md"]);
    repo.write("apps/notes/src/App.tsx", "v2\n");

    let app = repo.0.join("apps").join("notes");
    save_version(&app, "Rename the notes").await.unwrap().expect("a version");
    let changed = repo.git(&repo.0, &["show", "--name-only", "--pretty=format:", "HEAD"]);
    assert_eq!(changed.trim(), "apps/notes/src/App.tsx");
    assert_eq!(repo.git(&repo.0, &["diff", "--cached", "--name-only"]).trim(), "other/README.md", "still staged, not saved");
  }
}
