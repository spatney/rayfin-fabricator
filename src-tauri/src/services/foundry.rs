//! The Microsoft Foundry models the Azure CLI's account can reach, for Add data
//! and AI: the Foundry (and Azure OpenAI) resources it can see, each one's model
//! deployments, whether it can call them, giving it the role to, a resource's
//! key, and a test call.
//!
//! Resources come from Azure Resource Graph in one query; deployments aren't in
//! Resource Graph, so each resource's are listed when they're wanted. Tokens come
//! from the Azure CLI and stay here, as do keys: nothing below hands either to
//! the renderer, and Azure's errors pass through [`fabric_auth::redact`]. A test
//! call uses the token a Rayfin function's `AudienceType.AzureAI` connection
//! asks for (`https://ai.azure.com`), so it shows what the app's function can do.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Method;
use serde_json::{json, Value};

use crate::services::fabric_auth::redact;
use crate::services::team::entra::{self, AzErrorKind};
use crate::types::{
  FoundryAccess, FoundryDeployment, FoundryDeploymentsResult, FoundryGrantResult, FoundryResource,
  FoundryResourcesResult, FoundryTryRequest, FoundryTryResult,
};

const ARM: &str = "https://management.azure.com";
const ARM_RESOURCE: &str = "https://management.azure.com/";
/// What `AudienceType.AzureAI` asks for (`https://ai.azure.com/user_impersonation`).
const AI_RESOURCE: &str = "https://ai.azure.com";
const GRAPH_API: &str = "2024-04-01";
const ACCOUNTS_API: &str = "2025-06-01";
const AUTHZ_API: &str = "2022-04-01";
const SUBSCRIPTIONS_API: &str = "2022-12-01";

/// The data action a call to a chat model needs.
const CALL_ACTION: &str = "Microsoft.CognitiveServices/accounts/OpenAI/deployments/chat/completions/action";
const GRANT_ACTION: &str = "Microsoft.Authorization/roleAssignments/write";
const LIST_KEYS_ACTION: &str = "Microsoft.CognitiveServices/accounts/listKeys/action";

/// Foundry User (formerly Azure AI User): every Foundry data action.
const FOUNDRY_USER: (&str, &str) = ("53ca6127-db72-4b80-b1b0-d745d6d5456d", "Foundry User");
/// Cognitive Services OpenAI User: calls an Azure OpenAI resource's models.
const OPENAI_USER: (&str, &str) = ("5e0bd9bd-7b93-4f28-af87-19fc36ad61bd", "Cognitive Services OpenAI User");

/// How long a list is used before it's read again.
const FRESH: Duration = Duration::from_secs(10 * 60);
/// A token this close to expiring is renewed.
const TOKEN_MARGIN: Duration = Duration::from_secs(120);
/// Resource Graph rows read at most, across pages.
const MAX_ROWS: usize = 5000;
/// The longest prompt Try it sends.
const MAX_PROMPT: usize = 4000;
/// What a test call may answer with, at most.
const MAX_ANSWER_TOKENS: u32 = 1024;

const ACCOUNTS_QUERY: &str = "resources \
  | where type =~ 'microsoft.cognitiveservices/accounts' \
  | where kind in~ ('AIServices', 'OpenAI') \
  | project id, name, kind, location, subscriptionId, resourceGroup, \
    sub = tostring(properties.customSubDomainName), \
    endpoint = tostring(properties.endpoints['OpenAI Language Model Instance API']), \
    disableLocalAuth = properties.disableLocalAuth";

static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
  reqwest::Client::builder()
    .timeout(Duration::from_secs(60))
    .user_agent("rayfin-fabricator")
    .build()
    .unwrap_or_default()
});

/// Deployments listed at once.
static LISTING: Lazy<tokio::sync::Semaphore> = Lazy::new(|| tokio::sync::Semaphore::new(8));

static GUID_RE: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$").unwrap());
static RESOURCE_ID_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)^/subscriptions/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/resourceGroups/[A-Za-z0-9._()-]{1,90}/providers/Microsoft\.CognitiveServices/accounts/[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$",
  )
  .unwrap()
});
static DEPLOYMENT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").unwrap());

/// What went wrong talking to Azure.
#[derive(Debug, Clone, PartialEq)]
pub enum Problem {
  /// The Azure CLI isn't installed.
  Missing,
  /// The Azure CLI isn't signed in, or its sign-in expired.
  SignIn(String),
  /// Azure answered with an error.
  Http { status: u16, code: Option<String>, message: String, retry_after: Option<u64> },
  /// The resource doesn't take keys.
  KeysOff,
  Other(String),
}

impl Problem {
  fn from_az(error: entra::AzError) -> Problem {
    match error.kind {
      AzErrorKind::Missing => Problem::Missing,
      AzErrorKind::NeedsLogin => Problem::SignIn(error.message),
      _ => Problem::Other(redact(&error.message)),
    }
  }

  pub fn message(&self) -> String {
    match self {
      Problem::Missing => t!("services.foundry.missing"),
      Problem::SignIn(_) => t!("services.foundry.signIn"),
      Problem::Http { status, message, .. } => t!("services.foundry.azure", status = status, message = message),
      Problem::KeysOff => t!("services.foundry.keysOff"),
      Problem::Other(message) => message.clone(),
    }
  }

  fn needs_login(&self) -> bool {
    matches!(self, Problem::SignIn(_))
  }

  /// What Try it calls this problem.
  fn try_kind(&self) -> &'static str {
    match self {
      Problem::Missing | Problem::SignIn(_) => "signIn",
      Problem::KeysOff => "keysOff",
      Problem::Http { status: 401 | 403, .. } => "access",
      Problem::Http { status: 404, .. } => "notFound",
      Problem::Http { status: 429, .. } => "rateLimited",
      Problem::Http { code: Some(code), .. } if code.eq_ignore_ascii_case("content_filter") => "filtered",
      _ => "other",
    }
  }
}

/* ------------------------------ cache and tokens ----------------------------- */

struct Token {
  access: String,
  expires_at: Instant,
}

#[derive(Default)]
struct Cache {
  /// The Azure CLI account everything here is for.
  account: Option<String>,
  tokens: HashMap<&'static str, Token>,
  resources: Option<(Instant, FoundryResourcesResult)>,
  deployments: HashMap<String, (Instant, Vec<FoundryDeployment>)>,
}

static CACHE: Lazy<Mutex<Cache>> = Lazy::new(Mutex::default);

/// Forget everything when the Azure CLI's account changes: it was for the last one.
fn sync_account() {
  let now = crate::services::local_backend::current_azure_account();
  let mut cache = CACHE.lock().unwrap();
  if cache.account != now {
    *cache = Cache { account: now, ..Default::default() };
  }
}

async fn token(resource: &'static str) -> Result<String, Problem> {
  sync_account();
  if let Some(token) = CACHE.lock().unwrap().tokens.get(resource) {
    if token.expires_at > Instant::now() + TOKEN_MARGIN {
      return Ok(token.access.clone());
    }
  }
  let (access, expires) = entra::token_until(resource).await.map_err(Problem::from_az)?;
  let life = expires
    .and_then(|at| at.duration_since(SystemTime::now()).ok())
    .unwrap_or(Duration::from_secs(5 * 60));
  CACHE
    .lock()
    .unwrap()
    .tokens
    .insert(resource, Token { access: access.clone(), expires_at: Instant::now() + life });
  Ok(access)
}

fn forget_token(resource: &'static str) {
  CACHE.lock().unwrap().tokens.remove(resource);
}

/// Who a token is for, from its claims. Read here only; never shown or logged.
#[derive(Debug, Default, PartialEq)]
struct Claims {
  oid: Option<String>,
  tid: Option<String>,
  user: Option<String>,
  /// A service principal signed the Azure CLI in, not a person.
  app: bool,
}

fn claims_of(token: &str) -> Claims {
  let payload = token
    .split('.')
    .nth(1)
    .and_then(|part| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(part.trim_end_matches('=')).ok())
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    .unwrap_or(Value::Null);
  let text = |key: &str| payload[key].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
  Claims {
    oid: text("oid"),
    tid: text("tid"),
    user: text("upn").or_else(|| text("unique_name")).or_else(|| text("preferred_username")),
    app: payload["idtyp"].as_str().is_some_and(|t| t.eq_ignore_ascii_case("app")),
  }
}

/* ---------------------------------- requests --------------------------------- */

async fn send(request: reqwest::RequestBuilder) -> Result<Value, Problem> {
  let response = request
    .send()
    .await
    .map_err(|e| Problem::Other(t!("services.foundry.network", error = redact(&e.to_string()))))?;
  let status = response.status();
  let retry_after = response
    .headers()
    .get("retry-after")
    .and_then(|v| v.to_str().ok())
    .and_then(|v| v.trim().parse::<u64>().ok());
  let text = response.text().await.unwrap_or_default();
  if status.is_success() {
    if text.trim().is_empty() {
      return Ok(Value::Null);
    }
    return serde_json::from_str(&text).map_err(|_| Problem::Other(t!("services.foundry.unreadable")));
  }
  Err(http_problem(status.as_u16(), &text, retry_after))
}

/// Azure's error, from its status and body.
fn http_problem(status: u16, body: &str, retry_after: Option<u64>) -> Problem {
  let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
  let error = if value["error"].is_object() { &value["error"] } else { &value };
  let code = error["code"].as_str().map(String::from);
  let message = error["message"].as_str().map(String::from).unwrap_or_else(|| body.trim().to_string());
  let message: String = redact(&message).chars().take(600).collect();
  Problem::Http { status, code, message, retry_after }
}

/// An Azure Resource Manager call. A token Azure turns down is fetched again once.
async fn arm(method: Method, path: &str, body: Option<&Value>) -> Result<Value, Problem> {
  let url = if path.starts_with("https://") { path.to_string() } else { format!("{ARM}{path}") };
  let mut retried = false;
  loop {
    let token = token(ARM_RESOURCE).await?;
    let mut request = HTTP.request(method.clone(), &url).bearer_auth(&token);
    if let Some(body) = body {
      request = request.json(body);
    }
    match send(request).await {
      Err(Problem::Http { status: 401, .. }) if !retried => {
        retried = true;
        forget_token(ARM_RESOURCE);
      }
      other => return other,
    }
  }
}

/// Every page of an ARM list.
async fn arm_all(path: &str) -> Result<Vec<Value>, Problem> {
  let mut values = Vec::new();
  let mut next = Some(path.to_string());
  while let Some(url) = next.take() {
    let page = arm(Method::GET, &url, None).await?;
    if let Some(list) = page["value"].as_array() {
      values.extend(list.iter().cloned());
    }
    next = page["nextLink"].as_str().filter(|n| n.starts_with(ARM)).map(String::from);
    if values.len() >= MAX_ROWS {
      break;
    }
  }
  Ok(values)
}

/// The rows a Resource Graph query finds, across pages.
async fn graph(query: &str) -> Result<Vec<Value>, Problem> {
  let mut rows = Vec::new();
  let mut skip: Option<String> = None;
  loop {
    let mut options = json!({ "$top": 1000 });
    if let Some(token) = &skip {
      options["$skipToken"] = json!(token);
    }
    let body = json!({ "query": query, "options": options });
    let path = format!("/providers/Microsoft.ResourceGraph/resources?api-version={GRAPH_API}");
    let page = arm(Method::POST, &path, Some(&body)).await?;
    if let Some(data) = page["data"].as_array() {
      rows.extend(data.iter().cloned());
    }
    match page["$skipToken"].as_str() {
      Some(token) if !token.is_empty() && rows.len() < MAX_ROWS => skip = Some(token.to_string()),
      _ => return Ok(rows),
    }
  }
}

fn assignments_query(oid: &str) -> String {
  format!(
    "authorizationresources | where type =~ 'microsoft.authorization/roleassignments' \
     | where tostring(properties.principalId) =~ '{oid}' | project scope = tostring(properties.scope)"
  )
}

/* ---------------------------------- parsing ---------------------------------- */

fn text(value: &Value) -> Option<String> {
  value.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from)
}

/// A yes/no Azure may send as a boolean, a number or a string (Resource Graph's
/// `tobool` gives `1`).
fn flag(value: &Value) -> Option<bool> {
  match value {
    Value::Bool(b) => Some(*b),
    Value::Number(n) => n.as_f64().map(|n| n != 0.0),
    Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
      "true" | "1" => Some(true),
      "false" | "0" => Some(false),
      _ => None,
    },
    _ => None,
  }
}

fn now_ms() -> f64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

pub fn is_resource_id(id: &str) -> bool {
  RESOURCE_ID_RE.is_match(id)
}

/// The resource group in an Azure resource id.
fn resource_group_of(id: &str) -> Option<String> {
  let parts: Vec<&str> = id.split('/').collect();
  let at = parts.iter().position(|p| p.eq_ignore_ascii_case("resourceGroups"))?;
  parts.get(at + 1).map(|s| s.to_string())
}

fn subscription_of(id: &str) -> Option<String> {
  let parts: Vec<&str> = id.split('/').collect();
  let at = parts.iter().position(|p| p.eq_ignore_ascii_case("subscriptions"))?;
  parts.get(at + 1).map(|s| s.to_string()).filter(|s| GUID_RE.is_match(s))
}

/// An endpoint Fabricator sends a token or key to: an Azure AI host, over HTTPS,
/// as a base ending in `/`.
fn checked_endpoint(endpoint: &str) -> Option<String> {
  let url = reqwest::Url::parse(endpoint.trim()).ok()?;
  let host = url.host_str()?.to_lowercase();
  let azure = [".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"]
    .iter()
    .any(|suffix| host.ends_with(suffix));
  (url.scheme() == "https" && azure).then(|| format!("https://{host}/"))
}

/// A Resource Graph row (or one made from an ARM account) as a resource; `None`
/// for one without a custom subdomain, which Microsoft Entra ID can't call.
fn resource_of(row: &Value, scopes: &[String]) -> Option<FoundryResource> {
  let id = text(&row["id"])?;
  let name = text(&row["name"])?;
  let endpoint = text(&row["endpoint"])
    .and_then(|e| checked_endpoint(&e))
    .or_else(|| text(&row["sub"]).and_then(|s| checked_endpoint(&format!("https://{}.openai.azure.com/", s.to_lowercase()))))?;
  let lower = id.to_lowercase();
  let yours = scopes.iter().any(|scope| lower == *scope || lower.starts_with(&format!("{scope}/")));
  Some(FoundryResource {
    subscription_id: text(&row["subscriptionId"]).or_else(|| subscription_of(&id)).unwrap_or_default(),
    resource_group: text(&row["resourceGroup"]).or_else(|| resource_group_of(&id)).unwrap_or_default(),
    kind: text(&row["kind"]).unwrap_or_default(),
    location: text(&row["location"]).unwrap_or_default(),
    keys_allowed: !flag(&row["disableLocalAuth"]).unwrap_or(false),
    id,
    name,
    endpoint,
    yours,
  })
}

/// An ARM account as the row Resource Graph would give.
fn row_of_account(account: &Value) -> Value {
  let p = &account["properties"];
  json!({
    "id": account["id"],
    "name": account["name"],
    "kind": account["kind"],
    "location": account["location"],
    "sub": p["customSubDomainName"],
    "endpoint": p["endpoints"]["OpenAI Language Model Instance API"],
    "disableLocalAuth": p["disableLocalAuth"],
  })
}

/// The scopes the account has roles on, in lower case.
fn scopes_of(rows: &[Value]) -> Vec<String> {
  rows.iter().filter_map(|r| text(&r["scope"])).map(|s| s.trim_end_matches('/').to_lowercase()).collect()
}

/// Yours first, then by name.
fn sort_resources(resources: &mut [FoundryResource]) {
  resources.sort_by(|a, b| b.yours.cmp(&a.yours).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
}

fn deployment_of(value: &Value) -> Option<FoundryDeployment> {
  let name = text(&value["name"])?;
  let p = &value["properties"];
  let mut capabilities: Vec<String> = p["capabilities"]
    .as_object()
    .map(|all| {
      all
        .iter()
        .filter(|(_, v)| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("true")) || v.as_bool() == Some(true))
        .map(|(k, _)| k.clone())
        .collect()
    })
    .unwrap_or_default();
  capabilities.sort();
  let tokens_per_minute = p["rateLimits"].as_array().and_then(|limits| {
    let limit = limits.iter().find(|l| l["key"].as_str() == Some("token"))?;
    let count = limit["count"].as_f64()?;
    let period = limit["renewalPeriod"].as_f64().filter(|p| *p > 0.0).unwrap_or(60.0);
    Some((count * 60.0 / period).round() as u64)
  });
  Some(FoundryDeployment {
    model: text(&p["model"]["name"]).unwrap_or_else(|| name.clone()),
    version: text(&p["model"]["version"]),
    format: text(&p["model"]["format"]),
    sku: text(&value["sku"]["name"]),
    tokens_per_minute,
    capabilities,
    state: text(&p["provisioningState"]),
    created_by: text(&value["systemData"]["createdBy"]),
    name,
  })
}

/* -------------------------------- permissions -------------------------------- */

/// What the account's roles allow on a resource: the union of each role's
/// actions less its not-actions.
#[derive(Debug, Default)]
struct Permissions {
  entries: Vec<[Vec<String>; 4]>,
}

impl Permissions {
  fn from_values(values: &[Value]) -> Permissions {
    let list = |v: &Value| -> Vec<String> {
      v.as_array().map(|a| a.iter().filter_map(text).collect()).unwrap_or_default()
    };
    Permissions {
      entries: values
        .iter()
        .map(|e| [list(&e["actions"]), list(&e["notActions"]), list(&e["dataActions"]), list(&e["notDataActions"])])
        .collect(),
    }
  }

  fn allows(&self, action: &str) -> bool {
    self.entries.iter().any(|[allow, deny, _, _]| covered(allow, action) && !covered(deny, action))
  }

  fn allows_data(&self, action: &str) -> bool {
    self.entries.iter().any(|[_, _, allow, deny]| covered(allow, action) && !covered(deny, action))
  }
}

fn covered(patterns: &[String], action: &str) -> bool {
  patterns.iter().any(|p| wildcard(&p.to_lowercase(), &action.to_lowercase()))
}

/// Azure's action wildcards: `*` stands for any run of characters.
fn wildcard(pattern: &str, text: &str) -> bool {
  let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
  let (mut pi, mut ti, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
  while ti < t.len() {
    if pi < p.len() && p[pi] == '*' {
      star = Some(pi);
      mark = ti;
      pi += 1;
    } else if pi < p.len() && p[pi] == t[ti] {
      pi += 1;
      ti += 1;
    } else if let Some(s) = star {
      pi = s + 1;
      mark += 1;
      ti = mark;
    } else {
      return false;
    }
  }
  p[pi..].iter().all(|c| *c == '*')
}

/// The role that calls a resource's models: (definition id, name).
fn role_for(kind: &str) -> (&'static str, &'static str) {
  if kind.eq_ignore_ascii_case("OpenAI") {
    OPENAI_USER
  } else {
    FOUNDRY_USER
  }
}

/* ------------------------------------ API ------------------------------------ */

/// The Foundry resources the Azure CLI's account can see, yours first. A list
/// read in the last few minutes comes back as it was, unless `refresh`.
pub async fn resources(refresh: bool) -> FoundryResourcesResult {
  sync_account();
  if !refresh {
    let cached = CACHE.lock().unwrap().resources.as_ref().filter(|(at, _)| at.elapsed() < FRESH).map(|(_, r)| r.clone());
    if let Some(cached) = cached {
      return cached;
    }
  }
  match load_resources().await {
    Ok(result) => {
      CACHE.lock().unwrap().resources = Some((Instant::now(), result.clone()));
      result
    }
    Err(problem) => FoundryResourcesResult {
      ok: false,
      az_installed: problem != Problem::Missing,
      needs_login: problem.needs_login(),
      error: Some(problem.message()),
      ..Default::default()
    },
  }
}

async fn load_resources() -> Result<FoundryResourcesResult, Problem> {
  let claims = claims_of(&token(ARM_RESOURCE).await?);
  let rows = match graph(ACCOUNTS_QUERY).await {
    Ok(rows) => rows,
    // Resource Graph turned down: list each subscription's accounts instead.
    Err(Problem::Http { status, .. }) if status != 401 => accounts_by_subscription().await?,
    Err(problem) => return Err(problem),
  };
  let scopes = match claims.oid.as_deref().filter(|oid| GUID_RE.is_match(oid)) {
    Some(oid) => graph(&assignments_query(oid)).await.map(|rows| scopes_of(&rows)).unwrap_or_default(),
    None => Vec::new(),
  };
  let mut resources: Vec<FoundryResource> = rows.iter().filter_map(|row| resource_of(row, &scopes)).collect();
  sort_resources(&mut resources);
  Ok(FoundryResourcesResult {
    ok: true,
    az_installed: true,
    user: claims.user,
    tenant: claims.tid,
    resources,
    read_at: now_ms(),
    ..Default::default()
  })
}

async fn accounts_by_subscription() -> Result<Vec<Value>, Problem> {
  let subscriptions = arm_all(&format!("/subscriptions?api-version={SUBSCRIPTIONS_API}")).await?;
  let ids: Vec<String> = subscriptions.iter().filter_map(|s| text(&s["subscriptionId"])).collect();
  let lists = futures::future::join_all(ids.iter().map(|id| async move {
    let _turn = LISTING.acquire().await;
    arm_all(&format!("/subscriptions/{id}/providers/Microsoft.CognitiveServices/accounts?api-version={ACCOUNTS_API}"))
      .await
      .unwrap_or_default()
  }))
  .await;
  Ok(
    lists
      .into_iter()
      .flatten()
      .filter(|a| a["kind"].as_str().is_some_and(|k| k.eq_ignore_ascii_case("AIServices") || k.eq_ignore_ascii_case("OpenAI")))
      .map(|a| row_of_account(&a))
      .collect(),
  )
}

/// A resource, from the list when it's there, else from Azure.
pub async fn resource(id: &str) -> Result<FoundryResource, Problem> {
  if !is_resource_id(id) {
    return Err(Problem::Other(t!("services.foundry.badResource")));
  }
  sync_account();
  let known = CACHE
    .lock()
    .unwrap()
    .resources
    .as_ref()
    .and_then(|(_, r)| r.resources.iter().find(|x| x.id.eq_ignore_ascii_case(id)).cloned());
  if let Some(known) = known {
    return Ok(known);
  }
  let account = arm(Method::GET, &format!("{id}?api-version={ACCOUNTS_API}"), None).await?;
  resource_of(&row_of_account(&account), &[]).ok_or_else(|| Problem::Other(t!("services.foundry.noEndpoint")))
}

/// A resource's model deployments, by name.
pub async fn deployments(resource_id: &str, refresh: bool) -> FoundryDeploymentsResult {
  if !is_resource_id(resource_id) {
    return FoundryDeploymentsResult { error: Some(t!("services.foundry.badResource")), ..Default::default() };
  }
  sync_account();
  let key = resource_id.to_lowercase();
  if !refresh {
    let cached = CACHE.lock().unwrap().deployments.get(&key).filter(|(at, _)| at.elapsed() < FRESH).map(|(_, d)| d.clone());
    if let Some(deployments) = cached {
      return FoundryDeploymentsResult { ok: true, deployments, ..Default::default() };
    }
  }
  let _turn = LISTING.acquire().await;
  match arm_all(&format!("{resource_id}/deployments?api-version={ACCOUNTS_API}")).await {
    Ok(values) => {
      let mut deployments: Vec<FoundryDeployment> = values.iter().filter_map(deployment_of).collect();
      deployments.sort_by_key(|d| d.name.to_lowercase());
      CACHE.lock().unwrap().deployments.insert(key, (Instant::now(), deployments.clone()));
      FoundryDeploymentsResult { ok: true, deployments, ..Default::default() }
    }
    Err(problem) => FoundryDeploymentsResult {
      needs_login: problem.needs_login(),
      error: Some(problem.message()),
      ..Default::default()
    },
  }
}

/// What the Azure CLI's account may do with a resource's models.
pub async fn access(resource_id: &str) -> FoundryAccess {
  let failed = |problem: Problem| FoundryAccess {
    needs_login: problem.needs_login(),
    error: Some(problem.message()),
    ..Default::default()
  };
  let resource = match resource(resource_id).await {
    Ok(resource) => resource,
    Err(problem) => return failed(problem),
  };
  let path = format!("{resource_id}/providers/Microsoft.Authorization/permissions?api-version={AUTHZ_API}");
  match arm_all(&path).await {
    Ok(values) => {
      let permissions = Permissions::from_values(&values);
      FoundryAccess {
        ok: true,
        can_call: permissions.allows_data(CALL_ACTION),
        can_grant: permissions.allows(GRANT_ACTION),
        can_use_key: resource.keys_allowed && permissions.allows(LIST_KEYS_ACTION),
        role: role_for(&resource.kind).1.to_string(),
        ..Default::default()
      }
    }
    Err(problem) => failed(problem),
  }
}

/// The body of a role assignment giving `principal` the role that calls a resource's models.
fn grant_body(subscription: &str, kind: &str, principal: &str, app: bool) -> Value {
  json!({
    "properties": {
      "roleDefinitionId": format!("/subscriptions/{subscription}/providers/Microsoft.Authorization/roleDefinitions/{}", role_for(kind).0),
      "principalId": principal,
      "principalType": if app { "ServicePrincipal" } else { "User" },
    }
  })
}

/// Give the Azure CLI's account the role that calls a resource's models.
pub async fn grant(resource_id: &str) -> FoundryGrantResult {
  let failed = |problem: Problem| FoundryGrantResult {
    needs_login: problem.needs_login(),
    error: Some(problem.message()),
    ..Default::default()
  };
  let resource = match resource(resource_id).await {
    Ok(resource) => resource,
    Err(problem) => return failed(problem),
  };
  let claims = match token(ARM_RESOURCE).await {
    Ok(token) => claims_of(&token),
    Err(problem) => return failed(problem),
  };
  let (Some(principal), Some(subscription)) =
    (claims.oid.filter(|o| GUID_RE.is_match(o)), subscription_of(resource_id))
  else {
    return failed(Problem::Other(t!("services.foundry.noPrincipal")));
  };
  let body = grant_body(&subscription, &resource.kind, &principal, claims.app);
  let path = format!(
    "{resource_id}/providers/Microsoft.Authorization/roleAssignments/{}?api-version={AUTHZ_API}",
    uuid::Uuid::new_v4()
  );
  match arm(Method::PUT, &path, Some(&body)).await {
    Ok(_) => FoundryGrantResult { ok: true, ..Default::default() },
    Err(Problem::Http { status: 409, code: Some(code), .. }) if code.eq_ignore_ascii_case("RoleAssignmentExists") => {
      FoundryGrantResult { ok: true, already: true, ..Default::default() }
    }
    Err(problem) => failed(problem),
  }
}

/// A resource's first key. Never leaves Rust.
pub async fn list_keys(resource_id: &str) -> Result<String, Problem> {
  if !is_resource_id(resource_id) {
    return Err(Problem::Other(t!("services.foundry.badResource")));
  }
  let value = arm(Method::POST, &format!("{resource_id}/listKeys?api-version={ACCOUNTS_API}"), Some(&json!({}))).await?;
  text(&value["key1"]).ok_or_else(|| Problem::Other(t!("services.foundry.noKey")))
}

/// The name of the secret that holds a resource's key: `FOUNDRY_<NAME>_KEY`.
pub fn key_secret_name(resource_name: &str) -> String {
  let mut slug = String::new();
  for c in resource_name.chars() {
    let c = if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' };
    if c != '_' || !slug.ends_with('_') {
      slug.push(c);
    }
  }
  let slug = slug.trim_matches('_');
  let slug = if slug.is_empty() { "RESOURCE" } else { slug };
  let mut name = format!("FOUNDRY_{slug}");
  name.truncate(128 - "_KEY".len());
  format!("{}_KEY", name.trim_end_matches('_'))
}

/// A test call's body.
fn try_body(request: &FoundryTryRequest) -> Value {
  if request.kind == "embeddings" {
    return json!({ "model": request.deployment, "input": request.prompt });
  }
  // OpenAI's newer models only take `max_completion_tokens`; other makers' `max_tokens`.
  let openai = request.format.as_deref().is_none_or(|f| f.eq_ignore_ascii_case("OpenAI"));
  let limit = if openai { "max_completion_tokens" } else { "max_tokens" };
  json!({
    "model": request.deployment,
    "messages": [{ "role": "user", "content": request.prompt }],
    limit: MAX_ANSWER_TOKENS,
  })
}

/// What a test call answered.
fn read_answer(value: &Value, embeddings: bool) -> FoundryTryResult {
  let usage = &value["usage"];
  let mut result = FoundryTryResult {
    ok: true,
    prompt_tokens: usage["prompt_tokens"].as_u64(),
    completion_tokens: usage["completion_tokens"].as_u64(),
    ..Default::default()
  };
  if embeddings {
    result.dimensions = value["data"][0]["embedding"].as_array().map(|v| v.len() as u32);
    return result;
  }
  let choice = &value["choices"][0];
  let content = &choice["message"]["content"];
  let text = match content {
    Value::String(s) => s.clone(),
    Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join(""),
    _ => String::new(),
  };
  if choice["finish_reason"].as_str() == Some("content_filter") && text.trim().is_empty() {
    result.ok = false;
    result.problem = Some("filtered".into());
    return result;
  }
  result.text = Some(text);
  result
}

/// Send a test prompt to a model, with the Azure CLI's sign-in or the resource's key.
pub async fn try_model(request: &FoundryTryRequest) -> FoundryTryResult {
  let started = Instant::now();
  let mut result = match run_try(request).await {
    Ok(result) => result,
    Err(problem) => FoundryTryResult {
      problem: Some(problem.try_kind().into()),
      error: Some(problem.message()),
      retry_after: match &problem {
        Problem::Http { retry_after, .. } => *retry_after,
        _ => None,
      },
      ..Default::default()
    },
  };
  result.ms = started.elapsed().as_secs_f64() * 1000.0;
  result
}

async fn run_try(request: &FoundryTryRequest) -> Result<FoundryTryResult, Problem> {
  if !DEPLOYMENT_RE.is_match(&request.deployment) {
    return Err(Problem::Other(t!("services.foundry.badDeployment")));
  }
  let prompt = request.prompt.trim();
  if prompt.is_empty() || prompt.chars().count() > MAX_PROMPT {
    return Err(Problem::Other(t!("services.foundry.badPrompt", max = MAX_PROMPT)));
  }
  let resource = resource(&request.resource_id).await?;
  let base = checked_endpoint(&resource.endpoint).ok_or_else(|| Problem::Other(t!("services.foundry.noEndpoint")))?;
  let embeddings = request.kind == "embeddings";
  let url = format!("{base}openai/v1/{}", if embeddings { "embeddings" } else { "chat/completions" });
  let body = try_body(&FoundryTryRequest { prompt: prompt.to_string(), ..request.clone() });
  let call = HTTP.post(&url).json(&body).timeout(Duration::from_secs(120));
  let call = if request.key {
    if !resource.keys_allowed {
      return Err(Problem::KeysOff);
    }
    call.header("api-key", list_keys(&request.resource_id).await?)
  } else {
    call.bearer_auth(token(AI_RESOURCE).await?)
  };
  Ok(read_answer(&send(call).await?, embeddings))
}

#[cfg(test)]
mod tests {
  use super::*;

  const ID: &str = "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rayfin/providers/Microsoft.CognitiveServices/accounts/contoso-ai";

  #[test]
  fn graph_rows_become_resources_with_an_endpoint_fabricator_calls() {
    let scopes = vec!["/subscriptions/11111111-2222-3333-4444-555555555555/resourcegroups/rayfin".to_string()];
    let row = json!({
      "id": ID, "name": "contoso-ai", "kind": "AIServices", "location": "eastus2",
      "subscriptionId": "11111111-2222-3333-4444-555555555555", "resourceGroup": "rayfin",
      "sub": "contoso-ai", "endpoint": "https://contoso-ai.openai.azure.com/", "disableLocalAuth": true
    });
    let resource = resource_of(&row, &scopes).unwrap();
    assert_eq!(resource.endpoint, "https://contoso-ai.openai.azure.com/");
    assert!(resource.yours && !resource.keys_allowed);
    assert_eq!(resource.resource_group, "rayfin");

    // Without the OpenAI endpoint, the custom subdomain makes one; keys are allowed unless turned off.
    let bare = json!({ "id": ID, "name": "contoso-ai", "kind": "OpenAI", "sub": "Contoso-AI" });
    let resource = resource_of(&bare, &[]).unwrap();
    assert_eq!(resource.endpoint, "https://contoso-ai.openai.azure.com/");
    assert!(!resource.yours && resource.keys_allowed);
    assert_eq!(resource.subscription_id, "11111111-2222-3333-4444-555555555555");

    // No custom subdomain: Microsoft Entra ID can't call it. Nor does Fabricator send tokens elsewhere.
    assert!(resource_of(&json!({ "id": ID, "name": "x" }), &[]).is_none());
    assert!(resource_of(&json!({ "id": ID, "name": "x", "endpoint": "https://evil.example.com/" }), &[]).is_none());
    assert!(resource_of(&json!({ "id": ID, "name": "x", "endpoint": "http://x.openai.azure.com/" }), &[]).is_none());

    // Resource Graph can send the flag as a number.
    let numeric = json!({ "id": ID, "name": "x", "sub": "x", "disableLocalAuth": 1 });
    assert!(!resource_of(&numeric, &[]).unwrap().keys_allowed);
    assert_eq!((flag(&json!("False")), flag(&json!(0)), flag(&json!(null))), (Some(false), Some(false), None));
  }

  #[test]
  fn an_arm_account_reads_like_a_graph_row() {
    let account = json!({
      "id": ID, "name": "contoso-ai", "kind": "AIServices", "location": "eastus",
      "properties": {
        "customSubDomainName": "contoso-ai", "disableLocalAuth": false,
        "endpoints": { "OpenAI Language Model Instance API": "https://contoso-ai.openai.azure.com/" }
      }
    });
    let resource = resource_of(&row_of_account(&account), &[]).unwrap();
    assert_eq!((resource.name.as_str(), resource.kind.as_str(), resource.keys_allowed), ("contoso-ai", "AIServices", true));
    assert_eq!(resource.resource_group, "rayfin");
  }

  #[test]
  fn resources_you_have_a_role_on_come_first() {
    let r = |name: &str, yours: bool| FoundryResource { name: name.into(), yours, ..Default::default() };
    let mut list = vec![r("beta", false), r("Zed", true), r("alpha", false), r("able", true)];
    sort_resources(&mut list);
    let names: Vec<_> = list.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["able", "Zed", "alpha", "beta"]);
  }

  #[test]
  fn deployments_keep_their_model_capabilities_and_rate() {
    let value = json!({
      "name": "gpt-5.4-mini", "sku": { "name": "GlobalStandard", "capacity": 1000 },
      "properties": {
        "model": { "format": "OpenAI", "name": "gpt-5.4-mini", "version": "2026-03-17" },
        "capabilities": { "chatCompletion": "true", "responses": "true", "area": "US", "decision": "false" },
        "rateLimits": [{ "key": "request", "count": 1000, "renewalPeriod": 60 }, { "key": "token", "count": 1000000, "renewalPeriod": 60 }],
        "provisioningState": "Succeeded"
      },
      "systemData": { "createdBy": "ana@contoso.com" }
    });
    let d = deployment_of(&value).unwrap();
    assert_eq!(d.capabilities, ["chatCompletion", "responses"]);
    assert_eq!(d.tokens_per_minute, Some(1_000_000));
    assert_eq!((d.model.as_str(), d.version.as_deref(), d.format.as_deref()), ("gpt-5.4-mini", Some("2026-03-17"), Some("OpenAI")));
    assert_eq!(d.sku.as_deref(), Some("GlobalStandard"));
    assert_eq!(d.created_by.as_deref(), Some("ana@contoso.com"));
    // A deployment that names no model still has one: its own name.
    assert_eq!(deployment_of(&json!({ "name": "custom" })).unwrap().model, "custom");
  }

  #[test]
  fn permissions_follow_azure_wildcards_and_exclusions() {
    let values = vec![
      json!({ "actions": ["*"], "notActions": [], "dataActions": [], "notDataActions": [] }),
      json!({
        "actions": ["Microsoft.CognitiveServices/accounts/listkeys/action"],
        "dataActions": ["Microsoft.CognitiveServices/*"],
        "notDataActions": ["Microsoft.CognitiveServices/accounts/OpenAI/fine-tunes-deployments/write"]
      }),
    ];
    let p = Permissions::from_values(&values);
    assert!(p.allows(GRANT_ACTION), "Owner's * covers role assignments");
    assert!(p.allows(LIST_KEYS_ACTION), "matched without regard to case");
    assert!(p.allows_data(CALL_ACTION));
    assert!(!p.allows_data("Microsoft.CognitiveServices/accounts/OpenAI/fine-tunes-deployments/write"));

    // Owner alone has no data actions: it can't call a model.
    let owner = Permissions::from_values(&values[..1]);
    assert!(!owner.allows_data(CALL_ACTION));
    let openai_user = Permissions::from_values(&[json!({
      "actions": ["Microsoft.CognitiveServices/*/read"],
      "dataActions": ["Microsoft.CognitiveServices/accounts/OpenAI/deployments/chat/completions/action"]
    })]);
    assert!(openai_user.allows_data(CALL_ACTION) && !openai_user.allows(GRANT_ACTION) && !openai_user.allows(LIST_KEYS_ACTION));
  }

  #[test]
  fn wildcards_match_any_run_of_characters() {
    assert!(wildcard("microsoft.cognitiveservices/*", "microsoft.cognitiveservices/accounts/x/action"));
    assert!(wildcard("*/read", "a/b/read"));
    assert!(wildcard("a/*/c/*", "a/b/c/d/e"));
    assert!(!wildcard("a/*/c", "a/b/d"));
    assert!(wildcard("*", ""));
  }

  #[test]
  fn granting_assigns_the_role_for_the_resources_kind() {
    let body = grant_body("sub-1", "AIServices", "oid-1", false);
    assert_eq!(
      body["properties"]["roleDefinitionId"],
      "/subscriptions/sub-1/providers/Microsoft.Authorization/roleDefinitions/53ca6127-db72-4b80-b1b0-d745d6d5456d"
    );
    assert_eq!(body["properties"]["principalType"], "User");
    let body = grant_body("sub-1", "OpenAI", "oid-2", true);
    assert!(body["properties"]["roleDefinitionId"].as_str().unwrap().ends_with("5e0bd9bd-7b93-4f28-af87-19fc36ad61bd"));
    assert_eq!(body["properties"]["principalType"], "ServicePrincipal");
    assert_eq!(role_for("openai").1, "Cognitive Services OpenAI User");
    assert_eq!(role_for("AIServices").1, "Foundry User");
  }

  #[test]
  fn claims_say_who_a_token_is_for() {
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
      .encode(br#"{"oid":"o-1","tid":"t-1","upn":"ana@contoso.com","idtyp":"user"}"#);
    let claims = claims_of(&format!("header.{payload}.signature"));
    assert_eq!(claims, Claims { oid: Some("o-1".into()), tid: Some("t-1".into()), user: Some("ana@contoso.com".into()), app: false });
    assert_eq!(claims_of("not a token"), Claims::default());
  }

  #[test]
  fn key_secrets_are_named_after_the_resource() {
    assert_eq!(key_secret_name("contoso-ai"), "FOUNDRY_CONTOSO_AI_KEY");
    assert_eq!(key_secret_name("My..Resource 2"), "FOUNDRY_MY_RESOURCE_2_KEY");
    assert_eq!(key_secret_name("--"), "FOUNDRY_RESOURCE_KEY");
    let long = key_secret_name(&"a".repeat(300));
    assert!(long.len() <= 128 && long.ends_with("_KEY"));
    assert!(crate::commands::secrets::validate_name(&long).is_ok());
  }

  #[test]
  fn test_calls_take_the_limit_their_maker_understands() {
    let request = |format: Option<&str>, kind: &str| FoundryTryRequest {
      deployment: "d".into(),
      prompt: "hi".into(),
      kind: kind.into(),
      format: format.map(String::from),
      ..Default::default()
    };
    assert_eq!(try_body(&request(Some("OpenAI"), "chat"))["max_completion_tokens"], 1024);
    assert_eq!(try_body(&request(None, "chat"))["max_completion_tokens"], 1024);
    assert_eq!(try_body(&request(Some("Meta"), "chat"))["max_tokens"], 1024);
    let embeddings = try_body(&request(Some("OpenAI"), "embeddings"));
    assert_eq!((embeddings["input"].as_str(), embeddings.get("messages")), (Some("hi"), None));
  }

  #[test]
  fn answers_and_problems_read_from_azures_replies() {
    let chat = json!({ "choices": [{ "message": { "content": "hello" }, "finish_reason": "stop" }], "usage": { "prompt_tokens": 14, "completion_tokens": 7 } });
    let result = read_answer(&chat, false);
    assert_eq!((result.text.as_deref(), result.prompt_tokens, result.completion_tokens), (Some("hello"), Some(14), Some(7)));
    let filtered = read_answer(&json!({ "choices": [{ "message": { "content": null }, "finish_reason": "content_filter" }] }), false);
    assert_eq!((filtered.ok, filtered.problem.as_deref()), (false, Some("filtered")));
    assert_eq!(read_answer(&json!({ "data": [{ "embedding": [0.1, 0.2, 0.3] }] }), true).dimensions, Some(3));

    let denied = http_problem(
      401,
      r#"{"error":{"code":"PermissionDenied","message":"The principal lacks the required data action"}}"#,
      None,
    );
    assert_eq!(denied.try_kind(), "access");
    assert_eq!(http_problem(404, r#"{"error":{"code":"DeploymentNotFound","message":"x"}}"#, None).try_kind(), "notFound");
    let limited = http_problem(429, "{}", Some(12));
    assert_eq!((limited.try_kind(), limited.clone()), ("rateLimited", Problem::Http { status: 429, code: None, message: "{}".into(), retry_after: Some(12) }));
    assert_eq!(http_problem(400, r#"{"error":{"code":"content_filter","message":"x"}}"#, None).try_kind(), "filtered");
    let leaked = http_problem(400, r#"{"error":{"message":"Bearer abc.def.ghi rejected"}}"#, None);
    assert!(matches!(leaked, Problem::Http { message, .. } if !message.contains("abc.def")));
  }

  #[test]
  fn only_foundry_resource_ids_and_deployment_names_pass() {
    assert!(is_resource_id(ID));
    assert!(!is_resource_id("/subscriptions/x/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/a"));
    assert!(!is_resource_id(&format!("{ID}/deployments/x")));
    assert!(!is_resource_id("https://evil.example.com/"));
    assert!(DEPLOYMENT_RE.is_match("gpt-5.4-mini"));
    assert!(!DEPLOYMENT_RE.is_match("../x"));
    assert_eq!(subscription_of(ID).as_deref(), Some("11111111-2222-3333-4444-555555555555"));
  }
}
