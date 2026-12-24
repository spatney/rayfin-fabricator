//! Runs from the review to their end, on a stage.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde_json::{json, Value};

use super::progress::{Phase, Worker};
use super::stage::*;
use super::tests::{EU, ITEM, US};
use super::*;
use crate::commands::auth;
use crate::services::exec::{self, RunOptions, RunResult};

fn stop(worker: &Arc<Worker>) -> impl FnOnce() + Send + 'static {
  let worker = worker.clone();
  move || worker.stop.cancel()
}

#[tokio::test]
async fn a_run_publishes_in_order_from_the_reviewed_source_and_waits_at_a_pause() {
  let stage = Stage::new();
  let mut run = stage.start(json!([both(false), pause(), script("notify")])).await;
  stage.write("src/app.ts", "export const version = 2\n");
  stage.once("up US", |opts| {
    let dir = opts.cwd.clone().unwrap();
    assert_eq!(fs::read_to_string(dir.join("src/app.ts")).unwrap(), "export const version = 1\n");
    fails("Error: not this time")
  });
  stage.play(&mut run).await;
  assert_eq!(statuses(&run), [Status::Failed, Status::Queued, Status::Queued, Status::Queued]);
  assert!(run.tasks[0].detail.as_ref().unwrap().contains("not this time"));
  assert_eq!(run.tasks[0].phase, Some(Phase::Publish), "where it failed");
  assert_eq!(stage.asked("npm"), ["npm ci"]);
  assert!(stage.select(&mut run.clone(), Action::Done, Some(0)).await.is_err(), "it isn't published");

  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Paused);
  assert_eq!(stage.asked("up"), ["up US", "up EU"]);
  assert_eq!(statuses(&run), [Status::Succeeded, Status::Succeeded, Status::Paused, Status::Queued]);
  assert_eq!(run.tasks[1].url.as_deref(), Some("https://new.test"));
  let registry = stage.registry();
  assert_eq!((&registry["active"], &registry["deployments"]["eu"]["deployedAt"]), (&json!("us"), &json!("now")));
  let revision = Some(run.source.revision.clone());
  assert_eq!(*stage.published.lock().unwrap(), [("US".into(), revision.clone(), None), ("EU".into(), revision, None)]);
  assert!(stage.snapshot(&run).exists());

  stage.select(&mut run, Action::Continue, None).await.unwrap();
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(stage.asked("npm"), ["npm ci", "npm run notify"]);
  assert!(!stage.snapshot(&run).exists());
  let ended = [(0, Status::Failed), (0, Status::Succeeded), (1, Status::Succeeded), (3, Status::Succeeded)];
  assert_eq!(*stage.ended.lock().unwrap(), ended);
}

#[tokio::test]
async fn the_packages_of_a_run_are_installed_once_and_with_the_fallback_other_installs_have() {
  let stage = Stage::new();
  let mut run = stage.start(json!([script("check"), both(false)])).await;
  stage.once("npm ci", |opts| {
    assert!(opts.cancel.is_some(), "End run stops it");
    fails("npm error `npm ci` can only install packages when your package-lock.json is in sync")
  });
  stage.once("npm run check", |opts| {
    assert!(opts.alone, "what it leaves running would hold the copy");
    for secret in ["RAYFIN_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "AZURE_DEVOPS_EXT_PAT"] {
      assert!(opts.env_remove.iter().any(|name| name == secret), "{secret}");
    }
    works("checked")
  });
  stage.play(&mut run).await;
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(stage.asked("npm"), ["npm ci", "npm install", "npm run check"]);
  assert_eq!(run.tasks[0].log.as_deref(), Some("checked"));
}

#[tokio::test]
async fn functions_with_packages_of_their_own_get_them_before_anything_is_published() {
  let stage = Stage::new();
  stage.write("rayfin/functions/package.json", r#"{"name":"functions"}"#);
  stage.write("rayfin/functions/package-lock.json", "{}");
  stage.commit("Add functions");
  let mut run = stage.start(json!([both(false)])).await;
  for install in ["npm ci in functions", "npm install in functions"] {
    stage.once(install, |_| fails("npm error code ENOTFOUND"));
  }
  stage.play(&mut run).await;
  let asked = stage.asked("");
  assert_eq!(run.status, Status::Failed);
  assert!(run.tasks[0].detail.as_ref().unwrap().contains("rayfin/functions"), "{:?}", run.tasks[0].detail);
  assert!(asked.iter().all(|what| what.starts_with("npm")), "Rayfin would have changed half of the app: {asked:?}");

  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(stage.asked("npm"), ["npm ci", "npm ci in functions"]);
}

/// A deadlock shows as something that takes too long.
async fn soon<T>(what: &str, work: impl std::future::Future<Output = T>) -> T {
  tokio::time::timeout(Duration::from_secs(40), work).await.unwrap_or_else(|_| panic!("{what} waits for good"))
}

#[tokio::test]
async fn a_publish_and_a_sign_in_or_another_change_never_wait_for_each_other_for_good() {
  let stage = Stage::new();
  let options = || RunOptions { cwd: Some(stage.files().root.clone()), ..Default::default() };
  let install = || stage.during(exec::npm_install(&["install"], options()));
  let mut run = stage.start(json!([both(false)])).await;
  let worker = worker();
  let signing_in = auth::rayfin_auth_write().await;
  let others = async {
    let revision = || latest_run(&stage).updated_at;
    while !worker.activity(&revision()).is_some_and(|live| live.is_at(Phase::Account)) {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Signing in repairs the project's Rayfin CLI first when it has to.
    soon("the sign-in", install()).await;
    stage.asked("");
    let secret = stage.leases().secrets("expenses").unwrap();
    drop(signing_in);
    while stage.asked("up").is_empty() {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Setting a secret needs the sign-in too, which someone changes by now.
    drop(soon("changing the account", auth::rayfin_auth_write()).await);
    soon("an install", install()).await;
    assert_eq!(stage.registry()["deployments"]["us"]["deployedAt"], "before");
    drop(secret);
  };
  let carried = async { tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), others) };
  assert!(soon("the run", carried).await.0);
  assert_eq!(run.status, Status::Succeeded);
}

#[tokio::test]
async fn a_failed_script_keeps_the_next_steps_from_starting() {
  let stage = Stage::new();
  let mut run = stage.start(json!([script("check"), both(true)])).await;
  for install in ["npm ci", "npm install"] {
    stage.once(install, |_| fails("npm error code ENOTFOUND"));
  }
  stage.play(&mut run).await;
  assert_eq!((run.status, stage.asked("npm run").len()), (Status::Failed, 0), "not without its packages");
  stage.once("npm run check", |_| fails("2 tests failed"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:scriptFailed")));
  assert_eq!((run.tasks[0].phase, run.tasks[0].log.as_deref()), (Some(Phase::Script), Some("2 tests failed")));
  assert!(stage.asked("up").is_empty());
  assert!(stage.select(&mut run.clone(), Action::Skip, Some(0)).await.is_err(), "the next steps count on it");
}

#[tokio::test]
async fn each_destination_is_published_with_its_own_settings() {
  let stage = Stage::new();
  stage.write("rayfin/rayfin.yml", "id: expenses\nname: Expenses ${REGION}\n");
  stage.commit("Name the region");
  let target = |id: &str, region: &str| json!({"workspaceId":id,"itemId":ITEM,"parameters":{"REGION":region}});
  let targets = [target(US, "West"), target(EU, "North")];
  let mut run = stage.start(json!([{"kind":"publish","name":"Regions","finishStep":false,"targets":targets}])).await;
  for (up, region) in [("up US", "West"), ("up EU", "North")] {
    stage.once(up, move |opts| {
      let yaml = fs::read_to_string(opts.cwd.as_ref().unwrap().join("rayfin/rayfin.yml")).unwrap();
      assert!(yaml.contains(&format!("Expenses {region}")), "{yaml}");
      publishes(opts)
    });
  }
  // Someone switches between the published apps meanwhile, which changes their record too.
  let switch = stage.leases().deploy("expenses").unwrap();
  let ends = async {
    while stage.asked("up").is_empty() {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(stage.registry()["deployments"]["us"]["deployedAt"], "before");
    drop(switch);
  };
  tokio::join!(stage.play(&mut run), ends);
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(stage.registry()["deployments"]["us"]["deployedAt"], "now");
}

#[tokio::test]
async fn a_decision_about_one_destination_doesnt_keep_the_others_waiting() {
  let stage = Stage::new();
  let loss = |_: &RunOptions| fails("Error: Dropping a column. Use --force to apply destructive changes");
  let mut run = stage.start(json!([both(true), pause()])).await;
  stage.once("up US", loss);
  stage.play(&mut run).await;
  assert_eq!(run.status, Status::Destructive);
  assert_eq!(statuses(&run), [Status::Destructive, Status::Succeeded, Status::Queued]);
  assert_eq!(stage.asked("up"), ["up US", "up EU"]);
  assert!(stage.select(&mut run.clone(), Action::Force, Some(1)).await.is_err());
  assert!(stage.select(&mut run.clone(), Action::Retry, None).await.is_err(), "never without asking");

  let mut skipped = run.clone();
  runner::transition(&mut skipped, Action::Skip, Some(0)).unwrap();
  assert_eq!(skipped.next(), Ok(2));

  stage.select(&mut run, Action::Force, Some(0)).await.unwrap();
  assert_eq!(stage.asked("up"), ["up US --force"]);
  assert_eq!(run.status, Status::Paused);
}

/// Wait until `worker` runs the script that takes a minute.
async fn a_script_runs(worker: &Worker) {
  while !worker.runs_something() {
    tokio::time::sleep(Duration::from_millis(50)).await;
  }
  tokio::time::sleep(Duration::from_millis(500)).await;
}

#[tokio::test]
async fn end_run_stops_a_script_at_once() {
  let stage = Stage::new();
  let mut run = stage.start(json!([script("slow"), both(false)])).await;
  let (at, worker) = (Instant::now(), worker());
  let ends = async {
    a_script_runs(&worker).await;
    worker.stop.cancel();
  };
  let (ours, ()) = tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), ends);
  assert!(ours && at.elapsed() < Duration::from_secs(40), "{:?}", at.elapsed());
  assert_eq!((run.status, run.tasks[0].status), (Status::Stopped, Status::Stopped));
  assert!(!worker.runs_something(), "its process ID can be another program's by now");
  assert!(stage.asked("up").is_empty() && stage.ended.lock().unwrap().is_empty());
  assert!(!stage.snapshot(&run).exists());
}

#[tokio::test]
async fn end_run_lets_a_publish_finish_and_starts_nothing_else() {
  let stage = Stage::new();
  let mut run = stage.start(json!([both(false)])).await;
  let (worker, history) = (worker(), stage.files().data.join("runs.json"));
  let end = stop(&worker);
  stage.once("up US", move |opts| {
    end();
    let saved: Vec<Run> = serde_json::from_slice(&fs::read(history).unwrap()).unwrap();
    assert_eq!(saved[0].tasks[0].phase, Some(Phase::Publish), "a restart in the middle of it could tell");
    publishes(opts)
  });
  assert!(stage.carry_out(&mut run, Go::default(), &worker).await);
  assert_eq!((run.status, statuses(&run)), (Status::Stopped, vec![Status::Succeeded, Status::Queued]));
  assert_eq!(stage.asked("up"), ["up US"]);
  assert_eq!(stage.registry()["deployments"]["us"]["deployedAt"], "now");
}

#[tokio::test]
async fn closing_fabricator_ends_what_a_run_does_and_leaves_the_rest_to_the_next_start() {
  let stage = Stage::new();
  let mut run = stage.start(json!([script("slow")])).await;
  let worker = worker();
  let closes = async {
    a_script_runs(&worker).await;
    assert_eq!(worker.working().as_deref(), Some("Rollout"));
    let worker = worker.clone();
    tokio::task::spawn_blocking(move || worker.leave()).await.unwrap();
  };
  let (ours, ()) = tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), closes);
  assert!(!ours);
  let mut left = stage.files().unfinished().unwrap().unwrap();
  assert_eq!((left.status, left.tasks[0].status), (Status::Running, Status::Running));
  runner::recover(&mut left);
  assert_eq!((left.status, left.tasks[0].status), (Status::Interrupted, Status::Queued));
  assert!(stage.snapshot(&run).exists());
}

#[tokio::test]
async fn a_publish_with_an_unreadable_receipt_asks_what_became_of_it() {
  let stage = Stage::new();
  let unreadable = |opts: &RunOptions| {
    fs::write(opts.cwd.as_ref().unwrap().join("rayfin/.deployments.json"), "{").unwrap();
    works("Published")
  };
  let mut run = stage.start(json!([both(false)])).await;
  stage.once("up US", unreadable);
  stage.play(&mut run).await;
  assert_eq!((run.status, statuses(&run)), (Status::Uncertain, vec![Status::Uncertain, Status::Queued]));
  assert!(stage.select(&mut run.clone(), Action::Retry, None).await.is_err());

  stage.once("up US", unreadable);
  stage.select(&mut run, Action::Again, Some(0)).await.unwrap();
  assert_eq!(run.status, Status::Uncertain);
  stage.asked("");
  stage.select(&mut run, Action::Done, Some(0)).await.unwrap();
  assert_eq!((run.status, stage.asked("up")), (Status::Succeeded, vec!["up EU".to_string()]));
  let us = App { workspace_id: US.into(), item_id: ITEM.into() };
  let recorded = stage.files().baselines().remove(&us.key()).unwrap();
  assert_eq!((recorded.stamp.as_str(), recorded.commit), ("before", Some(run.source.revision.clone())));
}

/// A first publish to Europe, which creates the app there.
fn create() -> Value {
  let target = json!({"workspaceId":EU,"firstPublish":{"workspace":"EU","name":"Expenses","createId":US}});
  json!([{"kind":"publish","name":"Europe","finishStep":true,"targets":[target]}])
}

#[tokio::test]
async fn a_run_publishes_only_as_the_reviewed_account_and_where_nothing_changed() {
  let stage = Stage::new();
  let mut run = stage.start(json!([both(false)])).await;
  *stage.user.lock().unwrap() = "ben@contoso.com".into();
  stage.play(&mut run).await;
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:account")));
  *stage.user.lock().unwrap() = "ana@contoso.com".into();
  stage.once("check US", |_| fails("pipeline:target"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.tasks[0].detail.as_deref(), Some("pipeline:target"));
  runner::transition(&mut run, Action::Retry, None).unwrap();
  run.destinations[0].item_id = Some(EU.into());
  stage.play(&mut run).await;
  assert_eq!(run.tasks[0].detail.as_deref(), Some("pipeline:stale"), "another app than the plan's");
  assert!(stage.asked("up").is_empty());

  // Someone published to Europe while the run that creates an app there was waiting.
  let stage = Stage::new();
  let deployments = stage.registry();
  stage.write("rayfin/.deployments.json", r#"{"deployments":{}}"#);
  let mut run = stage.start(create()).await;
  stage.write("rayfin/.deployments.json", &deployments.to_string());
  stage.play(&mut run).await;
  assert_eq!(run.tasks[0].detail.as_deref(), Some("pipeline:stale"));
  assert!(!stage.asked("").iter().any(|what| what.starts_with("create") || what.starts_with("up")));
}

#[tokio::test]
async fn a_first_publish_creates_its_app_once_and_makes_it_the_projects_own() {
  let stage = Stage::new();
  stage.write("rayfin/.deployments.json", r#"{"deployments":{}}"#);
  let mut run = stage.start(create()).await;
  assert_eq!(run.destinations[0].operation, model::Operation::Create);
  stage.once("create EU", |_| RunResult { stopped: true, ..fails("no answer") });
  stage.play(&mut run).await;
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Uncertain, Some("no answer")));
  stage.once("up EU", |_| fails("Error: not this time"));
  stage.select(&mut run, Action::Again, Some(0)).await.unwrap();
  assert_eq!((run.status, stage.asked("create").len()), (Status::Failed, 2));
  let id = run.destinations[0].item_id.clone().unwrap();

  // Copilot can work on the app meanwhile. Only making the new app the project's own waits.
  let chat = stage.leases().chat("expenses").unwrap();
  stage.once("activate EU", |_| fails("Rayfin's own settings can't be written"));
  let ends = async {
    while stage.files().baselines().is_empty() {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let asked = stage.asked("");
    assert!(asked.iter().any(|what| what == "up EU") && !asked.iter().any(|what| what == "activate EU"), "{asked:?}");
    drop(chat);
  };
  let (done, ()) = tokio::join!(stage.select(&mut run, Action::Retry, None), ends);
  done.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Succeeded, Some("pipeline:activate")));
  assert_eq!(stage.asked(""), ["activate EU"]);
  assert_eq!(stage.registry()["deployments"][EU]["fabricItemId"], json!(id));
  assert_eq!(*stage.published.lock().unwrap(), [("EU".into(), Some(run.source.revision.clone()), Some("EU".into()))]);

  // The plan still says only what to create there. Its next run knows the app.
  let mut run = stage.start(create()).await;
  assert_eq!(run.destinations[0].operation, model::Operation::Update);
  stage.once("up EU", |opts| {
    fs::write(opts.cwd.as_ref().unwrap().join("rayfin/.deployments.json"), "{").unwrap();
    works("Published")
  });
  stage.play(&mut run).await;
  assert_eq!(run.status, Status::Uncertain);
  stage.select(&mut run, Action::Done, Some(0)).await.unwrap();
  assert_eq!((run.status, run.tasks[0].url.as_deref()), (Status::Succeeded, Some("https://new.test")));
}

#[tokio::test]
async fn closing_fabricator_once_a_first_publish_is_live_leaves_nothing_unknown() {
  let stage = Stage::new();
  stage.write("rayfin/.deployments.json", r#"{"deployments":{}}"#);
  let mut run = stage.start(create()).await;
  let _chat = stage.leases().chat("expenses").unwrap();
  let worker = worker();
  let closes = async {
    while latest_run(&stage).tasks[0].phase != Some(Phase::Activate) {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let worker = worker.clone();
    tokio::task::spawn_blocking(move || worker.leave()).await.unwrap();
  };
  let (ours, ()) = tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), closes);
  assert!(!ours);
  let mut left = latest_run(&stage);
  assert_eq!((left.status, left.tasks[0].status), (Status::Running, Status::Running));
  runner::recover(&mut left);
  let task = &left.tasks[0];
  assert_eq!((left.status, task.detail.as_deref()), (Status::Succeeded, Some("pipeline:activate")));
  assert_eq!(task.url.as_deref(), Some("https://new.test"));
}

#[tokio::test]
async fn a_run_starts_only_as_reviewed_and_with_consent() {
  let stage = Stage::new();
  let steps = json!([script("check"), both(false)]);
  let prepared = stage.review(plan(steps.clone()), None).await.unwrap();
  assert_eq!(prepared.review.scripts["check"], "node check.js");
  assert_eq!(agreed(&prepared, false, &[]), Err(problem("consent")));
  agreed(&prepared, true, &[]).unwrap();
  stage.write("src/app.ts", "export const version = 2\n");
  assert_eq!(stage.begin(prepared).await.err(), Some(problem("stale")));
  assert!(fs::read_dir(&stage.files().cache).unwrap().next().is_none(), "nothing of it stays");

  stage.once("check EU", |_| fails("pipeline:target"));
  assert_eq!(stage.review(plan(steps.clone()), None).await.err(), Some(problem("target")), "its app is gone");
  let missing = plan(json!([script("deploy")]));
  assert_eq!(stage.review(missing, None).await.err(), Some(problem("scriptMissing")));

  let prepared = stage.review(plan(steps.clone()), None).await.unwrap();
  let chat = stage.leases().chat("expenses").unwrap();
  let busy = t!("services.projectMutation.busyChat");
  assert_eq!(stage.begin(prepared).await.err().as_ref(), Some(&busy), "not in the middle of an edit");
  drop(chat);

  let prepared = stage.review(plan(steps.clone()), None).await.unwrap();
  let (app, files) = (stage.app(), stage.files());
  let revision = || files.plans().unwrap().0;
  let saved = Saved { scope: Scope::Private, plan: plan(steps) };
  files.change("rollout", Some(saved), &revision()).unwrap();
  assert_eq!(stage.begin(prepared).await.err(), Some(problem("stale")), "a plan can protect a destination");

  files.select(Some("rollout"), &revision()).unwrap();
  let checks = Channel::new(|_| Ok(()));
  let publish = |plan: Plan| prepare(&*stage, &app, files, plan, true, None, &checks);
  assert_eq!(publish(plan(json!([both(false)]))).await.err(), Some(problem("stale")));
  let _chat = stage.leases().chat("expenses").unwrap();
  assert_eq!(publish(files.plans().unwrap().1.remove(0).plan).await.err(), Some(busy));
}

#[tokio::test]
async fn a_first_publish_starts_only_where_and_as_whom_it_was_reviewed() {
  let stage = Stage::new();
  stage.write("rayfin/.deployments.json", r#"{"deployments":{}}"#);
  let prepared = stage.review(plan(create()), None).await.unwrap();
  *stage.user.lock().unwrap() = "ben@contoso.com".into();
  assert_eq!(stage.begin(prepared).await.err(), Some(problem("stale")));

  stage.write(&format!("{CLI}/package.json"), r#"{"version":"1.35.0"}"#);
  assert_eq!(stage.review(plan(create()), None).await.err(), Some(problem("firstCli")));
  fs::remove_dir_all(stage.files().root.join(CLI)).unwrap();
  assert_eq!(stage.review(plan(create()), None).await.err(), Some(problem("publishCli")));
}

#[tokio::test]
async fn edits_are_saved_as_a_version_before_they_go_live() {
  let stage = Stage::new();
  let before = stage.git(&["rev-parse", "HEAD"]);
  stage.write("src/app.ts", "export const version = 2\n");
  let mut run = stage.start(json!([both(false)])).await;
  let saved = stage.git(&["rev-parse", "HEAD"]);
  assert_ne!(saved, before);
  assert_eq!((run.source.dirty, &run.source.revision), (false, &saved));
  stage.play(&mut run).await;
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(stage.published.lock().unwrap()[0].1.as_ref(), Some(&saved));

  // A version that can't be saved doesn't stand in the way.
  stage.write("src/app.ts", "export const version = 3\n");
  stage.write(".git/index.lock", "");
  let mut run = stage.start(json!([both(false)])).await;
  assert_eq!((run.source.dirty, &run.source.revision), (true, &saved));
  stage.play(&mut run).await;
  assert_eq!(stage.published.lock().unwrap().last().unwrap().1, None, "no version is what's live");
}

#[tokio::test]
async fn one_run_at_a_time_unless_it_takes_the_place_of_one_that_needs_someone() {
  let stage = Stage::new();
  let mut first = stage.start(json!([script("check")])).await;
  let busy = Some(problem("busy"));
  assert_eq!(stage.review(plan(json!([both(false)])), Some(first.id.clone())).await.err(), busy, "it's running");
  stage.once("npm run check", |_| fails("no"));
  stage.play(&mut first).await;
  let app = stage.app();
  assert!(!changed(&app, stage.files(), &first).await.unwrap());
  stage.write("check.js", "fixed\n");
  stage.commit("Fix the check");
  assert!(changed(&app, stage.files(), &first).await.unwrap());

  assert_eq!(stage.review(plan(json!([both(false)])), None).await.err(), busy);
  let prepared = stage.review(plan(json!([script("check")])), Some(first.id.clone())).await.unwrap();
  let mut second = stage.begin(prepared).await.unwrap();
  let runs = stage.files().runs().unwrap();
  assert_eq!([runs[0].status, runs[1].status], [Status::Running, Status::Stopped]);
  assert!(!stage.snapshot(&first).exists());
  stage.play(&mut second).await;
  assert_eq!(second.status, Status::Succeeded);
}

#[tokio::test]
async fn an_action_goes_by_what_the_window_showed() {
  let stage = Stage::new();
  let mut run = stage.start(json!([pause(), pause(), script("check")])).await;
  stage.play(&mut run).await;
  let mut shown = run.clone();
  stage.select(&mut run, Action::Continue, None).await.unwrap();
  assert_eq!(run.next(), Err(Status::Paused));
  let stale = Err(problem("stale"));
  assert_eq!(stage.select(&mut shown, Action::Continue, None).await, stale, "a second click");
  assert_eq!(stage.select(&mut run.clone(), Action::Skip, Some(1)).await, stale);
  let mut before = stage.app();
  before.path = "where the project was".into();
  assert_eq!(runner::allowed(&*stage, &before, stage.files(), &run).err(), Some(problem("stale")));
  assert!(stage.snapshot(&run).exists());
  stage.select(&mut run, Action::Stop, None).await.unwrap();
  assert_eq!(run.status, Status::Stopped);
  assert!(!stage.snapshot(&run).exists());
  assert_eq!(stage.select(&mut run.clone(), Action::Continue, None).await, stale);
}

/* ------------------------------ GitHub and Azure DevOps ------------------------------ */

const RUNS: &str = "actions/workflows/release.yml/runs";

fn follow() -> Value {
  json!({"kind":"workflow","name":"Ship","provider":"github","mode":"follow","workflow":"release.yml"})
}

/// The workflow's run for the app's version.
fn github_run(stage: &Stage, event: &str, status: &str, conclusion: &str) -> Value {
  json!({"id":17,"head_sha":stage.git(&["rev-parse", "HEAD"]),"head_branch":"fix","event":event,"status":status,
    "conclusion":if conclusion.is_empty() { Value::Null } else { json!(conclusion) },
    "path":".github/workflows/release.yml","html_url":"https://github.com/demo/apps/actions/runs/17"})
}

/// A stage with the app's version on GitHub, and someone signed in to it.
fn online() -> Arc<Stage> {
  let stage = Stage::new();
  stage.remote.lock().unwrap().insert("GET user".into(), json!({"login":"ana"}));
  stage.github("branches/fix", json!({"commit":{"sha":stage.git(&["rev-parse", "HEAD"])}}));
  stage
}

/// The stand-ins answer at once, so the time a run waits passes at once too.
async fn fast<T>(work: impl std::future::Future<Output = T>) -> T {
  tokio::time::pause();
  let result = work.await;
  tokio::time::resume();
  result
}

fn latest_run(stage: &Stage) -> Run {
  stage.files().runs().unwrap().remove(0)
}

async fn seconds(n: u64) {
  tokio::time::sleep(Duration::from_secs(n)).await;
}

#[tokio::test]
async fn a_lost_connection_is_waited_out_and_a_long_wait_asks_less_often() {
  let stage = online();
  let mut run = stage.start(json!([follow()])).await;
  let running = github_run(&stage, "push", "in_progress", "");
  stage.github(RUNS, json!({"workflow_runs":[running]}));
  stage.github("actions/runs/17", running);
  let done = github_run(&stage, "push", "completed", "success");
  let worker = worker();
  let going = async {
    seconds(60).await;
    assert_eq!(latest_run(&stage).tasks[0].phase, Some(Phase::RemoteRunning));
    assert!(worker.working().is_none(), "closing Fabricator cuts nothing off");
    stage.asked("");
    let saves = std::mem::take(&mut *stage.saves.lock().unwrap());
    assert_eq!(saves.last().unwrap().status, Status::Waiting, "the window hears about it");
    seconds(3600).await;
    let asked = stage.asked("GET").len();
    assert!((60..100).contains(&asked), "{asked} times in an hour");
    assert!(stage.saves.lock().unwrap().is_empty(), "there was nothing to save");
    seconds(5).await;
    stage.asked("");
    worker.look.notify_one();
    seconds(1).await;
    assert_eq!(stage.asked("GET").len(), 1, "at once when someone looks");

    stage.offline.store(true, Ordering::Release);
    seconds(1200).await;
    let waiting = latest_run(&stage);
    assert_eq!((waiting.status, waiting.tasks[0].phase), (Status::Waiting, Some(Phase::Reconnect)));
    stage.offline.store(false, Ordering::Release);
    seconds(120).await;
    assert_eq!(latest_run(&stage).tasks[0].phase, Some(Phase::RemoteRunning));
    stage.github("actions/runs/17", done);
  };
  fast(async { tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), going) }).await;
  assert_eq!(run.status, Status::Succeeded);
}

#[tokio::test]
async fn a_wait_ends_at_once_and_closing_fabricator_leaves_it_to_the_next_start() {
  let stage = online();
  stage.github(RUNS, json!({"workflow_runs":[]}));
  let mut run = stage.start(json!([script("check"), follow()])).await;
  let waits = |run: Run, worker: Arc<Worker>, end: fn(&Worker)| {
    let stage = stage.clone();
    async move {
      let mut run = run;
      let ends = async {
        seconds(5).await;
        // A wait can take days, so the copy with all its packages goes.
        let copies = || fs::read_dir(&stage.files().cache).unwrap().flatten().filter(|e| e.file_name().len() == 8);
        let gone = (0..250).any(|_| {
          std::thread::sleep(Duration::from_millis(20));
          copies().next().is_none()
        });
        assert!(gone && stage.snapshot(&latest_run(&stage)).exists());
        end(&worker);
        tokio::time::Instant::now()
      };
      let (ours, at) = tokio::join!(stage.carry_out(&mut run, Go::default(), &worker), ends);
      assert!(at.elapsed() < Duration::from_secs(1), "{:?}", at.elapsed());
      (ours, run)
    }
  };
  let (ours, _) = fast(waits(run, worker(), Worker::leave)).await;
  run = latest_run(&stage);
  assert_eq!((ours, run.status, run.tasks[1].status), (false, Status::Waiting, Status::Waiting));
  let (ours, run) = fast(waits(run, worker(), |worker| worker.stop.cancel())).await;
  assert_eq!((ours, run.status, latest_run(&stage).status), (true, Status::Stopped, Status::Stopped));
}

#[tokio::test]
async fn a_pull_request_has_to_pass_its_checks_and_be_approved_and_merged() {
  let stage = online();
  let sha = stage.git(&["rev-parse", "HEAD"]);
  let review = json!({"kind":"review","name":"PR","base":"main","check":"preview.yml","requireApproval":true});
  let live = json!({"kind":"workflow","name":"Live","provider":"github","mode":"follow","workflow":"release.yml",
    "environment":"production","destination":{"workspaceId":US,"itemId":ITEM}});
  let mut run = stage.start(json!([review, pause(), live])).await;
  let pr = |state: &str, merged: bool| {
    json!({"number":7,"state":state,"merged":merged,"merge_commit_sha":"f".repeat(40),"user":{"login":"ana"},
      "head":{"sha":sha,"ref":"fix","repo":{"full_name":"demo/apps"}},"base":{"ref":"main"}})
  };
  let base = github_run(&stage, "pull_request", "", "");
  let check = |status: &str, conclusion: &str| {
    let mut check = base.clone();
    check["status"] = json!(status);
    check["conclusion"] = json!(conclusion);
    json!({"workflow_runs":[check]})
  };
  let of = |sha: &str, state: &str| json!([{"user":{"login":"ben"},"state":state,"commit_id":sha}]);
  let approval = |state: &str| of(&sha, state);
  const CHECKS: &str = "actions/workflows/preview.yml/runs";
  let pushed = |sha: &str| stage.github("branches/fix", json!({"commit":{"sha":sha}}));
  pushed("someone's later commit");
  stage.play(&mut run).await;
  assert_eq!((run.tasks[0].detail.clone(), stage.asked("POST").len()), (Some(problem("push")), 0));
  pushed(&sha);
  runner::transition(&mut run, Action::Retry, None).unwrap();
  stage.remote.lock().unwrap().insert("ready".into(), json!({}));
  stage.github("pulls", json!([]));
  stage.github("pulls/7", pr("open", false));
  stage.github(CHECKS, check("in_progress", ""));
  stage.github("pulls/7/reviews", approval("COMMENTED"));
  // The answer gets lost, though the pull request is there: another one isn't opened.
  stage.once("POST repos/demo/apps/pulls", |_| offline());
  let going = async {
    let phase = || latest_run(&stage).tasks[0].phase;
    seconds(5).await;
    assert_eq!(phase(), Some(Phase::Reconnect));
    let mut draft = pr("open", false);
    draft["draft"] = json!(true);
    stage.github("pulls", json!([draft]));
    seconds(60).await;
    assert_eq!(phase(), Some(Phase::RemoteRunning));
    stage.github(CHECKS, check("completed", "success"));
    seconds(60).await;
    assert_eq!(phase(), Some(Phase::Approval));
    stage.github("pulls/7/reviews", of("an older version", "APPROVED"));
    seconds(60).await;
    assert_eq!(phase(), Some(Phase::Approval), "that wasn't about this one");
    stage.github("pulls/7/reviews", approval("APPROVED"));
    seconds(60).await;
    assert_eq!(phase(), Some(Phase::Merge));
    stage.github("pulls/7", pr("closed", true));
  };
  fast(async { tokio::join!(stage.play(&mut run), going) }).await;
  let merge = "f".repeat(40);
  assert_eq!((run.status, run.merged.as_ref()), (Status::Paused, Some(&merge)));
  let asked = stage.asked("");
  let times = |what: &str| asked.iter().filter(|asked| asked.starts_with(what)).count();
  assert_eq!((times("POST"), times("ready")), (1, 1));

  // The workflow publishes the merge, which this computer doesn't have yet.
  let mut done = github_run(&stage, "push", "completed", "success");
  done["head_sha"] = json!(merge);
  done["head_branch"] = json!("main");
  stage.github(RUNS, json!({"workflow_runs":[done]}));
  stage.github("actions/runs/17", done);
  stage.github("deployments", json!([{"id":3,"sha":merge,"payload":{"workspaceId":US,"itemId":ITEM}}]));
  let log = "https://github.com/demo/apps/actions/runs/17";
  stage.github("deployments/3/statuses", json!([{"state":"success","log_url":log}]));
  stage.select(&mut run, Action::Continue, None).await.unwrap();
  assert_eq!(run.status, Status::Succeeded);
  assert_eq!(*stage.published.lock().unwrap(), [("US".into(), None, None)]);

  let mut other = pr("open", false);
  other["head"]["sha"] = json!("another version");
  for (what, answer, expected) in [
    ("pulls/7", other, "changedHead"),
    ("pulls/7", pr("closed", false), "closed"),
    (CHECKS, check("completed", "failure"), "checkFailed"),
    ("pulls/7/reviews", approval("CHANGES_REQUESTED"), "unapproved"),
  ] {
    let usual = stage.remote.lock().unwrap()[&format!("GET repos/demo/apps/{what}")].clone();
    stage.github(what, answer);
    run.tasks[0].requeue();
    stage.play(&mut run).await;
    assert_eq!((run.status, run.tasks[0].detail.clone()), (Status::Failed, Some(problem(expected))));
    stage.github(what, usual);
  }
}

#[tokio::test]
async fn a_workflow_is_started_once_unless_github_turned_it_down() {
  let stage = online();
  let mut step = follow();
  step["mode"] = json!("start");
  let mut run = stage.start(json!([step])).await;
  let dispatch = "POST repos/demo/apps/actions/workflows/release.yml/dispatches";
  let pushed = |sha: &str| stage.github("branches/fix", json!({"commit":{"sha":sha}}));
  pushed("someone's later commit");
  stage.play(&mut run).await;
  assert_eq!((run.tasks[0].detail.clone(), stage.asked("POST").len()), (Some(problem("push")), 0));
  pushed(&run.source.revision);
  stage.once(dispatch, |_| fails("gh: Workflow does not have 'workflow_dispatch' trigger (HTTP 422)"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Failed);
  // It also waits out a lost connection first. Closing Fabricator while it starts could tell.
  let history = stage.files().data.join("runs.json");
  stage.once("GET repos/demo/apps/branches/fix", |_| offline());
  stage.once(dispatch, move |_| {
    let saved: Vec<Run> = serde_json::from_slice(&fs::read(history).unwrap()).unwrap();
    assert_eq!((saved[0].status, saved[0].tasks[0].phase), (Status::Running, Some(Phase::Dispatch)));
    offline()
  });
  fast(stage.select(&mut run, Action::Retry, None)).await.unwrap();
  assert_eq!((run.status, run.tasks[0].status), (Status::Uncertain, Status::Uncertain), "it may have started");
  assert!(stage.select(&mut run.clone(), Action::Retry, None).await.is_err());
  assert!(stage.select(&mut run.clone(), Action::Done, Some(0)).await.is_err(), "that takes the workflow's own result");
  stage.once(dispatch, |_| works(""));
  stage.select(&mut run, Action::Again, Some(0)).await.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Uncertain, Some("pipeline:noReceipt")));

  stage.once(dispatch, |_| works(r#"{"workflow_run_id":17}"#));
  let mut other = github_run(&stage, "workflow_dispatch", "completed", "success");
  other["path"] = json!(".github/workflows/other.yml");
  stage.github("actions/runs/17", other);
  fast(stage.select(&mut run, Action::Again, Some(0))).await.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:wrongRun")));
  stage.github("actions/runs/17", github_run(&stage, "workflow_dispatch", "completed", "failure"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:checkFailed")));
  stage.asked("");
  // Someone runs it again on GitHub.
  stage.github("actions/runs/17", github_run(&stage, "workflow_dispatch", "completed", "success"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Succeeded);
  assert!(stage.asked("POST").is_empty());
}

#[tokio::test]
async fn a_finished_workflow_went_live_only_with_a_matching_deployment() {
  let stage = online();
  let mut step = follow();
  step["environment"] = json!("production");
  let sha = stage.git(&["rev-parse", "HEAD"]);
  let done = github_run(&stage, "push", "completed", "success");
  stage.github(RUNS, json!({"workflow_runs":[done]}));
  stage.github("actions/runs/17", done);
  let deployed = |sha: &str| json!([{"id":3,"sha":sha,"payload":{}}]);
  stage.github("deployments", deployed("another version"));
  let log = "https://github.com/demo/apps/actions/runs/17";
  let status = json!([{"state":"success","log_url":log,"environment_url":"https://live.test"}]);
  stage.github("deployments/3/statuses", status);
  let mut run = stage.start(json!([step])).await;
  fast(stage.play(&mut run)).await;
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:noReceipt")));
  let late = async {
    seconds(5).await;
    stage.github("deployments", deployed(&sha));
  };
  let (retried, ()) = fast(async { tokio::join!(stage.select(&mut run, Action::Retry, None), late) }).await;
  retried.unwrap();
  assert_eq!((run.status, run.tasks[0].preview_url.as_deref()), (Status::Succeeded, Some("https://live.test")));
}

#[tokio::test]
async fn an_azure_pipeline_is_started_once_and_has_to_succeed() {
  let stage = online();
  let step = json!({"kind":"workflow","name":"Ship","provider":"azure","mode":"start","workflow":"42",
    "organization":"contoso","project":"Finance"});
  let sha = stage.git(&["rev-parse", "HEAD"]);
  let build = |status: &str, result: &str| json!({"id":5,"status":status,"result":result,"definition":{"id":42},"sourceVersion":sha,"sourceBranch":"refs/heads/fix"});
  let shows = |build: Value| stage.remote.lock().unwrap().insert("az runs show".into(), build);
  let mut run = stage.start(json!([step])).await;
  stage.once("az run", |_| fails("ERROR: Before you can run Azure DevOps commands, you need to run the login command"));
  stage.play(&mut run).await;
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:azureCli")));
  stage.once("az run", |_| fails("ERROR: ('Connection aborted.', ConnectionResetError(10054))"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Uncertain, "it may have started");
  stage.once("az run", |_| works("An answer that isn't one"));
  stage.select(&mut run, Action::Again, Some(0)).await.unwrap();
  assert_eq!(run.status, Status::Uncertain);

  let started = build("inProgress", "").to_string();
  stage.once("az run", move |_| works(&started));
  stage.once("az runs show", |_| fails("ERROR: HTTPSConnectionPool: Max retries exceeded"));
  shows(build("completed", "failed"));
  fast(stage.select(&mut run, Action::Again, Some(0))).await.unwrap();
  assert_eq!((run.status, run.tasks[0].detail.as_deref()), (Status::Failed, Some("pipeline:checkFailed")));
  shows(build("completed", "succeeded"));
  stage.select(&mut run, Action::Retry, None).await.unwrap();
  assert_eq!(run.status, Status::Succeeded);
}

#[tokio::test]
async fn only_a_version_github_has_can_be_reviewed_there() {
  let stage = online();
  let steps = || plan(json!([follow()]));
  let head = stage.git(&["rev-parse", "HEAD"]);
  stage.review(steps(), None).await.unwrap();
  stage.github("branches/fix", json!({"commit":{"sha":"another version"}}));
  assert_eq!(stage.review(steps(), None).await.err(), Some(problem("push")));
  stage.github("branches/fix", json!({"commit":{"sha":head}}));
  stage.write("src/app.ts", "export const version = 2\n");
  assert_eq!(stage.review(steps(), None).await.err(), Some(problem("push")));
  stage.git(&["checkout", "--quiet", "--", "."]);
  let itself = plan(json!([{"kind":"review","name":"PR","base":"fix","check":"","requireApproval":true}]));
  assert_eq!(stage.review(itself, None).await.err(), Some(problem("branch")));

  let mut run = stage.start(json!([pause(), follow()])).await;
  stage.play(&mut run).await;
  stage.providers.store(false, Ordering::Release);
  assert_eq!(stage.select(&mut run, Action::Continue, None).await, Err(problem("providers")));
  assert_eq!(stage.review(steps(), Some(run.id.clone())).await.err(), Some(problem("providers")));
  stage.review(plan(json!([both(false)])), Some(run.id)).await.unwrap();
}

#[tokio::test]
async fn a_run_fabricator_picked_up_by_itself_starts_nothing() {
  let stage = online();
  let mut run = stage.start(json!([follow(), pause(), script("notify")])).await;
  stage.github(RUNS, json!({"workflow_runs":[github_run(&stage, "push", "completed", "success")]}));
  let watching = Go { watching: true, ..Default::default() };
  assert!(stage.carry_out(&mut run, watching, &worker()).await);
  assert_eq!(run.status, Status::Paused);
  runner::transition(&mut run, Action::Continue, None).unwrap();
  assert!(stage.carry_out(&mut run, watching, &worker()).await);
  assert_eq!((run.status, run.tasks[2].status), (Status::Interrupted, Status::Queued));
  assert!(stage.asked("npm").is_empty());
  stage.select(&mut run, Action::Resume, None).await.unwrap();
  assert_eq!((run.status, stage.asked("npm run")), (Status::Succeeded, vec!["npm run notify".to_string()]));

  let mut step = follow();
  step["mode"] = json!("start");
  let mut run = stage.start(json!([step])).await;
  assert!(stage.carry_out(&mut run, watching, &worker()).await);
  assert_eq!((run.status, stage.asked("POST").len()), (Status::Interrupted, 0));
  run.tasks[0].remote_id = Some(17);
  stage.github("actions/runs/17", github_run(&stage, "workflow_dispatch", "completed", "success"));
  assert!(stage.carry_out(&mut run, watching, &worker()).await);
  assert_eq!(run.status, Status::Succeeded, "it only had to be followed");

  // The window that has the project open takes over.
  let mut run = stage.start(json!([follow()])).await;
  stage.github(RUNS, json!({"workflow_runs":[]}));
  stage.elsewhere.store(true, Ordering::Release);
  assert!(!fast(stage.carry_out(&mut run, watching, &worker())).await);
  assert_eq!(latest_run(&stage).status, Status::Waiting);
}

#[tokio::test]
async fn protection_that_comes_during_a_run_counts_as_long_as_its_steps_are_on() {
  let stage = online();
  let mut run = stage.start(json!([pause(), both(false)])).await;
  stage.play(&mut run).await;
  let mut release = plan(json!([
    {"kind":"review","name":"PR","base":"main","check":"","requireApproval":true},
    {"kind":"workflow","name":"Live","provider":"github","mode":"follow","workflow":"release.yml",
     "environment":"production","destination":{"workspaceId":US,"itemId":ITEM}}
  ]));
  release.id = "release".into();
  let shared = json!({"version":1,"pipelines":[release]}).to_string();
  stage.write("fabricator.publish.json", &shared);
  let direct = plan(json!([both(false)]));
  assert_eq!(stage.review(direct, Some(run.id.clone())).await.err(), Some(problem("protected")));
  assert_eq!(stage.select(&mut run, Action::Continue, None).await, Err(problem("protected")));
  fs::remove_file(stage.files().root.join("fabricator.publish.json")).unwrap();
  stage.once("npm ci", {
    let file = stage.files().root.join("fabricator.publish.json");
    move |_| {
      fs::write(file, shared).unwrap();
      fails("no network")
    }
  });
  stage.once("npm install", |_| fails("no network"));
  stage.select(&mut run, Action::Continue, None).await.unwrap();
  assert_eq!((run.status, run.error.clone()), (Status::Failed, None));
  runner::transition(&mut run, Action::Retry, None).unwrap();
  stage.play(&mut run).await;
  assert_eq!((run.status, run.error.clone()), (Status::Interrupted, Some(problem("protected"))));
  assert!(stage.asked("up").is_empty());

  stage.providers.store(false, Ordering::Release);
  stage.select(&mut run, Action::Resume, None).await.unwrap();
  assert_eq!((run.status, stage.asked("up").len()), (Status::Succeeded, 2));
}
