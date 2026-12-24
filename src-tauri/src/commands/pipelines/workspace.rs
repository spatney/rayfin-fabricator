//! A workspace is selected before Fabric assigns an item ID. Only an explicit
//! replacement choice, or the receipt of our own create, can bind an existing ID.

use std::collections::BTreeMap;
use std::path::Path;

use crate::commands::fabric::{self, WorkspaceApp};
use crate::services::{exec, fabric_auth, supporting_items::fabric as items};
use crate::types::FabricWorkspacesResult;

use super::model::{guid, App, Destination, Operation, Target};
use super::problem;

/// The Fabric sign-in of `root`'s Rayfin installation, once [`account`] found that it works.
pub(super) fn installed(root: &Path) -> Result<items::Account, String> {
  items::Account::of(root).map_err(|_| problem("publishCli"))
}

/// Probe the native dependency from Rayfin's own auth directory, without
/// initializing Rayfin or opening its cache. Even with fallback disabled,
/// Rayfin can treat an existing encrypted cache as plaintext if this import fails.
pub(super) async fn account(root: &Path) -> Result<items::Account, String> {
  let account = installed(root)?;
  let dir = account.auth_module().parent().ok_or_else(|| problem("publishCli"))?;
  let probe = exec::run(
    "node",
    &["--input-type=module", "--eval", "await import('@azure/msal-node-extensions')"],
    exec::RunOptions { cwd: Some(dir.to_owned()), ..exec::RunOptions::timeout(15_000) },
  )
  .await;
  if probe.not_found {
    return Err(t!("commands.shared.nodeMissing"));
  }
  if !probe.ok {
    return Err(problem("keychain"));
  }
  Ok(account)
}

pub(super) fn fabric_error(error: items::Failure) -> String {
  if error.needs_login {
    problem("signIn")
  } else {
    error.message
  }
}

pub(super) async fn list(root: &Path, account: &items::Account) -> Result<FabricWorkspacesResult, String> {
  Ok(fabric::workspaces_for(Some(root), Ok(account.auth_module().to_owned())).await)
}

pub(super) async fn apps(root: &Path, workspace_id: &str) -> Result<Vec<WorkspaceApp>, String> {
  let account = account(root).await?;
  let mut apps = fabric::app_items_in(account.auth_module(), workspace_id).await?;
  if apps.iter().any(|app| !guid(&app.id) || app.name.trim().is_empty()) {
    return Err(problem("target"));
  }
  apps.sort_by_key(|a| a.name.to_lowercase());
  Ok(apps)
}

pub(super) fn check_replacements(destinations: &[Destination], approved: &[App]) -> Result<(), String> {
  let mut required = destinations.iter().filter(|d| d.operation == Operation::Replace);
  if required.clone().count() != approved.len()
    || !required
      .all(|d| d.item_id.as_ref().is_some_and(|id| approved.iter().any(|app| app.matches(&d.workspace_id, id))))
  {
    return Err(problem("replaceConsent"));
  }
  Ok(())
}

/// Never infer an existing ID by name, even for a pipeline brought in from another machine.
pub(super) fn resolve(
  target: &Target,
  recorded: Option<(&str, &str)>,
  created: &BTreeMap<String, App>,
  available: Option<&FabricWorkspacesResult>,
) -> Result<Destination, String> {
  let workspace_id = target.workspace_id.clone();
  let mut item_id = target.item_id.clone();
  let (workspace, name) = if let Some(first) = &target.first_publish {
    if let Some(app) = first.create_id.as_ref().and_then(|key| created.get(&key.to_lowercase())) {
      if !app.valid() || !app.workspace_id.eq_ignore_ascii_case(&workspace_id) {
        return Err(problem("target"));
      }
      item_id = Some(app.item_id.clone());
    }
    if recorded.is_none() {
      let result = available.ok_or_else(|| problem("workspace"))?;
      let workspace = result
        .workspaces
        .as_ref()
        .and_then(|list| list.iter().find(|w| w.id.eq_ignore_ascii_case(&workspace_id)))
        .filter(|w| w.eligible && w.display_name == first.workspace)
        .ok_or_else(|| problem("workspace"))?;
      if workspace.capacity_kind == "pro" && result.pro_workspaces.as_ref().is_some_and(|p| !p.unsupported.is_empty()) {
        return Err(problem("workspace"));
      }
    }
    // Once bound, take the workspace label from the local deployment, not
    // the shared file: a label in the repository must not disguise its ID.
    (recorded.map_or_else(|| first.workspace.clone(), |(key, _)| key.to_owned()), first.name.clone())
  } else {
    (recorded.ok_or_else(|| problem("target"))?.0.to_owned(), String::new())
  };
  let operation = match (recorded, &item_id) {
    (Some((_, id)), Some(expected)) if id.eq_ignore_ascii_case(expected) => Operation::Update,
    (Some(_), _) => return Err(problem("target")),
    (None, Some(_)) => Operation::Replace,
    (None, None) => Operation::Create,
  };
  Ok(Destination { workspace_id, workspace, item_id, name, operation })
}

pub(super) async fn verify(account: &items::Account, dest: &Destination) -> Result<String, String> {
  if let Some(id) = &dest.item_id {
    let item = fabric_auth::one_at_a_time(items::get_item(account, &dest.workspace_id, id))
      .await
      .map_err(fabric_error)?
      .ok_or_else(|| problem("target"))?;
    if !item.id.eq_ignore_ascii_case(id)
      || !item.item_type.eq_ignore_ascii_case("AppBackend")
      || (!dest.name.is_empty() && dest.name != item.display_name)
    {
      return Err(problem("target"));
    }
    return Ok(item.display_name);
  }
  if dest.operation != Operation::Create {
    return Err(problem("target"));
  }
  let collision = fabric_auth::one_at_a_time(items::find_item(account, &dest.workspace_id, "AppBackend", &dest.name))
    .await
    .map_err(fabric_error)?;
  if collision.is_some() {
    return Err(problem("nameTaken"));
  }
  Ok(dest.name.clone())
}

#[cfg(test)]
mod tests {
  use super::super::tests::{Fixture, EU, ITEM, US};
  use super::*;
  use serde_json::json;

  #[test]
  fn first_publish_never_adopts_an_app_by_name_and_reuses_only_its_bound_id() {
    let temp = Fixture::new();
    let files = &temp.0;
    let _lock = files.lock().unwrap();
    let available = serde_json::from_value(json!({"ok":true,"workspaces":[
      {"id":EU, "displayName":"Europe","eligible":true,"capacityKind":"fabric"}
    ]}))
    .unwrap();
    let mut target: Target = serde_json::from_value(json!({
      "workspaceId":EU,"firstPublish":{"workspace":"Europe","name":"Expenses","createId":US}
    }))
    .unwrap();
    assert!(target.valid());
    let bound = files.created().unwrap();
    assert!(resolve(&target, None, &bound, None).is_err());
    assert_eq!(resolve(&target, None, &bound, Some(&available)).unwrap().operation, Operation::Create);
    assert!(resolve(&target, Some(("Europe", ITEM)), &bound, Some(&available)).is_err());
    let app = App { workspace_id: EU.into(), item_id: ITEM.into() };
    files.bind(US, &app).unwrap();
    assert!(files.bind(US, &app).is_err());
    let bound = files.created().unwrap();
    let update = resolve(&target, Some(("Europe", ITEM)), &bound, None).unwrap();
    assert_eq!(update.operation, Operation::Update);
    assert_eq!(update.item_id.as_deref(), Some(ITEM));
    assert!(resolve(&target, Some(("Europe", US)), &bound, None).is_err());
    target.item_id = Some(ITEM.into());
    assert!(!target.valid());
    target.first_publish.as_mut().unwrap().create_id = None;
    assert!(target.valid());
    let replacement = resolve(&target, None, &bound, Some(&available)).unwrap();
    assert_eq!(replacement.operation, Operation::Replace);
    let review = [replacement];
    assert!(check_replacements(&review, &[]).is_err());
    assert!(check_replacements(&review, &[App { workspace_id: US.into(), item_id: ITEM.into() }]).is_err());
    check_replacements(&review, std::slice::from_ref(&app)).unwrap();
    assert!(resolve(&Target::recorded(app), None, &bound, Some(&available)).is_err());
  }
}
