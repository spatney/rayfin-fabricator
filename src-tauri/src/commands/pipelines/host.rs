//! What a run needs from the rest of Fabricator, and from Fabric. Tests drive runs with a stand-in.

use std::path::Path;

use async_trait::async_trait;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{auth, deploy};
use crate::services::exec::{self, RunOptions, RunResult};
use crate::services::journal::{self, Area, Level, Surface};
use crate::services::project_mutation::ProjectMutations;
use crate::services::{emit, fabric_accounts, fabric_auth, project_locks, store, supporting_items::fabric, telemetry};
use crate::state::AppState;
use crate::types::{FabricWorkspacesResult, StudioProject};

use super::model::{App, Destination, Identity, Run, Status, Step};
use super::{local, problem, workspace};

/// Why an app wasn't created.
pub struct NotCreated {
  pub message: String,
  /// The answer got lost, so Fabric may have created it.
  pub maybe: bool,
}

#[async_trait]
pub trait Host: Send + Sync {
  /// The project as it is now, while it can run pipelines.
  fn project(&self, id: &str) -> Result<StudioProject, String>;
  /// Whether steps on GitHub and Azure DevOps are on.
  fn providers(&self) -> bool;
  fn leases(&self) -> &ProjectMutations;
  /// Whether another Fabricator window has the project open.
  fn elsewhere(&self, project_id: &str) -> bool;
  /// A run changed in the history.
  fn saved(&self, project_id: &str, run: &Run);
  /// An action of a run ended, one way or the other.
  fn ended(&self, project: &StudioProject, run: &Run, index: usize);
  /// Who `cli`, an installation of Rayfin, publishes as.
  async fn account(&self, cli: &Path) -> Result<Identity, String>;
  /// The workspaces that account can publish to.
  async fn workspaces(&self, cli: &Path) -> Result<FabricWorkspacesResult, String>;
  /// The name of the app at `dest`, or of the one to create there. Fails when it isn't as reviewed.
  async fn check(&self, cli: &Path, dest: &Destination) -> Result<String, String>;
  /// Create the app at `dest`, as `account`: its item ID.
  async fn create(&self, cli: &Path, dest: &Destination, account: &Identity) -> Result<String, NotCreated>;
  /// `rayfin up`, as `account`. Fails without running it when another account is active by now.
  async fn up(&self, cli: &Path, args: &[&str], account: &Identity, opts: RunOptions) -> Result<RunResult, String>;
  /// Make `workspace_id`'s app the project's active one, for preview and Share.
  async fn activate(&self, root: &Path, workspace_id: &str) -> bool;
  /// `app` was published from `revision`, for the first time when `workspace` names where.
  fn published(&self, project: &StudioProject, app: &App, revision: Option<String>, workspace: Option<String>);
}

pub struct Fabricator {
  app: AppHandle,
  leases: ProjectMutations,
}

impl Fabricator {
  pub fn new(app: &AppHandle) -> Self {
    Self { app: app.clone(), leases: app.state::<AppState>().mutations.clone() }
  }
}

#[async_trait]
impl Host for Fabricator {
  fn project(&self, id: &str) -> Result<StudioProject, String> {
    super::project(id)
  }

  fn providers(&self) -> bool {
    store::pipeline_providers_enabled()
  }

  fn leases(&self) -> &ProjectMutations {
    &self.leases
  }

  fn elsewhere(&self, project_id: &str) -> bool {
    let open = project_locks::shared();
    open.take(project_id).map(|()| open.give(project_id)).is_err()
  }

  fn saved(&self, project_id: &str, run: &Run) {
    let _ = self.app.emit(emit::PIPELINE_RUN, json!({ "projectId": project_id, "run": run }));
  }

  fn ended(&self, project: &StudioProject, run: &Run, index: usize) {
    let task = &run.tasks[index];
    let done = task.status == Status::Succeeded;
    let publish = matches!(run.plan.steps[task.step], Step::Publish { .. });
    if publish {
      telemetry::track_deploy(auth::get_cached_identity().as_ref(), done);
    }
    // Help answers "why did my last publish fail?" from these.
    let level = if done { Level::Info } else { Level::Error };
    let event = match (publish, done) {
      (true, true) => "deploy.succeeded",
      (true, false) => "deploy.failed",
      (false, true) => "pipeline.step_succeeded",
      (false, false) => "pipeline.step_failed",
    };
    let mut entry = journal::entry(level, Area::Deploy, event, &described(run, index))
      .operation(format!("pipeline:{}", run.id))
      .project(Some(project.id.clone()));
    if !done {
      entry = entry.surface(Surface::Backend).detail(task.log.clone());
    }
    entry.write();
  }

  async fn account(&self, cli: &Path) -> Result<Identity, String> {
    local::identity(&workspace::account(cli).await?).await
  }

  async fn workspaces(&self, cli: &Path) -> Result<FabricWorkspacesResult, String> {
    workspace::list(cli, &workspace::installed(cli)?).await
  }

  async fn check(&self, cli: &Path, dest: &Destination) -> Result<String, String> {
    workspace::verify(&workspace::installed(cli)?, dest).await
  }

  async fn create(&self, cli: &Path, dest: &Destination, account: &Identity) -> Result<String, NotCreated> {
    let refused = |message: String| NotCreated { message, maybe: false };
    let fabric = workspace::installed(cli).map_err(refused)?;
    let created = fabric_auth::one_at_a_time(async {
      if fabric_accounts::active_id() != account.id {
        return Err(refused(problem("account")));
      }
      Ok(fabric::create_app(&fabric, &dest.workspace_id, &dest.name).await)
    })
    .await?;
    created.map_err(|e| match e.status {
      _ if e.name_in_use => refused(problem("nameTaken")),
      _ if e.needs_login => refused(problem("signIn")),
      Some(400 | 401 | 403 | 404 | 409 | 429) => {
        let unavailable = deploy::why_not_created(&e.message, &dest.workspace);
        refused(unavailable.unwrap_or_else(|| workspace::fabric_error(e)))
      }
      _ => NotCreated { message: e.message, maybe: true },
    })
  }

  async fn up(&self, cli: &Path, args: &[&str], account: &Identity, mut opts: RunOptions) -> Result<RunResult, String> {
    let config = fabric_accounts::dir_of(&account.id).ok_or_else(|| problem("account"))?;
    opts.env.push((fabric_accounts::CONFIG_DIR_ENV.into(), config.to_string_lossy().into_owned()));
    fabric_auth::one_at_a_time(async {
      if fabric_accounts::active_id() != account.id {
        return Err(problem("account"));
      }
      Ok(exec::run_project_rayfin(cli, args, opts).await)
    })
    .await
  }

  async fn activate(&self, root: &Path, workspace_id: &str) -> bool {
    let args = ["up", "switch", "--workspace-id", workspace_id];
    exec::run_project_rayfin(root, &args, local::options(root)).await.ok
      && deploy::registry_active(root)
        .flatten()
        .and_then(|active| active.workspace_id)
        .is_some_and(|id| id.eq_ignore_ascii_case(workspace_id))
  }

  fn published(&self, project: &StudioProject, app: &App, revision: Option<String>, workspace: Option<String>) {
    if let Some(name) = workspace {
      store::mutate_project(&project.id, |p| {
        p.deployment_names.get_or_insert_with(Default::default).entry(app.workspace_id.clone()).or_insert(name);
      });
    }
    local::update_active(&project.id, Path::new(&project.path), app, revision);
    deploy::adopt_fabric_preview(&project.id, Path::new(&project.path));
  }
}

/// What an action did, in English, for the journal.
fn described(run: &Run, index: usize) -> String {
  let task = &run.tasks[index];
  let plan = &run.plan.name;
  let (what, step) = match &run.plan.steps[task.step] {
    Step::Publish { targets, .. } => {
      let target = task.target.and_then(|n| targets.get(n)).map(|t| t.workspace_id.as_str()).unwrap_or_default();
      let place = run.destinations.iter().find(|d| d.workspace_id == target).map_or(target, |d| &d.workspace);
      ("publish to", place)
    }
    Step::Script { script, .. } => ("run the script", script.as_str()),
    Step::Review { name, .. } => ("get the review", name.as_str()),
    Step::Workflow { workflow, .. } => ("follow the workflow", workflow.as_str()),
    Step::Pause { name, .. } => ("pause at", name.as_str()),
  };
  if task.status == Status::Succeeded {
    let live = task.url.as_deref().map(|url| format!(" The app is live at {url}")).unwrap_or_default();
    return format!("The pipeline \u{201c}{plan}\u{201d} could {what} {step}.{live}");
  }
  let reason = reason(task.detail.as_deref().unwrap_or("it didn't say why"));
  format!("The pipeline \u{201c}{plan}\u{201d} couldn't {what} {step}: {reason}")
}

/// What a problem's code means, for those where that isn't plain.
fn reason(detail: &str) -> &str {
  let Some(code) = detail.strip_prefix("pipeline:") else { return detail };
  match code {
    "publishFailed" | "scriptFailed" => "it failed (see its output)",
    "publishTimeout" | "scriptTimeout" => "it took more than 20 minutes, so Fabricator ended it",
    "loss" => "that would delete data there, which nobody agreed to yet",
    "signIn" => "the Fabric sign-in expired",
    "account" => "another Fabric account is in use than the one the run was reviewed with",
    "stale" => "something changed since the run was reviewed",
    "nameTaken" => "another item in the workspace has that name",
    "publishCli" => "the project's Rayfin CLI isn't installed, or changed since the run was reviewed",
    "copyCli" => "the app doesn't list the Rayfin CLI among its packages",
    "firstCli" => "the project's Rayfin CLI is too old to publish to a chosen app",
    "checkFailed" => "it didn't succeed there",
    "noReceipt" => "GitHub has no matching record of a deployment",
    "changedHead" => "the pull request has other commits than the reviewed one",
    "push" => "the reviewed version isn't the latest one on GitHub",
    code => code,
  }
}
