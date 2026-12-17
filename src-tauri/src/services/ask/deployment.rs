//! Where a project's published app is: the active deployment its registry
//! records (`rayfin/.deployments.json`, which `rayfin up` keeps), or the first
//! one when none is active.
//!
//! The user's Fabric token goes to the app's API, so the address has to be one
//! of Fabric's own, for the very item the registry names ([`trusted_api_url`]):
//! an edited registry can't send the token anywhere else. The helper checks
//! the same again before it uses the token.

use std::path::Path;

use reqwest::Url;
use serde::Deserialize;
use serde_json::Value;

/// The hosts a Rayfin app's API is served from: Fabric's workload endpoints
/// (`<cluster>.pbidedicated.windows.net`), and Fabric's and Power BI's own.
const API_HOSTS: &[&str] = &[
  ".pbidedicated.windows.net",
  ".pbidedicated.windows-int.net",
  ".fabric.microsoft.com",
  ".analysis.windows.net",
  ".analysis-df.windows.net",
  ".analysis.windows-int.net",
];

/// A published app.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Deployment {
  /// The app's API: `https://<cluster>/v1/tenants/<t>/workspaces/<w>/appbackends/<item>/BaaSService/`.
  pub api_url: String,
  pub item_id: String,
  pub workspace_id: String,
  pub tenant_id: Option<String>,
  pub hosting_url: Option<String>,
  pub portal_url: Option<String>,
  pub deployed_at: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Entry {
  fabric_item_id: Option<String>,
  fabric_api_url: Option<String>,
  fabric_workspace_id: Option<String>,
  fabric_tenant_id: Option<String>,
  publishable_key: Option<String>,
  hosting_url: Option<String>,
  fabric_deep_link: Option<String>,
  deployed_at: Option<String>,
}

fn filled(value: Option<String>) -> Option<String> {
  value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// The registry's active entry (or its first), when it records a published app.
fn entry(dir: &Path) -> Option<Entry> {
  let text = std::fs::read_to_string(dir.join("rayfin").join(".deployments.json")).ok()?;
  let json: Value = serde_json::from_str(&text).ok()?;
  let all = json.get("deployments")?.as_object()?;
  let published = |value: &Value| {
    serde_json::from_value::<Entry>(value.clone())
      .ok()
      .filter(|e| filled(e.fabric_item_id.clone()).is_some() && filled(e.fabric_workspace_id.clone()).is_some())
      .filter(|e| filled(e.fabric_api_url.clone()).is_some())
  };
  let active = json.get("active").and_then(Value::as_str);
  active
    .and_then(|name| all.get(name))
    .and_then(published)
    .or_else(|| all.values().find_map(published))
}

/// The published app a project's registry records, if any.
pub fn published(dir: &Path) -> Option<Deployment> {
  let e = entry(dir)?;
  Some(Deployment {
    api_url: filled(e.fabric_api_url)?,
    item_id: filled(e.fabric_item_id)?,
    workspace_id: filled(e.fabric_workspace_id)?,
    tenant_id: filled(e.fabric_tenant_id),
    hosting_url: filled(e.hosting_url).filter(|u| u.starts_with("https://")),
    portal_url: filled(e.fabric_deep_link).filter(|u| u.starts_with("https://")),
    deployed_at: filled(e.deployed_at),
  })
}

/// The publishable key of the app `deployment` names, read when a call needs
/// it, so it's kept nowhere else.
pub fn publishable_key(dir: &Path, deployment: &Deployment) -> Option<String> {
  let e = entry(dir)?;
  (filled(e.fabric_item_id)? == deployment.item_id).then_some(())?;
  filled(e.publishable_key)
}

/// Whether `deployment.api_url` is a Fabric workload address for the very
/// item, workspace and tenant the registry names: `https`, on one of Fabric's
/// hosts, with no credentials, query or fragment.
pub fn trusted_api_url(deployment: &Deployment) -> bool {
  let Ok(url) = Url::parse(&deployment.api_url) else {
    return false;
  };
  let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
  let path = url.path().to_ascii_lowercase();
  let segment = |name: &str, id: &str| path.contains(&format!("/{name}/{}/", id.to_ascii_lowercase()))
    || path.ends_with(&format!("/{name}/{}", id.to_ascii_lowercase()));
  url.scheme() == "https"
    && url.username().is_empty()
    && url.password().is_none()
    && url.query().is_none()
    && url.fragment().is_none()
    && API_HOSTS.iter().any(|suffix| host.ends_with(suffix))
    && is_guid(&deployment.item_id)
    && is_guid(&deployment.workspace_id)
    && segment("workspaces", &deployment.workspace_id)
    && segment("appbackends", &deployment.item_id)
    && deployment.tenant_id.as_deref().is_none_or(|t| is_guid(t) && segment("tenants", t))
}

fn is_guid(text: &str) -> bool {
  let parts: Vec<&str> = text.split('-').collect();
  parts.len() == 5
    && [8, 4, 4, 4, 12].iter().zip(&parts).all(|(len, part)| part.len() == *len && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg(test)]
mod tests {
  use super::*;

  const WS: &str = "ba72e9d0-fca2-4a9b-9221-95e35ebeae03";
  const ITEM: &str = "c1cd863a-7b9b-4bb3-91cb-1b65d7d48162";
  const TENANT: &str = "72f988bf-86f1-41af-91ab-2d7cd011db47";

  fn api(host: &str) -> String {
    format!("https://{host}/v1/tenants/{TENANT}/workspaces/{WS}/appbackends/{ITEM}/BaaSService/")
  }

  fn deployment(api_url: &str) -> Deployment {
    Deployment {
      api_url: api_url.into(),
      item_id: ITEM.into(),
      workspace_id: WS.into(),
      tenant_id: Some(TENANT.into()),
      ..Default::default()
    }
  }

  struct Project(std::path::PathBuf);

  impl Project {
    fn with_registry(text: &str) -> Project {
      let dir = std::env::temp_dir().join(format!("fab-ask-deploy-{}", uuid::Uuid::new_v4()));
      std::fs::create_dir_all(dir.join("rayfin")).unwrap();
      std::fs::write(dir.join("rayfin/.deployments.json"), text).unwrap();
      Project(dir)
    }
  }

  impl Drop for Project {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  #[test]
  fn the_published_app_is_the_active_entry_or_the_first() {
    let registry = serde_json::json!({
      "active": "placeholder",
      "deployments": {
        "placeholder": { "fabricItemId": "", "fabricWorkspaceId": "" },
        "ws": {
          "fabricItemId": ITEM, "fabricWorkspaceId": WS, "fabricTenantId": TENANT, "fabricApiUrl": api("msit.pbidedicated.windows.net"),
          "publishableKey": "pk_1", "hostingUrl": "https://app.example.fabricapps.net", "deployedAt": "2026-12-13T18:40:02Z"
        }
      }
    });
    let project = Project::with_registry(&registry.to_string());
    let found = published(&project.0).unwrap();
    assert_eq!(found.item_id, ITEM);
    assert_eq!(found.hosting_url.as_deref(), Some("https://app.example.fabricapps.net"));
    assert_eq!(found.deployed_at.as_deref(), Some("2026-12-13T18:40:02Z"));
    assert_eq!(publishable_key(&project.0, &found).as_deref(), Some("pk_1"));
    let other = Deployment { item_id: "00000000-0000-0000-0000-000000000000".into(), ..found };
    assert_eq!(publishable_key(&project.0, &other), None, "the key goes only with its own app");

    let never = Project::with_registry(r#"{"active":"ws","deployments":{"ws":{"fabricItemId":"x","fabricWorkspaceId":"y"}}}"#);
    assert_eq!(published(&never.0), None, "an entry without an API isn't a published app");
  }

  #[test]
  fn only_fabric_addresses_for_the_recorded_item_are_trusted() {
    assert!(trusted_api_url(&deployment(&api("msit.pbidedicated.windows.net"))));
    assert!(trusted_api_url(&deployment(&api("wabi-west-us3-a-primary.analysis.windows.net"))));
    for bad in [
      api("evil.example.com"),
      api("pbidedicated.windows.net.evil.example"),
      api("msit.pbidedicated.windows.net").replace("https://", "http://"),
      api("msit.pbidedicated.windows.net").replace("https://", "https://user:pw@"),
      format!("{}?x=1", api("msit.pbidedicated.windows.net")),
      api("msit.pbidedicated.windows.net").replace(ITEM, "11111111-1111-1111-1111-111111111111"),
      api("msit.pbidedicated.windows.net").replace(WS, "11111111-1111-1111-1111-111111111111"),
      api("msit.pbidedicated.windows.net").replace(TENANT, "11111111-1111-1111-1111-111111111111"),
    ] {
      assert!(!trusted_api_url(&deployment(&bad)), "{bad}");
    }
  }
}
