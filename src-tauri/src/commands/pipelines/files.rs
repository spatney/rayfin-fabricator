//! Only definitions travel with a project. Receipts, local definitions and runs live in
//! Fabricator's own data folder, never in the checkout or its exports.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::services::paths;
use crate::types::StudioProject;

use super::model::{App, Plan, Run, Saved, Scope, Status};
use super::problem;

const SHARED: &str = "fabricator.publish.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
  version: u32,
  pipelines: Vec<Plan>,
}

pub struct Files {
  pub root: PathBuf,
  pub data: PathBuf,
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
  if let Err(e) = result.and_then(|_| fs::rename(&temp, path)) {
    let _ = fs::remove_file(temp);
    return Err(e.to_string());
  }
  Ok(())
}

impl Files {
  pub fn of(project: &StudioProject) -> Self {
    let key = hex::encode(Sha256::digest(project.id.as_bytes()));
    Self { root: PathBuf::from(&project.path), data: paths::data_dir().join("publish-pipelines").join(key) }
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
      let Some(bytes) = read(&self.file(scope), 1024 * 1024)? else {
        hash.update(0usize.to_le_bytes());
        continue;
      };
      hash.update(bytes.len().to_le_bytes());
      hash.update(&bytes);
      let doc: Document = serde_json::from_slice(&bytes).map_err(|_| problem("file"))?;
      if doc.version != 1 {
        return Err(problem("file"));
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

  // Only this computer can choose what Publish does. A checkout may temporarily
  // lack the selected plan: keep its ID so Publish can't silently switch targets.
  pub fn selected_id(&self) -> Result<Option<String>, String> {
    match read(&self.data.join("selection.json"), 1024)? {
      None => Ok(None),
      Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| problem("file")),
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

  pub fn runs(&self) -> Result<Vec<Run>, String> {
    let Some(bytes) = read(&self.data.join("runs.json"), 64 * 1024 * 1024)? else { return Ok(vec![]) };
    let mut runs: Vec<Run> = serde_json::from_slice(&bytes).map_err(|_| problem("history"))?;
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
    let mut runs = self.runs()?;
    runs.retain(|r| r.id != run.id);
    runs.truncate(19);
    run.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    runs.insert(0, run.clone());
    write(&self.data.join("runs.json"), &runs)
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
    Ok(paths::cache_dir().join("publish-pipelines").join(key.to_string()))
  }

  pub fn created(&self) -> Result<BTreeMap<String, App>, String> {
    match read(&self.data.join("created.json"), 4 << 20)? {
      None => Ok(BTreeMap::new()),
      Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| problem("file")),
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

  pub fn baselines(&self) -> Result<BTreeMap<String, Baseline>, String> {
    match read(&self.data.join("versions.json"), 4 * 1024 * 1024)? {
      Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| problem("history")),
      None => Ok(BTreeMap::new()),
    }
  }

  pub fn record(&self, app: &App, baseline: Baseline) -> Result<(), String> {
    let mut entries = self.baselines()?;
    entries.insert(app.key(), baseline);
    fs::create_dir_all(&self.data).map_err(|e| e.to_string())?;
    write(&self.data.join("versions.json"), &entries)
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
