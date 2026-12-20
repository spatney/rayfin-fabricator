//! Azure Repos (Azure DevOps Services). The Azure CLI can supply the sign-in
//! for both listing and cloning, without an extension or a subscription switch.
//! A pasted link also works with Git Credential Manager alone.

use std::time::Duration;

use once_cell::sync::Lazy;
use percent_encoding::percent_decode_str;
use regex::Regex;
use reqwest::Url;
use serde::Deserialize;
use serde_json::Value;

use super::github_repo::NetAuth;
use super::repositories::sanitize_repo_name;
use crate::services::exec::{self, RunOptions};
use crate::types::{AzureRepoAccount, CloneRepo, CloneReposResult};

const AZURE_DEVOPS_RESOURCE: &str = "499b84ac-1321-427f-aa17-267ca6975798";

static ORGANIZATION: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"(?i)^(?:https://dev\.azure\.com/)?([a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?)/?$").unwrap());
static HTTPS: Lazy<Regex> = Lazy::new(|| {
  Regex::new(concat!(
    r"(?i)^(?:https://)?(?:(?P<user>[a-z0-9-]+)@)?",
    r"(?:dev\.azure\.com(?::443)?/(?P<org>[a-z0-9-]+)|(?P<legacy>[a-z0-9-]+)\.visualstudio\.com(?::443)?(?:/DefaultCollection)?)",
    r"(?:/(?P<project>[^/?#]+))?/_git/(?P<repo>[^/?#]+)/?(?:[?#].*)?$"
  )).unwrap()
});
static SSH: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)^(?:git@ssh\.dev\.azure\.com:|ssh://git@ssh\.dev\.azure\.com/)v3/(?P<org>[a-z0-9-]+)/(?P<project>[^/?#]+)/(?P<repo>[^/?#]+)/?$").unwrap()
});

fn organization(input: &str) -> Option<&str> {
  let org = ORGANIZATION.captures(input.trim())?.get(1)?.as_str();
  org.is_ascii().then_some(org)
}

fn repo_url(org: &str, project: &str, name: &str) -> Option<String> {
  // Validate decoded segments before URL normalization could swallow '..'.
  sanitize_repo_name(project)?;
  sanitize_repo_name(name)?;
  if project.contains(['%', '#']) || name.contains(['%', '#']) {
    return None;
  }
  let mut url = reqwest::Url::parse("https://dev.azure.com").ok()?;
  url.path_segments_mut().ok()?.extend([org, project, "_git", name]);
  Some(url.into())
}

pub(super) fn clone_target(input: &str) -> Option<(String, String)> {
  let input = input.trim();
  let caps = HTTPS.captures(input).or_else(|| SSH.captures(input))?;
  let org = organization(caps.name("org").or_else(|| caps.name("legacy"))?.as_str())?;
  // The Azure Repos Copy button includes `org@` on HTTPS links. Drop it,
  // and never accept credentials or forward a query string to Git.
  if caps.name("user").is_some_and(|user| !user.as_str().eq_ignore_ascii_case(org)) {
    return None;
  }
  let name = percent_decode_str(&caps["repo"]).decode_utf8().ok()?;
  let project = match caps.name("project") {
    Some(p) => percent_decode_str(p.as_str()).decode_utf8().ok()?,
    None => name.clone(),
  };
  Some((repo_url(org, &project, &name)?, name.into_owned()))
}

fn matches_account(value: &Value, account: &AzureRepoAccount) -> bool {
  value["user"]["name"].as_str().is_some_and(|u| u.eq_ignore_ascii_case(&account.user))
    && value["tenantId"].as_str().is_some_and(|t| t.eq_ignore_ascii_case(&account.tenant))
    && value["id"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(&account.subscription))
}

async fn token(account: &AzureRepoAccount) -> Result<String, String> {
  let sign_in = || t!("commands.clone.azureSignIn");
  // Two users can share a subscription. Verify the CLI resolves this exact
  // account rather than silently using a different identity in that tenant.
  let subscription = uuid::Uuid::parse_str(&account.subscription).map_err(|_| sign_in())?.to_string();
  let options = || RunOptions::timeout(30_000);
  let show = exec::run(
    "az",
    &["account", "show", "--subscription", &subscription, "--output", "json", "--only-show-errors"],
    options(),
  )
  .await;
  if show.not_found {
    return Err(t!("commands.clone.azureCliMissing"));
  }
  if !show.ok || !serde_json::from_str(&show.stdout).is_ok_and(|profile| matches_account(&profile, account)) {
    return Err(sign_in());
  }
  let token = exec::run(
    "az",
    &[
      "account",
      "get-access-token",
      "--subscription",
      &subscription,
      "--resource",
      AZURE_DEVOPS_RESOURCE,
      "--query",
      "accessToken",
      "--output",
      "tsv",
      "--only-show-errors",
    ],
    options(),
  )
  .await;
  let value = token.stdout.trim();
  if !token.ok || value.is_empty() || value.chars().any(char::is_whitespace) {
    return Err(sign_in());
  }
  Ok(value.to_string())
}

pub(super) async fn account_auth(url: &str, account: &AzureRepoAccount) -> Result<NetAuth, String> {
  let org = url
    .strip_prefix("https://dev.azure.com/")
    .and_then(|s| s.split_once('/'))
    .and_then(|(org, _)| organization(org))
    .ok_or_else(|| t!("commands.clone.enterAzureRepo"))?;
  let token = token(account).await?;
  // URL-specific, process-local and never in argv, the remote or Git's config file.
  Ok(NetAuth {
    args: vec![
      "-c".into(),
      "credential.helper=".into(),
      "-c".into(),
      "http.followRedirects=false".into(),
      format!("--config-env=http.https://dev.azure.com/{org}/.extraHeader=FABRICATOR_AZ_REPOS_AUTH"),
    ],
    env: vec![("FABRICATOR_AZ_REPOS_AUTH".into(), format!("Authorization: Bearer {token}"))],
  })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRepo {
  name: String,
  is_disabled: Option<bool>,
  is_fork: Option<bool>,
  project: Option<RawProject>,
}

#[derive(Deserialize)]
struct RawProject {
  name: Option<String>,
  visibility: Option<String>,
}

#[derive(Deserialize)]
struct RepoList {
  value: Vec<RawRepo>,
}

fn parse_repos(stdout: &str, org: &str, project: &str) -> Result<Vec<CloneRepo>, String> {
  let raw: RepoList = serde_json::from_str(stdout.trim()).map_err(|_| t!("commands.clone.azureListFailed"))?;
  let mut skipped = 0;
  let mut repos: Vec<_> = raw
    .value
    .into_iter()
    .filter(|r| r.is_disabled != Some(true))
    .filter_map(|r| {
      // Build the same credential-free URL for a picked and a pasted repo.
      let project = r.project.as_ref().and_then(|p| p.name.as_deref()).unwrap_or(project);
      let Some(url) = repo_url(org, project, &r.name) else {
        skipped += 1;
        return None;
      };
      let visibility = r.project.as_ref().and_then(|p| p.visibility.clone());
      Some(CloneRepo {
        name_with_owner: format!("{project}/{}", r.name),
        name: r.name,
        url: Some(url),
        description: None,
        is_private: visibility.as_deref().is_some_and(|v| v.eq_ignore_ascii_case("private")),
        visibility,
        is_fork: r.is_fork.unwrap_or(false),
        updated_at: None,
        primary_language: None,
      })
    })
    .collect();
  if skipped > 0 {
    log::warn!("Skipped {skipped} Azure repositories with unsupported names");
    if repos.is_empty() {
      return Err(t!("commands.clone.azureListFailed"));
    }
  }
  repos.sort_by_cached_key(|r| r.name_with_owner.to_lowercase());
  Ok(repos)
}

async fn list(input: &str, project: &str, account: Option<&AzureRepoAccount>) -> Result<Vec<CloneRepo>, String> {
  let org = organization(input).ok_or_else(|| t!("commands.clone.azureScope"))?;
  let failed = || t!("commands.clone.azureListFailed");
  let mut url = Url::parse("https://dev.azure.com").map_err(|_| failed())?;
  {
    let mut segments = url.path_segments_mut().map_err(|_| failed())?;
    segments.push(org);
    if !project.is_empty() {
      if sanitize_repo_name(project).is_none() || project.contains('%') {
        return Err(t!("commands.clone.azureScope"));
      }
      segments.push(project);
    }
    segments.extend(["_apis", "git", "repositories"]);
  }
  url.set_query(Some("api-version=7.1"));
  let client = reqwest::Client::builder()
    .redirect(reqwest::redirect::Policy::none())
    .timeout(Duration::from_secs(45))
    .build()
    .map_err(|_| failed())?;
  let mut request = client.get(url).header("Accept", "application/json").header("X-TFS-FedAuthRedirect", "Suppress");
  if let Some(account) = account {
    request = request.bearer_auth(token(account).await?);
  }
  let response = request.send().await.map_err(|_| t!("commands.clone.network"))?;
  match response.status().as_u16() {
    200 => parse_repos(&response.text().await.map_err(|_| failed())?, org, project),
    301 | 302 | 401 | 403 => Err(t!("commands.clone.azureSignIn")),
    429 => Err(t!("commands.clone.rateLimit")),
    _ => Err(failed()),
  }
}

#[tauri::command]
pub async fn azure_list_repos(
  organization: String,
  project: String,
  account: Option<AzureRepoAccount>,
) -> CloneReposResult {
  match list(&organization, project.trim(), account.as_ref()).await {
    Ok(repos) => CloneReposResult { ok: true, error: None, repos, has_more: false },
    Err(error) => CloneReposResult { ok: false, error: Some(error), repos: Vec::new(), has_more: false },
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn pasted_and_listed_repos_use_the_same_https_origin_and_decoded_folder() {
    let expected = "https://dev.azure.com/contoso/Sales%20Team/_git/Two%20apps";
    for input in [
      expected,
      "https://contoso@dev.azure.com/contoso/Sales%20Team/_git/Two%20apps?path=/apps",
      "https://contoso.visualstudio.com/DefaultCollection/Sales Team/_git/Two apps/",
      "git@ssh.dev.azure.com:v3/contoso/Sales%20Team/Two%20apps",
    ] {
      assert_eq!(clone_target(input), Some((expected.into(), "Two apps".into())), "{input}");
    }
    let repos = parse_repos(r#"{"value":[
      {"name":"Two apps","isFork":null,"project":{"name":"Sales Team","visibility":"private"},"remoteUrl":"https://contoso@dev.azure.com/contoso/Sales%20Team/_git/Two%20apps"},
      {"name":"Disabled","isDisabled":true}
    ]}"#, "contoso", "").unwrap();
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0].url.as_deref(), Some(expected));
    assert!(repos[0].is_private);
  }

  #[test]
  fn rejects_other_hosts_credentials_and_unsafe_decoded_segments() {
    for input in [
      "https://dev.azure.com.invalid/org/project/_git/app",
      "https://user:pass@dev.azure.com/org/project/_git/app",
      "https://user@dev.azure.com/org/project/_git/app",
      "http://dev.azure.com/org/project/_git/app",
      "https://dev.azure.com/org/%2e%2e/_git/app",
      "https://dev.azure.com/org/p/_git/..%2fapp",
      "https://dev.azure.com/org/p/_git/x%5capp",
      "https://dev.azure.com/org/p/_git/CON.txt",
      "https://dev.azure.com/org/p/_git/%2egit",
      "https://dev.azure.com/org/p/_git/%00",
    ] {
      assert!(clone_target(input).is_none(), "{input}");
    }
  }

  #[test]
  fn account_must_match_the_user_and_tenant_not_just_a_shared_subscription() {
    let profile = serde_json::json!({"id":"sub", "tenantId":"org", "user":{"name":"a@example.invalid"}});
    let mut account =
      AzureRepoAccount { user: "A@example.invalid".into(), tenant: "org".into(), subscription: "sub".into() };
    assert!(matches_account(&profile, &account));
    account.tenant = "other".into();
    assert!(!matches_account(&profile, &account));
    account.tenant = "org".into();
    account.user = "b@example.invalid".into();
    assert!(!matches_account(&profile, &account));
  }

  #[test]
  fn organization_results_keep_identical_repository_names_in_distinct_projects() {
    let repos = parse_repos(
      r#"{"value":[
        {"name":"reports","project":{"name":"West","visibility":"public"}},
        {"name":"reports","project":{"name":"East & North","visibility":"private"}}
      ]}"#,
      "contoso",
      "",
    )
    .unwrap();
    assert_eq!(repos.len(), 2);
    assert_eq!(repos[0].name_with_owner, "East & North/reports");
    assert_ne!(repos[0].url, repos[1].url);
    for repo in repos {
      let url = repo.url.unwrap();
      assert_eq!(clone_target(&url).unwrap().0, url);
    }
  }
}
