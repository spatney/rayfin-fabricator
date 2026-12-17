//! A client for a running backend's control API (`{apiUrl}/.rayfin-local/control/*`,
//! loopback only, with the run's bearer token) and for calling the app's own
//! routes as one of its users.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use once_cell::sync::Lazy;
use reqwest::{Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::types::{
  LocalCommandError, LocalEntity, LocalFiles, LocalIdentity, LocalIdentityRequest, LocalReloadResult, LocalRows, LocalSeed,
  LocalSeedLoad, LocalSeedProblem, LocalStorageFolder, LocalUser,
};

const CONTROL: [&str; 2] = [".rayfin-local", "control"];
const TIMEOUT: Duration = Duration::from_secs(30);
/// A semantic-model query can first wait for the user to sign in, or consent to the Rayfin CLI
/// querying Power BI, in a browser window the backend opened (up to 3 minutes), then for Power BI.
const CONNECTOR_TIMEOUT: Duration = Duration::from_secs(300);
/// Reloading rebuilds the model, the schema and the services.
const RELOAD_TIMEOUT: Duration = Duration::from_secs(180);
/// Loading seed data copies its files; exporting reads every row.
const SEED_TIMEOUT: Duration = Duration::from_secs(180);
/// How long putting a file into the app's storage may take.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);
/// Where the app's storage signs its upload and download URLs.
const SIGNED_URLS: &str = "/.rayfin-local/storage/";
/// The most rows the control API returns at once.
pub const MAX_ROWS: u64 = 500;
/// The most files the control API lists at once.
pub const MAX_FILES: u64 = 500;

static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
  reqwest::Client::builder()
    .no_proxy()
    .redirect(reqwest::redirect::Policy::none())
    .build()
    .unwrap_or_default()
});

/// The per-run secret the control API asks for (`RAYFIN_LOCAL_CONTROL_TOKEN`).
/// Never printed: its `Debug` is masked.
#[derive(Clone, PartialEq, Eq)]
pub struct ControlToken(Arc<str>);

impl ControlToken {
  /// 64 random hex characters from the OS's generator.
  pub fn generate() -> Self {
    let a = uuid::Uuid::new_v4().simple().to_string();
    let b = uuid::Uuid::new_v4().simple().to_string();
    Self(format!("{a}{b}").into())
  }

  pub fn expose(&self) -> &str {
    &self.0
  }
}

impl fmt::Debug for ControlToken {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str("ControlToken(***)")
  }
}

/// An access token for calls made as one of the app's users (`POST /token`).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessToken {
  pub access_token: String,
  #[serde(default)]
  pub expires_in: Option<u64>,
  #[serde(default)]
  pub user: Option<LocalUser>,
}

impl fmt::Debug for AccessToken {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("AccessToken").field("expires_in", &self.expires_in).field("user", &self.user).finish_non_exhaustive()
  }
}

/// Who a call to the app's own backend is made as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallAs {
  /// No `Authorization`: an anonymous user.
  Anonymous,
  /// The developer identity.
  Developer,
  /// A local user, by username or id; `create` makes a missing one.
  User { user: String, create: bool },
}

/// A call to the app's own backend, such as `POST /graphql`.
#[derive(Clone, Debug)]
pub struct AppCall {
  pub method: Method,
  /// From the backend's root, such as `/graphql` or `/functions/getBacklog/invoke`.
  pub path: String,
  pub body: Option<Value>,
  pub call_as: CallAs,
}

/// What the app answered, whatever the status.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AppResponse {
  pub status: u16,
  pub content_type: Option<String>,
  pub body: String,
  /// The id of the user the call was made as, the way the app reads it from
  /// the token (`session.user.id`, and `claims.sub` in its policies).
  pub user_id: Option<String>,
}

/// The user id in an access token: its `sub`, or the last segment of a
/// managed hosting token's `.../users/<id>`, as Rayfin's client reads it.
pub fn user_id_of(token: &str) -> Option<String> {
  use base64::Engine;
  let payload = token.split('.').nth(1)?;
  let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
  let claims: Value = serde_json::from_slice(&bytes).ok()?;
  let sub = claims.get("sub")?.as_str().filter(|s| !s.is_empty())?;
  if claims.get("idtyp").and_then(Value::as_str) == Some("fmi") || sub.contains("/users/") {
    return sub.split('/').filter(|s| !s.is_empty()).last().map(String::from);
  }
  Some(sub.to_string())
}

/// The local data as seed data (`GET /seed/export`), for
/// [`super::seed::save`] to write under `rayfin/seed`. Paths are relative to
/// it, `/`-separated.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SeedExport {
  pub data: Vec<ExportedRows>,
  pub storage: Vec<ExportedFolder>,
  /// Stored files left out, with why.
  pub skipped: Vec<SkippedFile>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SkippedFile {
  pub folder: String,
  pub path: String,
  pub message: String,
}

/// An entity's rows, to write as JSON to `file`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedRows {
  pub entity: String,
  pub file: String,
  pub rows: Vec<Value>,
}

/// A storage folder's files, to write to `dir`, and what to write to
/// `manifest_file` about them (`None`: nothing).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedFolder {
  pub folder: String,
  pub dir: String,
  pub manifest_file: String,
  pub manifest: Option<Value>,
  pub files: Vec<ExportedFile>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportedFile {
  /// Its path in the folder.
  pub path: String,
  pub size: u64,
}

/// A running backend's control API.
#[derive(Clone, Debug)]
pub struct ControlClient {
  base: Url,
  token: ControlToken,
}

pub fn error(code: &str, message: impl Into<String>, hint: Option<&str>) -> LocalCommandError {
  LocalCommandError { code: code.into(), message: message.into(), hint: hint.map(String::from), status: None }
}

impl ControlClient {
  /// `api_url` must be on this computer: the token is never sent anywhere else.
  pub fn new(api_url: &str, token: ControlToken) -> Result<Self, LocalCommandError> {
    let base = Url::parse(api_url)
      .map_err(|e| error("invalid", t!("services.localBackend.badAddress", address = format!("{api_url:?}"), error = e), None))?;
    let host = base.host_str().unwrap_or_default();
    let loopback = host.eq_ignore_ascii_case("localhost")
      || host.trim_start_matches('[').trim_end_matches(']').parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if base.scheme() != "http" || !loopback {
      return Err(error("invalid", t!("services.localBackend.remoteAddress", address = api_url), None));
    }
    Ok(Self { base, token })
  }

  /// `{apiUrl}/.rayfin-local/control/<segments>`, each segment escaped.
  fn url(&self, segments: &[&str]) -> Url {
    let mut url = self.base.clone();
    url.set_query(None);
    if let Ok(mut path) = url.path_segments_mut() {
      path.pop_if_empty().extend(CONTROL).extend(segments);
    }
    url
  }

  fn request(&self, method: Method, segments: &[&str]) -> reqwest::RequestBuilder {
    self.request_to(method, self.url(segments))
  }

  fn request_to(&self, method: Method, url: Url) -> reqwest::RequestBuilder {
    HTTP.request(method, url).bearer_auth(self.token.expose()).timeout(TIMEOUT)
  }

  async fn send(request: reqwest::RequestBuilder) -> Result<(StatusCode, String), LocalCommandError> {
    let response = request.send().await.map_err(transport)?;
    let status = response.status();
    let body = response.text().await.map_err(transport)?;
    if status.is_success() {
      Ok((status, body))
    } else {
      Err(api_error(status, &body))
    }
  }

  async fn json<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> Result<T, LocalCommandError> {
    let (_, body) = Self::send(request).await?;
    serde_json::from_str(&body).map_err(unreadable)
  }

  pub async fn identity(&self) -> Result<LocalIdentity, LocalCommandError> {
    Self::json(self.request(Method::GET, &["identity"])).await
  }

  /// Change who the app signs in as. Revokes every local session.
  pub async fn set_identity(&self, identity: &LocalIdentityRequest) -> Result<LocalIdentity, LocalCommandError> {
    Self::json(self.request(Method::PUT, &["identity"]).json(identity)).await
  }

  pub async fn users(&self) -> Result<Vec<LocalUser>, LocalCommandError> {
    #[derive(Deserialize)]
    struct Users {
      #[serde(default)]
      users: Vec<LocalUser>,
    }
    Ok(Self::json::<Users>(self.request(Method::GET, &["users"])).await?.users)
  }

  /// Without a password the user can only be signed in through this API.
  pub async fn add_user(&self, username: &str, password: Option<&str>) -> Result<LocalUser, LocalCommandError> {
    let mut body = json!({ "username": username });
    if let Some(password) = password {
      body["password"] = json!(password);
    }
    Self::json(self.request(Method::POST, &["users"]).json(&body)).await
  }

  /// By username or id. Signs out the user's sessions.
  pub async fn delete_user(&self, user: &str) -> Result<(), LocalCommandError> {
    Self::send(self.request(Method::DELETE, &["users", user])).await.map(drop)
  }

  /// An access token for calls made as `user` (`None`: the developer identity).
  pub async fn token(&self, user: Option<&str>, create: bool) -> Result<AccessToken, LocalCommandError> {
    let body = json!({ "user": user, "create": create });
    Self::json(self.request(Method::POST, &["token"]).json(&body)).await
  }

  pub async fn entities(&self) -> Result<Vec<LocalEntity>, LocalCommandError> {
    #[derive(Deserialize)]
    struct Entities {
      #[serde(default)]
      entities: Vec<LocalEntity>,
    }
    Ok(Self::json::<Entities>(self.request(Method::GET, &["entities"])).await?.entities)
  }

  /// A page of `entity`'s rows, regardless of permissions (`limit` at most [`MAX_ROWS`]).
  pub async fn rows(&self, entity: &str, offset: u64, limit: u64, order_by: Option<&str>, desc: bool) -> Result<LocalRows, LocalCommandError> {
    let mut url = self.url(&["entities", entity, "rows"]);
    {
      let mut query = url.query_pairs_mut();
      query
        .append_pair("offset", &offset.to_string())
        .append_pair("limit", &limit.clamp(1, MAX_ROWS).to_string())
        .append_pair("desc", if desc { "true" } else { "false" });
      if let Some(field) = order_by.filter(|f| !f.is_empty()) {
        query.append_pair("orderBy", field);
      }
    }
    Self::json(self.request_to(Method::GET, url)).await
  }

  /// Delete every row of `entity`; returns how many. Refused (409) while other rows refer to them.
  pub async fn clear_rows(&self, entity: &str) -> Result<u64, LocalCommandError> {
    #[derive(Deserialize)]
    struct Deleted {
      #[serde(default)]
      deleted: u64,
    }
    Ok(Self::json::<Deleted>(self.request(Method::DELETE, &["entities", entity, "rows"])).await?.deleted)
  }

  /// Delete every entity's rows, the local users and their sessions, and the stored files.
  pub async fn reset_data(&self) -> Result<(), LocalCommandError> {
    Self::send(self.request(Method::POST, &["data", "reset"]).json(&json!({}))).await.map(drop)
  }

  /// The storage folders, each with its number of files and their size.
  pub async fn storage(&self) -> Result<Vec<LocalStorageFolder>, LocalCommandError> {
    #[derive(Deserialize)]
    struct Storage {
      #[serde(default)]
      folders: Vec<LocalStorageFolder>,
    }
    Ok(Self::json::<Storage>(self.request(Method::GET, &["storage"])).await?.folders)
  }

  /// A page of `folder`'s files in path order, regardless of its rules (`limit` at most [`MAX_FILES`]).
  pub async fn files(&self, folder: &str, offset: u64, limit: u64) -> Result<LocalFiles, LocalCommandError> {
    let mut url = self.url(&["storage", folder, "files"]);
    url
      .query_pairs_mut()
      .append_pair("offset", &offset.to_string())
      .append_pair("limit", &limit.clamp(1, MAX_FILES).to_string());
    Self::json(self.request_to(Method::GET, url)).await
  }

  /// A stored file's bytes. Its `path` goes as one escaped segment.
  pub async fn file(&self, folder: &str, path: &str) -> Result<Vec<u8>, LocalCommandError> {
    let response = self.request(Method::GET, &["storage", folder, "files", path]).send().await.map_err(transport)?;
    let status = response.status();
    if !status.is_success() {
      let body = response.text().await.map_err(transport)?;
      return Err(api_error(status, &body));
    }
    Ok(response.bytes().await.map_err(transport)?.to_vec())
  }

  pub async fn delete_file(&self, folder: &str, path: &str) -> Result<(), LocalCommandError> {
    Self::send(self.request(Method::DELETE, &["storage", folder, "files", path])).await.map(drop)
  }

  /// Delete every file in `folder`; returns how many.
  pub async fn clear_files(&self, folder: &str) -> Result<u64, LocalCommandError> {
    #[derive(Deserialize)]
    struct Deleted {
      #[serde(default)]
      deleted: u64,
    }
    Ok(Self::json::<Deleted>(self.request(Method::DELETE, &["storage", folder, "files"])).await?.deleted)
  }

  /// Read `rayfin.yml`, the entities and the secrets again and apply them now.
  pub async fn reload(&self, force_schema: bool) -> Result<LocalReloadResult, LocalCommandError> {
    let request = self.request(Method::POST, &["reload"]).json(&json!({ "forceSchema": force_schema })).timeout(RELOAD_TIMEOUT);
    Self::json(request).await
  }

  /// The project's seed data (`rayfin/seed`), checked without loading it.
  pub async fn seed(&self) -> Result<LocalSeed, LocalCommandError> {
    Self::json(self.request(Method::GET, &["seed"])).await
  }

  /// Replace the local data with the project's seed data, or, in a dry run,
  /// find what loading would refuse without changing anything. The seed
  /// data's problems come back in the answer (`ok: false`), not as an error.
  pub async fn load_seed(&self, dry_run: bool) -> Result<LocalSeedLoad, LocalCommandError> {
    let request = self.request(Method::POST, &["seed"]).json(&json!({ "dryRun": dry_run })).timeout(SEED_TIMEOUT);
    let response = request.send().await.map_err(transport)?;
    let status = response.status();
    let body = response.text().await.map_err(transport)?;
    if status.is_success() {
      let mut loaded: LocalSeedLoad = serde_json::from_str(&body).map_err(unreadable)?;
      loaded.ok = true;
      loaded.dry_run = dry_run;
      return Ok(loaded);
    }
    #[derive(Deserialize)]
    struct Refused {
      error: Detail,
    }
    #[derive(Deserialize)]
    struct Detail {
      #[serde(default)]
      code: String,
      #[serde(default)]
      problems: Vec<LocalSeedProblem>,
    }
    match serde_json::from_str::<Refused>(&body) {
      Ok(Refused { error }) if error.code == "seed-invalid" => {
        Ok(LocalSeedLoad { ok: false, dry_run, problems: error.problems, ..Default::default() })
      }
      _ => Err(api_error(status, &body)),
    }
  }

  /// The local data as seed data.
  pub async fn export_seed(&self) -> Result<SeedExport, LocalCommandError> {
    Self::json(self.request(Method::GET, &["seed", "export"]).timeout(SEED_TIMEOUT)).await
  }

  /// The app's publishable key, from `{apiUrl}/rayfin.config.json`.
  pub async fn publishable_key(&self) -> Result<String, LocalCommandError> {
    let url = self.base.join("/rayfin.config.json").map_err(|e| error("invalid", e.to_string(), None))?;
    let (_, body) = Self::send(HTTP.get(url).timeout(TIMEOUT)).await?;
    let config: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    config["publishableKey"]
      .as_str()
      .filter(|key| !key.is_empty())
      .map(String::from)
      .ok_or_else(|| error("bad-response", t!("services.localBackend.noPublishableKey"), None))
  }

  /// Call the app's own backend as `call.call_as`, the way its frontend does:
  /// with the publishable key, and a bearer token unless anonymous.
  pub async fn call_app(&self, call: AppCall) -> Result<AppResponse, LocalCommandError> {
    if !call.path.starts_with('/') || call.path.starts_with("//") || call.path.starts_with("/.rayfin-local") {
      return Err(error("invalid", t!("services.localBackend.notARoute", path = call.path), None));
    }
    let url = self.base.join(&call.path).map_err(|e| error("invalid", e.to_string(), None))?;
    let key = self.publishable_key().await?;
    let timeout = if call.path.starts_with("/connector-invoke/") { CONNECTOR_TIMEOUT } else { TIMEOUT };
    let mut request = HTTP.request(call.method, url).header("X-Publishable-Key", key).timeout(timeout);
    let token = match &call.call_as {
      CallAs::Anonymous => None,
      CallAs::Developer => Some(self.token(None, false).await?),
      CallAs::User { user, create } => Some(self.token(Some(user), *create).await?),
    };
    let user_id = token
      .as_ref()
      .and_then(|token| user_id_of(&token.access_token).or_else(|| token.user.as_ref().map(|user| user.id.clone())));
    if let Some(token) = token {
      request = request.bearer_auth(token.access_token);
    }
    if let Some(body) = &call.body {
      request = request.json(body);
    }
    let response = request.send().await.map_err(transport)?;
    let status = response.status().as_u16();
    let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(String::from);
    let body = response.text().await.map_err(transport)?;
    Ok(AppResponse { status, content_type, body, user_id })
  }

  /// Put `bytes` at the signed upload URL the app's storage gave
  /// (`/.rayfin-local/storage/u/<token>`), as its client does: with no
  /// credentials, the token in the URL being one. Only on the backend itself.
  pub async fn transfer(&self, signed_url: &str, bytes: Vec<u8>, content_type: &str) -> Result<u16, LocalCommandError> {
    let url = self.base.join(signed_url).map_err(|e| error("invalid", e.to_string(), None))?;
    let own = url.scheme() == self.base.scheme()
      && url.host_str() == self.base.host_str()
      && url.port_or_known_default() == self.base.port_or_known_default()
      && url.username().is_empty()
      && url.password().is_none();
    if !own || !url.path().starts_with(SIGNED_URLS) {
      return Err(error("invalid", t!("services.localBackend.notStorageUrl"), None));
    }
    let response = HTTP
      .put(url)
      .header("x-ms-blob-type", "BlockBlob")
      .header(reqwest::header::CONTENT_TYPE, content_type)
      .body(bytes)
      .timeout(TRANSFER_TIMEOUT)
      .send()
      .await
      .map_err(transport)?;
    Ok(response.status().as_u16())
  }
}

fn transport(e: reqwest::Error) -> LocalCommandError {
  if e.is_timeout() {
    error("timeout", t!("services.localBackend.timeout"), Some(&t!("services.localBackend.timeoutHint")))
  } else {
    error("unreachable", t!("services.localBackend.unreachable"), Some(&t!("services.localBackend.unreachableHint")))
  }
}

fn unreadable(e: serde_json::Error) -> LocalCommandError {
  error("bad-response", t!("services.localBackend.unreadable", error = e), None)
}

/// `{"error":{"code","message","hint"}}`, else a message for the status.
fn api_error(status: StatusCode, body: &str) -> LocalCommandError {
  #[derive(Deserialize)]
  struct Envelope {
    error: Detail,
  }
  #[derive(Deserialize)]
  struct Detail {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    hint: Option<String>,
  }
  let mut result = match serde_json::from_str::<Envelope>(body) {
    Ok(Envelope { error: detail }) if !detail.message.is_empty() => LocalCommandError {
      code: if detail.code.is_empty() { format!("http-{}", status.as_u16()) } else { detail.code },
      message: detail.message,
      hint: detail.hint,
      status: None,
    },
    _ => match status {
      StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => error(
        "unauthorized",
        t!("services.localBackend.tokenRefused"),
        Some(&t!("services.localBackend.tokenRefusedHint")),
      ),
      StatusCode::NOT_FOUND => error(
        "not-found",
        t!("services.localBackend.unknownRequest"),
        Some(&t!("services.localBackend.unknownRequestHint")),
      ),
      _ => error(&format!("http-{}", status.as_u16()), t!("services.localBackend.httpStatus", status = status), None),
    },
  };
  result.status = Some(status.as_u16());
  result
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn tokens_are_long_random_and_never_printed() {
    let token = ControlToken::generate();
    assert!(token.expose().len() >= 32);
    assert!(token.expose().chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(token, ControlToken::generate());
    assert_eq!(format!("{token:?}"), "ControlToken(***)");
    let client = ControlClient::new("http://localhost:7171", token.clone()).unwrap();
    assert!(!format!("{client:?}").contains(token.expose()));
  }

  #[test]
  fn control_urls_escape_each_segment() {
    let client = ControlClient::new("http://localhost:7171", ControlToken::generate()).unwrap();
    assert_eq!(client.url(&["users", "ana@example.com"]).as_str(), "http://localhost:7171/.rayfin-local/control/users/ana@example.com");
    assert_eq!(client.url(&["users", "a/b c"]).as_str(), "http://localhost:7171/.rayfin-local/control/users/a%2Fb%20c");
    assert_eq!(client.url(&["entities", "Note", "rows"]).path(), "/.rayfin-local/control/entities/Note/rows");
    let nested = ControlClient::new("http://127.0.0.1:7171/", ControlToken::generate()).unwrap();
    assert_eq!(nested.url(&["status"]).as_str(), "http://127.0.0.1:7171/.rayfin-local/control/status");
  }

  #[test]
  fn the_token_never_leaves_this_computer() {
    for url in ["http://localhost:7171", "http://127.0.0.1:7171", "http://[::1]:7171"] {
      assert!(ControlClient::new(url, ControlToken::generate()).is_ok(), "{url}");
    }
    for url in ["https://example.com", "http://192.168.1.4:7171", "http://localhost.example.com", "file:///x", "nonsense"] {
      assert_eq!(ControlClient::new(url, ControlToken::generate()).unwrap_err().code, "invalid", "{url}");
    }
  }

  #[test]
  fn a_tokens_user_id_is_read_as_the_app_reads_it() {
    use base64::Engine;
    let token = |claims: Value| {
      let part = |value: &Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string());
      format!("{}.{}.sig", part(&json!({ "alg": "HS256" })), part(&claims))
    };
    assert_eq!(user_id_of(&token(json!({ "sub": "u-1" }))).as_deref(), Some("u-1"));
    assert_eq!(user_id_of(&token(json!({ "sub": "t/w/users/u-2", "idtyp": "fmi" }))).as_deref(), Some("u-2"));
    assert_eq!(user_id_of(&token(json!({ "sub": "/apps/a/users/u-3/" }))).as_deref(), Some("u-3"));
    assert_eq!(user_id_of(&token(json!({ "sub": "" }))), None);
    assert_eq!(user_id_of("not-a-jwt"), None);
  }

  #[test]
  fn reads_the_control_api_errors() {
    let conflict = api_error(StatusCode::CONFLICT, r#"{"error":{"code":"user-exists","message":"ana@example.com exists.","hint":"Pick another username."}}"#);
    assert_eq!((conflict.code.as_str(), conflict.status), ("user-exists", Some(409)));
    assert_eq!(conflict.hint.as_deref(), Some("Pick another username."));
    assert_eq!(api_error(StatusCode::UNAUTHORIZED, "").code, "unauthorized");
    assert_eq!(api_error(StatusCode::NOT_FOUND, "<html>").code, "not-found");
    assert_eq!(api_error(StatusCode::BAD_GATEWAY, "").code, "http-502");
  }

  #[tokio::test]
  async fn app_calls_stay_on_the_apps_routes() {
    let client = ControlClient::new("http://localhost:1", ControlToken::generate()).unwrap();
    for path in ["graphql", "//evil.example/x", "/.rayfin-local/control/users"] {
      let call = AppCall { method: Method::POST, path: path.into(), body: None, call_as: CallAs::Anonymous };
      assert_eq!(client.call_app(call).await.unwrap_err().code, "invalid", "{path}");
    }
  }

  #[tokio::test]
  async fn files_are_put_only_at_the_backends_own_signed_urls() {
    let client = ControlClient::new("http://localhost:1", ControlToken::generate()).unwrap();
    for url in [
      "https://evil.example/.rayfin-local/storage/u/t",
      "http://127.0.0.1:1/.rayfin-local/storage/u/t",
      "http://localhost:2/.rayfin-local/storage/u/t",
      "http://me@localhost:1/.rayfin-local/storage/u/t",
      "/.rayfin-local/control/users",
      "/api/storage/upload",
    ] {
      assert_eq!(client.transfer(url, vec![1], "text/plain").await.unwrap_err().code, "invalid", "{url}");
    }
    // Its own URLs get as far as sending (nothing listens on port 1).
    for url in ["http://localhost:1/.rayfin-local/storage/u/t", "/.rayfin-local/storage/u/t"] {
      assert_eq!(client.transfer(url, vec![1], "text/plain").await.unwrap_err().code, "unreachable", "{url}");
    }
  }
}
