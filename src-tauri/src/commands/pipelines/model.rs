use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::problem;
use super::progress::Phase;

pub type Inputs = BTreeMap<String, String>;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct App {
  pub workspace_id: String,
  pub item_id: String,
}

pub(super) fn guid(value: &str) -> bool {
  Uuid::parse_str(value).is_ok_and(|id| !id.is_nil() && id.to_string().eq_ignore_ascii_case(value))
}

impl App {
  pub fn valid(&self) -> bool {
    guid(&self.workspace_id) && guid(&self.item_id)
  }

  pub fn matches(&self, workspace: &str, item: &str) -> bool {
    self.workspace_id.eq_ignore_ascii_case(workspace) && self.item_id.eq_ignore_ascii_case(item)
  }

  pub fn key(&self) -> String {
    format!("{}:{}", self.workspace_id, self.item_id).to_ascii_lowercase()
  }
}

/// An unrecorded destination is either an explicitly chosen Fabric item, or a
/// create request. Its stable key is not an item ID and never authorizes reuse.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FirstPublish {
  pub workspace: String,
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub create_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
  pub workspace_id: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub item_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub first_publish: Option<FirstPublish>,
  #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
  pub parameters: Inputs,
  #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
  pub connections: BTreeMap<String, App>,
}

impl Target {
  pub fn recorded(app: App) -> Self {
    Self {
      workspace_id: app.workspace_id,
      item_id: Some(app.item_id),
      first_publish: None,
      parameters: Inputs::new(),
      connections: BTreeMap::new(),
    }
  }

  pub fn app(&self) -> Option<App> {
    Some(App { workspace_id: self.workspace_id.clone(), item_id: self.item_id.clone()? })
  }

  pub fn valid(&self) -> bool {
    if !guid(&self.workspace_id) {
      return false;
    }
    if let Some(first) = &self.first_publish {
      if !text(&first.workspace, 1024) || !text(&first.name, 1024) || first.name.trim() != first.name {
        return false;
      }
      if let Some(key) = &first.create_id {
        return self.item_id.is_none() && guid(key) && first.name.chars().count() <= 128;
      }
    }
    self.item_id.as_deref().is_some_and(guid)
  }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
  Create,
  Replace,
  Update,
}

/// Resolved by Fabricator at review, never trusted from a saved pipeline.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
  pub workspace_id: String,
  pub workspace: String,
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub item_id: Option<String>,
  pub operation: Operation,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
  Github,
  Azure,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
  Start,
  Follow,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Step {
  Publish {
    name: String,
    targets: Vec<Target>,
    finish_step: bool,
  },
  Pause {
    name: String,
    message: String,
  },
  Script {
    name: String,
    script: String,
  },
  Review {
    name: String,
    base: String,
    check: String,
    require_approval: bool,
  },
  Workflow {
    name: String,
    provider: Provider,
    mode: Mode,
    workflow: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    organization: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    project: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    inputs: Inputs,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    environment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    destination: Option<App>,
  },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Plan {
  pub id: String,
  pub name: String,
  pub steps: Vec<Step>,
}

pub fn branch(value: &str) -> bool {
  valid_token(value, "-_./", 180) && !value.contains("..") && !value.ends_with('/') && !value.contains("//")
}

fn valid_token(value: &str, punctuation: &str, max: usize) -> bool {
  !value.is_empty()
    && value.len() <= max
    && !value.starts_with(['-', '.', '/'])
    && value.chars().all(|c| c.is_ascii_alphanumeric() || punctuation.contains(c))
}

pub(super) fn workflow_file(file: &str) -> bool {
  valid_token(file, "-_.", 180) && (file.ends_with(".yml") || file.ends_with(".yaml"))
}

pub(super) fn script_name(name: &str) -> bool {
  valid_token(name, "-_:.", 100)
}

fn text(value: &str, max: usize) -> bool {
  !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

fn public_inputs(values: &Inputs) -> bool {
  values.len() <= 25
    && values.iter().all(|(key, value)| {
      let upper = key.to_ascii_uppercase();
      valid_token(key, "_-", 80)
        && !["TOKEN", "PASSWORD", "SECRET", "CREDENTIAL", "API_KEY", "PRIVATE_KEY", "CONNECTION_STRING"]
          .iter()
          .any(|word| upper.contains(word))
        && text(value, 512)
        && !value.contains("://")
        && !value.starts_with(['@', '/', '\\'])
    })
}

impl Step {
  /// Runs on this computer, in the run's working copy.
  pub fn local(&self) -> bool {
    matches!(self, Self::Publish { .. } | Self::Script { .. })
  }

  /// Runs on GitHub or Azure DevOps.
  pub fn remote(&self) -> bool {
    matches!(self, Self::Review { .. } | Self::Workflow { .. })
  }
}

impl Plan {
  pub fn has_local_steps(&self) -> bool {
    self.steps.iter().any(Step::local)
  }

  pub fn has_remote_steps(&self) -> bool {
    self.steps.iter().any(Step::remote)
  }

  pub fn routes(&self) -> impl Iterator<Item = &App> {
    self.steps.iter().filter_map(|s| match s {
      Step::Workflow { destination, .. } => destination.as_ref(),
      _ => None,
    })
  }

  pub fn targets(&self) -> impl Iterator<Item = &Target> {
    self.steps.iter().flat_map(|s| match s {
      Step::Publish { targets, .. } => targets.as_slice(),
      _ => &[],
    })
  }

  pub fn validate(&self) -> Result<(), String> {
    let invalid = || problem("invalid");
    if !valid_token(&self.id, "_-", 80)
      || self.id == "new"
      || !text(&self.name, 200)
      || !(1..=32).contains(&self.steps.len())
      || serde_json::to_vec(self).map_err(|_| invalid())?.len() > 128 * 1024
    {
      return Err(invalid());
    }
    let mut ids = HashSet::new();
    let mut creates = HashSet::new();
    let mut reviewed = false;
    let mut approval = false;
    let mut tasks = 0;
    for step in &self.steps {
      tasks += 1;
      let name = match step {
        Step::Publish { name, targets, .. } => {
          if reviewed || targets.is_empty() {
            return Err(invalid());
          }
          tasks += targets.len() - 1;
          for target in targets {
            if !target.valid() || !ids.insert(target.workspace_id.to_lowercase()) {
              return Err(problem("target"));
            }
            if let Some(key) = target.first_publish.as_ref().and_then(|first| first.create_id.as_ref()) {
              if !creates.insert(key.to_lowercase()) {
                return Err(problem("target"));
              }
            }
            if !public_inputs(&target.parameters)
              || target.connections.len() > 50
              || target.connections.iter().any(|(k, v)| !text(k, 128) || !v.valid())
            {
              return Err(problem("inputs"));
            }
          }
          name
        }
        Step::Script { name, script } => {
          // A merge can change executable source. Never run the new code on an old approval.
          if reviewed || !script_name(script) {
            return Err(invalid());
          }
          name
        }
        Step::Pause { name, message } => {
          if !text(message, 1000) {
            return Err(invalid());
          }
          name
        }
        Step::Review { name, base, check, require_approval } => {
          if reviewed || !branch(base) || (!check.is_empty() && !workflow_file(check)) {
            return Err(invalid());
          }
          reviewed = true;
          approval = *require_approval;
          name
        }
        Step::Workflow { name, provider, mode, workflow, organization, project, inputs, environment, destination } => {
          if !public_inputs(inputs) || (*mode == Mode::Follow && !inputs.is_empty()) {
            return Err(problem("inputs"));
          }
          match provider {
            Provider::Github if !workflow_file(workflow) || !organization.is_empty() || !project.is_empty() => {
              return Err(invalid())
            }
            Provider::Azure
              if !valid_token(organization, "-", 50)
                || !valid_token(project, " -_.", 128)
                || !workflow.parse::<u32>().is_ok_and(|id| id > 0)
                || !environment.is_empty() =>
            {
              return Err(invalid())
            }
            _ => {}
          }
          if !environment.is_empty() && !text(environment, 180) {
            return Err(invalid());
          }
          if let Some(app) = destination {
            if !approval
              || *mode != Mode::Follow
              || environment.is_empty()
              || !app.valid()
              || !ids.insert(app.workspace_id.to_lowercase())
            {
              return Err(problem("route"));
            }
          }
          name
        }
      };
      if !text(name, 200) || tasks > 100 {
        return Err(invalid());
      }
    }
    Ok(())
  }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
  Private,
  Shared,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Saved {
  pub scope: Scope,
  pub plan: Plan,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
  pub revision: String,
  pub digest: String,
  pub branch: String,
  pub folder: String,
  pub dirty: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub repo: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub github_account: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
  pub id: String,
  pub tenant: String,
  pub user: String,
}

impl Identity {
  pub fn label(&self) -> String {
    format!("{} · {}", self.user, self.tenant)
  }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
  Queued,
  Running,
  Waiting,
  Paused,
  Failed,
  Uncertain,
  Destructive,
  Interrupted,
  Stopped,
  Succeeded,
  /// (A destination) the person running the plan chose to go on without.
  Skipped,
}

impl Status {
  pub fn finished(self) -> bool {
    matches!(self, Self::Stopped | Self::Succeeded)
  }
  pub fn executing(self) -> bool {
    matches!(self, Self::Running | Self::Waiting)
  }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
  pub step: usize,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub target: Option<usize>,
  pub status: Status,
  pub attempts: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub finished_at: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub phase: Option<Phase>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub revision: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub detail: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub remote_id: Option<u64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub preview_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub log: Option<String>,
}

impl Task {
  fn queued(step: usize, target: Option<usize>) -> Self {
    Self {
      step,
      target,
      status: Status::Queued,
      attempts: 0,
      started_at: None,
      finished_at: None,
      phase: None,
      revision: None,
      detail: None,
      url: None,
      remote_id: None,
      preview_url: None,
      log: None,
    }
  }

  pub fn requeue(&mut self) {
    self.status = Status::Queued;
    self.started_at = None;
    self.finished_at = None;
    self.phase = None;
    self.detail = None;
    self.log = None;
  }

  pub fn start(&mut self, phase: Phase, revision: String) {
    self.requeue();
    self.status = Status::Running;
    self.attempts += 1;
    self.started_at = Some(crate::commands::util::now_iso());
    self.phase = Some(phase);
    self.revision = Some(revision);
  }

  pub fn settle(&mut self, status: Status) {
    self.status = status;
    self.finished_at = Some(crate::commands::util::now_iso());
  }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
  pub id: String,
  pub plan: Plan,
  #[serde(default)]
  pub destinations: Vec<Destination>,
  pub source: Source,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub account: Option<String>,
  pub identity: Option<Identity>,
  pub started_at: String,
  pub updated_at: String,
  pub status: Status,
  pub tasks: Vec<Task>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub merged: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

impl Run {
  pub fn new(plan: Plan, source: Source, identity: Option<Identity>) -> Run {
    let mut tasks = vec![];
    for (i, step) in plan.steps.iter().enumerate() {
      if let Step::Publish { targets, .. } = step {
        tasks.extend((0..targets.len()).map(|j| Task::queued(i, Some(j))));
      } else {
        tasks.push(Task::queued(i, None));
      }
    }
    let now = crate::commands::util::now_iso();
    Run {
      id: Uuid::new_v4().to_string(),
      plan,
      destinations: Vec::new(),
      source,
      account: identity.as_ref().map(Identity::label),
      identity,
      started_at: now.clone(),
      updated_at: now,
      status: Status::Running,
      tasks,
      merged: None,
      error: None,
    }
  }

  /// The action to run next, or how the run stands when there's none. A destination that failed
  /// or needs a decision doesn't keep the others in its step waiting, if the plan says to try them.
  pub fn next(&self) -> Result<usize, Status> {
    let mut held: Option<(usize, Status)> = None;
    for (index, task) in self.tasks.iter().enumerate() {
      if held.is_some_and(|(step, _)| step != task.step) {
        break;
      }
      match task.status {
        Status::Succeeded | Status::Skipped => {}
        Status::Queued | Status::Waiting => return Ok(index),
        status @ (Status::Failed | Status::Uncertain | Status::Destructive)
          if matches!(self.plan.steps[task.step], Step::Publish { finish_step: true, .. }) =>
        {
          // What needs a decision comes before what can just be retried.
          let first = held.map_or(status, |(_, first)| if first == Status::Failed { status } else { first });
          held = Some((task.step, first));
        }
        status => return Err(status),
      }
    }
    Err(held.map_or(Status::Succeeded, |(_, status)| status))
  }

  pub fn remote_ref(&self) -> (&str, &str) {
    if let Some(sha) = &self.merged {
      if let Some(Step::Review { base, .. }) = self.plan.steps.iter().find(|s| matches!(s, Step::Review { .. })) {
        return (base, sha);
      }
    }
    (&self.source.branch, &self.source.revision)
  }
}
