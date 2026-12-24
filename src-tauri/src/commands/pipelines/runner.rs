//! Carries runs out: one action after the other, until a run is over or needs someone.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::ErrorKind;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use once_cell::sync::Lazy;
use serde::Deserialize;
use tauri::AppHandle;
use tokio::time::Instant;

use crate::commands::util::now_iso;
use crate::services::{project_locks, store};
use crate::types::StudioProject;

use super::files::{self, Files};
use super::host::{Fabricator, Host};
use super::model::{Mode, Run, Status, Step, Task};
use super::progress::{Activity, Phase, Worker};
use super::remote::Setback;
use super::{local, problem, remote};

/// The runs this window carries out, by their ID.
static WORKERS: Lazy<Mutex<HashMap<String, Arc<Worker>>>> = Lazy::new(Default::default);

/// How a run goes on.
#[derive(Clone, Copy, Default)]
pub struct Go {
  /// The action that may delete data where it publishes, as agreed to for this attempt.
  pub forced: Option<usize>,
  /// Fabricator picked the run up by itself: it follows what was started, and starts nothing.
  pub watching: bool,
}

/// What an action works with.
pub struct Job<'a> {
  pub host: &'a dyn Host,
  pub project: &'a StudioProject,
  pub files: &'a Files,
  pub worker: &'a Arc<Worker>,
}

impl Job<'_> {
  pub fn save(&self, run: &mut Run) -> Result<(), String> {
    self.files.save_run(run)?;
    self.host.saved(&self.project.id, run);
    Ok(())
  }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
  Stop,
  Continue,
  /// Publish although that deletes data there.
  Force,
  /// Try what failed again.
  Retry,
  Resume,
  /// Try again what may have worked the last time.
  Again,
  /// It did get published.
  Done,
  /// Go on without this destination.
  Skip,
}

/// Change `run` as `action` asks, for the runner to go on with. `task` is the action it's about,
/// for the ones that need a decision.
pub fn transition(run: &mut Run, action: Action, task: Option<usize>) -> Result<(), String> {
  let stale = || problem("stale");
  if run.status.finished() {
    return Err(stale());
  }
  if action == Action::Stop {
    run.status = Status::Stopped;
    return Ok(());
  }
  if run.status.executing() {
    return Err(stale());
  }
  match action {
    Action::Continue => {
      let task = run.tasks.iter_mut().find(|t| t.status == Status::Paused).ok_or_else(stale)?;
      task.settle(Status::Succeeded);
    }
    Action::Retry => {
      let mut failed = run.tasks.iter_mut().filter(|t| t.status == Status::Failed).peekable();
      failed.peek().ok_or_else(stale)?;
      // Keep a remote ID: a retry polls that run, never starts another one.
      failed.for_each(Task::requeue);
    }
    Action::Resume if run.status == Status::Interrupted => {}
    Action::Force | Action::Again | Action::Done | Action::Skip => {
      let task = task.and_then(|index| run.tasks.get_mut(index)).ok_or_else(stale)?;
      let publish = matches!(run.plan.steps[task.step], Step::Publish { .. });
      match (action, task.status) {
        (Action::Force, Status::Destructive) | (Action::Again, Status::Uncertain) => task.requeue(),
        (Action::Done, Status::Uncertain) if publish => {
          task.detail = None;
          task.phase = None;
          task.settle(Status::Succeeded);
        }
        (Action::Skip, Status::Failed | Status::Uncertain | Status::Destructive) if publish => {
          task.settle(Status::Skipped)
        }
        _ => return Err(stale()),
      }
    }
    _ => return Err(stale()),
  }
  run.error = None;
  run.status = Status::Running;
  Ok(())
}

/// Sort out a run nothing carries out anymore, though it says so: Fabricator closed.
pub fn recover(run: &mut Run) {
  if !run.status.executing() {
    return;
  }
  run.status = Status::Interrupted;
  for task in run.tasks.iter_mut().filter(|t| t.status == Status::Running) {
    if task.remote_id.is_some() {
      task.status = Status::Waiting;
    } else if task.phase == Some(Phase::Activate) {
      // It's live, but not the app that preview and Share use.
      task.phase = None;
      task.detail = Some(problem("activate"));
      task.settle(Status::Succeeded);
    } else if task.phase.is_some_and(Phase::leaves_a_mark) {
      task.status = Status::Uncertain;
      task.detail = Some(problem("cutOff"));
      run.status = Status::Uncertain;
    } else {
      task.requeue();
    }
  }
  if run.next() == Err(Status::Succeeded) {
    run.status = Status::Succeeded;
  }
}

/// Whether going on with `task` starts something, rather than follow what was started.
fn starts(run: &Run, index: usize) -> bool {
  let task = &run.tasks[index];
  match &run.plan.steps[task.step] {
    Step::Pause { .. } | Step::Workflow { mode: Mode::Follow, .. } => false,
    Step::Review { .. } | Step::Workflow { .. } => task.remote_id.is_none(),
    Step::Publish { .. } | Step::Script { .. } => true,
  }
}

/// The project as it is now, as long as the run may go on in it.
pub fn allowed(host: &dyn Host, p: &StudioProject, files: &Files, run: &Run) -> Result<StudioProject, String> {
  let workspace = |p: &StudioProject| p.team.as_ref().map(|b| b.workspace_id.clone());
  let current = host.project(&p.id)?;
  if current.path != p.path || workspace(&current) != workspace(p) {
    return Err(problem("stale"));
  }
  if run.plan.has_remote_steps() && !host.providers() {
    return Err(problem("providers"));
  }
  remote::verify_team(&current, &run.plan)?;
  if host.providers() {
    files::allow_targets(&files.plans()?.1, &run.plan)?;
  }
  Ok(current)
}

/// How long until the provider is asked again, `quiet` since it last had news.
fn between(quiet: Duration) -> Duration {
  Duration::from_secs(match quiet.as_secs() {
    0..120 => 10,
    120..900 => 30,
    _ => 60,
  })
}

/// Wait until it's time to ask the provider again, or until there's a reason to ask now. False
/// when the project opened in another window, which takes over a run nobody in this one started.
async fn wait(job: &Job<'_>, quiet: Duration, watching: bool) -> bool {
  let until = Instant::now() + between(quiet);
  loop {
    tokio::select! {
      () = tokio::time::sleep_until(until) => return true,
      () = job.worker.stop.wait_cancelled() => return true,
      () = job.worker.look.notified() => return true,
      () = tokio::time::sleep(Duration::from_secs(2)), if watching => {
        if job.host.elsewhere(&job.project.id) {
          return false;
        }
      }
    }
  }
}

/// Carry out `run` until it's over or needs someone, and save how it stands. False when it's left
/// as it is, because Fabricator closes or another window takes over.
pub async fn carry_out(
  host: &dyn Host,
  p: &StudioProject,
  files: &Files,
  run: &mut Run,
  go: Go,
  worker: &Arc<Worker>,
) -> bool {
  match drive(host, p, files, run, go, worker).await {
    Ok(true) => {}
    Ok(false) => return false,
    Err(error) => {
      log::error!("A publish pipeline can't go on: {error}");
      run.error = Some(error);
      recover(run);
    }
  }
  if let Err(e) = files.save_run(run) {
    log::error!("Couldn't save how a publish pipeline ended: {e}");
  }
  if run.status.finished() {
    clean_up(files, &run.id);
  }
  true
}

async fn drive(
  host: &dyn Host,
  p: &StudioProject,
  files: &Files,
  run: &mut Run,
  go: Go,
  worker: &Arc<Worker>,
) -> Result<bool, String> {
  let mut copy = None;
  let mut news = Instant::now();
  loop {
    if worker.stop.is_cancelled() {
      run.status = Status::Stopped;
      return Ok(!worker.left());
    }
    let index = match run.next() {
      Ok(index) => index,
      Err(status) => {
        run.status = status;
        return Ok(true);
      }
    };
    if go.watching && starts(run, index) {
      run.status = Status::Interrupted;
      return Ok(true);
    }
    let project = allowed(host, p, files, run)?;
    let job = Job { host, project: &project, files, worker };
    let step = &run.plan.steps[run.tasks[index].step];
    if matches!(step, Step::Pause { .. }) {
      let task = &mut run.tasks[index];
      task.status = Status::Paused;
      task.started_at = Some(now_iso());
      run.status = Status::Paused;
      return Ok(true);
    }
    let local = step.local();
    if !local {
      // A wait can take days, and most plans have nothing to do here after it.
      copy = None;
    }
    if run.tasks[index].status == Status::Queued {
      let phase = Phase::first(step, run.tasks[index].remote_id.is_some());
      let revision = run.remote_ref().1.to_owned();
      run.tasks[index].start(phase, revision);
      run.status = Status::Running;
      job.save(run)?;
    }
    let before = run.tasks[index].clone();
    worker.watch(run, index);
    let result = if local {
      let force = go.forced == Some(index);
      local::execute(&job, run, index, force, &mut copy).await.map_err(Setback::from).map(|note| {
        let task = &mut run.tasks[index];
        task.status = Status::Succeeded;
        task.detail = note;
      })
    } else {
      remote::advance(&job, run, index).await
    };
    let phase = worker.finish();
    if worker.left() {
      return Ok(false);
    }
    let task = &mut run.tasks[index];
    match result {
      Ok(()) if task.status == Status::Succeeded => task.phase = None,
      Ok(()) => {}
      Err(e) if e.away && task.status != Status::Uncertain => remote::waiting(task, Phase::Reconnect),
      Err(e) => {
        task.phase = phase;
        if e.message == problem("stopped") {
          task.status = Status::Stopped;
        } else if !matches!(task.status, Status::Uncertain | Status::Destructive) {
          task.status = Status::Failed;
        }
        task.detail = Some(e.message);
      }
    }
    if task.status == Status::Waiting {
      if *task != before || run.status != Status::Waiting {
        run.status = Status::Waiting;
        job.save(run)?;
        news = Instant::now();
      }
      worker.watch(run, index);
      if !wait(&job, news.elapsed(), go.watching).await {
        return Ok(false);
      }
      continue;
    }
    task.settle(task.status);
    run.status = Status::Running;
    let ended = task.status != Status::Stopped;
    job.save(run)?;
    if ended {
      host.ended(&project, run, index);
    }
  }
}

/// Delete the reviewed source of a run that's over.
pub fn clean_up(files: &Files, id: &str) {
  if let Err(e) = files.snapshot(id).and_then(|dir| match fs::remove_dir_all(dir) {
    Err(e) if e.kind() != ErrorKind::NotFound => Err(e.to_string()),
    _ => Ok(()),
  }) {
    log::warn!("Couldn't delete the source of a publish pipeline's run: {e}");
  }
}

/// A run among those this window carries out, until it's dropped.
struct Listed(String);

impl Listed {
  fn new(id: &str, worker: Arc<Worker>) -> Self {
    WORKERS.lock().unwrap().insert(id.to_owned(), worker);
    Self(id.to_owned())
  }
}

impl Drop for Listed {
  fn drop(&mut self) {
    WORKERS.lock().unwrap().remove(&self.0);
  }
}

/// Keeps a project open in this window, where its run can be ended, until it's dropped.
struct KeptOpen(String);

impl KeptOpen {
  fn new(project_id: &str) -> Option<Self> {
    project_locks::shared().take(project_id).ok().map(|()| Self(project_id.to_owned()))
  }
}

impl Drop for KeptOpen {
  fn drop(&mut self) {
    project_locks::shared().give(&self.0);
  }
}

/// Carry out `run` in the background. `lock` is the project's run lock.
pub fn launch(app: AppHandle, p: StudioProject, files: Files, mut run: Run, go: Go, lock: File) {
  let worker = Arc::new(Worker::new(p.id.clone(), run.plan.has_remote_steps()));
  let listed = Listed::new(&run.id, worker.clone());
  tauri::async_runtime::spawn(async move {
    let open = if go.watching { None } else { KeptOpen::new(&p.id) };
    let host = Fabricator::new(&app);
    let ours = carry_out(&host, &p, &files, &mut run, go, &worker).await;
    drop((listed, lock, open));
    if ours {
      host.saved(&p.id, &run);
    }
  });
}

/// Go on following a run that waited on GitHub or Azure DevOps when Fabricator closed. One that
/// was in the middle of something else gets sorted out.
pub fn follow(app: &AppHandle, p: &StudioProject, files: Files) {
  let under_way = || files.unfinished().ok().flatten().filter(|run| run.status.executing());
  if under_way().is_none() {
    return;
  }
  // Someone holds it while the run goes on.
  let Ok(lock) = files.lock() else { return };
  let Some(mut run) = under_way() else { return };
  recover(&mut run);
  if store::pipeline_providers_enabled() && run.next().is_ok_and(|index| !starts(&run, index)) {
    launch(app.clone(), p.clone(), files, run, Go { watching: true, ..Default::default() }, lock);
    return;
  }
  if let Err(e) = files.save_run(&mut run) {
    log::error!("Couldn't save an interrupted publish pipeline: {e}");
  }
  if run.status.finished() {
    clean_up(&files, &run.id);
  }
  drop(lock);
  Fabricator::new(app).saved(&p.id, &run);
}

fn workers() -> Vec<Arc<Worker>> {
  WORKERS.lock().unwrap().values().cloned().collect()
}

/// What the current action of run `id` does right now.
pub fn activity(project_id: &str, id: &str, updated_at: &str) -> Option<Activity> {
  let worker = WORKERS.lock().unwrap().get(id).cloned();
  worker.filter(|w| w.project_id == project_id).and_then(|w| w.activity(updated_at))
}

/// End run `id`, if this window carries it out.
pub fn end(project_id: &str, id: &str) -> bool {
  let worker = WORKERS.lock().unwrap().get(id).filter(|w| w.project_id == project_id).cloned();
  worker.inspect(|w| w.stop.cancel()).is_some()
}

/// End what runs in a project.
pub fn end_in(project_id: &str) {
  workers().iter().filter(|w| w.project_id == project_id).for_each(|w| w.stop.cancel());
}

/// Ask GitHub and Azure DevOps now about everything that waits on them.
pub fn look() {
  workers().iter().for_each(|w| w.look.notify_one());
}

/// Steps on GitHub and Azure DevOps got turned off: end the runs that have any.
pub fn end_remote() {
  workers().iter().filter(|w| w.remote).for_each(|w| w.stop.cancel());
}

/// Fabricator closes: leave the runs as they are, for the next start to sort out, and nothing of
/// theirs behind.
pub fn leave_all() {
  workers().iter().for_each(|w| w.leave());
}

/// Whether this window carries out a run in a project.
pub fn active(project_id: &str) -> bool {
  workers().iter().any(|w| w.project_id == project_id)
}

/// The plan with a step running on this computer now, in project `id` or in any: closing
/// Fabricator would cut it off.
pub fn working(id: Option<&str>) -> Option<String> {
  workers().iter().filter(|w| id.is_none_or(|id| w.project_id == id)).find_map(|w| w.working())
}
