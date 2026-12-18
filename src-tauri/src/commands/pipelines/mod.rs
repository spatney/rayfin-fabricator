//! Manual publish plans. The renderer edits plans, but only the native runner resolves
//! destinations, authorizes a reviewed snapshot, or advances a run.

pub mod draft;
mod files;
mod local;
mod model;
mod progress;
mod remote;
mod source;
#[cfg(test)]
mod tests;
mod workspace;

use std::collections::HashMap;
use std::fs;
use std::sync::{atomic::Ordering, Arc, Mutex};
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, Manager};
use uuid::Uuid;

use crate::commands::{deploy, util::now_iso};
use crate::services::{store, team};
use crate::state::AppState;
use crate::types::StudioProject;

use files::Files;
use model::{App, Destination, Identity, Inputs, Plan, Run, Saved, Source, Status, Step};
use progress::{Activity, Check, Phase, Worker};

// These codes are rendered in the language of the window reading the run, even after restart.
fn problem(code: &str) -> String {
  format!("pipeline:{code}")
}

fn enabled() -> Result<(), String> {
  if store::publish_pipelines_enabled() {
    Ok(())
  } else {
    Err(problem("disabled"))
  }
}

fn project(id: &str) -> Result<StudioProject, String> {
  enabled()?;
  let project = store::find_project(id).ok_or_else(|| t!("commands.shared.projectNotFound"))?;
  if project.team.is_some() {
    team::require_enabled()?;
  }
  Ok(project)
}

struct Prepared {
  at: Instant,
  path: String,
  plan: Plan,
  review: Review,
  identity: Option<Identity>,
  version: String,
}

static REVIEWS: Lazy<Mutex<HashMap<String, Prepared>>> = Lazy::new(Default::default);
static WORKERS: Lazy<Mutex<HashMap<String, Arc<Worker>>>> = Lazy::new(Default::default);

pub fn turned_off() {
  draft::cancel_all();
  REVIEWS.lock().unwrap().clear();
  for worker in WORKERS.lock().unwrap().values() {
    worker.stop.store(true, Ordering::Release);
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Index {
  revision: String,
  saved: Vec<Saved>,
  bridge: Option<remote::Bridge>,
  #[serde(skip_serializing_if = "Option::is_none")]
  selected_id: Option<String>,
  active_route: Option<String>,
  runs: Vec<Run>,
  #[serde(skip_serializing_if = "Option::is_none")]
  error: Option<String>,
}

fn recover(run: &mut Run) {
  if !run.status.executing() {
    return;
  }
  run.status = Status::Interrupted;
  for task in &mut run.tasks {
    if task.status == Status::Running {
      // Process death between starting a command and recording its outcome is ambiguous.
      if task.remote_id.is_some() {
        task.status = Status::Waiting;
      } else {
        task.status = Status::Uncertain;
        run.status = Status::Uncertain;
      }
    }
  }
}

fn current_route<'a>(plans: &'a [Saved], p: &StudioProject, target: Option<&str>) -> Option<&'a Plan> {
  let key = target.filter(|s| !s.is_empty()).or(p.workspace.as_deref());
  if let Some(known) = key.and_then(|key| files::route(plans, key)) {
    return Some(known);
  }
  if !plans.iter().any(|s| s.plan.routes().next().is_some()) {
    return None;
  }
  let apps = deploy::recorded_deployments(std::path::Path::new(&p.path));
  apps
    .iter()
    .find(|d| (target.is_none() && d.active) || key.is_some_and(|k| d.workspace_name.eq_ignore_ascii_case(k)))
    .and_then(|d| files::route(plans, d.workspace_id.as_deref()?))
}

fn publish_plan<'a>(plans: &'a [Saved], project: &StudioProject, selected: Option<&str>) -> Option<&'a Plan> {
  match selected {
    Some(id) => plans.iter().find(|entry| entry.plan.id == id).map(|entry| &entry.plan),
    None => current_route(plans, project, None),
  }
}

fn active_copy(project: &StudioProject) -> Option<(model::App, String)> {
  let deployment = deploy::recorded_deployments(std::path::Path::new(&project.path)).into_iter().find(|d| d.active)?;
  let app = model::App { workspace_id: deployment.workspace_id?, item_id: deployment.item_id? };
  Some((app, deployment.deployed_at?))
}

pub(super) fn record_direct(project: &StudioProject, commit: Option<String>) {
  if !store::publish_pipelines_enabled() {
    return;
  }
  if let Some((app, stamp)) = active_copy(project) {
    if let Err(e) = Files::of(project).record(&app, files::Baseline { stamp, commit }) {
      log::warn!("Could not save the published version: {e}");
    }
  }
}

/// A different deployment timestamp (e.g. another machine published) invalidates our baseline.
pub(super) fn active_version(project: &StudioProject) -> Option<String> {
  if !store::publish_pipelines_enabled() {
    return None;
  }
  let (app, stamp) = active_copy(project)?;
  let versions = Files::of(project).baselines().map_err(|e| log::warn!("Failed to read publish versions: {e}")).ok()?;
  versions.get(&app.key()).filter(|b| b.stamp == stamp)?.commit.clone()
}

/// An ordinary publish with no explicit workspace must honor the user's selection,
/// including automatic publishes queued before the selection changed. Registering
/// a preview port still targets the active app, subject to its protection rules.
pub(super) fn publish_allowed(project: &StudioProject, target: Option<&str>) -> Result<(), String> {
  if store::publish_pipelines_enabled()
    && target.is_none_or(|s| s.trim().is_empty())
    && Files::of(project).selected_id().map_err(|_| t!("services.pipelines.invalid"))?.is_some()
  {
    return Err(t!("services.pipelines.selected"));
  }
  direct_allowed(project, target)
}

pub(super) fn direct_allowed(project: &StudioProject, target: Option<&str>) -> Result<(), String> {
  if !store::publish_pipelines_enabled() {
    return Ok(());
  }
  let files = Files::of(project);
  let (_, plans) = files.plans().map_err(|_| t!("services.pipelines.invalid"))?;
  if plans.iter().any(|p| p.plan.routes().next().is_some())
    && target.is_some_and(|key| Uuid::parse_str(key.trim()).is_err())
  {
    return Err(t!("services.pipelines.protected"));
  }
  if current_route(&plans, project, target).is_some() {
    return Err(t!("services.pipelines.protected"));
  }
  idle(project)
}

pub(super) fn idle(project: &StudioProject) -> Result<(), String> {
  if store::publish_pipelines_enabled()
    && Files::of(project)
      .runs()
      .map_err(|_| t!("services.pipelines.invalid"))?
      .first()
      .is_some_and(|r| !r.status.finished())
  {
    Err(t!("services.pipelines.busy"))
  } else {
    Ok(())
  }
}

fn index(project: &StudioProject, files: &Files) -> Result<Index, String> {
  // A checkout can change while CI is running. Keep history and End run accessible even
  // when the new shared definition is malformed. Starting and writing still fail closed.
  let (revision, saved, error) = match files.plans() {
    Ok((revision, saved)) => (revision, saved, None),
    Err(reason) => (String::new(), vec![], Some(reason)),
  };
  let mut runs = files.runs()?;
  if let Some(run) = runs.first_mut().filter(|r| r.status.executing()) {
    if let Ok(_idle) = files.lock() {
      recover(run);
    }
  }
  let active_route = current_route(&saved, project, None).map(|p| p.id.clone());
  let selected_id = if project.team.is_none() { files.selected_id()? } else { None };
  Ok(Index { revision, saved, runs, selected_id, active_route, bridge: remote::bridge(project)?, error })
}

#[tauri::command]
pub async fn pipeline_index(project_id: String) -> Result<Index, String> {
  let p = project(&project_id)?;
  index(&p, &Files::of(&p))
}

/// None means a transition, a different process, or a worker that finished:
/// reread history. Output never changes the revision used to authorize an action.
#[tauri::command]
pub async fn pipeline_activity(project_id: String, id: String, updated_at: String) -> Result<Option<Activity>, String> {
  project(&project_id)?;
  let worker = WORKERS.lock().unwrap().get(&id).cloned();
  Ok(worker.filter(|w| w.project_id == project_id).and_then(|w| w.activity(&updated_at)))
}

#[tauri::command]
pub async fn pipeline_catalog(project_id: String) -> Result<local::Catalog, String> {
  let p = project(&project_id)?;
  local::catalog(&p, &Files::of(&p)).await
}

#[tauri::command]
pub async fn pipeline_workspaces(project_id: String) -> Result<crate::types::FabricWorkspacesResult, String> {
  let p = project(&project_id)?;
  if p.team.is_some() {
    return Err(problem("team"));
  }
  let _auth = crate::commands::auth::rayfin_auth_read().await;
  let root = std::path::Path::new(&p.path);
  let account = workspace::account(root).await?;
  workspace::list(root, &account).await
}

#[tauri::command]
pub async fn pipeline_workspace_apps(
  project_id: String,
  workspace_id: String,
) -> Result<Vec<crate::commands::fabric::WorkspaceApp>, String> {
  let p = project(&project_id)?;
  if p.team.is_some() {
    return Err(problem("team"));
  }
  if !model::guid(&workspace_id) || files::route(&Files::of(&p).plans()?.1, &workspace_id).is_some() {
    return Err(problem("target"));
  }
  let _auth = crate::commands::auth::rayfin_auth_read().await;
  workspace::apps(std::path::Path::new(&p.path), &workspace_id).await
}

#[tauri::command]
pub async fn pipeline_select(
  app: AppHandle,
  project_id: String,
  id: Option<String>,
  revision: String,
) -> Result<Index, String> {
  let p = project(&project_id)?;
  if p.team.is_some() {
    return Err(problem("team"));
  }
  let files = Files::of(&p);
  let _lease = app.state::<AppState>().mutations.deploy(&project_id)?;
  let _lock = files.lock()?;
  idle(&p)?;
  files.select(id.as_deref(), &revision)?;
  REVIEWS.lock().unwrap().remove(&project_id);
  index(&p, &files)
}

fn change(app: &AppHandle, id: &str, key: &str, entry: Option<Saved>, revision: &str) -> Result<Index, String> {
  let p = project(id)?;
  let files = Files::of(&p);
  let _lease = app.state::<AppState>().mutations.deploy(id)?;
  let _lock = files.lock()?;
  if files.runs()?.first().is_some_and(|r| !r.status.finished()) {
    return Err(problem("busy"));
  }
  if let Some(saved) = &entry {
    remote::verify_team(&p, &saved.plan)?;
  }
  files.change(key, entry, revision)?;
  index(&p, &files)
}

#[tauri::command]
pub async fn pipeline_save(
  app: AppHandle,
  project_id: String,
  entry: Saved,
  revision: String,
) -> Result<Index, String> {
  let key = entry.plan.id.clone();
  change(&app, &project_id, &key, Some(entry), &revision)
}

#[tauri::command]
pub async fn pipeline_remove(
  app: AppHandle,
  project_id: String,
  id: String,
  revision: String,
) -> Result<Index, String> {
  change(&app, &project_id, &id, None, &revision)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
  ticket: String,
  source: Source,
  account: Option<String>,
  scripts: Inputs,
  destinations: Vec<Destination>,
}

#[tauri::command]
pub async fn pipeline_review(
  app: AppHandle,
  project_id: String,
  plan: Plan,
  from_publish: Option<bool>,
  on_check: Channel<Check>,
) -> Result<Review, String> {
  let p = project(&project_id)?;
  plan.validate()?;
  remote::verify_team(&p, &plan)?;
  let files = Files::of(&p);
  let _lease = app.state::<AppState>().mutations.deploy(&project_id)?;
  let (version, saved) = files.plans()?;
  if from_publish == Some(true) && publish_plan(&saved, &p, files.selected_id()?.as_deref()) != Some(&plan) {
    return Err(problem("stale"));
  }
  files::allow_targets(&saved, &plan)?;
  if files.runs()?.first().is_some_and(|r| !r.status.finished()) {
    return Err(problem("busy"));
  }
  Check::Source.send(&on_check);
  let (source, scripts) = source::inspect(&p, &files, &plan, None).await?;
  let source = remote::preflight(source, &plan, &on_check).await?;
  if let Some(binding) = &p.team {
    let ws = store::find_team_workspace(&binding.workspace_id).ok_or_else(|| problem("team"))?;
    if binding.folder != source.folder || !source.repo.as_ref().is_some_and(|name| name.eq_ignore_ascii_case(&ws.repo))
    {
      return Err(problem("team"));
    }
  }
  let (identity, destinations) = local::preflight(&files, &p, &plan, &on_check).await?;
  enabled()?;
  let review = Review {
    ticket: Uuid::new_v4().to_string(),
    source,
    account: identity.as_ref().map(Identity::label),
    scripts,
    destinations,
  };
  let mut reviews = REVIEWS.lock().unwrap();
  reviews.retain(|_, entry| entry.at.elapsed() < Duration::from_secs(900));
  reviews
    .insert(project_id, Prepared { plan, review: review.clone(), identity, path: p.path, version, at: Instant::now() });
  Ok(review)
}

fn cleanup(files: &Files, id: &str) {
  if let Ok(dir) = files.snapshot(id) {
    if let Err(e) = fs::remove_dir_all(dir) {
      if e.kind() != std::io::ErrorKind::NotFound {
        log::warn!("Failed to clean up publish snapshot: {e}");
      }
    }
  }
}

#[tauri::command]
pub async fn pipeline_start(
  app: AppHandle,
  project_id: String,
  ticket: String,
  allow_scripts: bool,
  replacements: Option<Vec<App>>,
  on_check: Channel<Check>,
) -> Result<Run, String> {
  let p = project(&project_id)?;
  let prepared = REVIEWS
    .lock()
    .unwrap()
    .remove(&project_id)
    .filter(|entry| {
      entry.review.ticket == ticket && entry.path == p.path && entry.at.elapsed() < Duration::from_secs(900)
    })
    .ok_or_else(|| problem("stale"))?;
  if !prepared.review.scripts.is_empty() && !allow_scripts {
    return Err(problem("consent"));
  }
  workspace::check_replacements(&prepared.review.destinations, &replacements.unwrap_or_default())?;
  let files = Files::of(&p);
  let _lease = app.state::<AppState>().mutations.deploy(&project_id)?;
  let lock = files.lock()?;
  if files.runs()?.first().is_some_and(|r| !r.status.finished()) {
    return Err(problem("busy"));
  }
  if files.plans()?.0 != prepared.version {
    return Err(problem("stale"));
  }
  let mut run = Run::new(prepared.plan, prepared.review.source, prepared.identity);
  run.destinations = prepared.review.destinations;
  let dest = if run.plan.has_local_steps() {
    let dir = files.snapshot(&run.id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Some(dir)
  } else {
    None
  };
  let ready = async {
    Check::Source.send(&on_check);
    let (now, scripts) = source::inspect(&p, &files, &run.plan, dest).await?;
    let now = remote::preflight(now, &run.plan, &on_check).await?;
    if now != run.source || scripts != prepared.review.scripts {
      return Err(problem("stale"));
    }
    if run.plan.targets().any(|t| t.first_publish.is_some()) {
      let (identity, destinations) = local::preflight(&files, &p, &run.plan, &on_check).await?;
      if identity != run.identity || destinations != run.destinations {
        return Err(problem("stale"));
      }
    }
    enabled()?;
    files.save_run(&mut run)
  }
  .await;
  if let Err(e) = ready {
    cleanup(&files, &run.id);
    return Err(e);
  }
  drop(_lease);
  launch(app, p, files, run.clone(), false, lock);
  Ok(run)
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
  Stop,
  Continue,
  Force,
  Retry,
  Resume,
}

fn transition(run: &mut Run, action: &Action) -> Result<(), String> {
  if run.status.finished() {
    return Err(problem("stale"));
  }
  match (action, run.status) {
    (Action::Stop, _) => {
      run.status = Status::Stopped;
      return Ok(());
    }
    (Action::Continue, Status::Paused) => {
      let task = run.tasks.iter_mut().find(|t| t.status == Status::Paused).ok_or_else(|| problem("stale"))?;
      task.status = Status::Succeeded;
      task.finished_at = Some(now_iso());
    }
    (Action::Force, Status::Destructive) => {
      let task = run.tasks.iter_mut().find(|t| t.status == Status::Destructive).ok_or_else(|| problem("stale"))?;
      task.requeue();
    }
    (Action::Retry, Status::Failed) => {
      for task in run.tasks.iter_mut().filter(|t| t.status == Status::Failed) {
        // Keep a remote ID: a retry polls that run, never starts another one.
        task.requeue();
      }
    }
    (Action::Resume, Status::Interrupted) => {}
    _ => return Err(problem("stale")),
  }
  run.error = None;
  run.status = Status::Running;
  Ok(())
}

#[tauri::command]
pub async fn pipeline_action(
  app: AppHandle,
  project_id: String,
  id: String,
  action: Action,
  updated_at: String,
) -> Result<Run, String> {
  let p = project(&project_id)?;
  let files = Files::of(&p);
  if action == Action::Stop {
    if let Some(worker) = WORKERS.lock().unwrap().get(&id).filter(|w| w.project_id == project_id) {
      let run = files.runs()?.into_iter().next().filter(|r| r.id == id).ok_or_else(|| problem("stale"))?;
      worker.stop.store(true, Ordering::Release);
      return Ok(run);
    }
  }
  let _lease = if action == Action::Stop { None } else { Some(app.state::<AppState>().mutations.deploy(&project_id)?) };
  let lock = files.lock()?;
  let mut run = files
    .runs()?
    .into_iter()
    .next()
    .filter(|r| r.id == id && r.updated_at == updated_at)
    .ok_or_else(|| problem("stale"))?;
  recover(&mut run);
  if action != Action::Stop {
    run.plan.validate()?;
    remote::verify_team(&p, &run.plan)?;
    files::allow_targets(&files.plans()?.1, &run.plan)?;
  }
  transition(&mut run, &action)?;
  files.save_run(&mut run)?;
  drop(_lease);
  if run.status == Status::Stopped {
    cleanup(&files, &id);
  } else {
    launch(app, p, files, run.clone(), action == Action::Force, lock);
  }
  Ok(run)
}

fn launch(app: AppHandle, p: StudioProject, files: Files, mut run: Run, force: bool, lock: fs::File) {
  let worker = Arc::new(Worker::new(p.id.clone()));
  WORKERS.lock().unwrap().insert(run.id.clone(), worker.clone());
  tauri::async_runtime::spawn(async move {
    if let Err(error) = drive(&app, &p, &files, &mut run, force, &worker).await {
      log::error!("Publish pipeline stopped: {error}");
      run.error = Some(error);
      recover(&mut run);
    }
    if let Err(e) = files.save_run(&mut run) {
      log::error!("Could not save publish run: {e}");
    }
    WORKERS.lock().unwrap().remove(&run.id);
    drop(lock);
    if run.status.finished() || run.status == Status::Uncertain {
      cleanup(&files, &run.id);
    }
  });
}

async fn drive(
  app: &AppHandle,
  p: &StudioProject,
  files: &Files,
  run: &mut Run,
  mut force: bool,
  worker: &Arc<Worker>,
) -> Result<(), String> {
  let stop = &worker.stop;
  loop {
    if stop.load(Ordering::Acquire) || !store::publish_pipelines_enabled() {
      run.status = Status::Stopped;
      break;
    }
    let index = match run.next() {
      Ok(index) => index,
      Err(status) => {
        run.status = status;
        break;
      }
    };
    let current = project(&p.id)?;
    if current.path != p.path
      || current.team.as_ref().map(|b| &b.workspace_id) != p.team.as_ref().map(|b| &b.workspace_id)
    {
      return Err(problem("stale"));
    }
    remote::verify_team(&current, &run.plan)?;
    files::allow_targets(&files.plans()?.1, &run.plan)?;
    let revision = run.remote_ref().1.to_owned();
    let task = &mut run.tasks[index];
    let step = &run.plan.steps[task.step];
    if matches!(step, Step::Pause { .. }) {
      task.status = Status::Paused;
      task.started_at = Some(now_iso());
      run.status = Status::Paused;
      break;
    }
    let local = matches!(step, Step::Publish { .. } | Step::Script { .. });
    if task.status == Status::Queued {
      task.attempts += 1;
      task.status = Status::Running;
      task.started_at = Some(now_iso());
      task.phase = Some(Phase::first(step, task.remote_id.is_some()));
      task.revision = Some(revision);
      task.detail = None;
      task.log = None;
      run.status = Status::Running;
      files.save_run(run)?;
    }
    worker.watch(run, index);
    let result = if local {
      // Never keep the source lease during a confirmation, approval or CI wait.
      match app.state::<AppState>().mutations.deploy(&p.id) {
        Ok(_lease) => local::execute(p, files, run, index, force, worker).await,
        Err(e) => Err(e),
      }
    } else {
      remote::advance(p, run, index, worker).await
    };
    force = false;
    let phase = worker.finish();
    let task = &mut run.tasks[index];
    match result {
      Ok(()) if local || task.status == Status::Succeeded => {
        task.status = Status::Succeeded;
        task.detail = None;
        task.phase = None;
        run.status = Status::Running;
      }
      Ok(()) => run.status = Status::Waiting,
      Err(error) => {
        task.phase = phase;
        if !matches!(task.status, Status::Uncertain | Status::Destructive) {
          task.status = Status::Failed;
        }
        task.detail = Some(error);
      }
    }
    if task.status != Status::Waiting {
      task.finished_at = Some(now_iso());
    }
    files.save_run(run)?;
    if run.tasks[index].status == Status::Waiting {
      worker.watch(run, index);
      for _ in 0..12 {
        if stop.load(Ordering::Acquire) || !store::publish_pipelines_enabled() {
          break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
      }
    }
  }
  Ok(())
}
