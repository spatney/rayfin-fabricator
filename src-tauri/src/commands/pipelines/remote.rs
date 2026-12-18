//! Start once, then follow the exact PR/run. A successful workflow is not proof that a
//! particular Fabric app was updated: that needs a matching deployment receipt.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;

use crate::services::{
  diagnostics,
  exec::{self, RunOptions},
  store,
  team::{self, gh, naming},
};
use crate::types::StudioProject;

use super::model::{App, Inputs, Mode, Plan, Provider, Run, Source, Status, Step, Task};
use super::progress::{Check, Phase, Worker};
use super::{enabled, problem};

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

fn gh_error(e: gh::GhError) -> String {
  diagnostics::redact_secrets(&e.message).chars().take(500).collect()
}

fn permit(stop: &AtomicBool) -> Result<(), String> {
  if stop.load(Ordering::Acquire) {
    return Err(problem("stopped"));
  }
  enabled()
}

fn repo(source: &Source) -> Result<&str, String> {
  source
    .repo
    .as_deref()
    .filter(|s| s.is_ascii() && naming::parse_repo(s).as_deref() == Some(s))
    .ok_or_else(|| problem("github"))
}

async fn pushed(full: &str, branch: &str, sha: &str) -> Result<(), String> {
  let path = format!("repos/{full}/branches/{}", gh::encode(branch));
  let info = gh::api("GET", &path, None).await.map_err(gh_error)?;
  if info["commit"]["sha"] != sha {
    return Err(problem("push"));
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
    let viewer = gh::api("GET", "user", None).await.map_err(gh_error)?;
    let login = viewer["login"].as_str().filter(|s| gh::is_login(s)).ok_or_else(|| problem("github"))?;
    pushed(full, &source.branch, &source.revision).await?;
    Ok::<_, String>(gh::account_ref(login, &gh::current_host()))
  })
  .await?;
  source.github_account = Some(account);
  Ok(source)
}

fn matching_pr(pr: &Value, full: &str, source: &Source, base: &str) -> bool {
  pr["head"]["repo"]["full_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(full))
    && pr["head"]["sha"] == source.revision
    && pr["head"]["ref"] == source.branch
    && pr["base"]["ref"] == base
}

fn waiting(task: &mut Task, phase: Phase) {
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
) -> Result<Option<gh::Run>, String> {
  let path = format!("repos/{full}/actions/workflows/{workflow}/runs?head_sha={sha}&event={event}&per_page=50");
  let result = gh::api("GET", &path, None).await.map_err(gh_error)?;
  let runs = result["workflow_runs"].as_array().ok_or_else(|| problem("provider"))?;
  Ok(runs.iter().filter_map(gh::run_of).find(|r| {
    !r.is_draft()
      && r.head_sha == sha
      && r.head_branch.as_deref() == Some(branch)
      && r.event == event
      && pr.is_none_or(|n| r.pr_number.is_none_or(|number| n == number))
  }))
}

async fn review(run: &mut Run, index: usize, stop: &AtomicBool) -> Result<(), String> {
  let source = &run.source;
  let full = repo(source)?;
  let task = &mut run.tasks[index];
  let Step::Review { base, check, require_approval, .. } = &run.plan.steps[task.step] else {
    return Err(problem("invalid"));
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
      let list = gh::api("GET", &query, None).await.map_err(gh_error)?;
      let prs = list.as_array().ok_or_else(|| problem("provider"))?;
      let pr = if let Some(found) = prs.first() {
        found.clone()
      } else {
        permit(stop)?;
        let request = json!({"head":source.branch, "base":base, "title":run.plan.name});
        task.status = Status::Uncertain;
        gh::api("POST", &format!("repos/{full}/pulls"), Some(&request)).await.map_err(gh_error)?
      };
      if !matching_pr(&pr, full, source, base) {
        return Err(problem("changedHead"));
      }
      let n = pr["number"].as_u64().ok_or_else(|| problem("provider"))?;
      if pr["draft"] == true {
        permit(stop)?;
        task.status = Status::Uncertain;
        gh::mark_ready(full, n).await.map_err(gh_error)?;
      }
      task.remote_id = Some(n);
      task.url = Some(format!("https://{}/{full}/pull/{n}", gh::current_host()));
      waiting(task, Phase::CheckReview);
      return Ok(());
    }
  };
  let pr = gh::api("GET", &format!("repos/{full}/pulls/{number}"), None).await.map_err(gh_error)?;
  if !matching_pr(&pr, full, source, base) {
    return Err(problem("changedHead"));
  }
  let merged = pr["merged"] == true;
  if !merged && pr["state"] != "open" {
    return Err(problem("closed"));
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
      return Err(problem("checkFailed"));
    }
    if check == naming::WORKFLOW_FILE && !source.folder.is_empty() {
      if let Some(author) = pr["user"]["login"].as_str() {
        let env = naming::preview_environment(&source.folder, author);
        if let Some(record) = gh::latest_deployment(full, &env).await.map_err(gh_error)? {
          if record.sha.as_ref() == Some(&source.revision) && record.state == "success" && record.url.is_some() {
            task.preview_url = record.url;
          }
        }
      }
    }
  }
  if *require_approval {
    let author = pr["user"]["login"].as_str().ok_or_else(|| problem("provider"))?;
    let mut reviews =
      gh::api_list(&format!("repos/{full}/pulls/{number}/reviews?per_page=100")).await.map_err(gh_error)?;
    reviews.retain(|r| r["commit_id"] == source.revision);
    if gh::count_approvals(&reviews, author) == 0 {
      if merged {
        return Err(problem("unapproved"));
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

async fn github(run: &mut Run, index: usize, project: &StudioProject, worker: &Worker) -> Result<(), String> {
  let full = repo(&run.source)?;
  let (branch, sha) = run.remote_ref();
  let (branch, sha) = (branch.to_owned(), sha.to_owned());
  let Step::Workflow { mode, workflow, inputs, environment, destination, .. } = &run.plan.steps[run.tasks[index].step]
  else {
    return Err(problem("invalid"));
  };
  let inputs = mapped(inputs, run);
  let task = &mut run.tasks[index];
  let job = if let Some(id) = task.remote_id {
    gh::run(full, id).await.map_err(gh_error)?
  } else if *mode == Mode::Start {
    pushed(full, &branch, &sha).await?;
    permit(&worker.stop)?;
    // Older API versions send 204 unless explicitly asked for the run ID. A lost response
    // is not permission to dispatch again or attach to an unrelated concurrent run.
    let body = json!({"ref":branch, "inputs":inputs, "return_run_details":true});
    task.status = Status::Uncertain;
    let reply = gh::api("POST", &format!("repos/{full}/actions/workflows/{workflow}/dispatches"), Some(&body))
      .await
      .map_err(gh_error)?;
    let id = reply["workflow_run_id"].as_u64().ok_or_else(|| problem("noReceipt"))?;
    task.remote_id = Some(id);
    task.url = Some(format!("https://{}/{full}/actions/runs/{id}", gh::current_host()));
    waiting(task, Phase::TrackRun);
    return Ok(());
  } else {
    let Some(job) = matching_run(full, workflow, &sha, &branch, "push", None).await? else {
      waiting(task, Phase::FindRun);
      return Ok(());
    };
    job
  };
  if job.head_sha != sha
    || job.head_branch.as_ref() != Some(&branch)
    || job.workflow_path.as_deref() != Some(&format!(".github/workflows/{workflow}"))
    || job.event != if *mode == Mode::Follow { "push" } else { "workflow_dispatch" }
  {
    return Err(problem("wrongRun"));
  }
  task.remote_id = Some(job.id);
  task.url = Some(job.url);
  if job.status != "completed" {
    waiting(task, provider_phase(&job.status));
    return Ok(());
  }
  if job.conclusion.as_deref() != Some("success") {
    return Err(problem("checkFailed"));
  }
  if !environment.is_empty() {
    worker.phase(Phase::Receipt);
    let record = gh::latest_deployment(full, environment)
      .await
      .map_err(gh_error)?
      .filter(|r| receipt_matches(r, &sha, job.id, destination.as_ref()))
      .ok_or_else(|| problem("noReceipt"))?;
    task.preview_url = record.url.clone();
    if project.team.is_some() {
      team::save_binding(&project.id, |b| b.production = Some(record));
      team::apply_view(&project.id);
    } else if let Some(app) = destination {
      super::local::record_workflow(project, app, &sha).await?;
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

async fn azure(run: &mut Run, index: usize, stop: &AtomicBool) -> Result<(), String> {
  let (branch, sha) = run.remote_ref();
  let (branch, sha) = (branch.to_owned(), sha.to_owned());
  let Step::Workflow { mode, workflow, organization, project, inputs, .. } = &run.plan.steps[run.tasks[index].step]
  else {
    return Err(problem("invalid"));
  };
  let inputs = mapped(inputs, run);
  let task = &mut run.tasks[index];
  let org = format!("https://dev.azure.com/{organization}");
  let mut args: Vec<String> = vec!["pipelines".into()];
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
          return Err(problem("inputs"));
        }
        args.push(format!("{k}={v}"));
      }
    }
    permit(stop)?;
    task.status = Status::Uncertain;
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
    task.log = Some(diagnostics::redact_secrets(&result.stderr).chars().take(1000).collect());
    return Err(problem("azureCli"));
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
    return Err(problem("wrongRun"));
  }
  task.remote_id = Some(id);
  task.url = Some(format!("{org}/{}/_build/results?buildId={id}", gh::encode(project)));
  if job["status"] != "completed" {
    waiting(task, provider_phase(job["status"].as_str().unwrap_or_default()));
    return Ok(());
  }
  if job["result"] != "succeeded" {
    return Err(problem("checkFailed"));
  }
  task.status = Status::Succeeded;
  Ok(())
}

pub async fn advance(project: &StudioProject, run: &mut Run, index: usize, worker: &Worker) -> Result<(), String> {
  let account = run.source.github_account.clone();
  gh::as_account(account, async {
    match run.plan.steps[run.tasks[index].step] {
      Step::Review { .. } => review(run, index, &worker.stop).await,
      Step::Workflow { provider: Provider::Github, .. } => github(run, index, project, worker).await,
      Step::Workflow { provider: Provider::Azure, .. } => azure(run, index, &worker.stop).await,
      _ => Err(problem("invalid")),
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
