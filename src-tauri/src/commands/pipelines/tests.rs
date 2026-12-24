use super::*;
use model::Step;
use progress::Phase;
use runner::{recover, transition};
use serde_json::{json, Value};

pub(super) const US: &str = "10000000-0000-0000-0000-000000000001";
pub(super) const EU: &str = "20000000-0000-0000-0000-000000000002";
pub(super) const ITEM: &str = "30000000-0000-0000-0000-000000000003";

pub(super) struct Fixture(pub Files);

impl Fixture {
  pub fn new() -> Self {
    let dir = std::env::temp_dir().join(format!("fabricator-publish-{}", Uuid::new_v4()));
    fs::create_dir_all(dir.join("app/rayfin")).unwrap();
    Self(Files { root: dir.join("app"), data: dir.join("state"), cache: dir.join("cache") })
  }
}

impl Drop for Fixture {
  fn drop(&mut self) {
    // A run deletes its working copy in the background.
    for _ in 0..50 {
      if fs::remove_dir_all(self.0.root.parent().unwrap()).is_ok() {
        return;
      }
      std::thread::sleep(Duration::from_millis(100));
    }
  }
}

/// The project whose files `files` are.
fn app_of(files: &Files) -> StudioProject {
  let project = json!({"id":"expenses","name":"Expenses","path":files.root,"workspace":US,"addedAt":"2026"});
  serde_json::from_value(project).unwrap()
}

fn batch() -> Plan {
  serde_json::from_value(json!({
    "id":"regions","name":"Regional rollout","steps":[
      {"kind":"publish","name":"Regions","finishStep":true,"targets":[
        {"workspaceId":US,"itemId":ITEM},{"workspaceId":EU,"itemId":ITEM}
      ]},
      {"kind":"pause","name":"Verify","message":"Check both apps"},
      {"kind":"script","name":"Report","script":"notify"}
    ]
  }))
  .unwrap()
}

pub(super) fn started() -> Run {
  let source = Source {
    branch: "fix".into(),
    revision: "a".repeat(40),
    digest: "b".repeat(64),
    folder: "expenses".into(),
    repo: Some("demo/apps".into()),
    github_account: None,
    dirty: false,
  };
  Run::new(batch(), source, None)
}

#[test]
fn independent_destinations_finish_but_failure_stops_promotion_and_retry_skips_successes() {
  let mut run = started();
  run.tasks[0].status = Status::Failed;
  assert_eq!(run.next(), Ok(1));
  run.tasks[1].status = Status::Succeeded;
  assert_eq!(run.next(), Err(Status::Failed));
  assert!(transition(&mut run, Action::Retry, None).is_err(), "it still works on the others");
  run.status = Status::Failed;
  transition(&mut run, Action::Retry, None).unwrap();
  assert_eq!(run.next(), Ok(0));
  run.tasks[0].status = Status::Succeeded;
  assert_eq!(run.next(), Ok(2));
  run.status = Status::Paused;
  run.tasks[2].status = Status::Paused;
  assert!(transition(&mut run, Action::Force, Some(2)).is_err());
  transition(&mut run, Action::Continue, None).unwrap();
  assert_eq!(run.next(), Ok(3));
}

#[test]
fn retry_after_a_cache_failure_keeps_the_created_app_and_skips_successful_destinations() {
  let temp = Fixture::new();
  let files = &temp.0;
  let _lock = files.lock().unwrap();
  let mut run = started();
  let Step::Publish { targets, .. } = &mut run.plan.steps[0] else { unreachable!() };
  targets[1] = serde_json::from_value(json!({
    "workspaceId":EU,"firstPublish":{"workspace":"Europe","name":"Expenses","createId":US}
  }))
  .unwrap();
  let app = App { workspace_id: EU.into(), item_id: ITEM.into() };
  files.bind(US, &app).unwrap();
  run.destinations.push(Destination {
    workspace_id: EU.into(),
    workspace: "Europe".into(),
    name: "Expenses".into(),
    item_id: Some(ITEM.into()),
    operation: model::Operation::Create,
  });
  run.tasks[0].status = Status::Succeeded;
  run.tasks[1].status = Status::Failed;
  run.tasks[1].detail = Some(problem("publishFailed"));
  run.tasks[1].log = Some("Token cache could not be parsed (Unexpected token '\x01').".into());
  run.status = Status::Failed;
  files.save_run(&mut run).unwrap();
  let mut saved = files.runs().unwrap().remove(0);
  assert!(saved.tasks[1].log.is_none());
  assert_eq!(saved.tasks[1].detail.as_deref(), Some("pipeline:signIn"));
  transition(&mut saved, Action::Retry, None).unwrap();
  assert_eq!(saved.next(), Ok(1));
  assert_eq!(saved.destinations[0].item_id.as_deref(), Some(ITEM));
  assert_eq!(files.created().unwrap()[US], app);
}

#[test]
fn a_run_cut_off_while_it_changed_something_asks_and_any_other_can_resume() {
  let temp = Fixture::new();
  let files = &temp.0;
  let lock = files.lock().unwrap();
  assert!(files.lock().is_err(), "one window at a time carries out a project's runs");
  drop(lock);
  let cut_off = |phase: Phase, remote_id: Option<u64>| {
    let mut run = started();
    run.tasks[0].start(phase, "revision".into());
    run.tasks[0].remote_id = remote_id;
    files.save_run(&mut run).unwrap();
    let mut run = files.runs().unwrap().remove(0);
    recover(&mut run);
    run
  };
  for phase in [Phase::Publish, Phase::Create, Phase::Receipt, Phase::Dispatch] {
    let mut run = cut_off(phase, None);
    assert_eq!((run.status, run.tasks[0].status), (Status::Uncertain, Status::Uncertain), "{phase:?}");
    assert_eq!(run.tasks[0].detail.as_deref(), Some("pipeline:cutOff"));
    assert!(transition(&mut run, Action::Retry, None).is_err());
    assert!(transition(&mut run, Action::Resume, None).is_err());
    transition(&mut run, Action::Again, Some(0)).unwrap();
    assert_eq!(run.next(), Ok(0));
  }
  let mut run = cut_off(Phase::Install, None);
  assert_eq!((run.status, run.tasks[0].status), (Status::Interrupted, Status::Queued));
  transition(&mut run, Action::Resume, None).unwrap();
  assert_eq!(run.next(), Ok(0));
  let run = cut_off(Phase::TrackRun, Some(17));
  assert_eq!(
    (run.status, run.tasks[0].status, run.tasks[0].remote_id),
    (Status::Interrupted, Status::Waiting, Some(17))
  );
}

#[test]
fn a_damaged_history_is_set_aside_and_holds_up_nothing() {
  let temp = Fixture::new();
  let files = &temp.0;
  let history = files.data.join("runs.json");
  fs::create_dir_all(&files.data).unwrap();
  let mut run = started();
  files.save_run(&mut run).unwrap();
  let nothing_runs = || nothing_runs(&app_of(files), files, true);
  assert!(nothing_runs().is_err(), "the run has to end first");
  fs::write(&history, r#"[{"id":"#).unwrap();
  nothing_runs().unwrap();
  assert!(files.runs().unwrap().is_empty() && files.unreadable_runs());
  files.save_run(&mut run).unwrap();
  assert_eq!(fs::read_to_string(files.data.join("runs.damaged.json")).unwrap(), r#"[{"id":"#);
  assert!(!files.unreadable_runs());

  // A run of a newer Fabricator isn't lost by using this one.
  let newer = json!([{"id":"later","status":"scheduled"}]);
  fs::write(&history, newer.to_string()).unwrap();
  nothing_runs().unwrap();
  files.save_run(&mut started()).unwrap();
  let saved: Vec<Value> = serde_json::from_slice(&fs::read(&history).unwrap()).unwrap();
  assert_eq!((saved.len(), &saved[1]), (2, &newer[0]));
  for _ in 0..25 {
    files.save_run(&mut started()).unwrap();
  }
  assert_eq!(files.runs().unwrap().len(), 20);
}

#[test]
fn direct_publishing_goes_by_the_selection_the_protection_and_the_run() {
  let temp = Fixture::new();
  let files = &temp.0;
  let project = app_of(files);
  let revision = || files.plans().unwrap().0;
  as_selected(files, None).unwrap();
  files.change("regions", Some(Saved { scope: Scope::Private, plan: batch() }), &revision()).unwrap();
  files.select(Some("regions"), &revision()).unwrap();
  assert_eq!(as_selected(files, Some(" ")), Err(t!("services.pipelines.selected")));
  as_selected(files, Some(EU)).unwrap();
  fs::write(files.data.join("selection.json"), "{").unwrap();
  assert!(as_selected(files, None).is_err(), "it never goes elsewhere because the choice can't be read");
  files.select(None, "").unwrap();
  as_selected(files, None).unwrap();

  let protected = Err(t!("services.pipelines.protected"));
  files.change("release", Some(Saved { scope: Scope::Shared, plan: release() }), &revision()).unwrap();
  unprotected(&project, files, None).unwrap();
  unprotected(&project, files, Some(US)).unwrap();
  assert_eq!(unprotected(&project, files, Some(EU)), protected);
  assert_eq!(unprotected(&project, files, Some("Europe")), protected, "a name could be the protected one's");
  fs::write(files.root.join("fabricator.publish.json"), "{").unwrap();
  assert_eq!(unprotected(&project, files, None), Err(t!("services.pipelines.invalid")));

  let team = StudioProject { team: Some(Default::default()), ..project.clone() };
  for (status, free) in [(Status::Paused, false), (Status::Failed, false), (Status::Stopped, true)] {
    let mut run = started();
    run.status = status;
    files.save_run(&mut run).unwrap();
    for (project, providers) in [(&project, true), (&project, false), (&team, true)] {
      assert_eq!(nothing_runs(project, files, providers).is_ok(), free, "{status:?}");
    }
    nothing_runs(&team, files, false).expect("a team can't see or end it while its steps are off");
  }
}

#[test]
fn starting_up_deletes_only_what_runs_left_behind() {
  let temp = Fixture::new();
  let files = &temp.0;
  let data = files.root.with_file_name("projects");
  let of = |name: &str| {
    fs::create_dir_all(data.join(name)).unwrap();
    Files { root: files.root.clone(), data: data.join(name), cache: files.cache.clone() }
  };
  let source = |run: &Run| {
    let dir = files.snapshot(&run.id).unwrap();
    fs::create_dir_all(&dir).unwrap();
    dir
  };
  let (mut paused, mut over, abandoned) = (started(), started(), started());
  paused.status = Status::Paused;
  over.status = Status::Succeeded;
  of("one").save_run(&mut paused).unwrap();
  of("two").save_run(&mut over).unwrap();
  let dirs = [&paused, &over, &abandoned].map(source);
  let copy = files.cache.join("0a1b2c3d");
  fs::create_dir_all(copy.join("node_modules")).unwrap();
  files::tidy(&data, &files.cache, Duration::from_secs(3600));
  assert!(dirs.iter().all(|dir| dir.exists()), "another window may be starting a run");
  assert!(!copy.exists());
  files::tidy(&data, &files.cache, Duration::ZERO);
  assert_eq!(dirs.each_ref().map(|dir| dir.exists()), [true, false, false]);
  of("one").forget();
  assert!(!dirs[0].exists() && !data.join("one").exists());
}

#[test]
fn shared_plans_only_contain_the_definition_and_reject_stale_edits() {
  let temp = Fixture::new();
  let files = &temp.0;
  let initial = files.plans().unwrap().0;
  let mut private = batch();
  private.id = "mine".into();
  files.change("mine", Some(Saved { scope: Scope::Private, plan: private }), &initial).unwrap();
  assert!(!files.root.join("fabricator.publish.json").exists());
  assert!(files.change("mine", None, &initial).is_err());
  files.change("regions", Some(Saved { scope: Scope::Shared, plan: batch() }), &files.plans().unwrap().0).unwrap();
  let shared = files.root.join("fabricator.publish.json");
  let saved: serde_json::Value = serde_json::from_slice(&fs::read(&shared).unwrap()).unwrap();
  assert_eq!(saved, json!({"version":1,"pipelines":[batch()]}));
  fs::write(&shared, r#"{"version":2,"pipelines":[]}"#).unwrap();
  assert_eq!(files.plans().err(), Some(problem("file")));
  files.start_over().unwrap();
  assert!(shared.exists() && files.data.join("plans.json").exists(), "only what can't be read here goes");
  fs::remove_file(&shared).unwrap();
  fs::write(files.data.join("plans.json"), "{").unwrap();
  assert_eq!(files.plans().err(), Some(problem("records")));
  files.start_over().unwrap();
  assert!(files.plans().unwrap().1.is_empty() && files.data.join("plans.damaged.json").exists());
}

#[test]
fn publish_selection_is_local_survives_branch_changes_and_only_clears_on_explicit_removal() {
  let temp = Fixture::new();
  let files = &temp.0;
  let initial = files.plans().unwrap().0;
  let entry = Saved { scope: Scope::Shared, plan: batch() };
  files.change("regions", Some(entry), &initial).unwrap();
  let shared = files.root.join("fabricator.publish.json");
  let bytes = fs::read(&shared).unwrap();
  let (revision, _) = files.plans().unwrap();
  assert!(files.select(Some("regions"), &initial).is_err());
  assert!(files.select(Some("missing"), &revision).is_err());
  assert_eq!(files.selected_id().unwrap(), None);
  files.select(Some("regions"), &revision).unwrap();
  assert_eq!(fs::read(&shared).unwrap(), bytes);
  fs::remove_file(&shared).unwrap();
  assert_eq!(files.selected_id().unwrap().as_deref(), Some("regions"));
  fs::write(&shared, bytes).unwrap();
  files.change("regions", None, &revision).unwrap();
  assert_eq!(files.selected_id().unwrap(), None);
}

/// Europe's app only goes live through a reviewed pull request.
fn release() -> Plan {
  serde_json::from_value(json!({
    "id":"release","name":"Release","steps":[
      {"kind":"review","name":"PR","base":"main","check":"preview.yml","requireApproval":true},
      {"kind":"workflow","name":"Live","provider":"github","mode":"follow","workflow":"release.yml",
       "environment":"production","destination":{"workspaceId":EU,"itemId":ITEM}}
    ]
  }))
  .unwrap()
}

#[test]
fn choosing_a_pipeline_is_independent_of_the_active_app_and_never_bypasses_its_protection() {
  let plan = release();
  plan.validate().unwrap();
  let project = serde_json::from_value(json!({
    "id":"expenses", "name":"Expenses", "path":"expenses", "workspace":EU, "addedAt":"2026"
  }))
  .unwrap();
  let mut pilot = batch();
  if let Step::Publish { targets, .. } = &mut pilot.steps[0] {
    targets.truncate(1);
  }
  let entries =
    [Saved { scope: Scope::Shared, plan: plan.clone() }, Saved { scope: Scope::Private, plan: pilot.clone() }];
  assert_eq!(publish_plan(&entries, &project, None), Some(&plan));
  assert_eq!(publish_plan(&entries, &project, Some("regions")), Some(&pilot));
  assert!(publish_plan(&entries, &project, Some("missing")).is_none());
  assert!(files::allow_targets(&entries, &batch()).is_err());
  files::allow_targets(&entries, &plan).unwrap();
  let mut invalid = plan;
  invalid.steps.reverse();
  assert!(invalid.validate().is_err());
}

#[test]
fn reject_duplicate_destinations_raw_shell_commands_and_credential_inputs() {
  let mut plan = batch();
  if let Step::Publish { targets, .. } = &mut plan.steps[0] {
    targets[1] = targets[0].clone();
  }
  assert!(plan.validate().is_err());
  let mut plan = batch();
  if let Step::Script { script, .. } = &mut plan.steps[2] {
    *script = "test && other".into();
  }
  assert!(plan.validate().is_err());
  let mut plan = batch();
  if let Step::Publish { targets, .. } = &mut plan.steps[0] {
    targets[0].parameters.insert("API_KEY".into(), "value".into());
  }
  assert!(plan.validate().is_err());
}
