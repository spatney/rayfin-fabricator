//! Only definitions travel with a project. Receipts, local definitions and runs live in
//! Fabricator's own data folder, never in the checkout or its exports.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::services::paths;
use crate::types::StudioProject;

use super::copy::WorkingCopy;
use super::model::{App, Plan, Run, Saved, Scope, Status};
use super::problem;

const SHARED: &str = "fabricator.publish.json";
/// How long the source of a run that isn't in any history has to be left alone before it's taken
/// for a leftover: another Fabricator window may be starting that run.
const ABANDONED_AFTER: Duration = Duration::from_secs(60 * 60);
/// What stands for a selection that can't be read. No plan can have it as its ID.
const UNREADABLE: &str = "?";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
  version: u32,
  pipelines: Vec<Plan>,
}

pub struct Files {
  pub root: PathBuf,
  pub data: PathBuf,
  /// Where runs keep the reviewed source, and the copies they work in.
  pub cache: PathBuf,
}

/// What the history file holds, the latest run first. A run this Fabricator can't read, such as one
/// a newer version saved, stays in the file and is otherwise left alone.
#[derive(Default)]
struct History {
  entries: Vec<Value>,
  /// The file isn't a history at all. The next save sets it aside.
  damaged: bool,
}

fn data_root() -> PathBuf {
  paths::data_dir().join("publish-pipelines")
}

fn cache_root() -> PathBuf {
  paths::cache_dir().join("publish-pipelines")
}

pub fn read(path: &Path, max: u64) -> Result<Option<Vec<u8>>, String> {
  match fs::symlink_metadata(path) {
    Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
    Err(e) => Err(e.to_string()),
    Ok(meta) if meta.is_file() && meta.len() <= max => fs::read(path).map(Some).map_err(|e| e.to_string()),
    Ok(_) => Err(problem("file")),
  }
}

pub fn write(path: &Path, value: &impl Serialize) -> Result<(), String> {
  let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
  let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
  let mut file = OpenOptions::new().create_new(true).write(true).open(&temp).map_err(|e| e.to_string())?;
  let result = file.write_all(&bytes).and_then(|_| file.write_all(b"\n")).and_then(|_| file.sync_all());
  drop(file);
  if let Err(e) = result.and_then(|_| replace(path, &temp)) {
    let _ = fs::remove_file(temp);
    return Err(e.to_string());
  }
  Ok(())
}

/// Put `new` in the place of `path`, which antivirus or a backup tool can hold for a moment.
fn replace(path: &Path, new: &Path) -> std::io::Result<()> {
  for _ in 0..4 {
    if fs::rename(new, path).is_ok() {
      return Ok(());
    }
    std::thread::sleep(Duration::from_millis(25));
  }
  fs::rename(new, path)
}

impl Files {
  pub fn of(project: &StudioProject) -> Self {
    let key = hex::encode(Sha256::digest(project.id.as_bytes()));
    Self { root: PathBuf::from(&project.path), data: data_root().join(key), cache: cache_root() }
  }

  fn file(&self, scope: Scope) -> PathBuf {
    match scope {
      Scope::Private => self.data.join("plans.json"),
      Scope::Shared => self.root.join(SHARED),
    }
  }

  pub fn plans(&self) -> Result<(String, Vec<Saved>), String> {
    let mut hash = Sha256::new();
    let mut entries = vec![];
    for scope in [Scope::Private, Scope::Shared] {
      let unreadable = || problem(if scope == Scope::Shared { "file" } else { "records" });
      let Some(bytes) = read(&self.file(scope), 1024 * 1024).map_err(|_| unreadable())? else {
        hash.update(0usize.to_le_bytes());
        continue;
      };
      hash.update(bytes.len().to_le_bytes());
      hash.update(&bytes);
      let doc: Document = serde_json::from_slice(&bytes).map_err(|_| unreadable())?;
      if doc.version != 1 {
        return Err(unreadable());
      }
      entries.extend(doc.pipelines.into_iter().map(|plan| Saved { scope, plan }));
    }
    validate(&entries)?;
    Ok((hex::encode(hash.finalize()), entries))
  }

  pub fn change(&self, id: &str, entry: Option<Saved>, expected: &str) -> Result<(), String> {
    let (version, mut entries) = self.plans()?;
    if version != expected {
      return Err(problem("stale"));
    }
    let old = entries.iter().find(|p| p.plan.id == id).map(|p| p.scope);
    let scope = entry.as_ref().map(|p| p.scope).or(old).ok_or_else(|| problem("stale"))?;
    // To share a private plan, save a copy. Never move a shared file to a personal location
    // or partially commit a change involving two stores.
    if old.is_some_and(|s| s != scope) {
      return Err(problem("scope"));
    }
    let unselect = entry.is_none() && self.selected_id()?.as_deref() == Some(id);
    match entry {
      Some(entry) => match entries.iter_mut().find(|p| p.plan.id == id) {
        Some(old) => *old = entry,
        None => entries.push(entry),
      },
      None => entries.retain(|p| p.plan.id != id),
    }
    validate(&entries)?;
    let doc =
      Document { version: 1, pipelines: entries.into_iter().filter(|p| p.scope == scope).map(|p| p.plan).collect() };
    if serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?.len() >= 1024 * 1024 {
      return Err(problem("file"));
    }
    fs::create_dir_all(&self.data).map_err(|e| e.to_string())?;
    write(&self.file(scope), &doc)?;
    if unselect {
      self.select(None, expected)?;
    }
    Ok(())
  }

  /// Set the pipelines saved on this computer aside if they can't be read, so there can be others.
  pub fn start_over(&self) -> Result<(), String> {
    match self.plans() {
      Err(e) if e == problem("records") => {
        fs::rename(self.file(Scope::Private), self.data.join("plans.damaged.json")).map_err(|e| e.to_string())
      }
      _ => Ok(()),
    }
  }

  // Only this computer can choose what Publish does. A checkout may temporarily
  // lack the selected plan: keep its ID so Publish can't silently switch targets.
  pub fn selected_id(&self) -> Result<Option<String>, String> {
    match read(&self.data.join("selection.json"), 1024)? {
      None => Ok(None),
      // Whatever it was, Publish mustn't go somewhere else instead. Choosing again repairs it.
      Some(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_else(|_| Some(UNREADABLE.into()))),
    }
  }

  pub fn select(&self, id: Option<&str>, expected: &str) -> Result<(), String> {
    if let Some(id) = id {
      let (version, plans) = self.plans()?;
      if version != expected || !plans.iter().any(|entry| entry.plan.id == id) {
        return Err(problem("stale"));
      }
    }
    fs::create_dir_all(&self.data).map_err(|e| e.to_string())?;
    write(&self.data.join("selection.json"), &id)
  }

  fn history(&self) -> Result<History, String> {
    let Some(bytes) = read(&self.data.join("runs.json"), 64 * 1024 * 1024)? else { return Ok(History::default()) };
    Ok(match serde_json::from_slice(&bytes) {
      Ok(entries) => History { entries, damaged: false },
      Err(e) => {
        log::warn!("The pipeline history in {} can't be read: {e}", self.data.display());
        History { entries: vec![], damaged: true }
      }
    })
  }

  /// Whether the history has something in it that can't be shown.
  pub fn unreadable_runs(&self) -> bool {
    self.history().map_or(true, |h| h.damaged || h.entries.iter().any(|entry| Run::deserialize(entry).is_err()))
  }

  /// The run that's under way, or waits for someone.
  pub fn unfinished(&self) -> Result<Option<Run>, String> {
    Ok(self.runs()?.into_iter().next().filter(|run| !run.status.finished()))
  }

  pub fn runs(&self) -> Result<Vec<Run>, String> {
    let mut runs: Vec<Run> = self.history()?.entries.iter().filter_map(|entry| Run::deserialize(entry).ok()).collect();
    // Earlier runs could save part of the cache in Rayfin's JSON parse diagnostic.
    for task in runs.iter_mut().flat_map(|run| &mut run.tasks) {
      if task.log.as_ref().is_some_and(|log| log.to_ascii_lowercase().contains(super::progress::CACHE_PARSE_WARNING)) {
        task.log = None;
        if task.status == Status::Failed && task.detail.as_deref() == Some("pipeline:publishFailed") {
          task.detail = Some(problem("signIn"));
        }
      }
    }
    Ok(runs)
  }

  pub fn save_run(&self, run: &mut Run) -> Result<(), String> {
    let path = self.data.join("runs.json");
    let History { mut entries, damaged } = self.history()?;
    if damaged {
      if let Err(e) = fs::rename(&path, self.data.join("runs.damaged.json")) {
        log::warn!("Couldn't set the damaged pipeline history aside: {e}");
      }
    }
    entries.retain(|entry| entry["id"] != run.id.as_str());
    entries.truncate(19);
    run.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    entries.insert(0, serde_json::to_value(&*run).map_err(|e| e.to_string())?);
    write(&path, &entries)
  }

  /// This is a run lock, not the project's source-writing lease. A PR may wait overnight.
  pub fn lock(&self) -> Result<fs::File, String> {
    fs::create_dir_all(&self.data).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
      .create(true)
      .truncate(false)
      .read(true)
      .write(true)
      .open(self.data.join("worker.lock"))
      .map_err(|e| e.to_string())?;
    file.try_lock().map_err(|_| problem("busy"))?;
    Ok(file)
  }

  pub fn snapshot(&self, id: &str) -> Result<PathBuf, String> {
    let key = Uuid::parse_str(id).map_err(|_| problem("history"))?;
    Ok(self.cache.join(key.to_string()))
  }

  /// Delete all that's kept here for the project's pipelines. Its apps stay published, and a
  /// pipeline in the project file stays there.
  pub fn forget(&self) {
    for run in self.runs().unwrap_or_default() {
      if let Ok(source) = self.snapshot(&run.id) {
        let _ = fs::remove_dir_all(source);
      }
    }
    if let Err(e) = fs::remove_dir_all(&self.data) {
      if e.kind() != ErrorKind::NotFound {
        log::warn!("Couldn't delete the pipelines of a removed project: {e}");
      }
    }
  }

  pub fn created(&self) -> Result<BTreeMap<String, App>, String> {
    match read(&self.data.join("created.json"), 4 << 20)? {
      None => Ok(BTreeMap::new()),
      Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| problem("records")),
    }
  }

  /// A run may be retried, or a saved pipeline reused. Bind the exact response
  /// before running Rayfin without ever rewriting a shared plan in the checkout.
  pub fn bind(&self, key: &str, app: &App) -> Result<(), String> {
    let mut created = self.created()?;
    if !app.valid() || created.insert(key.to_lowercase(), app.clone()).is_some() {
      return Err(problem("target"));
    }
    write(&self.data.join("created.json"), &created)
  }

  /// The version each app was last published from. Without it, what changed since isn't known,
  /// which is all that a damaged file costs.
  pub fn baselines(&self) -> BTreeMap<String, Baseline> {
    match read(&self.data.join("versions.json"), 4 * 1024 * 1024) {
      Ok(Some(bytes)) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        log::warn!("The published versions in {} can't be read: {e}", self.data.display());
        BTreeMap::new()
      }),
      Ok(None) => BTreeMap::new(),
      Err(e) => {
        log::warn!("The published versions in {} can't be read: {e}", self.data.display());
        BTreeMap::new()
      }
    }
  }

  pub fn record(&self, app: &App, baseline: Baseline) -> Result<(), String> {
    let mut entries = self.baselines();
    entries.insert(app.key(), baseline);
    fs::create_dir_all(&self.data).map_err(|e| e.to_string())?;
    write(&self.data.join("versions.json"), &entries)
  }
}

/// Delete what runs left in the cache when Fabricator stopped part way, and the source of runs
/// that are over. For startup.
pub fn clean_up() {
  tidy(&data_root(), &cache_root(), ABANDONED_AFTER);
}

fn folders(dir: &Path) -> impl Iterator<Item = (String, PathBuf)> {
  let entries = fs::read_dir(dir).into_iter().flatten().flatten();
  entries.filter(|e| e.path().is_dir()).map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
}

pub(super) fn tidy(data: &Path, cache: &Path, idle: Duration) {
  let mut needed = HashSet::new();
  for (_, data) in folders(data) {
    let history = Files { root: PathBuf::new(), cache: cache.into(), data }.history().unwrap_or_default();
    let unfinished = history.entries.iter().filter(|run| run["status"] != "stopped" && run["status"] != "succeeded");
    needed.extend(unfinished.filter_map(|run| run["id"].as_str().map(str::to_lowercase)));
  }
  let untouched = |dir: &Path| {
    let changed = fs::metadata(dir).and_then(|m| m.modified());
    changed.is_ok_and(|at| at.elapsed().is_ok_and(|age| age >= idle))
  };
  for (name, dir) in folders(cache) {
    if Uuid::parse_str(&name).is_ok() {
      if !needed.contains(&name) && untouched(&dir) {
        let _ = fs::remove_dir_all(&dir);
      }
    } else {
      WorkingCopy::discard(cache, &name);
    }
  }
}

#[derive(Serialize, Deserialize)]
pub struct Baseline {
  pub stamp: String,
  pub commit: Option<String>,
}

fn validate(entries: &[Saved]) -> Result<(), String> {
  let mut ids = HashSet::new();
  let mut routes = HashSet::new();
  for entry in entries {
    entry.plan.validate()?;
    if !ids.insert(entry.plan.id.as_str()) {
      return Err(problem("duplicate"));
    }
    for app in entry.plan.routes() {
      if !routes.insert(app.workspace_id.to_lowercase()) {
        return Err(problem("route"));
      }
    }
  }
  Ok(())
}

pub fn route<'a>(plans: &'a [Saved], workspace: &str) -> Option<&'a Plan> {
  plans.iter().find(|e| e.plan.routes().any(|t| t.workspace_id.eq_ignore_ascii_case(workspace))).map(|e| &e.plan)
}

pub fn allow_targets(plans: &[Saved], plan: &Plan) -> Result<(), String> {
  if plan.targets().any(|t| route(plans, &t.workspace_id).is_some()) {
    return Err(problem("protected"));
  }
  for app in plan.routes() {
    if route(plans, &app.workspace_id).is_some_and(|required| required != plan) {
      return Err(problem("route"));
    }
  }
  Ok(())
}
