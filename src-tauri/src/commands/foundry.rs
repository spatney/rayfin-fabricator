//! Add data and AI's Microsoft Foundry models: the resources and deployments the
//! Azure CLI's account can see, what it may do with them, a test call, and a
//! resource's key stored as one of the app's secrets ([`crate::services::foundry`]).

use std::path::PathBuf;

use tauri::AppHandle;

use crate::services::{foundry, local_backend, store};
use crate::types::{
  FoundryAccess, FoundryDeploymentsResult, FoundryGrantResult, FoundryKeyResult, FoundryResourcesResult,
  FoundryTryRequest, FoundryTryResult, SecretActionResult,
};

#[tauri::command]
pub async fn foundry_resources(refresh: Option<bool>) -> FoundryResourcesResult {
  foundry::resources(refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn foundry_deployments(resource_id: String, refresh: Option<bool>) -> FoundryDeploymentsResult {
  foundry::deployments(&resource_id, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn foundry_access(resource_id: String) -> FoundryAccess {
  foundry::access(&resource_id).await
}

/// Give the Azure CLI's account the role that calls the resource's models. The
/// renderer asks the user first.
#[tauri::command]
pub async fn foundry_grant(resource_id: String) -> FoundryGrantResult {
  foundry::grant(&resource_id).await
}

#[tauri::command]
pub async fn foundry_try(request: FoundryTryRequest) -> FoundryTryResult {
  foundry::try_model(&request).await
}

/// The secret's description in `rayfin.yml`.
fn key_description(resource_name: &str) -> String {
  t!("services.foundry.secretDescription", name = resource_name)
}

/// The last part of an Azure resource id: the resource's name.
fn name_in(resource_id: &str) -> &str {
  resource_id.rsplit('/').next().unwrap_or(resource_id)
}

/// Store a Foundry resource's key as one of the app's secrets, `FOUNDRY_<NAME>_KEY`:
/// declared in `rayfin.yml`, its value on this computer, and on the published
/// app when there is one (not a team app's, which its pipeline deploys). The
/// key never leaves Rust; the app's functions read it as `ctx.Secrets.<name>`.
#[tauri::command]
pub async fn foundry_use_key(app: AppHandle, project_id: String, resource_id: String) -> FoundryKeyResult {
  let failed = |error: String, needs_login: bool| FoundryKeyResult { error: Some(error), needs_login, ..Default::default() };
  let Some(project) = store::find_project(&project_id) else {
    return failed(t!("commands.shared.projectNotFound"), false);
  };
  let resource = match foundry::resource(&resource_id).await {
    Ok(resource) => resource,
    Err(problem) => return failed(problem.message(), matches!(problem, foundry::Problem::SignIn(_))),
  };
  if !resource.keys_allowed {
    return failed(foundry::Problem::KeysOff.message(), false);
  }
  let key = match foundry::list_keys(&resource.id).await {
    Ok(key) => key,
    Err(problem) => return failed(problem.message(), matches!(problem, foundry::Problem::SignIn(_))),
  };
  let name = foundry::key_secret_name(&resource.name);
  let description = key_description(&resource.name);
  let declared =
    crate::commands::secrets::secrets_declare(app.clone(), project_id.clone(), name.clone(), Some(description.clone())).await;
  if !declared.ok {
    return failed(declared.error.unwrap_or_default(), false);
  }
  let dir = PathBuf::from(&project.path);
  if let Err(error) = local_backend::state(&app).set_secret(&dir, &name, &key).await {
    return failed(t!("services.foundry.keyNotSaved", error = error.to_string()), false);
  }
  store::mutate_project(&project_id, |p| {
    p.foundry_keys.insert(name.clone(), resource.id.clone());
  });
  let mut result = FoundryKeyResult { ok: true, secret: Some(name.clone()), local: true, ..Default::default() };
  if project.team.is_none() && crate::commands::secrets::has_deployment(&dir) {
    let set = crate::commands::secrets::secrets_set(app, project_id, name, key, Some(description)).await;
    result.published = set.ok;
    result.published_error = set.error;
  }
  result
}

/// Set the published value of a secret Fabricator made from a Foundry resource's
/// key, from the resource's key now: for an app published after the secret was made.
#[tauri::command]
pub async fn foundry_publish_key(app: AppHandle, project_id: String, secret: String) -> SecretActionResult {
  let failed = |error: String| SecretActionResult { ok: false, error: Some(error), sign_in: None };
  let Some(project) = store::find_project(&project_id) else {
    return failed(t!("commands.shared.projectNotFound"));
  };
  let Some(resource_id) = project.foundry_keys.get(&secret).cloned() else {
    return failed(t!("services.foundry.notFromFoundry"));
  };
  let key = match foundry::list_keys(&resource_id).await {
    Ok(key) => key,
    Err(problem) => return failed(problem.message()),
  };
  let description = key_description(name_in(&resource_id));
  crate::commands::secrets::secrets_set(app, project_id, secret, key, Some(description)).await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_resource_id_ends_in_its_name() {
    assert_eq!(
      name_in("/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/contoso-ai"),
      "contoso-ai"
    );
  }
}
