//! Kaizen (experimental; `ExperimentFlags::kaizen`): how a published app is
//! used and where it fails, read from its telemetry, and what Copilot suggests
//! to do about it.
//!
//! * [`spec`] is the app's own say in it: a GitHub Agentic Workflows file.
//! * [`signals`] reads the telemetry, with no AI, and tells what changed.
//! * Copilot looks at the numbers and the code in a read-only session, and
//!   reports through [`tools`], which check what it cites.
//! * [`schedule`] starts runs while Fabricator is open. Those skip Copilot when
//!   nothing notable changed.
//!
//! Nothing changes the app: the user sends a suggestion to chat, or dismisses it.

mod model;
mod prompt;
mod saved;
mod schedule;
mod signals;
mod spec;
mod tools;

use std::collections::HashMap;
use std::fs::File;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{Local, Utc};
use once_cell::sync::Lazy;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::advisor::{self, Activity, DrainEnd, RunCtx, Sandbox, TextAcc};
use crate::commands::{deploy, rayfin_version};
use crate::services::copilot::ModelChoice;
use crate::services::exec::CancelToken;
use crate::services::{rayfin_sdk, store, team};
use crate::state::AppState;
use crate::types::StudioProject;

use model::{
  KaizenEnvelope, KaizenEvent, KaizenState, Outcome, Problem, ProblemKind, Run, Setup, Signals, SpecView, Status,
  Trigger,
};
use saved::{iso, Memory};
use signals::{Row, Telemetry};
use spec::{Patch, Spec};

pub use schedule::watch;

/// Matches `IpcChannels.kaizenEvent`.
const EVENT: &str = "kaizen:event";
/// How long Copilot can look at an app.
const REVIEW_TIMEOUT_MS: u64 = 10 * 60_000;
const TELEMETRY_PACKAGE: &str = "@microsoft/rayfin-telemetry";
/// Copilot reads the app's files and nothing else: what it's shown comes from
/// the app's users, who mustn't be able to send it anywhere.
const SANDBOX: Sandbox = Sandbox { url_hosts: &[], read_only_mcp: false };

/// The runs in this window, by project.
static RUNNING: Lazy<Mutex<HashMap<String, CancelToken>>> = Lazy::new(Default::default);

fn running() -> MutexGuard<'static, HashMap<String, CancelToken>> {
  RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether Copilot works for Kaizen, so its sign-in shouldn't change.
pub(crate) fn busy() -> bool {
  !running().is_empty()
}

/// The experiment was turned off: stop what runs.
pub(crate) fn turned_off() {
  running().values().for_each(CancelToken::cancel);
}

/// Stop the project's run, and wait until nothing of it works in the folder.
pub(crate) async fn end(id: &str) {
  if !kaizen_cancel(id.to_string()) {
    return;
  }
  for _ in 0..100 {
    if !running().contains_key(id) {
      return;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  log::warn!("Kaizen still works in the project {id}");
}

/// The project was removed: stop its run and drop what's kept of it.
pub(crate) fn forget(id: &str) {
  if let Some(token) = running().get(id) {
    token.cancel();
  }
  saved::shared().forget(id);
}

/// An app's turn to run, in this window and across them, until it's dropped.
struct Turn {
  id: String,
  token: CancelToken,
  _file: Option<File>,
}

impl Drop for Turn {
  fn drop(&mut self) {
    running().remove(&self.id);
  }
}

fn begin(id: &str) -> Result<Turn, String> {
  let mut running = running();
  if running.contains_key(id) {
    return Err(t!("commands.kaizen.running"));
  }
  let file = saved::shared().begin(id).ok_or_else(|| t!("commands.kaizen.elsewhere"))?;
  let token = CancelToken::new();
  running.insert(id.to_string(), token.clone());
  Ok(Turn { id: id.to_string(), token, _file: file })
}

/// What a run needs from the rest of Fabricator. Tests stand in for it.
#[async_trait]
trait Host: Telemetry {
  /// Have Copilot look, reporting through `ctx`.
  async fn review(&self, prompt: String, ctx: Arc<tools::Context>) -> Result<(), Problem>;
  fn tell(&self, event: KaizenEvent);
}

struct Fabricator {
  app: AppHandle,
  project: StudioProject,
  token: CancelToken,
}

#[async_trait]
impl Telemetry for Fabricator {
  async fn query(&self, kql: &str, days: u32, max_rows: u32) -> Result<Vec<Row>, Problem> {
    signals::ask(Path::new(&self.project.path), &self.token, kql, days, max_rows).await
  }
}

#[async_trait]
impl Host for Fabricator {
  async fn review(&self, prompt: String, ctx: Arc<tools::Context>) -> Result<(), Problem> {
    session(&self.app.state::<AppState>(), &self.project.path, &self.token, prompt, ctx).await
  }

  fn tell(&self, event: KaizenEvent) {
    let _ = self.app.emit(EVENT, KaizenEnvelope { project_id: self.project.id.clone(), event });
  }
}

/// Copilot's session: it reads `root`'s files and reports through `ctx`.
async fn session(
  state: &AppState,
  root: &str,
  token: &CancelToken,
  prompt: String,
  ctx: Arc<tools::Context>,
) -> Result<(), Problem> {
  let defaults = store::get_settings().chat_defaults.unwrap_or_default();
  let run = RunCtx {
    copilot: &state.copilot,
    byok: &state.byok,
    root,
    choice: ModelChoice::new(defaults.model, defaults.effort, defaults.auto_tier, defaults.context_tier),
    token,
  };
  let mut opts = advisor::sandboxed_options(root, SANDBOX);
  let tell = ctx.tell.clone();
  opts.tools = tools::all(ctx);
  let (mut text, mut activity) = (TextAcc::default(), Activity::default());
  let end = advisor::one_shot(&run, opts, prompt, REVIEW_TIMEOUT_MS, |event, data| {
    if let Some(tool) = activity.feed(event, data) {
      tell(KaizenEvent::Activity { tool: Box::new(tool) });
    }
    text.feed(event, data);
    advisor::is_terminal(event)
  })
  .await
  .map_err(|e| Problem::with(ProblemKind::Copilot, e))?;
  match (end, text.errored) {
    (DrainEnd::Cancelled, _) => Err(Problem::new(ProblemKind::Stopped)),
    (_, Some(error)) => Err(Problem::with(ProblemKind::Copilot, error)),
    (DrainEnd::TimedOut, _) => Err(Problem::with(ProblemKind::Copilot, t!("commands.kaizen.timedOut"))),
    _ => Ok(()),
  }
}

/// One run's work, filling in `run` and the numbers it read as it goes.
async fn work(
  host: &Arc<dyn Host>,
  memory: &Memory,
  (id, root): (&str, &Path),
  token: &CancelToken,
  run: &mut Run,
  read: &mut Option<Signals>,
) -> Result<Outcome, Problem> {
  let spec = spec::read(root).unwrap_or_else(|| Ok(Spec::default()));
  let spec = spec.map_err(|e| Problem::with(ProblemKind::Spec, e))?;
  let signals = signals::collect(&**host, token, |source| host.tell(KaizenEvent::Reading { source })).await?;
  *read = Some(signals.clone());
  if !signals.active() {
    return Ok(Outcome::NoActivity);
  }
  let known = memory.read(id).map_err(|e| Problem::with(ProblemKind::Failed, e))?;
  if let Some(reviewed) = &known.reviewed {
    run.changes = signals::notable(reviewed, &signals, &known.awaited());
    if run.trigger == Trigger::Schedule && run.changes.is_empty() {
      return Ok(Outcome::Quiet);
    }
  }
  if run.trigger == Trigger::Schedule {
    let noted = memory.update(id, |saved| saved.asked(Utc::now()));
    noted.map_err(|e| Problem::with(ProblemKind::Failed, e))?;
  }
  host.tell(KaizenEvent::Reviewing);
  let prompt = prompt::review(&prompt::Brief {
    instructions: &spec.instructions,
    max: spec.max,
    signals: &signals,
    untracked: signals.empty.contains(&signals::Source::Pages) && !tracks_pages(root),
    changes: &run.changes,
    earlier: &known.suggestions,
    language: crate::i18n::language_name(),
  });
  let (telemetry, teller) = (host.clone(), host.clone());
  let (keeper, app) = (memory.clone(), id.to_string());
  let tell = move |event: KaizenEvent| {
    // Kept right away, so the user can act on it while the run goes on.
    if let KaizenEvent::Suggestion { suggestion } = &event {
      if let Err(e) = keeper.update(&app, |saved| saved.add(vec![(**suggestion).clone()])) {
        log::warn!("couldn't keep Kaizen's suggestion yet: {e}");
      }
    }
    teller.tell(event);
  };
  let ctx = Arc::new(tools::Context {
    root: root.to_path_buf(),
    signals,
    earlier: known.suggestions,
    max: spec.max,
    telemetry,
    tell: Arc::new(tell),
    log: Default::default(),
  });
  let ended = host.review(prompt, ctx.clone()).await;
  let log = std::mem::take(&mut *ctx.log.lock().unwrap());
  let reported = log.done || !log.found.is_empty();
  run.summary = log.summary;
  run.added = log.added;
  // Each was checked by itself, so they count even when the run was cut short.
  if let Err(e) = memory.update(id, |saved| saved.add(log.found)) {
    return Err(Problem::with(ProblemKind::Failed, e));
  }
  ended?;
  if reported {
    Ok(Outcome::Reviewed)
  } else {
    Err(Problem::with(ProblemKind::Copilot, t!("commands.kaizen.noReport")))
  }
}

async fn go(host: Arc<dyn Host>, memory: &Memory, app: (&str, &Path), trigger: Trigger, token: &CancelToken) -> Run {
  let started = Instant::now();
  host.tell(KaizenEvent::Started { trigger });
  let mut run = Run {
    id: uuid::Uuid::new_v4().to_string(),
    at: iso(Utc::now()),
    trigger,
    outcome: Outcome::Failed,
    duration_ms: 0,
    problem: None,
    summary: None,
    added: 0,
    changes: Vec::new(),
  };
  let mut read = None;
  match work(&host, memory, app, token, &mut run, &mut read).await {
    Ok(outcome) => run.outcome = outcome,
    Err(problem) => {
      log::info!("Kaizen's run stopped: {:?}", problem.kind);
      run.problem = Some(problem);
    }
  }
  run.duration_ms = started.elapsed().as_millis() as u64;
  if let Err(e) = memory.update(app.0, |saved| saved.finish(run.clone(), read)) {
    log::warn!("couldn't keep Kaizen's run: {e}");
  }
  run
}

/// Run `project`'s Kaizen in its `turn`, and tell the window once it's over.
async fn start_run(app: &AppHandle, project: &StudioProject, trigger: Trigger, turn: Turn) -> Run {
  let host = Arc::new(Fabricator { app: app.clone(), project: project.clone(), token: turn.token.clone() });
  let memory = saved::shared();
  let run = go(host.clone(), &memory, (&project.id, Path::new(&project.path)), trigger, &turn.token).await;
  if store::find_project(&project.id).is_none() {
    memory.forget(&project.id);
  }
  // The window reads the state again when it hears this, and nothing runs by then.
  drop(turn);
  host.tell(KaizenEvent::Done { run: Box::new(run.clone()) });
  run
}

/// The project, if Kaizen can work on it.
fn project(id: &str) -> Result<StudioProject, String> {
  if !store::kaizen_enabled() {
    return Err(t!("commands.kaizen.off"));
  }
  let project = store::find_project(id).ok_or_else(|| t!("commands.shared.projectNotFound"))?;
  if team::is_team_project(&project) {
    return Err(t!("commands.kaizen.team"));
  }
  Ok(project)
}

/// Rayfin's CLI can read telemetry from 2.0 on.
fn reads_telemetry(version: &str) -> bool {
  semver::Version::parse(version).is_ok_and(|version| version.major >= 2)
}

fn telemetry_on(root: &Path) -> bool {
  let folder = root.join("rayfin");
  let text = std::fs::read_to_string(folder.join("rayfin.yml")).or_else(|_| std::fs::read_to_string(folder.join("rayfin.yaml")));
  let Ok(text) = text else { return false };
  let settings: serde_yaml::Value = serde_yaml::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_default();
  settings["services"]["telemetry"]["enabled"].as_bool() == Some(true)
}

/// Whether a package of the app uses Rayfin's telemetry for the browser, which
/// reports its page views and events.
fn tracks_pages(root: &Path) -> bool {
  let mut packages = rayfin_sdk::workspace_dirs(root);
  packages.push(root.to_path_buf());
  packages.iter().any(|dir| {
    let text = std::fs::read_to_string(dir.join("package.json")).unwrap_or_default();
    let package: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    ["dependencies", "devDependencies"].iter().any(|kind| package[kind].get(TELEMETRY_PACKAGE).is_some())
  })
}

fn setup(project: &StudioProject) -> Setup {
  let root = Path::new(&project.path);
  let rayfin = rayfin_version::local_version(&project.path);
  Setup {
    rayfin_ok: rayfin.as_deref().is_some_and(reads_telemetry),
    rayfin,
    telemetry_on: telemetry_on(root),
    tracks_pages: tracks_pages(root),
    published: match deploy::registry_active(root) {
      Some(active) => active.is_some(),
      None => project.last_deploy.as_ref().is_some_and(|d| d.url.is_some()),
    },
  }
}

fn state_of(project: &StudioProject) -> KaizenState {
  let saved = saved::shared().load(&project.id);
  let found = spec::read(Path::new(&project.path));
  let (spec, error) = match found.unwrap_or_else(|| Ok(Spec::default())) {
    Ok(spec) => (spec, None),
    Err(error) => (Spec::default(), Some(error)),
  };
  let next = schedule::next(&spec.schedule, Utc::now(), &Local);
  KaizenState {
    setup: setup(project),
    unseen: saved.unseen_suggestions(),
    unseen_problem: saved.unseen_problem(),
    runs: saved.runs,
    suggestions: saved.suggestions,
    signals: saved.signals,
    running: running().contains_key(&project.id) || saved::shared().held(&project.id),
    next_run: next.map(iso),
    spec: SpecView {
      path: spec::PATH.into(),
      schedule: spec.schedule,
      max_suggestions: spec.max,
      instructions: spec.instructions,
      error,
    },
  }
}

#[tauri::command(async)]
pub fn kaizen_load(project_id: String) -> Result<KaizenState, String> {
  Ok(state_of(&project(&project_id)?))
}

/// Give the app its spec, or change it. The schedule counts from now.
#[tauri::command(async)]
pub fn kaizen_save(app: AppHandle, project_id: String, patch: Option<Patch>) -> Result<KaizenState, String> {
  let project = project(&project_id)?;
  // A turn's undo would take the change with it, and a publish may be reading the files.
  if app.state::<AppState>().mutations.busy(&project_id) {
    return Err(t!("commands.kaizen.busy"));
  }
  let root = Path::new(&project.path);
  let saved = match &patch {
    Some(patch) => spec::change(root, patch),
    None => spec::create(root),
  };
  saved.map_err(|e| t!("commands.kaizen.cantSave", error = e))?;
  if let Some(Ok(spec)) = spec::read(root) {
    let follows = |saved: &mut saved::Saved| {
      if saved.schedule.as_ref() != Some(&spec.schedule) {
        saved.follow(&spec.schedule, Utc::now());
      }
    };
    saved::shared().update(&project_id, follows)?;
  }
  Ok(state_of(&project))
}

/// Run now. Resolves once the run is over, however it went.
#[tauri::command]
pub async fn kaizen_run(app: AppHandle, project_id: String) -> Result<KaizenState, String> {
  let project = project(&project_id)?;
  let turn = begin(&project_id)?;
  start_run(&app, &project, Trigger::Manual, turn).await;
  Ok(state_of(&project))
}

#[tauri::command]
pub fn kaizen_cancel(project_id: String) -> bool {
  running().get(&project_id).inspect(|token| token.cancel()).is_some()
}

/// The user sent a suggestion to chat, dismissed it, or opened it again.
#[tauri::command(async)]
pub fn kaizen_mark(project_id: String, id: String, status: Status) -> Result<KaizenState, String> {
  let project = project(&project_id)?;
  if !saved::shared().update(&project_id, |saved| saved.mark(&id, status, Utc::now()))? {
    return Err(t!("commands.kaizen.gone"));
  }
  Ok(state_of(&project))
}

/// The user looked at Kaizen: what's there isn't new anymore.
#[tauri::command(async)]
pub fn kaizen_seen(project_id: String) -> Result<(), String> {
  project(&project_id)?;
  saved::shared().update(&project_id, |saved| saved.seen_at = Some(iso(Utc::now())))
}

#[cfg(test)]
mod tests {
  use std::path::PathBuf;

  use serde_json::json;

  use super::saved::tests::memory;
  use super::signals::tests::Tables;
  use super::tools::tests::params;
  use super::*;

  type Review = Box<dyn Fn(&tools::Context) -> Result<(), Problem> + Send + Sync>;

  struct Stage {
    telemetry: Tables,
    review: Review,
    prompts: Mutex<Vec<String>>,
  }

  #[async_trait]
  impl Telemetry for Stage {
    async fn query(&self, kql: &str, days: u32, max_rows: u32) -> Result<Vec<Row>, Problem> {
      self.telemetry.query(kql, days, max_rows).await
    }
  }

  #[async_trait]
  impl Host for Stage {
    async fn review(&self, prompt: String, ctx: Arc<tools::Context>) -> Result<(), Problem> {
      self.prompts.lock().unwrap().push(prompt);
      (self.review)(&ctx)
    }
    fn tell(&self, _: KaizenEvent) {}
  }

  /// An app whose data queries failed `failures` times out of 200.
  fn stage(failures: u32, review: Review) -> Arc<Stage> {
    let rows = json!([{ "what": "Query", "period": "now", "total": 200, "failures": failures }]);
    let telemetry = Tables { answers: vec![("customMetrics", Ok(rows))], ..Default::default() };
    Arc::new(Stage { telemetry, review, prompts: Default::default() })
  }

  fn suggests(title: &'static str) -> Review {
    Box::new(move |ctx| {
      let idea = json!({ "kind": "feature", "title": title, "evidence": ["queries.errorRate"], "places": [] });
      tools::record(ctx, params(idea)).unwrap();
      let mut log = ctx.log.lock().unwrap();
      log.done = true;
      log.summary = Some("Busy.".into());
      Ok(())
    })
  }

  async fn play(stage: &Arc<Stage>, memory: &Memory, root: &PathBuf, trigger: Trigger) -> Run {
    go(stage.clone(), memory, ("app", root), trigger, &CancelToken::new()).await
  }

  #[tokio::test]
  async fn a_scheduled_run_asks_copilot_only_when_something_notable_changed() {
    let (memory, dir) = memory();
    let first = stage(2, suggests("Retry failed queries"));
    let run = play(&first, &memory, &dir, Trigger::Schedule).await;
    assert_eq!((run.outcome, run.added, run.summary.as_deref()), (Outcome::Reviewed, 1, Some("Busy.")));

    let same = stage(3, suggests("Never asked"));
    assert_eq!(play(&same, &memory, &dir, Trigger::Schedule).await.outcome, Outcome::Quiet);
    assert!(same.prompts.lock().unwrap().is_empty());
    // By hand, it looks whatever changed, and knows what it said before.
    assert_eq!(play(&same, &memory, &dir, Trigger::Manual).await.outcome, Outcome::Reviewed);
    assert!(same.prompts.lock().unwrap()[0].contains("Retry failed queries"));

    let worse = stage(40, suggests("Cache the orders"));
    let run = play(&worse, &memory, &dir, Trigger::Schedule).await;
    assert_eq!((run.outcome, run.changes[0].metric.id.as_str()), (Outcome::Reviewed, "queries.errorRate"));
    let saved = memory.load("app");
    let titles: Vec<_> = saved.suggestions.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(titles, ["Cache the orders", "Never asked", "Retry failed queries"]);
    assert_eq!((saved.runs.len(), saved.unseen_suggestions()), (4, 3));
    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn a_scheduled_run_looks_at_the_telemetry_it_had_added_once_there_is_enough() {
    let (memory, dir) = memory();
    let code = "const close = () => navigate('/orders');";
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("src/Order.tsx"), code).unwrap();
    let asks: Review = Box::new(move |ctx| {
      let places = json!([{ "file": "src/Order.tsx", "excerpt": code }]);
      let idea = json!({ "kind": "telemetry", "event": "order.left", "evidence": ["queries.errorRate"], "places": places });
      tools::record(ctx, params(idea)).unwrap();
      ctx.log.lock().unwrap().done = true;
      Ok(())
    });
    play(&stage(2, asks), &memory, &dir, Trigger::Manual).await;
    let id = memory.load("app").suggestions[0].id.clone();
    let sent = Utc::now() - chrono::Duration::hours(1);
    assert!(memory.update("app", |saved| saved.mark(&id, Status::Sent, sent)).unwrap());

    let left = |times: u32| {
      let mut stage = stage(2, suggests("Shorten the order form"));
      let rows = json!([{ "what": "order.left", "period": "now", "total": times }]);
      Arc::get_mut(&mut stage).unwrap().telemetry.answers.push(("customEvents", Ok(rows)));
      stage
    };
    let recorded = |memory: &Memory| memory.load("app").suggestions.iter().find(|s| s.id == id).unwrap().latest.clone().unwrap().now;
    assert_eq!(play(&left(2), &memory, &dir, Trigger::Schedule).await.outcome, Outcome::Quiet);
    assert_eq!(recorded(&memory), Some(2.0));
    let enough = left(12);
    let run = play(&enough, &memory, &dir, Trigger::Schedule).await;
    assert_eq!((run.outcome, run.changes[0].metric.label.as_str()), (Outcome::Reviewed, "order.left"));
    assert!(enough.prompts.lock().unwrap()[0].contains("with the event \"order.left\""));
    assert_eq!(recorded(&memory), Some(12.0));
    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn an_app_nobody_used_costs_nothing() {
    let (memory, dir) = memory();
    let idle = Arc::new(Stage { telemetry: Tables::default(), review: suggests("Never asked"), prompts: Default::default() });
    assert_eq!(play(&idle, &memory, &dir, Trigger::Manual).await.outcome, Outcome::NoActivity);
    assert!(idle.prompts.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn a_run_cut_short_keeps_what_it_found_and_looks_again_next_time() {
    let (memory, dir) = memory();
    let found = suggests("Retry failed queries");
    let cut = stage(2, Box::new(move |ctx| found(ctx).and(Err(Problem::new(ProblemKind::Stopped)))));
    let run = play(&cut, &memory, &dir, Trigger::Manual).await;
    assert_eq!((run.outcome, run.problem.unwrap().kind, run.added), (Outcome::Failed, ProblemKind::Stopped, 1));
    let saved = memory.load("app");
    assert_eq!((saved.suggestions.len(), saved.reviewed.is_none()), (1, true));

    let silent = play(&stage(2, Box::new(|_| Ok(()))), &memory, &dir, Trigger::Schedule).await;
    assert_eq!(silent.problem.unwrap().kind, ProblemKind::Copilot);
    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn the_user_can_act_on_a_suggestion_while_the_run_goes_on() {
    let (memory, dir) = memory();
    let kept = memory.clone();
    let review: Review = Box::new(move |ctx| {
      for title in ["Retry failed queries", "Cache the orders"] {
        let idea = json!({ "kind": "feature", "title": title, "evidence": ["queries.errorRate"], "places": [] });
        let suggestion = Box::new(tools::record(ctx, params(idea)).unwrap());
        (ctx.tell)(KaizenEvent::Suggestion { suggestion });
      }
      let first = kept.load("app").suggestions.pop().unwrap();
      assert!(kept.update("app", |saved| saved.mark(&first.id, Status::Dismissed, Utc::now())).unwrap());
      ctx.log.lock().unwrap().done = true;
      Ok(())
    });
    play(&stage(2, review), &memory, &dir, Trigger::Manual).await;
    let saved = memory.load("app");
    let now: Vec<_> = saved.suggestions.iter().map(|s| (s.title.as_str(), s.status)).collect();
    assert_eq!(now, [("Retry failed queries", Status::Dismissed), ("Cache the orders", Status::Open)]);
    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn a_spec_that_cant_be_read_stops_the_run_before_anything_is_asked() {
    let (memory, dir) = memory();
    let file = dir.join(spec::PATH);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "---\non: [\n---\n").unwrap();
    let stage = stage(2, suggests("Never asked"));
    let run = play(&stage, &memory, &dir, Trigger::Manual).await;
    assert_eq!(run.problem.unwrap().kind, ProblemKind::Spec);
    assert!(stage.telemetry.asked.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn reads_what_the_app_has_set_up() {
    let root = std::env::temp_dir().join(format!("fab-kaizen-setup-{}", uuid::Uuid::new_v4()));
    let front = root.join("packages/frontend");
    std::fs::create_dir_all(&front).unwrap();
    std::fs::create_dir_all(root.join("rayfin")).unwrap();
    std::fs::write(root.join("package.json"), r#"{"workspaces":["packages/*"]}"#).unwrap();
    std::fs::write(front.join("package.json"), "{}").unwrap();
    std::fs::write(root.join("rayfin/rayfin.yml"), "services:\n  data:\n    enabled: true\n").unwrap();
    assert_eq!((telemetry_on(&root), tracks_pages(&root)), (false, false));
    std::fs::write(root.join("rayfin/rayfin.yml"), "services:\n  telemetry:\n    enabled: true\n").unwrap();
    std::fs::write(front.join("package.json"), r#"{"dependencies":{"@microsoft/rayfin-telemetry":"2.1.0"}}"#).unwrap();
    assert_eq!((telemetry_on(&root), tracks_pages(&root)), (true, true));
    assert_eq!([reads_telemetry("1.36.2"), reads_telemetry("2.0.0"), reads_telemetry("2.3.0-alpha.1")], [false, true, true]);
    let _ = std::fs::remove_dir_all(root);
  }
}
