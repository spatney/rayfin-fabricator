//! Publish from a temporary copy. `rayfin up` owns the registry and .env in that copy;
//! only the exact existing app's receipt is ever merged back into the original registry.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;

use crate::commands::{auth, deploy};
use crate::services::{
  exec::{self, RunOptions},
  fabric_accounts, fabric_auth, rayfin_sdk, store,
  supporting_items::fabric,
};
use crate::types::{DeployInfo, StudioProject};

use super::copy::WorkingCopy;
use super::files::{self, Baseline, Files};
use super::host::Host;
use super::model::{App, Identity, Operation, Plan, Run, Status, Step, Target, Task};
use super::progress::{self, Check, Phase, Worker, CACHE_PARSE_WARNING};
use super::runner::Job;
use super::{model, problem, source, workspace};

const REGISTRY: &str = "rayfin/.deployments.json";
const YAML: &str = "rayfin/rayfin.yml";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20 * 60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
  #[serde(flatten)]
  pub(super) app: App,
  pub(super) name: String,
  pub(super) workspace: String,
  pub(super) active: bool,
  deployed_at: Option<String>,
  changes: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
  pub(super) targets: Vec<Destination>,
  pub(super) created: BTreeMap<String, App>,
  item_name: Option<String>,
  pub(super) scripts: Vec<String>,
  pub(super) workflows: Vec<String>,
  parameters: Vec<String>,
  connectors: Vec<String>,
  /// Whether steps on GitHub and Azure DevOps are on.
  pub(super) providers: bool,
  branch: String,
  pub(super) repo: Option<String>,
}

fn yaml(root: &Path) -> Result<String, String> {
  let bytes = files::read(&root.join(YAML), 2 << 20)?.ok_or_else(|| problem("source"))?;
  String::from_utf8(bytes).map_err(|_| problem("source"))
}

fn connectors(config: &Value) -> impl Iterator<Item = &Value> {
  config["connectors"]
    .as_array()
    .into_iter()
    .flatten()
    .filter(|item| item["config"]["itemId"].is_string() && item["config"]["workspaceId"].is_string())
}

fn parameters(text: &str) -> BTreeSet<String> {
  static VAR: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}").unwrap());
  VAR.captures_iter(text).map(|m| m[1].to_string()).collect()
}

pub async fn catalog(project: &StudioProject, files: &Files) -> Result<Catalog, String> {
  let mut catalog = choices(project, files).await?;
  let versions = files.baselines();
  for target in &mut catalog.targets {
    let commit = match versions.get(&target.app.key()) {
      Some(b) if Some(&b.stamp) == target.deployed_at.as_ref() => b.commit.as_deref(),
      Some(_) => None,
      None => project.last_deploy.as_ref().filter(|_| target.active).and_then(|d| d.commit.as_deref()),
    };
    if let Some(sha) = commit {
      match deploy::pending_since_deploy(&project.path, Some(sha)).await {
        Ok(delta) => target.changes = delta.files,
        Err(e) => log::warn!("Published revision unavailable for comparison: {e}"),
      }
    }
  }
  Ok(catalog)
}

/// Drafting needs current choices but not a Git comparison for every destination on every turn.
pub(super) async fn choices(project: &StudioProject, files: &Files) -> Result<Catalog, String> {
  let mut targets = vec![];
  // Workspace browsing is explicit. No Fabric requests to open the editor.
  if project.team.is_none() && files.root.join(REGISTRY).try_exists().map_err(|_| problem("target"))? {
    let names = project.deployment_names.clone().unwrap_or_default();
    let recorded = deploy::registry_deployments(&files.root, &names).ok_or_else(|| problem("target"))?;
    for deployed in recorded {
      let (Some(workspace_id), Some(item_id)) = (deployed.workspace_id, deployed.item_id) else { continue };
      let app = App { workspace_id, item_id };
      if !app.valid() {
        continue;
      }
      targets.push(Destination {
        app,
        name: deployed.name.unwrap_or_else(|| deployed.workspace_name.clone()),
        workspace: deployed.workspace_name,
        active: deployed.active,
        deployed_at: deployed.deployed_at,
        changes: None,
      });
    }
  }
  let text = yaml(&files.root)?;
  let config: Value = serde_yaml::from_str(&text).map_err(|_| problem("source"))?;
  let source = source::location(project).await?;
  let workflows =
    if project.team.is_none() && source.repo.is_some() { source::workflow_files(&files.root).await? } else { vec![] };
  Ok(Catalog {
    targets,
    created: files.created().unwrap_or_default(),
    item_name: config["id"].as_str().map(str::to_owned),
    workflows,
    providers: store::pipeline_providers_enabled(),
    branch: source.branch,
    repo: source.repo,
    scripts: source::scripts(&files.root)?
      .into_iter()
      .filter(|(name, cmd)| super::model::script_name(name) && !cmd.trim().is_empty())
      .map(|(name, _)| name)
      .collect(),
    parameters: parameters(&text).into_iter().collect(),
    connectors: connectors(&config).filter_map(|c| c["name"].as_str().map(String::from)).collect(),
  })
}

fn registry(root: &Path) -> Result<Value, String> {
  let Some(bytes) = files::read(&root.join(REGISTRY), 8 << 20)? else {
    return Ok(json!({"deployments": {}}));
  };
  let value: Value = serde_json::from_slice(&bytes).map_err(|_| problem("target"))?;
  if !value["deployments"].is_object() {
    return Err(problem("target"));
  }
  Ok(value)
}

fn recorded<'a>(registry: &'a Value, workspace_id: &str) -> Result<Option<(&'a str, &'a Value)>, String> {
  let mut matching = registry["deployments"].as_object().ok_or_else(|| problem("target"))?.iter().filter(|(_, row)| {
    row["fabricWorkspaceId"].as_str().is_some_and(|v| v.eq_ignore_ascii_case(workspace_id))
      && row["fabricItemId"].as_str().is_some_and(|v| !v.is_empty())
  });
  let first = matching.next().map(|(key, row)| (key.as_str(), row));
  if matching.next().is_some() {
    return Err(problem("target"));
  }
  Ok(first)
}

fn entry<'a>(registry: &'a Value, app: &App) -> Result<(&'a str, &'a Value), String> {
  recorded(registry, &app.workspace_id)?
    .filter(|(_, row)| row["fabricItemId"].as_str().is_some_and(|v| v.eq_ignore_ascii_case(&app.item_id)))
    .ok_or_else(|| problem("target"))
}

fn configure(text: &str, target: &Target) -> Result<String, String> {
  if target.connections.is_empty() && target.parameters.is_empty() {
    return Ok(text.to_owned());
  }
  let vars = parameters(text);
  if target.parameters.keys().any(|key| !vars.contains(key)) {
    return Err(problem("inputs"));
  }
  let mut config: Value = serde_yaml::from_str(text).map_err(|_| problem("source"))?;
  // Only change declared values. A project file cannot inject process environment variables.
  fn bind(value: &mut Value, target: &Target) {
    match value {
      Value::Object(obj) => obj.values_mut().for_each(|v| bind(v, target)),
      Value::Array(arr) => arr.iter_mut().for_each(|v| bind(v, target)),
      Value::String(text) => {
        for (key, replacement) in &target.parameters {
          *text = text.replace(&format!("${{{key}}}"), replacement);
        }
      }
      _ => {}
    }
  }
  bind(&mut config, target);
  for (key, replacement) in &target.connections {
    if !connectors(&config).any(|c| c["name"] == *key) {
      return Err(problem("inputs"));
    }
    let item = config["connectors"]
      .as_array_mut()
      .and_then(|entries| entries.iter_mut().find(|e| e["name"] == *key))
      .ok_or_else(|| problem("inputs"))?;
    item["config"]["workspaceId"] = json!(replacement.workspace_id);
    item["config"]["itemId"] = json!(replacement.item_id);
  }
  serde_yaml::to_string(&config).map_err(|_| problem("source"))
}

pub(super) async fn identity(account: &fabric::Account) -> Result<Identity, String> {
  let id = fabric_accounts::active_id();
  let profile = fabric_auth::one_at_a_time(fabric::signed_in(account)).await.map_err(workspace::fabric_error)?;
  let (Some(user), Some(tenant)) = (profile.user, profile.tenant) else {
    return Err(problem("account"));
  };
  if id != fabric_accounts::active_id() {
    return Err(problem("account"));
  }
  Ok(Identity { id, user, tenant })
}

pub async fn preflight(
  host: &dyn Host,
  files: &Files,
  project: &StudioProject,
  plan: &Plan,
  on_check: &Channel<Check>,
) -> Result<(Option<Identity>, Vec<model::Destination>), String> {
  let mut destinations = vec![];
  // Workflow receipts don't use local credentials. Resolve labels locally if available.
  if plan.routes().next().is_some() {
    let names = project.deployment_names.clone().unwrap_or_default();
    let copies = deploy::registry_deployments(&files.root, &names).unwrap_or_default();
    for app in plan.routes() {
      if let Some(d) =
        copies.iter().find(|d| app.matches(d.workspace_id.as_deref().unwrap_or(""), d.item_id.as_deref().unwrap_or("")))
      {
        destinations.push(model::Destination {
          workspace_id: app.workspace_id.clone(),
          item_id: Some(app.item_id.clone()),
          workspace: d.workspace_name.clone(),
          name: d.name.clone().unwrap_or_else(|| d.workspace_name.clone()),
          operation: Operation::Update,
        });
      }
    }
  }
  let total = plan.targets().count();
  if total == 0 {
    return Ok((None, destinations));
  }
  if !exec::project_rayfin_cli_installed(&files.root) {
    return Err(problem("publishCli"));
  }
  let registry = registry(&files.root)?;
  let creates = plan.targets().any(|t| t.first_publish.as_ref().is_some_and(|first| first.create_id.is_some()));
  let created = if creates { files.created()? } else { BTreeMap::new() };
  let text = yaml(&files.root)?;
  Check::Account.send(on_check);
  let _auth = auth::rayfin_auth_read().await;
  let expected = host.account(&files.root).await?;
  let mut available = None;
  for (i, target) in plan.targets().enumerate() {
    Check::Destination { number: i + 1, total }.send(on_check);
    configure(&text, target)?;
    let row = recorded(&registry, &target.workspace_id)?;
    if row.is_none() && target.first_publish.is_some() && available.is_none() {
      if !deploy::names_its_app(&files.root) {
        return Err(problem("firstCli"));
      }
      let list = host.workspaces(&files.root).await?;
      if !list.ok {
        if list.needs_login == Some(true) {
          return Err(problem("signIn"));
        }
        return Err(list.error.unwrap_or_else(|| problem("account")));
      }
      available = Some(list);
    }
    let known = row.and_then(|(key, r)| {
      let label = r["workspaceName"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(key);
      r["fabricItemId"].as_str().map(|id| (label, id))
    });
    let mut dest = workspace::resolve(target, known, &created, available.as_ref())?;
    let name = host.check(&files.root, &dest).await?;
    if !name.is_empty() {
      dest.name = name;
    }
    destinations.push(dest);
  }
  Ok((Some(expected), destinations))
}

fn apply_receipt(
  files: &Files,
  app: &App,
  before: Option<&Value>,
  updated: &Value,
  revision: Option<String>,
) -> Result<bool, String> {
  let mut current = registry(&files.root)?;
  let previous = recorded(&current, &app.workspace_id)?;
  if previous.map(|(_, row)| row) != before {
    return Err(problem("stale"));
  }
  // A first publish seeds a record under the workspace ID. Rayfin may write
  // another row under its workspace slug. Trust only the active result.
  let returned_key = updated["active"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| problem("target"))?;
  let result = &updated["deployments"][returned_key];
  if !app.matches(result["fabricWorkspaceId"].as_str().unwrap_or(""), result["fabricItemId"].as_str().unwrap_or(""))
    || (before.is_none() && result["fabricApiUrl"].as_str().is_none_or(|s| s.is_empty()))
  {
    return Err(problem("target"));
  }
  let key = previous.map_or(returned_key, |(key, _)| key).to_owned();
  let initial = !current["deployments"]
    .as_object()
    .unwrap()
    .values()
    .any(|d| d["fabricItemId"].as_str().is_some_and(|s| !s.is_empty()));
  if before.is_none() {
    let prior = &current["deployments"][&key];
    if !prior.is_null()
      && !prior["fabricWorkspaceId"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(&app.workspace_id))
    {
      return Err(problem("workspaceKey"));
    }
    if initial {
      current.as_object_mut().unwrap().remove("active");
    }
  }
  current["deployments"][&key] = result.clone();
  files::write(&files.root.join(REGISTRY), &current)?;
  let stamp = result["deployedAt"].as_str().unwrap_or_default().to_owned();
  files.record(app, Baseline { stamp, commit: revision })?;
  Ok(initial)
}

pub(super) fn update_active(project_id: &str, root: &Path, app: &App, revision: Option<String>) {
  if let Some(active) = active_in(root, app) {
    store::mutate_project(project_id, |p| went_live(p, active, revision));
  }
}

/// `app`'s record, if it's the one the project publishes, previews and shares.
fn active_in(root: &Path, app: &App) -> Option<deploy::ActiveDeployment> {
  let active = deploy::registry_active(root).flatten()?;
  active.workspace_id.as_ref().is_some_and(|id| id.eq_ignore_ascii_case(&app.workspace_id)).then_some(active)
}

fn went_live(p: &mut StudioProject, active: deploy::ActiveDeployment, revision: Option<String>) {
  if p.workspace.as_deref().is_none_or(|w| !active.workspace_id.as_ref().is_some_and(|id| id.eq_ignore_ascii_case(w))) {
    p.workspace = active.workspace_id;
    p.workspace_name = Some(active.workspace_name);
  }
  p.last_deploy = Some(DeployInfo {
    url: active.hosting.or_else(|| active.api.clone()).or_else(|| active.portal.clone()),
    api_url: active.api,
    portal_url: active.portal,
    status: Some("success".into()),
    outcome: Some("success".into()),
    error: None,
    at: Some(crate::commands::util::now_iso()),
    commit: revision,
  });
}

/// Workflow-only updates don't rewrite the CLI's local settings. A merge may not have
/// been pulled here yet, so don't ask Git to diff against an object we don't have.
pub async fn record_workflow(job: &Job<'_>, app: &App, sha: &str) -> Result<(), String> {
  let revision = source::git_text(&job.files.root, &["rev-parse", "--verify", &format!("{sha}^{{commit}}")])
    .await
    .map_err(|_| log::debug!("Published merge is not available in local history yet"))
    .ok();
  record_elsewhere(job.host, job.project, job.files, app, revision).map(drop)
}

/// Note that `app`, which the project already published, has `revision` now, without a receipt of
/// Rayfin's for it. Returns its address.
fn record_elsewhere(
  host: &dyn Host,
  project: &StudioProject,
  files: &Files,
  app: &App,
  revision: Option<String>,
) -> Result<Option<String>, String> {
  let recorded = registry(&files.root)?;
  let (_, row) = entry(&recorded, app)?;
  let stamp = row["deployedAt"].as_str().unwrap_or_default().to_string();
  files.record(app, Baseline { stamp, commit: revision.clone() })?;
  host.published(project, app, revision, None);
  Ok(row["hostingUrl"].as_str().map(String::from))
}

/// Whoever runs the plan saw that an app got published after all.
pub fn published_after_all(
  host: &dyn Host,
  project: &StudioProject,
  files: &Files,
  run: &mut Run,
  index: usize,
) -> Result<(), String> {
  let Step::Publish { targets, .. } = &run.plan.steps[run.tasks[index].step] else { return Err(problem("stale")) };
  let target = run.tasks[index].target.and_then(|n| targets.get(n)).ok_or_else(|| problem("target"))?;
  // A plan doesn't know the ID of an app it created. Its run does.
  let reviewed = || {
    let dest = run.destinations.iter().find(|d| d.workspace_id == target.workspace_id)?;
    Some(App { workspace_id: dest.workspace_id.clone(), item_id: dest.item_id.clone()? })
  };
  let app = target.app().or_else(reviewed).ok_or_else(|| problem("target"))?;
  let revision = (!run.source.dirty).then(|| run.source.revision.clone());
  run.tasks[index].url = record_elsewhere(host, project, files, &app, revision)?;
  Ok(())
}

pub(super) fn options(dir: &Path) -> RunOptions {
  RunOptions {
    cwd: Some(dir.to_owned()),
    timeout_ms: Some(COMMAND_TIMEOUT.as_millis() as u64),
    env_remove: ["RAYFIN_TOKEN", "RAYFIN_WORKSPACE_ID", "GH_TOKEN", "GITHUB_TOKEN", "AZURE_DEVOPS_EXT_PAT"]
      .into_iter()
      .map(String::from)
      .collect(),
    ..Default::default()
  }
}

fn report(task: &mut Task, res: &exec::RunResult) -> String {
  let output = crate::commands::chat_tools::strip_ansi(&format!("{}\n{}", res.stdout, res.stderr));
  task.log = progress::excerpt(&output);
  output
}

fn check_running(worker: &Worker) -> Result<(), String> {
  if worker.stop.is_cancelled() {
    Err(problem("stopped"))
  } else {
    Ok(())
  }
}

fn publish_args(app: &App, force: bool) -> Vec<&str> {
  // The CLI has no stdin here and the record already specifies the item ID.
  // --yes would also consent to adopting a different, same-named app.
  let mut args = vec!["up", "--workspace-id", app.workspace_id.as_str()];
  if force {
    args.push("--force");
  }
  args
}

/// Save that the action is about to do something a restart couldn't tell the outcome of.
fn enter(job: &Job<'_>, run: &mut Run, index: usize, phase: Phase) -> Result<(), String> {
  run.tasks[index].phase = Some(phase);
  job.save(run)?;
  job.worker.watch(run, index);
  Ok(())
}

async fn create(job: &Job<'_>, run: &mut Run, index: usize, target: &Target) -> Result<(), String> {
  let key = target.first_publish.as_ref().and_then(|f| f.create_id.as_ref()).ok_or_else(|| problem("target"))?;
  let at = run
    .destinations
    .iter()
    .position(|d| d.workspace_id == target.workspace_id && d.operation == Operation::Create && d.item_id.is_none())
    .ok_or_else(|| problem("stale"))?;
  if job.files.created()?.contains_key(&key.to_lowercase()) {
    return Err(problem("stale"));
  }
  let expected = run.identity.clone().ok_or_else(|| problem("account"))?;
  check_running(job.worker)?;
  enter(job, run, index, Phase::Create)?;
  let dest = run.destinations[at].clone();
  let item_id = job.host.create(&job.files.root, &dest, &expected).await.map_err(|refused| {
    if refused.maybe {
      run.tasks[index].status = Status::Uncertain;
    }
    refused.message
  })?;
  // Without this record the app would be a stranger's to the next attempt.
  let app = App { workspace_id: dest.workspace_id, item_id: item_id.clone() };
  if let Err(e) = job.files.bind(key, &app) {
    run.tasks[index].status = Status::Uncertain;
    return Err(e);
  }
  run.destinations[at].item_id = Some(item_id);
  enter(job, run, index, Phase::Destination)
}

fn install_args(root: &Path) -> [&'static str; 4] {
  let install = if root.join("package-lock.json").is_file() { "ci" } else { "install" };
  [install, "--ignore-scripts", "--no-audit", "--no-fund"]
}

/// Install the packages of the copy in `root`. Functions can have their own, which an install in
/// the root leaves out and Rayfin builds them with.
async fn install(root: &Path, task: &mut Task, worker: &Arc<Worker>) -> Result<(), String> {
  install_in(root, None, task, worker).await?;
  match rayfin_sdk::separate_functions_dir(root) {
    Some(dir) => {
      let name = dir.strip_prefix(root).unwrap_or(&dir).to_string_lossy().replace('\\', "/");
      install_in(&dir, Some(&name), task, worker).await
    }
    None => Ok(()),
  }
}

/// Install the packages the reviewed lockfile in `dir` names, like every install in a project:
/// with the fallbacks some apps and networks need. `name` is what to call another folder than the
/// app's own.
async fn install_in(dir: &Path, name: Option<&str>, task: &mut Task, worker: &Arc<Worker>) -> Result<(), String> {
  let npm = |args: [&'static str; 4]| {
    let opts = worker.command(Phase::Install, true, options(dir));
    async move { worker.run(exec::npm_install(&args, opts)).await }
  };
  let args = install_args(dir);
  let mut res = npm(args).await;
  // `npm ci` refuses a lockfile that doesn't match package.json, which a plain install puts right.
  if args[0] == "ci" && !res.ok && !res.not_found && !res.stopped {
    res = npm(["install", args[1], args[2], args[3]]).await;
  }
  if res.ok {
    return Ok(());
  }
  check_running(worker)?;
  report(task, &res);
  Err(if res.not_found { t!("services.exec.npmMissing") } else { exec::npm_install_failure(&res, name) })
}

/// Resolve the CLI from the same installation that verified the Fabric account.
/// The copy deliberately skips npm install hooks, including keytar's native build.
/// Its CLI can mistake an encrypted cache for plaintext and discard the sign-in.
/// Rayfin finds the app, build inputs, .env and deployment registry from cwd.
fn publish_command<'a>(project: &'a Path, copy: &Path) -> Result<(&'a Path, RunOptions), String> {
  let version = deploy::installed_cli_version(copy)
    .filter(|_| exec::project_rayfin_cli_installed(copy))
    .ok_or_else(|| problem("copyCli"))?;
  if !exec::project_rayfin_cli_installed(project) || deploy::installed_cli_version(project) != Some(version) {
    return Err(problem("publishCli"));
  }
  Ok((project, options(copy)))
}

/// What became of a `rayfin up` that ended. Rayfin picks up where it left off, so a publish that
/// failed or took too long can be repeated: nothing about it is unknown.
fn publish_result(task: &mut Task, res: &exec::RunResult, force: bool) -> Result<(), String> {
  let output = report(task, res);
  if res.ok {
    return Ok(());
  }
  let said = output.to_ascii_lowercase();
  if !force && (said.contains("use --force to apply destructive") || said.contains("use --force to apply storage")) {
    task.status = Status::Destructive;
    return Err(problem("loss"));
  }
  if res.stopped {
    return Err(problem("publishTimeout"));
  }
  if said.contains(CACHE_PARSE_WARNING) || fabric_auth::failure_flags(&said).0 {
    return Err(problem("signIn"));
  }
  Err(deploy::why_up_failed(res, &output).unwrap_or_else(|| problem("publishFailed")))
}

async fn script_in_copy(
  root: &Path,
  script: &str,
  id: &str,
  sha: &str,
  task: &mut Task,
  worker: &Arc<Worker>,
) -> Result<(), String> {
  let mut opts = options(root);
  opts.env.push(("FABRICATOR_RUN_ID".into(), id.to_owned()));
  opts.env.push(("FABRICATOR_REVISION".into(), sha.to_owned()));
  let opts = worker.command(Phase::Script, true, opts);
  let result = worker.run(exec::run("npm", &["--ignore-scripts", "run", script], opts)).await;
  report(task, &result);
  if result.ok {
    return Ok(());
  }
  check_running(worker)?;
  Err(problem(if result.stopped { "scriptTimeout" } else { "scriptFailed" }))
}

/// Run a script, or publish to one destination, from the reviewed source. Returns what's worth
/// knowing about a publish that worked.
pub async fn execute(
  job: &Job<'_>,
  run: &mut Run,
  index: usize,
  force: bool,
  copy: &mut Option<WorkingCopy>,
) -> Result<Option<String>, String> {
  let copy = match copy {
    Some(copy) => copy,
    None => copy.insert(WorkingCopy::new(&job.files.cache)?),
  };
  copy.renew(&job.files.snapshot(&run.id)?, &run.source.digest).await?;
  let root = copy.dir.clone();
  check_running(job.worker)?;
  if !copy.has_packages() {
    install(&root, &mut run.tasks[index], job.worker).await?;
    copy.installed().await;
  }
  check_running(job.worker)?;
  if let Step::Script { script, .. } = &run.plan.steps[run.tasks[index].step] {
    let (id, sha) = (&run.id, &run.source.revision);
    script_in_copy(&root, script, id, sha, &mut run.tasks[index], job.worker).await?;
    return Ok(None);
  }
  publish(job, run, index, force, &root).await
}

async fn publish(
  job: &Job<'_>,
  run: &mut Run,
  index: usize,
  force: bool,
  root: &Path,
) -> Result<Option<String>, String> {
  let &Job { host, project, files, worker } = job;
  let Step::Publish { targets, .. } = &run.plan.steps[run.tasks[index].step] else {
    return Err(problem("invalid"));
  };
  let target = run.tasks[index].target.and_then(|n| targets.get(n)).cloned().ok_or_else(|| problem("target"))?;
  let text = configure(&yaml(root)?, &target)?;
  std::fs::write(root.join(YAML), text).map_err(|e| e.to_string())?;
  worker.phase(Phase::Account);
  let auth = auth::rayfin_auth_read().await;
  // An install in the project would replace its Rayfin CLI while this publishes with it. A
  // sign-in can install, so this comes second.
  let packages = exec::use_packages(&files.root).await;
  let (cli, opts) = publish_command(&files.root, root)?;
  let expected = run.identity.clone().ok_or_else(|| problem("account"))?;
  if host.account(cli).await? != expected {
    return Err(problem("account"));
  }
  worker.phase(Phase::Destination);
  let workspace_id = target.workspace_id.clone();
  let registry_before = registry(&files.root)?;
  let previous = recorded(&registry_before, &workspace_id)?;
  let find = |run: &Run| run.destinations.iter().find(|d| d.workspace_id == workspace_id).cloned();
  let mut dest = match find(run) {
    Some(d) => d,
    // Runs made before first-publish support always carried exact recorded IDs.
    None if target.first_publish.is_none() => model::Destination {
      workspace_id: workspace_id.clone(),
      workspace: String::new(),
      name: String::new(),
      item_id: target.item_id.clone(),
      operation: Operation::Update,
    },
    None => return Err(problem("target")),
  };
  if (dest.operation == Operation::Update) != previous.is_some() {
    return Err(problem("stale"));
  }
  if let Some(app) = target.app() {
    if !app.matches(&dest.workspace_id, dest.item_id.as_deref().unwrap_or("")) {
      return Err(problem("stale"));
    }
  } else if let Some(id) = &dest.item_id {
    let key =
      target.first_publish.as_ref().and_then(|first| first.create_id.as_ref()).ok_or_else(|| problem("target"))?;
    if !files.created()?.get(&key.to_lowercase()).is_some_and(|app| app.matches(&workspace_id, id)) {
      return Err(problem("stale"));
    }
  }
  if previous.is_none() && !deploy::names_its_app(root) {
    return Err(problem("firstCli"));
  }
  host.check(cli, &dest).await?;
  if dest.item_id.is_none() {
    create(job, run, index, &target).await?;
    dest = find(run).ok_or_else(|| problem("target"))?;
    host.check(cli, &dest).await?;
  }
  // Some CLI versions compare the workspace ID to the seeded record case-sensitively.
  let workspace_id =
    previous.and_then(|(_, r)| r["fabricWorkspaceId"].as_str()).map(str::to_owned).unwrap_or(workspace_id);
  let app = App { workspace_id, item_id: dest.item_id.ok_or_else(|| problem("target"))? };
  if !app.valid() {
    return Err(problem("target"));
  }
  let isolated = if previous.is_some() {
    let (key, row) = entry(&registry_before, &app)?;
    json!({ "active": key, "deployments": { (key): row } })
  } else {
    // Same minimal ID binding as rayfin init --item-id. Never let up pick by display name.
    json!({ "active": app.workspace_id, "deployments": { (&app.workspace_id): {
      "fabricItemId": app.item_id, "fabricWorkspaceId": app.workspace_id, "itemName": dest.name
    }}})
  };
  files::write(&root.join(REGISTRY), &isolated)?;
  deploy::copy_thumbnail(&project.id, root);
  check_running(worker)?;
  enter(job, run, index, Phase::Publish)?;
  let opts = worker.command(Phase::Publish, false, opts);
  let res = worker.run(host.up(cli, &publish_args(&app, force), &expected, opts)).await?;
  // The rest waits for other changes to the project, which can themselves be waiting for these.
  drop((auth, packages));
  publish_result(&mut run.tasks[index], &res, force)?;
  worker.phase(Phase::Receipt);
  let revision = (!run.source.dirty).then(|| run.source.revision.clone());
  let receipt = registry(root);
  let before = previous.map(|(_, row)| row);
  let merged = match &receipt {
    Ok(updated) => {
      let write = || apply_receipt(files, &app, before, updated, revision.clone());
      host.leases().record(&project.id, write).await
    }
    Err(e) => Err(e.clone()),
  };
  // Rayfin said it worked, but not where: repeating it can't tell, only a look at the app can.
  let first = merged.inspect_err(|_| run.tasks[index].status = Status::Uncertain)?;
  let updated = receipt?;
  run.tasks[index].url =
    updated["active"].as_str().and_then(|key| updated["deployments"][key]["hostingUrl"].as_str()).map(String::from);
  // Only the very first copy initializes preview and Share. Let the CLI update
  // both its registry and the project's local environment together.
  let note = if first {
    // It's live already, whether that can be saved now or only with the rest.
    if let Err(e) = enter(job, run, index, Phase::Activate) {
      log::warn!("Couldn't save that a first publish is live: {e}");
    }
    (!activate(job, &app).await).then(|| problem("activate"))
  } else {
    None
  };
  host.published(project, &app, revision, previous.is_none().then_some(dest.workspace));
  Ok(note)
}

/// Unlike the publish, this changes the project's own settings: a chat turn, or whatever else
/// changes the project, has to end first.
async fn activate(job: &Job<'_>, app: &App) -> bool {
  let _lease = loop {
    if let Ok(lease) = job.host.leases().deploy(&job.project.id) {
      break lease;
    }
    job.worker.phase(Phase::WaitForProject);
    tokio::select! {
      () = tokio::time::sleep(Duration::from_secs(1)) => {}
      () = job.worker.stop.wait_cancelled() => return false,
    }
  };
  job.worker.phase(Phase::Activate);
  job.host.activate(&job.files.root, &app.workspace_id).await
}

#[cfg(test)]
mod tests {
  use super::super::tests::{Fixture, EU, ITEM, US};
  use super::*;

  #[tokio::test]
  async fn publish_uses_the_authenticated_cli_but_only_edits_the_isolated_copy() {
    if which::which("node").is_err() {
      return;
    }
    let project = Fixture::new();
    let copy = Fixture::new();
    let (project, copy) = (&project.0.root, &copy.0.root);
    let cli = |root: &Path| root.join("node_modules/@microsoft/rayfin-cli");
    let extension = |root: &Path| cli(root).join("node_modules/@azure/msal-node-extensions");
    for root in [project, copy] {
      let dir = cli(root);
      std::fs::create_dir_all(dir.join("scripts")).unwrap();
      std::fs::create_dir_all(dir.join("dist/auth")).unwrap();
      std::fs::create_dir_all(extension(root)).unwrap();
      std::fs::write(dir.join("dist/auth/index.js"), "throw Error('must not open the cache')").unwrap();
      files::write(&extension(root).join("package.json"), &json!({"main":"index.js"})).unwrap();
      std::fs::write(extension(root).join("index.js"), "require('./binding.js')").unwrap();
      files::write(&dir.join("package.json"), &json!({"version":"2.1.0"})).unwrap();
      std::fs::write(
        dir.join("scripts/main.js"),
        r#"
        require('@azure/msal-node-extensions')
        const fs = require('node:fs')
        if (fs.readFileSync('rayfin/rayfin.yml', 'utf8') !== 'reviewed') process.exit(1)
        fs.writeFileSync('rayfin/.deployments.json', 'published')
      "#,
      )
      .unwrap();
    }
    assert_eq!(workspace::account(project).await.unwrap_err(), problem("keychain"));
    std::fs::write(extension(project).join("binding.js"), "").unwrap();
    std::fs::write(project.join(YAML), "later edits").unwrap();
    std::fs::write(copy.join(YAML), "reviewed").unwrap();
    let (installation, opts) = publish_command(project, copy).unwrap();
    workspace::account(installation).await.unwrap();
    let result = exec::run_project_rayfin(installation, &["up"], opts).await;
    assert!(result.ok, "{}", result.stderr);
    assert_eq!(std::fs::read_to_string(copy.join(REGISTRY)).unwrap(), "published");
    assert!(!project.join(REGISTRY).exists());

    files::write(&cli(project).join("package.json"), &json!({"version":"2.2.0"})).unwrap();
    assert_eq!(publish_command(project, copy).err(), Some(problem("publishCli")));
    std::fs::remove_dir_all(cli(copy)).unwrap();
    assert_eq!(publish_command(project, copy).err(), Some(problem("copyCli")));
  }

  #[test]
  fn a_failed_publish_says_why_without_what_only_the_sign_in_may_see() {
    let mut task = super::super::tests::started().tasks.remove(0);
    task.status = Status::Running;
    let mut check = |stderr: &str, stopped: bool, force: bool| {
      let ended = exec::RunResult {
        ok: false,
        not_found: false,
        stopped,
        exit_code: (!stopped).then_some(1),
        stdout: String::new(),
        stderr: stderr.into(),
      };
      let said = publish_result(&mut task, &ended, force).unwrap_err();
      (said, std::mem::replace(&mut task.status, Status::Running), task.log.take())
    };
    let expired = "Silent token acquisition failed and interactive login was not allowed";
    assert_eq!(check(expired, false, false).0, problem("signIn"));
    let cache = format!("Token cache could not be parsed (Unexpected token '\x01', \"private bytes\").\n{expired}");
    assert_eq!(check(&cache, false, false), (problem("signIn"), Status::Running, None));
    // Rayfin can take up a publish where it left off, so none of these leaves anything unknown.
    let (said, status, log) = check("Building\nError: connect ETIMEDOUT 20.1.2.3:443", false, false);
    assert!(said.contains("ETIMEDOUT") && log.unwrap().starts_with("Building"), "{said}");
    assert_eq!(status, Status::Running);
    assert_eq!(check("Uploading", true, false).0, problem("publishTimeout"));
    assert_eq!(check("", false, false).0, problem("publishFailed"));
    let loss = "Error: Dropping a column. Use --force to apply destructive changes";
    let (said, status, _) = check(loss, false, false);
    assert_eq!((said, status), (problem("loss"), Status::Destructive));
    assert_eq!(check(loss, false, true).1, Status::Running, "it was agreed to");
  }

  #[tokio::test]
  async fn named_script_runs_in_its_copy_without_implicit_lifecycle_scripts() {
    let temp = Fixture::new();
    let root = &temp.0.root;
    let package = json!({"name":"fixture","version":"1.0.0","scripts":{
      "precheck":"node -e \"process.exit(1)\"",
      "check":"node -e \"console.log('checked',process.env.FABRICATOR_REVISION)\"",
      "postcheck":"node -e \"process.exit(1)\""
    }});
    files::write(&root.join("package.json"), &package).unwrap();
    let mut run = super::super::tests::started();
    let worker = Arc::new(Worker::new("app".into(), false));
    worker.watch(&run, 3);
    let mut task = run.tasks.remove(3);
    script_in_copy(root, "check", "test", "reviewed", &mut task, &worker).await.unwrap();
    let live = serde_json::to_value(worker.activity(&run.updated_at).unwrap()).unwrap();
    assert_eq!(live["phase"], "script");
    assert!(live["log"].as_str().unwrap().contains("checked reviewed"));
    assert_eq!(worker.finish(), Some(Phase::Script));
    assert!(task.log.unwrap().contains("checked reviewed"));
  }

  #[test]
  fn merges_only_the_expected_item_and_never_switches_the_live_project() {
    let temp = Fixture::new();
    let files = &temp.0;
    let record = json!({"active":"us","deployments":{
      "us":{"fabricWorkspaceId":US,"fabricItemId":ITEM,"extra":"keep"},
      "eu":{"fabricWorkspaceId":EU,"fabricItemId":ITEM,"hostingUrl":"old","deployedAt":"yesterday"}
    }});
    files::write(&files.root.join(REGISTRY), &record).unwrap();
    std::fs::create_dir_all(&files.data).unwrap();
    std::fs::write(files.root.join("rayfin/.env"), "region=us").unwrap();
    let app = App { workspace_id: EU.into(), item_id: ITEM.into() };
    let before = &record["deployments"]["eu"];
    let mut updated = json!({"active":"eu","deployments":{"eu":before}});
    updated["deployments"]["eu"]["hostingUrl"] = json!("new");
    updated["deployments"]["eu"]["deployedAt"] = json!("today");
    let mut wrong = updated.clone();
    wrong["deployments"]["eu"]["fabricItemId"] = json!(US);
    assert!(apply_receipt(files, &app, Some(before), &wrong, None).is_err());
    assert_eq!(registry(&files.root).unwrap(), record);
    assert!(!apply_receipt(files, &app, Some(before), &updated, Some("revision".into())).unwrap());
    let current = registry(&files.root).unwrap();
    assert_eq!(current["active"], "us");
    assert_eq!(current["deployments"]["us"], record["deployments"]["us"]);
    assert_eq!(current["deployments"]["eu"]["hostingUrl"], "new");
    assert_eq!(std::fs::read_to_string(files.root.join("rayfin/.env")).unwrap(), "region=us");
    assert!(apply_receipt(files, &app, Some(before), &updated, None).is_err());
    assert_eq!(files.baselines()[&app.key()].commit.as_deref(), Some("revision"));
    assert!(!publish_args(&app, false).contains(&"--force"));
    assert!(!publish_args(&app, false).contains(&"--yes"));
    assert!(publish_args(&app, true).contains(&"--force"));
  }

  #[test]
  fn only_the_active_app_changes_what_the_project_says_is_live() {
    let temp = Fixture::new();
    let root = &temp.0.root;
    let row = |id: &str, url: &str| json!({"fabricWorkspaceId":id,"fabricItemId":ITEM,"hostingUrl":url});
    let rows = json!({"us":row(US, "https://us.test"),"eu":row(EU, "https://eu.test")});
    files::write(&root.join(REGISTRY), &json!({"active":"us","deployments":rows})).unwrap();
    let app = |id: &str| App { workspace_id: id.into(), item_id: ITEM.into() };
    assert!(active_in(root, &app(EU)).is_none());
    let project = json!({"id":"expenses","name":"Expenses","path":root,"workspace":"Finance","addedAt":"2026"});
    let mut project: StudioProject = serde_json::from_value(project).unwrap();
    went_live(&mut project, active_in(root, &app(US)).unwrap(), Some("revision".into()));
    let live = project.last_deploy.unwrap();
    assert_eq!((live.url.as_deref(), live.commit.as_deref()), (Some("https://us.test"), Some("revision")));
    assert_eq!(project.workspace.as_deref(), Some(US), "its ID, where there was only a name");
  }

  #[test]
  fn only_the_first_receipt_initializes_preview_and_new_copies_never_displace_others() {
    let temp = Fixture::new();
    let files = &temp.0;
    let _lock = files.lock().unwrap();
    let receipt = |key: &str, workspace: &str| {
      json!({
        "active":key,"deployments":{(key):{"fabricWorkspaceId":workspace,"fabricItemId":ITEM,"itemName":"Expenses","fabricApiUrl":"https://example.test/"}}
      })
    };
    let us = App { workspace_id: US.into(), item_id: ITEM.into() };
    let eu = App { workspace_id: EU.into(), item_id: ITEM.into() };
    let first = receipt("north", US);
    let mut seed = first.clone();
    seed["deployments"]["north"]["fabricApiUrl"] = Value::Null;
    assert!(apply_receipt(files, &us, None, &seed, None).is_err());
    assert!(apply_receipt(files, &us, None, &first, None).unwrap());
    files::write(&files.root.join(REGISTRY), &first).unwrap();
    assert!(apply_receipt(files, &eu, None, &receipt("north", EU), None).is_err());
    assert!(apply_receipt(files, &us, None, &receipt("west", US), None).is_err());
    assert_eq!(registry(&files.root).unwrap(), first);
    assert!(!apply_receipt(files, &eu, None, &receipt("europe", EU), None).unwrap());
    let updated = registry(&files.root).unwrap();
    assert_eq!(updated["active"], "north");
    assert!(entry(&updated, &eu).is_ok());
    assert_eq!(updated["deployments"]["north"], first["deployments"]["north"]);
  }

  #[test]
  fn parameters_and_connections_only_override_declared_fields_for_one_copy() {
    let yml = "name: ${REGION}\nconnectors:\n- name: sales\n  config: { workspaceId: old, itemId: old }\n";
    let mut target: Target = serde_json::from_value(json!({
      "workspaceId":EU,"itemId":ITEM,"parameters":{"REGION":"EU"},
      "connections":{"sales":{"workspaceId":EU,"itemId":US}}
    }))
    .unwrap();
    let rendered: Value = serde_yaml::from_str(&configure(yml, &target).unwrap()).unwrap();
    assert_eq!(rendered["name"], "EU");
    assert_eq!(rendered["connectors"][0]["config"], json!({"workspaceId":EU,"itemId":US}));
    target.parameters.insert("UNKNOWN".into(), "ignored?".into());
    assert!(configure(yml, &target).is_err());
  }
}
