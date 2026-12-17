//! Reading an app's data for Ask: its published app in Fabric when it has one
//! that accepts Fabricator's sign-in, else its local backend on this computer.
//! Putting a file the user attached into its storage goes the same way
//! ([`upload`]).
//!
//! A published app is called by `ask_helper.mjs` as the user (see the module
//! docs of [`super`]). When Fabric says the published app doesn't accept the
//! exchange, the index remembers it for that publish ([`index::refuse`]) and
//! the read goes to the local backend instead, which the agent is told. A call
//! the user approved (a function, or a change to the data) goes only where its
//! approval said, never to the local backend instead. A local backend that
//! isn't running starts, unless that would stop another app's.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::{json, Value};
use tauri::AppHandle;

use super::deployment::{self, Deployment};
use super::index::{self, Entry};
use super::storage::{self, UploadSpec};
use super::{AppState, DataSource, SetupReason};
use crate::services::exec::{self, RunOptions};
use crate::services::{agent_tools, fabric_auth, paths};
use crate::types::StudioProject;

const HELPER_SOURCE: &str = include_str!("../ask_helper.mjs");

/// A route of the app's backend that Ask calls.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Route {
  /// The data API.
  Graphql,
  /// A SQL connector's GraphQL.
  ConnectorGraphql(String),
  /// A connector's operation.
  ConnectorInvoke(String),
  /// A function.
  Function(String),
}

impl Route {
  pub fn path(&self) -> String {
    match self {
      Route::Graphql => "/graphql".into(),
      Route::ConnectorGraphql(name) => format!("/connectors/{name}/graphql"),
      Route::ConnectorInvoke(name) => format!("/connector-invoke/{name}"),
      Route::Function(name) => format!("/functions/{name}/invoke"),
    }
  }

  /// The connector the route reads: its data is in Fabric, and the same
  /// whether the published app or the local backend reads it.
  pub fn connector(&self) -> Option<&str> {
    match self {
      Route::ConnectorGraphql(name) | Route::ConnectorInvoke(name) => Some(name),
      Route::Graphql | Route::Function(_) => None,
    }
  }

  /// How long the app gets to answer: Rayfin's own limits for functions (250 s)
  /// and connectors (5 minutes).
  fn timeout_ms(&self) -> u64 {
    match self {
      Route::Graphql | Route::ConnectorGraphql(_) => 90_000,
      Route::ConnectorInvoke(_) => 300_000,
      Route::Function(_) => 250_000,
    }
  }
}

/// Where a read will go.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
  Published(Deployment),
  /// The local backend; `fallback` when the app is published but its published
  /// app doesn't accept Fabricator's sign-in.
  Local { fallback: Option<SetupReason> },
}

impl Plan {
  pub fn source(&self) -> DataSource {
    match self {
      Plan::Published(_) => DataSource::Published,
      Plan::Local { .. } => DataSource::Local,
    }
  }

  /// Whether the app is published, but this goes to its local backend instead.
  pub fn falls_back(&self) -> bool {
    matches!(self, Plan::Local { fallback: Some(_) })
  }
}

/// Where a project's data is read now.
pub fn plan(project: &StudioProject, entry: &Entry) -> Plan {
  let deployment = deployment::published(Path::new(&project.path));
  match (index::state_of(entry, deployment.as_ref()), deployment) {
    ((AppState::Published, _), Some(d)) => Plan::Published(d),
    ((AppState::NeedsSetup, reason), _) => Plan::Local { fallback: reason },
    _ => Plan::Local { fallback: None },
  }
}

/// What the app answered.
#[derive(Clone, Debug, PartialEq)]
pub struct Reply {
  pub source: DataSource,
  /// Local data, because the published app doesn't accept Fabricator's sign-in.
  pub fallback: bool,
  pub status: u16,
  pub body: String,
  /// The answer was longer than the helper passes on.
  pub truncated: bool,
  /// For the agent: what Fabricator did on the way.
  pub notes: Vec<String>,
  /// The id of the user the call was made as, as the app knows them: what a
  /// field holding who owns a row takes.
  pub user_id: Option<String>,
}

/// Why a call to a published app didn't happen.
#[derive(Clone, Debug, PartialEq)]
enum Failure {
  /// The published app doesn't accept the exchange: read the local data.
  NotEnabled,
  /// For the agent, as is.
  Said(String),
}

/// Why the published app doesn't accept Fabricator's sign-in, for the agent.
fn why_not(reason: Option<SetupReason>) -> &'static str {
  match reason {
    Some(SetupReason::ExchangeOff) => "its rayfin.yml doesn't turn on externalEntraExchange",
    _ => "its published version doesn't have externalEntraExchange on",
  }
}

/// For the agent: why the call went to the local backend, and what that means
/// for what came back. A connector reads its data in Fabric either way.
fn fallback_note(name: &str, reason: Option<SetupReason>, route: &Route, approved: bool) -> String {
  let why = why_not(reason);
  match route.connector() {
    Some(connector) => format!(
      "{name}'s published app doesn't accept Fabricator's sign-in ({why}), so this went through its local backend on \
       this computer, which reads {connector} in Microsoft Fabric as the developer's Azure account. A connector reads \
       the same data in Fabric either way: this isn't local data, so don't call it local in the answer."
    ),
    None if approved => format!(
      "This ran on {name}'s local backend on this computer, so it changed only its local data, not its published app: \
       the published app doesn't accept Fabricator's sign-in ({why}). Say so in the answer."
    ),
    None => format!(
      "This is {name}'s local data on this computer, not its published app: the published app doesn't accept \
       Fabricator's sign-in ({why}). Local data can differ from what's published; say so in the answer."
    ),
  }
}

/// Call `route` of the app with `body`, on its published app or its local
/// backend. `Err` says why not, for the agent.
pub async fn call(app: &AppHandle, project: &StudioProject, entry: &Entry, route: &Route, body: Value) -> Result<Reply, String> {
  run(app, project, plan(project, entry), route, body, false).await
}

/// Make a call the user approved, where its approval said it goes: `planned`.
/// When the published app turns out not to accept Fabricator's sign-in, the
/// call doesn't happen, rather than changing the local data instead.
pub async fn approved(app: &AppHandle, project: &StudioProject, planned: Plan, route: &Route, body: Value) -> Result<Reply, String> {
  run(app, project, planned, route, body, true).await
}

async fn run(app: &AppHandle, project: &StudioProject, planned: Plan, route: &Route, body: Value, approved: bool) -> Result<Reply, String> {
  let dir = PathBuf::from(&project.path);
  match planned {
    Plan::Published(deployment) => match published(&dir, &deployment, route, &body).await {
      Ok(reply) => Ok(reply),
      Err(Failure::NotEnabled) => {
        let _ = index::refuse(&project.id, deployment.deployed_at.clone());
        super::emit_index(app);
        if approved {
          return Err(format!(
            "{}'s published app doesn't accept Fabricator's sign-in (its published version doesn't have \
             externalEntraExchange on), so this didn't run and nothing changed. It can run on the app's local \
             backend instead, which changes only its local data: ask the user before you try that.",
            project.name
          ));
        }
        let note = fallback_note(&project.name, Some(SetupReason::ExchangeRefused), route, approved);
        let mut reply = local(app, project, route, body).await.map_err(|e| format!("{note} {e}"))?;
        reply.fallback = true;
        reply.notes.insert(0, note);
        Ok(reply)
      }
      Err(Failure::Said(message)) => Err(message),
    },
    Plan::Local { fallback } => {
      let note = fallback.map(|reason| fallback_note(&project.name, Some(reason), route, approved));
      let mut reply = local(app, project, route, body).await.map_err(|e| match &note {
        Some(note) => format!("{note} {e}"),
        None => e,
      })?;
      if let Some(note) = note {
        reply.fallback = true;
        reply.notes.insert(0, note);
      }
      Ok(reply)
    }
  }
}

/* --------------------------------- local --------------------------------- */

async fn local(app: &AppHandle, project: &StudioProject, route: &Route, body: Value) -> Result<Reply, String> {
  // Kept until the call is done, so Ask doesn't stop this backend meanwhile.
  let _reading = super::backends::ready(app, &project.id, &project.name).await?;
  let reply = agent_tools::call_local_app(app, &project.id, &route.path(), body).await?;
  Ok(Reply {
    source: DataSource::Local,
    fallback: false,
    status: reply.status,
    body: reply.body,
    truncated: false,
    notes: reply.notes,
    user_id: reply.user_id,
  })
}

/* --------------------------------- upload -------------------------------- */

/// How long an upload may take on the published app: the storage client's
/// waits for each step, and the file's transfer.
const UPLOAD_TIMEOUT_MS: u64 = 600_000;

/// Put the attached `file` into the app's storage as `spec` says, where the
/// user's approval said: `planned`. When the published app turns out not to
/// accept Fabricator's sign-in, nothing is uploaded, rather than putting the
/// file in the local storage instead.
pub async fn upload(app: &AppHandle, project: &StudioProject, planned: Plan, file: &Path, spec: &UploadSpec) -> Result<Reply, String> {
  match planned {
    Plan::Published(deployment) => {
      let what = json!({ "op": "upload", "file": file.to_string_lossy(), "upload": spec.body() });
      match helper(Path::new(&project.path), &deployment, what, UPLOAD_TIMEOUT_MS).await {
        Ok(reply) => Ok(reply),
        Err(Failure::NotEnabled) => {
          let _ = index::refuse(&project.id, deployment.deployed_at.clone());
          super::emit_index(app);
          Err(format!(
            "{}'s published app doesn't accept Fabricator's sign-in (its published version doesn't have \
             externalEntraExchange on), so the file wasn't uploaded. It can go to the app's local storage instead, \
             which only the local app sees: ask the user before you try that.",
            project.name
          ))
        }
        Err(Failure::Said(message)) => Err(message),
      }
    }
    Plan::Local { fallback } => {
      let _reading = super::backends::ready(app, &project.id, &project.name).await?;
      let (control, notes) = agent_tools::local_control(app, &project.id).await?;
      let done = storage::upload_local(&control, file, spec).await.map_err(|error| [notes.join(" "), error].join(" ").trim().to_string())?;
      let mut reply = Reply {
        source: DataSource::Local,
        fallback: false,
        status: done.status,
        body: done.body,
        truncated: false,
        notes,
        user_id: done.user_id,
      };
      if let Some(reason) = fallback {
        reply.fallback = true;
        reply.notes.insert(
          0,
          format!(
            "This put the file in {}'s local storage on this computer, not its published app: the published app \
             doesn't accept Fabricator's sign-in ({}). Say so in the answer.",
            project.name,
            why_not(Some(reason))
          ),
        );
      }
      Ok(reply)
    }
  }
}

/* ------------------------------- published ------------------------------- */

fn write_helper() -> std::io::Result<PathBuf> {
  fabric_auth::write_helper()?;
  static PATH: OnceLock<PathBuf> = OnceLock::new();
  if let Some(path) = PATH.get() {
    return Ok(path.clone());
  }
  let path = paths::ensure_data_dir()?.join("ask-helper.mjs");
  std::fs::write(&path, HELPER_SOURCE)?;
  let _ = PATH.set(path.clone());
  Ok(path)
}

/// What the helper's reply means.
fn reply_of(value: &Value) -> Result<Reply, Failure> {
  let flag = |key: &str| value.get(key).and_then(Value::as_bool).unwrap_or(false);
  if flag("ok") {
    return Ok(Reply {
      source: DataSource::Published,
      fallback: false,
      status: value.get("status").and_then(Value::as_u64).and_then(|s| u16::try_from(s).ok()).unwrap_or(0),
      body: value.get("body").and_then(Value::as_str).unwrap_or_default().to_string(),
      truncated: flag("truncated"),
      notes: Vec::new(),
      user_id: value
        .get("userId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .map(String::from),
    });
  }
  let error = value.get("error").and_then(Value::as_str).unwrap_or("The call failed.").to_string();
  let exchange = value.get("exchange").and_then(Value::as_str);
  Err(if exchange == Some("notEnabled") {
    Failure::NotEnabled
  } else if flag("needsLogin") {
    Failure::Said(format!(
      "{error} The user has to sign in to Microsoft Fabric again: in Fabricator, Settings → Accounts."
    ))
  } else if flag("wrongTenant") {
    Failure::Said(format!(
      "{error} Fabricator is signed in to Fabric with another organization's account than this app's. The user can \
       switch Fabric accounts in Settings → Accounts."
    ))
  } else if exchange == Some("forbidden") {
    Failure::Said(format!("{error} Someone who owns the app has to share it with the user."))
  } else {
    Failure::Said(error)
  })
}

async fn published(dir: &Path, deployment: &Deployment, route: &Route, body: &Value) -> Result<Reply, Failure> {
  let what = json!({ "path": route.path(), "body": body, "timeoutMs": route.timeout_ms() });
  helper(dir, deployment, what, route.timeout_ms()).await
}

/// Have `ask_helper.mjs` do `what` on the published app, as the user.
async fn helper(dir: &Path, deployment: &Deployment, what: Value, timeout_ms: u64) -> Result<Reply, Failure> {
  if !deployment::trusted_api_url(deployment) {
    return Err(Failure::Said(
      "The app's recorded API address isn't a Fabric address for this app, so Fabricator won't send the user's \
       sign-in to it. Publishing the app again records it afresh."
        .into(),
    ));
  }
  let key = deployment::publishable_key(dir, deployment)
    .ok_or_else(|| Failure::Said("The app's publishable key isn't recorded. Publishing the app again records it.".into()))?;
  let auth_module = exec::project_rayfin_auth_module(Some(dir)).ok_or_else(|| {
    Failure::Said(
      "The app's Rayfin CLI isn't installed, so Fabricator can't sign in to Fabric as its account. Opening the app in \
       Fabricator installs it."
        .into(),
    )
  })?;
  let script = write_helper().map_err(|e| Failure::Said(format!("Fabricator couldn't prepare its Fabric helper ({e}).")))?;
  let mut request = json!({
    "authModule": auth_module.to_string_lossy(),
    "apiUrl": deployment.api_url,
    "tenantId": deployment.tenant_id,
    "workspaceId": deployment.workspace_id,
    "itemId": deployment.item_id,
    "publishableKey": key,
  });
  if let (Some(request), Value::Object(what)) = (request.as_object_mut(), what) {
    request.extend(what);
  }
  let file = index::dir().join(format!("request-{}.json", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(index::dir())
    .and_then(|()| std::fs::write(&file, request.to_string()))
    .map_err(|e| Failure::Said(format!("Fabricator couldn't prepare its Fabric request ({e}).")))?;
  let arg = format!("@{}", file.to_string_lossy());
  let script = script.to_string_lossy().to_string();
  let res = fabric_auth::run_helper(&[script.as_str(), arg.as_str()], RunOptions::timeout(timeout_ms + 60_000)).await;
  let _ = std::fs::remove_file(&file);
  let value: Value = fabric_auth::parse_helper_output(&res).map_err(Failure::Said)?;
  reply_of(&value)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::facts::{AppFacts, Entity};

  #[test]
  fn routes_are_the_apps_own() {
    assert_eq!(Route::Graphql.path(), "/graphql");
    assert_eq!(Route::ConnectorGraphql("warehouse".into()).path(), "/connectors/warehouse/graphql");
    assert_eq!(Route::ConnectorInvoke("sales".into()).path(), "/connector-invoke/sales");
    assert_eq!(Route::Function("getReport".into()).path(), "/functions/getReport/invoke");
  }

  #[test]
  fn a_connector_read_through_the_local_backend_isnt_local_data() {
    let model = fallback_note("Ops", Some(SetupReason::ExchangeOff), &Route::ConnectorInvoke("usage".into()), false);
    assert!(model.contains("reads usage in Microsoft Fabric") && model.contains("don't call it local"), "{model}");
    let own = fallback_note("Ops", Some(SetupReason::ExchangeOff), &Route::Graphql, false);
    assert!(own.contains("This is Ops's local data") && own.contains("say so in the answer"), "{own}");
    assert!(own.contains("doesn't turn on externalEntraExchange"));
    let changed = fallback_note("Ops", Some(SetupReason::ExchangeOff), &Route::Graphql, true);
    assert!(changed.contains("changed only its local data, not its published app"), "{changed}");
  }

  #[test]
  fn the_helpers_reply_says_what_to_do_next() {
    let ok = reply_of(&json!({ "ok": true, "status": 200, "body": "{\"data\":{}}", "truncated": false })).unwrap();
    assert_eq!((ok.source, ok.status, ok.body.as_str()), (DataSource::Published, 200, "{\"data\":{}}"));
    assert_eq!(ok.user_id, None);
    let signed_in = reply_of(&json!({ "ok": true, "status": 200, "body": "{}", "userId": "u-42" })).unwrap();
    assert_eq!(signed_in.user_id.as_deref(), Some("u-42"));
    assert_eq!(reply_of(&json!({ "ok": false, "exchange": "notEnabled", "error": "x" })), Err(Failure::NotEnabled));
    let said = |value: Value| match reply_of(&value) {
      Err(Failure::Said(message)) => message,
      other => panic!("{other:?}"),
    };
    assert!(said(json!({ "ok": false, "needsLogin": true, "error": "Not signed in." })).contains("Settings → Accounts"));
    assert!(said(json!({ "ok": false, "wrongTenant": true, "error": "Other org." })).contains("switch Fabric accounts"));
    assert!(said(json!({ "ok": false, "exchange": "forbidden", "error": "No access." })).contains("share it"));
    assert_eq!(said(json!({ "ok": false, "error": "The app didn't answer within 90 s." })), "The app didn't answer within 90 s.");
  }

  #[test]
  fn an_app_reads_its_published_data_only_when_it_accepts_the_sign_in() {
    let dir = std::env::temp_dir().join(format!("fab-ask-plan-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("rayfin")).unwrap();
    let project: StudioProject = serde_json::from_value(json!({
      "id": "p", "name": "Sales", "path": dir.to_string_lossy(), "addedAt": "2026-01-01"
    }))
    .unwrap();
    let facts = |exchange: bool| AppFacts {
      entities: vec![Entity { name: "Deal".into(), root: "deals".into(), ..Default::default() }],
      entra_exchange: exchange,
      ..Default::default()
    };
    let entry = Entry { facts: facts(true), ..Default::default() };
    assert_eq!(plan(&project, &entry), Plan::Local { fallback: None }, "never published");

    std::fs::write(
      dir.join("rayfin/.deployments.json"),
      json!({ "active": "ws", "deployments": { "ws": {
        "fabricItemId": "item", "fabricWorkspaceId": "ws", "fabricApiUrl": "https://x.pbidedicated.windows.net/a/"
      } } })
      .to_string(),
    )
    .unwrap();
    assert!(matches!(plan(&project, &entry), Plan::Published(_)));
    let off = Entry { facts: facts(false), ..Default::default() };
    assert_eq!(plan(&project, &off), Plan::Local { fallback: Some(SetupReason::ExchangeOff) });
    let _ = std::fs::remove_dir_all(&dir);
  }
}
