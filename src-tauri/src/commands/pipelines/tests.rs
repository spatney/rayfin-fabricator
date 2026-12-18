use super::*;
use model::{Scope, Task};
use serde_json::json;

pub(super) const US: &str = "10000000-0000-0000-0000-000000000001";
pub(super) const EU: &str = "20000000-0000-0000-0000-000000000002";
pub(super) const ITEM: &str = "30000000-0000-0000-0000-000000000003";

pub(super) struct Fixture(pub Files);

impl Fixture {
  pub fn new() -> Self {
    let root = std::env::temp_dir().join(format!("fabricator-publish-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("rayfin")).unwrap();
    Self(Files { data: root.join("state"), root })
  }
}

impl Drop for Fixture {
  fn drop(&mut self) {
    fs::remove_dir_all(&self.0.root).unwrap();
  }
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
  run.status = Status::Failed;
  transition(&mut run, &Action::Retry).unwrap();
  assert_eq!(run.next(), Ok(0));
  run.tasks[0].status = Status::Succeeded;
  assert_eq!(run.next(), Ok(2));
  run.status = Status::Paused;
  run.tasks[2].status = Status::Paused;
  assert!(transition(&mut run, &Action::Force).is_err());
  transition(&mut run, &Action::Continue).unwrap();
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
  transition(&mut saved, &Action::Retry).unwrap();
  assert_eq!(saved.next(), Ok(1));
  assert_eq!(saved.destinations[0].item_id.as_deref(), Some(ITEM));
  assert_eq!(files.created().unwrap()[US], app);
}

#[test]
fn interrupted_write_cannot_be_replayed_but_a_remote_id_can_be_followed() {
  let temp = Fixture::new();
  let files = &temp.0;
  let lock = files.lock().unwrap();
  assert!(files.lock().is_err());
  let mut run = started();
  run.tasks[0].status = Status::Running;
  files.save_run(&mut run).unwrap();
  drop(lock);
  let mut from_disk = files.runs().unwrap().remove(0);
  recover(&mut from_disk);
  assert_eq!(from_disk.status, Status::Uncertain);
  assert!(transition(&mut from_disk, &Action::Retry).is_err());
  assert!(transition(&mut from_disk, &Action::Resume).is_err());
  transition(&mut from_disk, &Action::Stop).unwrap();
  run.tasks[0].remote_id = Some(17);
  recover(&mut run);
  transition(&mut run, &Action::Resume).unwrap();
  assert!(matches!(run.tasks[0], Task { remote_id: Some(17), status: Status::Waiting, .. }));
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
  assert!(files.plans().is_err());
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

#[test]
fn choosing_a_pipeline_is_independent_of_the_active_app_and_never_bypasses_its_protection() {
  let plan: Plan = serde_json::from_value(json!({
    "id":"release","name":"Release","steps":[
      {"kind":"review","name":"PR","base":"main","check":"preview.yml","requireApproval":true},
      {"kind":"workflow","name":"Live","provider":"github","mode":"follow","workflow":"release.yml",
       "environment":"production","destination":{"workspaceId":EU,"itemId":ITEM}}
    ]
  }))
  .unwrap();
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
