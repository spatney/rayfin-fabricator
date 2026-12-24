//! Manual publish plans. The renderer edits plans, but only the native runner resolves
//! destinations, authorizes a reviewed snapshot, or advances a run.

mod copy;
pub mod draft;
mod files;
mod host;
mod local;
mod model;
mod progress;
mod remote;
#[cfg(test)]
mod run_tests;
mod runner;
mod source;
#[cfg(test)]
mod stage;
#[cfg(test)]
mod tests;
mod workspace;

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager};
use uuid::Uuid;

use crate::commands::{deploy, util::now_iso};
use crate::services::{store, team, version_history};
use crate::state::AppState;
use crate::types::StudioProject;

pub use files::clean_up;
use files::Files;
use host::{Fabricator, Host};
use model::{App, Destination, Identity, Inputs, Plan, Run, Saved, Scope, Source, Status};
use progress::{Activity, Check};
pub use runner::{leave_all, working};
use runner::{Action, Go};

// These codes are rendered in the language of the window reading the run, even after restart.
fn problem(code: &str) -> String {
  format!("pipeline:{code}")
}

/// Project `id`, if it can have pipelines. A team project's go through GitHub.
fn project(id: &str) -> Result<StudioProject, String> {
  let project = store::find_project(id).ok_or_else(|| t!("commands.shared.projectNotFound"))?;
  if project.team.is_some() {
    team::require_enabled()?;
    if !store::pipeline_providers_enabled() {
      return Err(problem("providers"));
    }
  }
  Ok(project)
}

fn own_project(id: &str) -> Result<StudioProject, String> {
  project(id).and_then(|p| if p.team.is_some() { Err(problem("team")) } else { Ok(p) })
}

/// A run that was reviewed, until it's started.
struct Prepared {
  at: Instant,
  path: String,
  plan: Plan,
  review: Review,
  identity: Option<Identity>,
  version: String,
  replaces: Option<String>,
}

const REVIEWED_FOR: Duration = Duration::from_secs(15 * 60);

static REVIEWS: Lazy<Mutex<HashMap<String, Prepared>>> = Lazy::new(Default::default);

/// Steps on GitHub and Azure DevOps got turned off in Settings.
pub fn turned_off() {
  draft::cancel_all();
  REVIEWS.lock().unwrap().retain(|_, prepared| !prepared.plan.has_remote_steps());
  runner::end_remote();
}

/// Go on following the runs that waited on GitHub or Azure DevOps when Fabricator closed, and sort
/// out the ones it cut off. For when its window opens.
pub fn pick_up(app: &AppHandle) {
  for p in store::get_state().projects.iter().filter(|p| project(&p.id).is_ok()) {
    runner::follow(app, p, Files::of(p));
  }
}

/// End what runs in a project that's being removed, giving a publish some time to finish.
pub async fn end(project_id: &str) {
  runner::end_in(project_id);
  for _ in 0..100 {
    if !runner::active(project_id) {
      return;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  log::warn!("A publish pipeline still works in the removed project {project_id}");
}

/// Delete what's kept for the pipelines of a removed project.
pub fn forget(project: &StudioProject) {
  REVIEWS.lock().unwrap().remove(&project.id);
  Files::of(project).forget();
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
  /// Some of the history can't be read.
  unreadable: bool,
  /// Whether steps on GitHub and Azure DevOps are on.
  providers: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  error: Option<String>,
}

/// The plan that protects a workspace. Plans with a protected destination go through GitHub, so
/// they protect nothing while those steps are off.
fn current_route<'a>(plans: &'a [Saved], p: &StudioProject, target: Option<&str>) -> Option<&'a Plan> {
  let key = target.filter(|s| !s.is_empty()).or(p.workspace.as_deref());
  if let Some(known) = key.and_then(|key| files::route(plans, key)) {
    return Some(known);
  }
  if !plans.iter().any(|s| s.plan.routes().next().is_some()) {
    return None;
  }
  let apps = deploy::recorded_deployments(Path::new(&p.path));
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

fn active_copy(project: &StudioProject) -> Option<(App, String)> {
  let deployment = deploy::recorded_deployments(Path::new(&project.path)).into_iter().find(|d| d.active)?;
  let app = App { workspace_id: deployment.workspace_id?, item_id: deployment.item_id? };
  Some((app, deployment.deployed_at?))
}

pub(super) fn record_direct(project: &StudioProject, commit: Option<String>) {
  if let Some((app, stamp)) = active_copy(project) {
    if let Err(e) = Files::of(project).record(&app, files::Baseline { stamp, commit }) {
      log::warn!("Could not save the published version: {e}");
    }
  }
}

/// A different deployment timestamp (e.g. another machine published) invalidates our baseline.
pub(super) fn active_version(project: &StudioProject) -> Option<String> {
  let (app, stamp) = active_copy(project)?;
  Files::of(project).baselines().remove(&app.key()).filter(|b| b.stamp == stamp)?.commit
}

/// An ordinary publish with no explicit workspace must honor the user's selection,
/// including automatic publishes queued before the selection changed. Registering
/// a preview port still targets the active app, subject to its protection rules.
pub(super) fn publish_allowed(project: &StudioProject, target: Option<&str>) -> Result<(), String> {
  as_selected(&Files::of(project), target)?;
  direct_allowed(project, target)
}

pub(super) fn direct_allowed(project: &StudioProject, target: Option<&str>) -> Result<(), String> {
  if store::pipeline_providers_enabled() {
    unprotected(project, &Files::of(project), target)?;
  }
  idle(project)
}

pub(super) fn idle(project: &StudioProject) -> Result<(), String> {
  nothing_runs(project, &Files::of(project), store::pipeline_providers_enabled())
}

fn as_selected(files: &Files, target: Option<&str>) -> Result<(), String> {
  if target.is_none_or(|s| s.trim().is_empty())
    && files.selected_id().map_err(|_| t!("services.pipelines.records"))?.is_some()
  {
    return Err(t!("services.pipelines.selected"));
  }
  Ok(())
}

fn unprotected(project: &StudioProject, files: &Files, target: Option<&str>) -> Result<(), String> {
  let (_, plans) = files.plans().map_err(|e| {
    if e == problem("records") {
      t!("services.pipelines.records")
    } else {
      t!("services.pipelines.invalid")
    }
  })?;
  if plans.iter().any(|p| p.plan.routes().next().is_some())
    && target.is_some_and(|key| Uuid::parse_str(key.trim()).is_err())
  {
    return Err(t!("services.pipelines.protected"));
  }
  if current_route(&plans, project, target).is_some() {
    return Err(t!("services.pipelines.protected"));
  }
  Ok(())
}

/// Fails while a run is under way or waits for someone. A history that can't be read holds up
/// nothing, and neither does what a team's pipeline left before its steps were turned off: such a
/// run can't go on, and nothing shows it.
fn nothing_runs(project: &StudioProject, files: &Files, providers: bool) -> Result<(), String> {
  if project.team.is_some() && !providers {
    return Ok(());
  }
  match files.unfinished() {
    Ok(Some(_)) => Err(t!("services.pipelines.busy")),
    Ok(None) => Ok(()),
    Err(e) => {
      log::warn!("Couldn't read the pipeline history in {}: {e}", files.data.display());
      Ok(())
    }
  }
}

fn index(project: &StudioProject, files: &Files) -> Result<Index, String> {
  // A checkout can change while CI is running. Keep history and End run accessible even
  // when the new shared definition is malformed. Starting and writing still fail closed.
  let (revision, saved, error) = match files.plans() {
    Ok((revision, saved)) => (revision, saved, None),
    Err(reason) => (String::new(), vec![], Some(reason)),
  };
  let runs = files.runs().unwrap_or_else(|e| {
    log::warn!("Couldn't read the pipeline history of project {}: {e}", project.id);
    vec![]
  });
  let providers = store::pipeline_providers_enabled();
  let active_route = current_route(&saved, project, None).filter(|_| providers).map(|p| p.id.clone());
  Ok(Index {
    revision,
    saved,
    runs,
    unreadable: files.unreadable_runs(),
    providers,
    selected_id: if project.team.is_none() { files.selected_id()? } else { None },
    active_route,
    bridge: remote::bridge(project)?,
    error,
  })
}

#[tauri::command]
pub async fn pipeline_index(app: AppHandle, project_id: String) -> Result<Index, String> {
  let p = project(&project_id)?;
  runner::follow(&app, &p, Files::of(&p));
  index(&p, &Files::of(&p))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unfinished {
  project_id: String,
  run: Run,
}

/// The runs that are under way or wait for someone, in every project.
#[tauri::command]
pub async fn pipeline_unfinished() -> Vec<Unfinished> {
  let projects = store::get_state().projects.into_iter().filter(|p| project(&p.id).is_ok());
  projects
    .filter_map(|p| Some(Unfinished { run: Files::of(&p).unfinished().ok().flatten()?, project_id: p.id }))
    .collect()
}

/// None means a transition, a different process, or a worker that finished:
/// reread history. Output never changes the revision used to authorize an action.
#[tauri::command]
pub async fn pipeline_activity(project_id: String, id: String, updated_at: String) -> Result<Option<Activity>, String> {
  project(&project_id)?;
  Ok(runner::activity(&project_id, &id, &updated_at))
}

/// Ask GitHub and Azure DevOps now about what waits on them.
#[tauri::command]
pub fn pipeline_look() {
  runner::look();
}

/// Whether the app has changed since the version run `id` publishes.
#[tauri::command]
pub async fn pipeline_changed(project_id: String, id: String) -> Result<bool, String> {
  let p = project(&project_id)?;
  let files = Files::of(&p);
  let run = files.runs()?.into_iter().find(|run| run.id == id).ok_or_else(|| problem("stale"))?;
  changed(&p, &files, &run).await
}

async fn changed(p: &StudioProject, files: &Files, run: &Run) -> Result<bool, String> {
  if run.plan.has_local_steps() {
    // What can't be published anymore changed.
    return Ok(
      source::inspect(p, files, &run.plan, None).await.map_or(true, |(now, _)| now.digest != run.source.digest),
    );
  }
  let now = source::location(p).await?;
  Ok(now.dirty || now.revision != run.source.revision)
}

#[tauri::command]
pub async fn pipeline_catalog(project_id: String) -> Result<local::Catalog, String> {
  let p = project(&project_id)?;
  local::catalog(&p, &Files::of(&p)).await
}

#[tauri::command]
pub async fn pipeline_workspaces(project_id: String) -> Result<crate::types::FabricWorkspacesResult, String> {
  let p = own_project(&project_id)?;
  let _auth = crate::commands::auth::rayfin_auth_read().await;
  let root = Path::new(&p.path);
  let account = workspace::account(root).await?;
  workspace::list(root, &account).await
}

#[tauri::command]
pub async fn pipeline_workspace_apps(
  project_id: String,
  workspace_id: String,
) -> Result<Vec<crate::commands::fabric::WorkspaceApp>, String> {
  let p = own_project(&project_id)?;
  let protected = || Ok::<_, String>(files::route(&Files::of(&p).plans()?.1, &workspace_id).is_some());
  if !model::guid(&workspace_id) || (store::pipeline_providers_enabled() && protected()?) {
    return Err(problem("target"));
  }
  let _auth = crate::commands::auth::rayfin_auth_read().await;
  workspace::apps(Path::new(&p.path), &workspace_id).await
}

#[tauri::command]
pub async fn pipeline_select(project_id: String, id: Option<String>, revision: String) -> Result<Index, String> {
  let p = own_project(&project_id)?;
  let files = Files::of(&p);
  let _lock = files.lock()?;
  files.select(id.as_deref(), &revision)?;
  REVIEWS.lock().unwrap().remove(&project_id);
  index(&p, &files)
}

/// Go on without the pipelines saved on this computer when they can't be read.
#[tauri::command]
pub async fn pipeline_start_over(project_id: String) -> Result<Index, String> {
  let p = project(&project_id)?;
  let files = Files::of(&p);
  let _lock = files.lock()?;
  files.start_over()?;
  index(&p, &files)
}

fn change(app: &AppHandle, id: &str, key: &str, entry: Option<Saved>, revision: &str) -> Result<Index, String> {
  let p = project(id)?;
  let files = Files::of(&p);
  let shared = match &entry {
    Some(saved) => saved.scope == Scope::Shared,
    None => files.plans()?.1.iter().any(|saved| saved.plan.id == key && saved.scope == Scope::Shared),
  };
  // A shared plan is one of the project's files, which a chat turn may be working on.
  let _lease = if shared { Some(app.state::<AppState>().mutations.deploy(id)?) } else { None };
  let _lock = files.lock()?;
  if let Some(saved) = &entry {
    if saved.plan.has_remote_steps() && !store::pipeline_providers_enabled() {
      return Err(problem("providers"));
    }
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

/// The run `replaces` names, when it's the one in the way. Fails when another one is, or while
/// that one works.
fn in_the_way(files: &Files, replaces: Option<&str>) -> Result<Option<Run>, String> {
  match files.unfinished()? {
    Some(run) if run.status.executing() || replaces != Some(run.id.as_str()) => Err(problem("busy")),
    run => Ok(run),
  }
}

/// Find out what running `plan` now would do: what `Start` then agrees to.
async fn prepare(
  host: &dyn Host,
  p: &StudioProject,
  files: &Files,
  plan: Plan,
  from_publish: bool,
  replaces: Option<String>,
  on_check: &Channel<Check>,
) -> Result<Prepared, String> {
  plan.validate()?;
  if plan.has_remote_steps() && !host.providers() {
    return Err(problem("providers"));
  }
  remote::verify_team(p, &plan)?;
  let (version, saved) = files.plans()?;
  if from_publish && publish_plan(&saved, p, files.selected_id()?.as_deref()) != Some(&plan) {
    return Err(problem("stale"));
  }
  if host.providers() {
    files::allow_targets(&saved, &plan)?;
  }
  in_the_way(files, replaces.as_deref())?;
  Check::Source.send(on_check);
  let (source, scripts) = {
    // Not in the middle of a chat turn's edits.
    let _lease = host.leases().deploy(&p.id)?;
    // An app opened from disk may not have a history yet.
    let _ = version_history::ensure_project_tracked(p).await;
    source::inspect(p, files, &plan, None).await?
  };
  let source = remote::preflight(source, &plan, on_check).await?;
  if let Some(binding) = &p.team {
    let ws = store::find_team_workspace(&binding.workspace_id).ok_or_else(|| problem("team"))?;
    if binding.folder != source.folder || !source.repo.as_ref().is_some_and(|name| name.eq_ignore_ascii_case(&ws.repo))
    {
      return Err(problem("team"));
    }
  }
  let (identity, destinations) = local::preflight(host, files, p, &plan, on_check).await?;
  let account = identity.as_ref().map(Identity::label);
  let review = Review { ticket: Uuid::new_v4().to_string(), source, account, scripts, destinations };
  Ok(Prepared { at: Instant::now(), path: p.path.clone(), plan, review, identity, version, replaces })
}

#[tauri::command]
pub async fn pipeline_review(
  app: AppHandle,
  project_id: String,
  plan: Plan,
  from_publish: Option<bool>,
  replaces: Option<String>,
  on_check: Channel<Check>,
) -> Result<Review, String> {
  let p = project(&project_id)?;
  let host = Fabricator::new(&app);
  let prepared = prepare(&host, &p, &Files::of(&p), plan, from_publish == Some(true), replaces, &on_check).await?;
  let review = prepared.review.clone();
  let mut reviews = REVIEWS.lock().unwrap();
  reviews.retain(|_, entry| entry.at.elapsed() < REVIEWED_FOR);
  reviews.insert(project_id, prepared);
  Ok(review)
}

/// Whether whoever starts `prepared` agreed to all of it.
fn agreed(prepared: &Prepared, scripts: bool, replacements: &[App]) -> Result<(), String> {
  if !prepared.review.scripts.is_empty() && !scripts {
    return Err(problem("consent"));
  }
  workspace::check_replacements(&prepared.review.destinations, replacements)
}

/// Make the run `prepared` describes, with its own copy of the source, as long as everything is
/// still as reviewed.
async fn begin(
  host: &dyn Host,
  p: &StudioProject,
  files: &Files,
  prepared: Prepared,
  on_check: &Channel<Check>,
) -> Result<Run, String> {
  let replaced = in_the_way(files, prepared.replaces.as_deref())?;
  if files.plans()?.0 != prepared.version {
    return Err(problem("stale"));
  }
  let _lease = host.leases().deploy(&p.id)?;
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
    Check::Source.send(on_check);
    let (now, scripts) = source::inspect(p, files, &run.plan, dest).await?;
    let now = remote::preflight(now, &run.plan, on_check).await?;
    if now != run.source || scripts != prepared.review.scripts {
      return Err(problem("stale"));
    }
    if run.plan.targets().any(|t| t.first_publish.is_some()) {
      let (identity, destinations) = local::preflight(host, files, p, &run.plan, on_check).await?;
      if identity != run.identity || destinations != run.destinations {
        return Err(problem("stale"));
      }
    }
    save_version(p, files, &mut run).await;
    if let Some(mut old) = replaced {
      old.status = Status::Stopped;
      files.save_run(&mut old)?;
      runner::clean_up(files, &old.id);
    }
    files.save_run(&mut run)
  }
  .await;
  if let Err(e) = ready {
    runner::clean_up(files, &run.id);
    return Err(e);
  }
  Ok(run)
}

/// Save the edits `run` publishes as a version, like an ordinary publish does, so the app's
/// history has what's live. If that can't be done, the run goes on all the same.
async fn save_version(p: &StudioProject, files: &Files, run: &mut Run) {
  if !run.source.dirty {
    return;
  }
  match version_history::save_version(&files.root, &format!("Publish {} ({})", p.name, now_iso())).await {
    Ok(None) => {}
    Ok(Some(_)) => match source::inspect(p, files, &run.plan, None).await {
      // Someone can edit the files outside Fabricator at any time.
      Ok((saved, _)) if saved.digest == run.source.digest => {
        run.source.revision = saved.revision;
        run.source.dirty = saved.dirty;
      }
      _ => log::warn!("The app changed while a version of it was saved before publishing"),
    },
    Err(e) => log::warn!("Couldn't save a version before publishing: {e}"),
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
  let as_reviewed = |e: &Prepared| e.review.ticket == ticket && e.path == p.path && e.at.elapsed() < REVIEWED_FOR;
  let prepared = REVIEWS.lock().unwrap().remove(&project_id).filter(as_reviewed).ok_or_else(|| problem("stale"))?;
  agreed(&prepared, allow_scripts, &replacements.unwrap_or_default())?;
  let host = Fabricator::new(&app);
  let files = Files::of(&p);
  let lock = files.lock()?;
  let run = begin(&host, &p, &files, prepared, &on_check).await?;
  host.saved(&p.id, &run);
  runner::launch(app, p, files, run.clone(), Go::default(), lock);
  Ok(run)
}

fn latest(files: &Files, id: &str) -> Result<Run, String> {
  files.runs()?.into_iter().next().filter(|r| r.id == id).ok_or_else(|| problem("stale"))
}

/// Change run `id` as asked, if it's still how the window showed it.
fn act(
  host: &dyn Host,
  p: &StudioProject,
  files: &Files,
  id: &str,
  action: Action,
  task: Option<usize>,
  updated_at: &str,
) -> Result<Run, String> {
  let mut run = latest(files, id)?;
  if run.updated_at != updated_at {
    return Err(problem("stale"));
  }
  runner::recover(&mut run);
  if action != Action::Stop {
    run.plan.validate()?;
    runner::allowed(host, p, files, &run)?;
  }
  runner::transition(&mut run, action, task)?;
  if let (Action::Done, Some(index)) = (action, task) {
    local::published_after_all(host, p, files, &mut run, index)?;
  }
  files.save_run(&mut run)?;
  host.saved(&p.id, &run);
  if run.status == Status::Stopped {
    runner::clean_up(files, id);
  }
  Ok(run)
}

#[tauri::command]
pub async fn pipeline_action(
  app: AppHandle,
  project_id: String,
  id: String,
  action: Action,
  task: Option<usize>,
  updated_at: String,
) -> Result<Run, String> {
  let p = project(&project_id)?;
  let files = Files::of(&p);
  if action == Action::Stop && runner::end(&project_id, &id) {
    return latest(&files, &id);
  }
  let lock = files.lock()?;
  let run = act(&Fabricator::new(&app), &p, &files, &id, action, task, &updated_at)?;
  if run.status != Status::Stopped {
    let forced = task.filter(|_| action == Action::Force);
    runner::launch(app, p, files, run.clone(), Go { forced, watching: false }, lock);
  }
  Ok(run)
}
