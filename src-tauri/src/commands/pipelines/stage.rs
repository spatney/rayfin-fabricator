//! A stage for runs: an app with a git history, published to two workspaces, and stand-ins for npm,
//! Fabric, GitHub and Azure DevOps.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::services::exec::{self, RunOptions, RunResult};
use crate::services::project_mutation::ProjectMutations;
use crate::types::FabricWorkspacesResult;

use super::host::NotCreated;
use super::progress::Worker;
use super::tests::{Fixture, EU, ITEM, US};
use super::*;

const REGISTRY: &str = "rayfin/.deployments.json";
pub(super) const CLI: &str = "node_modules/@microsoft/rayfin-cli";

type Answer = Box<dyn FnOnce(&RunOptions) -> RunResult + Send>;

pub(super) struct Stage {
  temp: Fixture,
  pub providers: AtomicBool,
  pub elsewhere: AtomicBool,
  leases: ProjectMutations,
  /// Who's signed in to Fabric.
  pub user: Mutex<String>,
  /// What was asked of npm, Fabric, GitHub and Azure DevOps, in order.
  asked: Mutex<Vec<String>>,
  /// How the next of those end, when it isn't as usual.
  next: Mutex<HashMap<String, VecDeque<Answer>>>,
  /// What GitHub and Azure DevOps say.
  pub remote: Mutex<HashMap<String, Value>>,
  pub offline: AtomicBool,
  /// The item IDs of the apps created in Fabric.
  created: Mutex<Vec<String>>,
  pub saves: Mutex<Vec<Run>>,
  pub ended: Mutex<Vec<(usize, Status)>>,
  pub published: Mutex<Vec<(String, Option<String>, Option<String>)>>,
}

pub(super) fn place(id: &str) -> &str {
  match id {
    US => "US",
    EU => "EU",
    other => other,
  }
}

pub(super) fn works(stdout: &str) -> RunResult {
  RunResult {
    ok: true,
    exit_code: Some(0),
    stdout: stdout.into(),
    stderr: String::new(),
    not_found: false,
    stopped: false,
  }
}

pub(super) fn fails(stderr: &str) -> RunResult {
  RunResult { ok: false, exit_code: Some(1), stdout: String::new(), stderr: stderr.into(), ..works("") }
}

pub(super) fn offline() -> RunResult {
  fails("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com")
}

pub(super) fn plan(steps: Value) -> Plan {
  let plan: Plan = serde_json::from_value(json!({"id":"rollout","name":"Rollout","steps":steps})).unwrap();
  plan.validate().unwrap();
  plan
}

/// What `rayfin up` does with the record in the copy it publishes.
pub(super) fn publishes(opts: &RunOptions) -> RunResult {
  let path = opts.cwd.as_ref().unwrap().join(REGISTRY);
  let mut registry: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
  let key = registry["active"].as_str().unwrap().to_owned();
  for (field, value) in
    [("hostingUrl", "https://new.test"), ("fabricApiUrl", "https://api.test"), ("deployedAt", "now")]
  {
    registry["deployments"][&key][field] = json!(value);
  }
  fs::write(&path, registry.to_string()).unwrap();
  works("Published")
}

/// Publish to both workspaces, one after the other.
pub(super) fn both(finish_step: bool) -> Value {
  json!({"kind":"publish","name":"Regions","finishStep":finish_step,"targets":[
    {"workspaceId":US,"itemId":ITEM},{"workspaceId":EU,"itemId":ITEM}
  ]})
}

pub(super) fn script(name: &str) -> Value {
  json!({"kind":"script","name":name,"script":name})
}

pub(super) fn pause() -> Value {
  json!({"kind":"pause","name":"Look","message":"Look at both apps"})
}

fn quiet() -> Channel<Check> {
  Channel::new(|_| Ok(()))
}

impl Stage {
  pub fn new() -> Arc<Self> {
    let stage = Self {
      temp: Fixture::new(),
      providers: AtomicBool::new(true),
      elsewhere: AtomicBool::new(false),
      leases: ProjectMutations::default(),
      user: Mutex::new("ana@contoso.com".into()),
      asked: Default::default(),
      next: Default::default(),
      remote: Default::default(),
      offline: AtomicBool::new(false),
      created: Default::default(),
      saves: Default::default(),
      ended: Default::default(),
      published: Default::default(),
    };
    stage.write("rayfin/rayfin.yml", "id: expenses\nname: Expenses\n");
    stage.write("src/app.ts", "export const version = 1\n");
    stage.write("package-lock.json", "{}");
    stage.write(".gitignore", "node_modules\nrayfin/.env\nrayfin/.deployments.json\n");
    let scripts =
      json!({"check":"node check.js","notify":"node notify.js","slow":"node -e \"setTimeout(()=>{},60000)\""});
    stage.write("package.json", &json!({"name":"expenses","version":"1.0.0","scripts":scripts}).to_string());
    let row = |id: &str| json!({"fabricWorkspaceId":id,"fabricItemId":ITEM,"hostingUrl":"https://old.test","deployedAt":"before"});
    stage.write(REGISTRY, &json!({"active":"us","deployments":{"us":row(US),"eu":row(EU)}}).to_string());
    install_cli(&stage.files().root);
    for args in [
      &["init", "--quiet", "--initial-branch=fix"][..],
      &["config", "user.name", "Ana"],
      &["config", "user.email", "ana@example.com"],
      &["config", "commit.gpgsign", "false"],
      &["config", "core.autocrlf", "false"],
      &["remote", "add", "origin", "https://github.com/demo/apps.git"],
    ] {
      stage.git(args);
    }
    stage.commit("Start the app");
    Arc::new(stage)
  }

  pub fn files(&self) -> &Files {
    &self.temp.0
  }

  pub fn app(&self) -> StudioProject {
    let project = json!({"id":"expenses","name":"Expenses","path":self.files().root,"workspace":US,"addedAt":"2026"});
    serde_json::from_value(project).unwrap()
  }

  pub fn write(&self, name: &str, text: &str) {
    let path = self.files().root.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
  }

  pub fn git(&self, args: &[&str]) -> String {
    let out = std::process::Command::new("git").args(args).current_dir(&self.files().root).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
  }

  pub fn commit(&self, message: &str) -> String {
    self.git(&["add", "-A"]);
    self.git(&["commit", "--quiet", "-m", message]);
    self.git(&["rev-parse", "HEAD"])
  }

  pub fn registry(&self) -> Value {
    serde_json::from_slice(&fs::read(self.files().root.join(REGISTRY)).unwrap()).unwrap()
  }

  /// The next time `what` is asked for, answer this.
  pub fn once(&self, what: &str, answer: impl FnOnce(&RunOptions) -> RunResult + Send + 'static) {
    self.next.lock().unwrap().entry(what.into()).or_default().push_back(Box::new(answer));
  }

  /// What GitHub answers for a path, without its query.
  pub fn github(&self, path: &str, answer: Value) {
    self.remote.lock().unwrap().insert(format!("GET repos/demo/apps/{path}"), answer);
  }

  /// What was asked for since the last time, by its beginning.
  pub fn asked(&self, starting: &str) -> Vec<String> {
    let asked = std::mem::take(&mut *self.asked.lock().unwrap());
    asked.into_iter().filter(|what| what.starts_with(starting)).collect()
  }

  fn answer(&self, what: &str, opts: &RunOptions) -> Option<RunResult> {
    self.asked.lock().unwrap().push(what.into());
    let answer = self.next.lock().unwrap().get_mut(what).and_then(VecDeque::pop_front);
    answer.map(|answer| answer(opts))
  }

  /// Run `work` with npm, GitHub and Azure DevOps on stage. Git is the real one.
  pub async fn during<T>(self: &Arc<Self>, work: impl Future<Output = T>) -> T {
    let stage = self.clone();
    let stand_in = move |file: &str, args: &[&str], opts: &RunOptions| match file {
      "npm" => stage.npm(args, opts),
      "gh" => Some(stage.gh(args, opts)),
      "az" => Some(stage.az(args, opts)),
      _ => None,
    };
    exec::STAND_IN.scope(Arc::new(stand_in), work).await
  }

  fn npm(&self, args: &[&str], opts: &RunOptions) -> Option<RunResult> {
    let script = args.iter().position(|a| *a == "run").map(|at| args[at + 1]);
    if script == Some("slow") {
      return None;
    }
    let dir = opts.cwd.as_ref().unwrap();
    let functions = if dir.ends_with("rayfin/functions") { " in functions" } else { "" };
    let what = script.map_or_else(|| format!("npm {}{functions}", args[0]), |name| format!("npm run {name}"));
    Some(self.answer(&what, opts).unwrap_or_else(|| {
      if script.is_none() && functions.is_empty() {
        install_cli(dir);
      }
      works(&format!("{what} worked"))
    }))
  }

  fn gh(&self, args: &[&str], opts: &RunOptions) -> RunResult {
    let method = args.iter().position(|a| *a == "-X").map_or("GET", |at| args[at + 1]);
    let what = match args {
      ["auth", ..] => return works("gho_test"),
      ["pr", "ready", ..] => "ready".to_string(),
      _ => format!("{method} {}", args.last().unwrap().split('?').next().unwrap()),
    };
    if let Some(answer) = self.answer(&what, opts) {
      return answer;
    }
    if self.offline.load(Ordering::Acquire) {
      return offline();
    }
    match self.remote.lock().unwrap().get(&what) {
      Some(body) => works(&body.to_string()),
      None => fails("gh: Not Found (HTTP 404)"),
    }
  }

  fn az(&self, args: &[&str], opts: &RunOptions) -> RunResult {
    let what = format!("az {}", args[1..3].join(" ").replace(" --id", ""));
    if let Some(answer) = self.answer(&what, opts) {
      return answer;
    }
    match self.remote.lock().unwrap().get(&what) {
      Some(body) => works(&body.to_string()),
      None => fails("ERROR: no such run"),
    }
  }

  pub async fn review(self: &Arc<Self>, plan: Plan, replaces: Option<String>) -> Result<Prepared, String> {
    let (app, checks) = (self.app(), quiet());
    self.during(prepare(&**self, &app, self.files(), plan, false, replaces, &checks)).await
  }

  pub async fn begin(self: &Arc<Self>, prepared: Prepared) -> Result<Run, String> {
    let (app, checks) = (self.app(), quiet());
    let _lock = self.files().lock()?;
    self.during(begin(&**self, &app, self.files(), prepared, &checks)).await
  }

  /// Review and start `steps`, up to where the runner takes over.
  pub async fn start(self: &Arc<Self>, steps: Value) -> Run {
    let prepared = self.review(plan(steps), None).await.unwrap();
    let run = self.begin(prepared).await.unwrap();
    self.asked("");
    run
  }

  pub async fn carry_out(self: &Arc<Self>, run: &mut Run, go: Go, worker: &Arc<Worker>) -> bool {
    let app = self.app();
    self.during(runner::carry_out(&**self, &app, self.files(), run, go, worker)).await
  }

  /// Carry `run` out until it's over or needs someone.
  pub async fn play(self: &Arc<Self>, run: &mut Run) {
    assert!(self.carry_out(run, Go::default(), &worker()).await);
  }

  /// Do what someone selects in the window, and go on.
  pub async fn select(self: &Arc<Self>, run: &mut Run, action: Action, task: Option<usize>) -> Result<(), String> {
    *run = act(&**self, &self.app(), self.files(), &run.id, action, task, &run.updated_at)?;
    if run.status != Status::Stopped {
      let go = Go { forced: task.filter(|_| action == Action::Force), watching: false };
      assert!(self.carry_out(run, go, &worker()).await);
    }
    Ok(())
  }

  pub fn snapshot(&self, run: &Run) -> PathBuf {
    self.files().snapshot(&run.id).unwrap()
  }
}

pub(super) fn worker() -> Arc<Worker> {
  Arc::new(Worker::new("expenses".into(), true))
}

pub(super) fn statuses(run: &Run) -> Vec<Status> {
  run.tasks.iter().map(|t| t.status).collect()
}

fn install_cli(root: &Path) {
  let cli = root.join(CLI);
  for (file, text) in [("package.json", r#"{"version":"2.1.0"}"#), ("scripts/main.js", ""), ("dist/auth/index.js", "")]
  {
    fs::create_dir_all(cli.join(file).parent().unwrap()).unwrap();
    fs::write(cli.join(file), text).unwrap();
  }
}

#[async_trait]
impl Host for Stage {
  fn project(&self, _: &str) -> Result<StudioProject, String> {
    Ok(self.app())
  }

  fn providers(&self) -> bool {
    self.providers.load(Ordering::Acquire)
  }

  fn leases(&self) -> &ProjectMutations {
    &self.leases
  }

  fn elsewhere(&self, _: &str) -> bool {
    self.elsewhere.load(Ordering::Acquire)
  }

  fn saved(&self, _: &str, run: &Run) {
    self.saves.lock().unwrap().push(run.clone());
  }

  fn ended(&self, _: &StudioProject, run: &Run, index: usize) {
    self.ended.lock().unwrap().push((index, run.tasks[index].status));
  }

  async fn account(&self, _: &Path) -> Result<Identity, String> {
    Ok(Identity { id: "1".into(), tenant: "contoso".into(), user: self.user.lock().unwrap().clone() })
  }

  async fn workspaces(&self, _: &Path) -> Result<FabricWorkspacesResult, String> {
    let open = |id: &str| json!({"id":id,"displayName":place(id),"eligible":true,"capacityKind":"fabric"});
    Ok(serde_json::from_value(json!({"ok":true,"workspaces":[open(US),open(EU)]})).unwrap())
  }

  async fn check(&self, _: &Path, dest: &Destination) -> Result<String, String> {
    match self.answer(&format!("check {}", place(&dest.workspace_id)), &RunOptions::default()) {
      Some(answer) => Err(answer.stderr),
      None if dest.name.is_empty() => Ok("Expenses".into()),
      None => Ok(dest.name.clone()),
    }
  }

  async fn create(&self, _: &Path, dest: &Destination, _: &Identity) -> Result<String, NotCreated> {
    if let Some(answer) = self.answer(&format!("create {}", place(&dest.workspace_id)), &RunOptions::default()) {
      return Err(NotCreated { message: answer.stderr, maybe: answer.stopped });
    }
    let id = Uuid::new_v4().to_string();
    self.created.lock().unwrap().push(id.clone());
    Ok(id)
  }

  async fn up(&self, _: &Path, args: &[&str], _: &Identity, opts: RunOptions) -> Result<RunResult, String> {
    assert!(opts.cancel.is_none(), "a publish gets to finish");
    let forced = if args.contains(&"--force") { " --force" } else { "" };
    let answer = self.answer(&format!("up {}{forced}", place(args[2])), &opts);
    Ok(answer.unwrap_or_else(|| publishes(&opts)))
  }

  async fn activate(&self, _: &Path, workspace_id: &str) -> bool {
    self.answer(&format!("activate {}", place(workspace_id)), &RunOptions::default()).is_none_or(|answer| answer.ok)
  }

  fn published(&self, _: &StudioProject, app: &App, revision: Option<String>, workspace: Option<String>) {
    self.published.lock().unwrap().push((place(&app.workspace_id).into(), revision, workspace));
  }
}
