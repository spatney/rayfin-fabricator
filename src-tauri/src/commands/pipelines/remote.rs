//! Start once, then follow the exact PR/run. A successful workflow is not proof that a
//! particular Fabric app was updated: that needs a matching deployment receipt.

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;

use crate::services::{
  diagnostics,
  exec::{self, CancelToken, RunOptions},
  store,
  team::{self, gh, naming},
};
use crate::types::StudioProject;

use super::model::{App, Inputs, Mode, Plan, Provider, Run, Source, Status, Step, Task};
use super::problem;
use super::progress::{Check, Phase};
use super::runner::Job;

/// Why a step on a provider didn't get further.
#[derive(Debug, PartialEq)]
pub struct Setback {
  pub message: String,
  /// The provider can't be reached, or can't answer now. The step goes on once it can.
  pub away: bool,
}

impl From<String> for Setback {
  fn from(message: String) -> Self {
    Self { message, away: false }
  }
}

impl From<gh::GhError> for Setback {
  fn from(e: gh::GhError) -> Self {
    Self { message: diagnostics::redact_secrets(&e.message).chars().take(500).collect(), away: e.away }
  }
}

/// How the Azure CLI says that it couldn't reach Azure DevOps.
static AZ_OFFLINE_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)connection (?:aborted|reset|refused|error)|max retries exceeded|newconnectionerror|getaddrinfo|name resolution|timed out|temporary failure|service unavailable|bad gateway").unwrap()
});

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bridge {
  pub base: String,
  pub folder: String,
  pub require_approval: bool,
}

pub fn bridge(project: &StudioProject) -> Result<Option<Bridge>, String> {
  let Some(binding) = &project.team else { return Ok(None) };
  let workspace = store::find_team_workspace(&binding.workspace_id).ok_or_else(|| problem("team"))?;
  Ok(Some(Bridge {
    base: workspace.default_branch,
    folder: binding.folder.clone(),
    require_approval: workspace.manifest.as_ref().is_some_and(|m| m.settings.require_review),
  }))
}

pub fn verify_team(project: &StudioProject, plan: &Plan) -> Result<(), String> {
  let Some(bridge) = bridge(project)? else { return Ok(()) };
  team::require_enabled()?;
  fits_team(&bridge, plan)
}

/// A team's app only goes live through its workspace's own review and workflow.
fn fits_team(bridge: &Bridge, plan: &Plan) -> Result<(), String> {
  let mut review = false;
  let mut publish = false;
  for step in &plan.steps {
    match step {
      Step::Review { base, check, require_approval, .. }
        if *base == bridge.base
          && check == naming::WORKFLOW_FILE
          && (!bridge.require_approval || *require_approval) =>
      {
        review = true
      }
      Step::Workflow { mode: Mode::Follow, provider: Provider::Github, workflow, environment, .. }
        if review
          && !publish
          && workflow == naming::WORKFLOW_FILE
          && *environment == naming::production_environment(&bridge.folder) =>
      {
        publish = true
      }
      Step::Pause { .. } => {}
      _ => return Err(problem("team")),
    }
  }
  if !publish {
    return Err(problem("team"));
  }
  Ok(())
}

fn permit(stop: &CancelToken) -> Result<(), Setback> {
  if stop.is_cancelled() {
    return Err(problem("stopped").into());
  }
  Ok(())
}

fn repo(source: &Source) -> Result<&str, String> {
  source
    .repo
    .as_deref()
    .filter(|s| s.is_ascii() && naming::parse_repo(s).as_deref() == Some(s))
    .ok_or_else(|| problem("github"))
}

async fn pushed(full: &str, branch: &str, sha: &str) -> Result<(), Setback> {
  let path = format!("repos/{full}/branches/{}", gh::encode(branch));
  let info = gh::api("GET", &path, None).await?;
  if info["commit"]["sha"] != sha {
    return Err(problem("push").into());
  }
  Ok(())
}

pub async fn preflight(mut source: Source, plan: &Plan, on_check: &Channel<Check>) -> Result<Source, String> {
  if !plan.steps.iter().any(|s| matches!(s, Step::Review { .. } | Step::Workflow { provider: Provider::Github, .. })) {
    return Ok(source);
  }
  Check::Github.send(on_check);
  let full = repo(&source)?;
  let account = gh::as_account(source.github_account.clone(), async {
    let viewer = gh::api("GET", "user", None).await?;
    let login = viewer["login"].as_str().filter(|s| gh::is_login(s)).ok_or_else(|| problem("github"))?;
    pushed(full, &source.branch, &source.revision).await?;
    Ok::<_, Setback>(gh::account_ref(login, &gh::current_host()))
  })
  .await
  .map_err(|e| e.message)?;
  source.github_account = Some(account);
  Ok(source)
}

fn matching_pr(pr: &Value, full: &str, source: &Source, base: &str) -> bool {
  pr["head"]["repo"]["full_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(full))
    && pr["head"]["sha"] == source.revision
    && pr["head"]["ref"] == source.branch
    && pr["base"]["ref"] == base
}

pub(super) fn waiting(task: &mut Task, phase: Phase) {
  task.status = Status::Waiting;
  task.phase = Some(phase);
  task.detail = None;
}

fn provider_phase(status: &str) -> Phase {
  match status {
    "queued" | "pending" | "requested" | "notStarted" => Phase::RemoteQueued,
    "in_progress" | "inProgress" => Phase::RemoteRunning,
    "waiting" | "postponed" => Phase::RemoteWaiting,
    _ => Phase::TrackRun,
  }
}

async fn matching_run(
  full: &str,
  workflow: &str,
  sha: &str,
  branch: &str,
  event: &str,
  pr: Option<u64>,
) -> Result<Option<gh::Run>, Setback> {
  let path = format!("repos/{full}/actions/workflows/{workflow}/runs?head_sha={sha}&event={event}&per_page=50");
  let result = gh::api("GET", &path, None).await?;
  let runs = result["workflow_runs"].as_array().ok_or_else(|| problem("provider"))?;
  Ok(runs.iter().filter_map(gh::run_of).find(|r| {
    !r.is_draft()
      && r.head_sha == sha
      && r.head_branch.as_deref() == Some(branch)
      && r.event == event
      && pr.is_none_or(|n| r.pr_number.is_none_or(|number| n == number))
  }))
}

/// Every request here can be sent again: a pull request that was opened is found the next time.
async fn review(run: &mut Run, index: usize, stop: &CancelToken) -> Result<(), Setback> {
  let source = &run.source;
  let full = repo(source)?;
  let task = &mut run.tasks[index];
  let Step::Review { base, check, require_approval, .. } = &run.plan.steps[task.step] else {
    return Err(problem("invalid").into());
  };
  let number = match task.remote_id {
    Some(n) => n,
    None => {
      pushed(full, &source.branch, &source.revision).await?;
      let owner = full.split_once('/').ok_or_else(|| problem("github"))?.0;
      let query = format!(
        "repos/{full}/pulls?state=open&base={}&head={}",
        gh::encode(base),
        gh::encode(&format!("{owner}:{}", source.branch))
      );
      let list = gh::api("GET", &query, None).await?;
      let prs = list.as_array().ok_or_else(|| problem("provider"))?;
      let pr = if let Some(found) = prs.first() {
        found.clone()
      } else {
        permit(stop)?;
        let request = json!({"head":source.branch, "base":base, "title":run.plan.name});
        gh::api("POST", &format!("repos/{full}/pulls"), Some(&request)).await?
      };
      if !matching_pr(&pr, full, source, base) {
        return Err(problem("changedHead").into());
      }
      let n = pr["number"].as_u64().ok_or_else(|| problem("provider"))?;
      if pr["draft"] == true {
        permit(stop)?;
        gh::mark_ready(full, n).await?;
      }
      task.remote_id = Some(n);
      task.url = Some(format!("https://{}/{full}/pull/{n}", gh::current_host()));
      waiting(task, Phase::CheckReview);
      return Ok(());
    }
  };
  let pr = gh::api("GET", &format!("repos/{full}/pulls/{number}"), None).await?;
  if !matching_pr(&pr, full, source, base) {
    return Err(problem("changedHead").into());
  }
  let merged = pr["merged"] == true;
  if !merged && pr["state"] != "open" {
    return Err(problem("closed").into());
  }
  if !check.is_empty() {
    let check_run = matching_run(full, check, &source.revision, &source.branch, "pull_request", Some(number)).await?;
    let Some(check_run) = check_run else {
      waiting(task, Phase::Checks);
      return Ok(());
    };
    task.preview_url = Some(check_run.url);
    if check_run.status != "completed" {
      waiting(task, provider_phase(&check_run.status));
      return Ok(());
    }
    if check_run.conclusion.as_deref() != Some("success") {
      return Err(problem("checkFailed").into());
    }
    if check == naming::WORKFLOW_FILE && !source.folder.is_empty() {
      if let Some(author) = pr["user"]["login"].as_str() {
        let env = naming::preview_environment(&source.folder, author);
        if let Some(record) = gh::latest_deployment(full, &env).await? {
          if record.sha.as_ref() == Some(&source.revision) && record.state == "success" && record.url.is_some() {
            task.preview_url = record.url;
          }
        }
      }
    }
  }
  if *require_approval {
    let author = pr["user"]["login"].as_str().ok_or_else(|| problem("provider"))?;
    let mut reviews = gh::api_list(&format!("repos/{full}/pulls/{number}/reviews?per_page=100")).await?;
    reviews.retain(|r| r["commit_id"] == source.revision);
    if gh::count_approvals(&reviews, author) == 0 {
      if merged {
        return Err(problem("unapproved").into());
      }
      waiting(task, Phase::Approval);
      return Ok(());
    }
  }
  if !merged {
    waiting(task, Phase::Merge);
    return Ok(());
  }
  let sha = pr["merge_commit_sha"]
    .as_str()
    .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    .ok_or_else(|| problem("provider"))?;
  run.merged = Some(sha.to_owned());
  task.status = Status::Succeeded;
  Ok(())
}

fn mapped(inputs: &Inputs, run: &Run) -> Inputs {
  let (branch, sha) = run.remote_ref();
  inputs
    .iter()
    .map(|(key, text)| {
      (
        key.clone(),
        match text.as_str() {
          "$revision" => sha,
          "$branch" => branch,
          "$runId" => &run.id,
          "$folder" => &run.source.folder,
          _ => text,
        }
        .to_owned(),
      )
    })
    .collect()
}

fn receipt_matches(record: &crate::types::TeamDeployRecord, sha: &str, run_id: u64, app: Option<&App>) -> bool {
  let suffix = format!("/actions/runs/{run_id}");
  record.sha.as_deref() == Some(sha)
    && record.state == "success"
    && record.log_url.as_ref().is_some_and(|url| url.trim_end_matches('/').ends_with(&suffix))
    && app.is_none_or(|expected| {
      expected
        .matches(record.workspace_id.as_deref().unwrap_or_default(), record.item_id.as_deref().unwrap_or_default())
    })
}

/// Save that a workflow is about to start, which a restart couldn't tell the outcome of. A step
/// that waited for the connection doesn't say so yet.
fn starting(job: &Job<'_>, run: &mut Run, index: usize) -> Result<(), String> {
  let task = &mut run.tasks[index];
  if task.status != Status::Running {
    task.status = Status::Running;
    task.phase = Some(Phase::Dispatch);
    run.status = Status::Running;
    job.save(run)?;
    job.worker.watch(run, index);
  }
  Ok(())
}

async fn github(job: &Job<'_>, run: &mut Run, index: usize) -> Result<(), Setback> {
  let full = repo(&run.source)?;
  let (branch, sha) = run.remote_ref();
  let (branch, sha) = (branch.to_owned(), sha.to_owned());
  let Step::Workflow { mode, workflow, inputs, environment, destination, .. } = &run.plan.steps[run.tasks[index].step]
  else {
    return Err(problem("invalid").into());
  };
  let inputs = mapped(inputs, run);
  let task = &mut run.tasks[index];
  let found = if let Some(id) = task.remote_id {
    gh::run(full, id).await?
  } else if *mode == Mode::Start {
    pushed(full, &branch, &sha).await?;
    permit(&job.worker.stop)?;
    // Older API versions send 204 unless explicitly asked for the run ID. A lost response
    // is not permission to dispatch again or attach to an unrelated concurrent run.
    let body = json!({"ref":branch, "inputs":inputs, "return_run_details":true});
    let path = format!("repos/{full}/actions/workflows/{workflow}/dispatches");
    let full = full.to_owned();
    starting(job, run, index)?;
    let task = &mut run.tasks[index];
    let reply = gh::api("POST", &path, Some(&body)).await.map_err(|e| {
      // Asking again could start a second one.
      if e.away {
        task.status = Status::Uncertain;
      }
      Setback { away: false, ..e.into() }
    })?;
    let Some(id) = reply["workflow_run_id"].as_u64() else {
      task.status = Status::Uncertain;
      return Err(problem("noReceipt").into());
    };
    task.remote_id = Some(id);
    task.url = Some(format!("https://{}/{full}/actions/runs/{id}", gh::current_host()));
    waiting(task, Phase::TrackRun);
    return Ok(());
  } else {
    let Some(found) = matching_run(full, workflow, &sha, &branch, "push", None).await? else {
      waiting(task, Phase::FindRun);
      return Ok(());
    };
    found
  };
  if found.head_sha != sha
    || found.head_branch.as_ref() != Some(&branch)
    || found.workflow_path.as_deref() != Some(&format!(".github/workflows/{workflow}"))
    || found.event != if *mode == Mode::Follow { "push" } else { "workflow_dispatch" }
  {
    return Err(problem("wrongRun").into());
  }
  task.remote_id = Some(found.id);
  task.url = Some(found.url);
  if found.status != "completed" {
    waiting(task, provider_phase(&found.status));
    return Ok(());
  }
  if found.conclusion.as_deref() != Some("success") {
    return Err(problem("checkFailed").into());
  }
  if !environment.is_empty() {
    job.worker.phase(Phase::Receipt);
    let record = gh::latest_deployment(full, environment).await?;
    let Some(record) = record.filter(|r| receipt_matches(r, &sha, found.id, destination.as_ref())) else {
      // GitHub can record the deployment a moment after the run ends: look once more.
      if task.phase == Some(Phase::Receipt) {
        return Err(problem("noReceipt").into());
      }
      waiting(task, Phase::Receipt);
      return Ok(());
    };
    task.preview_url = record.url.clone();
    if job.project.team.is_some() {
      team::save_binding(&job.project.id, |b| b.production = Some(record));
      team::apply_view(&job.project.id);
    } else if let Some(app) = destination {
      super::local::record_workflow(job, app, &sha).await?;
    }
  }
  task.status = Status::Succeeded;
  Ok(())
}

fn azure_matches(job: &Value, pipeline: &str, branch: &str, sha: &str) -> bool {
  job["definition"]["id"].as_u64().is_some_and(|n| n.to_string() == pipeline)
    && job["sourceVersion"] == sha
    && job["sourceBranch"] == format!("refs/heads/{branch}")
}

async fn azure(run: &mut Run, index: usize, stop: &CancelToken) -> Result<(), Setback> {
  let (branch, sha) = run.remote_ref();
  let (branch, sha) = (branch.to_owned(), sha.to_owned());
  let Step::Workflow { mode, workflow, organization, project, inputs, .. } = &run.plan.steps[run.tasks[index].step]
  else {
    return Err(problem("invalid").into());
  };
  let inputs = mapped(inputs, run);
  let task = &mut run.tasks[index];
  let org = format!("https://dev.azure.com/{organization}");
  let mut args: Vec<String> = vec!["pipelines".into()];
  let starts = task.remote_id.is_none() && *mode == Mode::Start;
  if let Some(id) = task.remote_id {
    args.extend(["runs".into(), "show".into(), "--id".into(), id.to_string()]);
  } else if *mode == Mode::Follow {
    args.extend([
      "runs".into(),
      "list".into(),
      "--pipeline-ids".into(),
      workflow.clone(),
      "--branch".into(),
      branch.clone(),
    ]);
  } else {
    args.extend([
      "run".into(),
      "--id".into(),
      workflow.clone(),
      "--branch".into(),
      branch.clone(),
      "--commit-id".into(),
      sha.clone(),
    ]);
    if !inputs.is_empty() {
      args.push("--parameters".into());
      for (k, v) in &inputs {
        if !v.chars().all(|c| c.is_alphanumeric() || " -_./:".contains(c)) {
          return Err(problem("inputs").into());
        }
        args.push(format!("{k}={v}"));
      }
    }
    permit(stop)?;
  }
  args.extend([
    "--organization".into(),
    org.clone(),
    "--project".into(),
    project.clone(),
    "--only-show-errors".into(),
    "--output".into(),
    "json".into(),
  ]);
  let refs = args.iter().map(String::as_str).collect::<Vec<_>>();
  let result = exec::run("az", &refs, RunOptions::timeout(90_000)).await;
  if !result.ok {
    let away = !result.not_found && (result.stopped || AZ_OFFLINE_RE.is_match(&result.stderr));
    if away && !starts {
      return Err(Setback { message: problem("azureCli"), away });
    }
    // Asking again could start a second one.
    if away {
      task.status = Status::Uncertain;
    }
    task.log = Some(diagnostics::redact_secrets(&result.stderr).chars().take(1000).collect());
    return Err(problem("azureCli").into());
  }
  if starts {
    // Until it's clear which run started.
    task.status = Status::Uncertain;
  }
  let body: Value = serde_json::from_str(&result.stdout).map_err(|_| problem("provider"))?;
  let job = if task.remote_id.is_none() && *mode == Mode::Follow {
    let Some(job) = body.as_array().and_then(|jobs| jobs.iter().find(|j| azure_matches(j, workflow, &branch, &sha)))
    else {
      waiting(task, Phase::FindRun);
      return Ok(());
    };
    job
  } else {
    &body
  };
  let id = job["id"].as_u64().ok_or_else(|| problem("provider"))?;
  if !azure_matches(job, workflow, &branch, &sha) || task.remote_id.is_some_and(|expected| expected != id) {
    return Err(problem("wrongRun").into());
  }
  task.remote_id = Some(id);
  task.url = Some(format!("{org}/{}/_build/results?buildId={id}", gh::encode(project)));
  if job["status"] != "completed" {
    waiting(task, provider_phase(job["status"].as_str().unwrap_or_default()));
    return Ok(());
  }
  if job["result"] != "succeeded" {
    return Err(problem("checkFailed").into());
  }
  task.status = Status::Succeeded;
  Ok(())
}

/// Start what the action asks for, or see how it's going.
pub async fn advance(job: &Job<'_>, run: &mut Run, index: usize) -> Result<(), Setback> {
  let account = run.source.github_account.clone();
  let stop = &job.worker.stop;
  gh::as_account(account, async {
    match run.plan.steps[run.tasks[index].step] {
      Step::Review { .. } => review(run, index, stop).await,
      Step::Workflow { provider: Provider::Github, .. } => github(job, run, index).await,
      Step::Workflow { provider: Provider::Azure, .. } => azure(run, index, stop).await,
      _ => Err(problem("invalid").into()),
    }
  })
  .await
}

#[cfg(test)]
mod tests {
  use super::super::tests::{EU, ITEM};
  use super::*;

  #[test]
  fn remote_waits_distinguish_provider_progress_and_retry_keeps_the_job_only() {
    let mut run = super::super::tests::started();
    let task = &mut run.tasks[0];
    task.remote_id = Some(17);
    task.started_at = Some("before".into());
    for (github, azure, expected) in [
      ("queued", "notStarted", Phase::RemoteQueued),
      ("in_progress", "inProgress", Phase::RemoteRunning),
      ("waiting", "postponed", Phase::RemoteWaiting),
    ] {
      waiting(task, provider_phase(github));
      assert_eq!(task.phase, Some(expected));
      assert_eq!(provider_phase(azure), expected);
      assert_eq!(task.status, Status::Waiting);
    }
    task.detail = Some(problem("checkFailed"));
    task.requeue();
    assert_eq!(task.remote_id, Some(17));
    assert!(task.phase.is_none() && task.started_at.is_none() && task.detail.is_none());
  }

  #[test]
  fn a_teams_app_only_goes_live_through_its_own_review_and_workflow() {
    let bridge = Bridge { base: "main".into(), folder: "expenses".into(), require_approval: true };
    let review =
      json!({"kind":"review","name":"PR","base":"main","check":naming::WORKFLOW_FILE,"requireApproval":true});
    let live = json!({"kind":"workflow","name":"Live","provider":"github","mode":"follow",
      "workflow":naming::WORKFLOW_FILE,"environment":naming::production_environment("expenses")});
    let fits = |steps: Value| {
      fits_team(&bridge, &serde_json::from_value(json!({"id":"team","name":"Team","steps":steps})).unwrap()).is_ok()
    };
    assert!(fits(json!([review, {"kind":"pause","name":"Look","message":"Look"}, live])));
    let changed = |step: &Value, key: &str, value: Value| {
      let mut step = step.clone();
      step[key] = value;
      step
    };
    for steps in [
      json!([live]),
      json!([review]),
      json!([changed(&review, "requireApproval", json!(false)), live]),
      json!([changed(&review, "base", json!("next")), live]),
      json!([review, changed(&live, "environment", json!("another app"))]),
      json!([review, changed(&live, "mode", json!("start"))]),
      json!([{"kind":"script","name":"Run","script":"deploy"}, review, live]),
    ] {
      assert!(!fits(steps.clone()), "{steps}");
    }
  }

  #[test]
  fn a_green_workflow_is_not_a_receipt_for_another_run_or_item() {
    let expected = App { workspace_id: EU.into(), item_id: ITEM.into() };
    let mut record = gh::deploy_record(
      "production",
      &json!({"sha":"merged", "payload":{"itemId":ITEM,"workspaceId":EU}}),
      Some(&json!({"state":"success","log_url":"https://github.com/org/apps/actions/runs/172"})),
    );
    assert!(receipt_matches(&record, "merged", 172, Some(&expected)));
    assert!(!receipt_matches(&record, "merged", 17, Some(&expected)));
    assert!(!receipt_matches(&record, "before", 172, Some(&expected)));
    record.item_id = Some(EU.into());
    assert!(!receipt_matches(&record, "merged", 172, Some(&expected)));
  }

  #[test]
  fn azure_requires_the_requested_definition_branch_and_exact_revision() {
    let build = json!({"definition":{"id":42},"sourceVersion":"reviewed","sourceBranch":"refs/heads/release"});
    assert!(azure_matches(&build, "42", "release", "reviewed"));
    assert!(!azure_matches(&build, "41", "release", "reviewed"));
    assert!(!azure_matches(&build, "42", "main", "reviewed"));
    assert!(!azure_matches(&build, "42", "release", "newer"));
  }

  #[test]
  fn only_the_reviewed_pull_request_can_move_the_workflow_to_the_merge_commit() {
    let mut run = super::super::tests::started();
    let pr = json!({"base":{"ref":"main"},"head":{
      "sha":run.source.revision,"ref":"fix","repo":{"full_name":"demo/apps"}
    }});
    assert!(matching_pr(&pr, "demo/apps", &run.source, "main"));
    assert!(!matching_pr(&pr, "fork/apps", &run.source, "main"));
    assert!(!matching_pr(&pr, "demo/apps", &run.source, "production"));
    run.plan.steps = vec![Step::Review {
      name: "PR".into(),
      base: "main".into(),
      check: "preview.yml".into(),
      require_approval: true,
    }];
    let inputs = Inputs::from([("version".into(), "$revision".into()), ("ref".into(), "$branch".into())]);
    assert_eq!(mapped(&inputs, &run)["ref"], "fix");
    run.merged = Some("f".repeat(40));
    assert_eq!(mapped(&inputs, &run)["version"], "f".repeat(40));
    assert_eq!(mapped(&inputs, &run)["ref"], "main");
    run.source.revision = "c".repeat(40);
    assert!(!matching_pr(&pr, "demo/apps", &run.source, "main"));
  }
}
