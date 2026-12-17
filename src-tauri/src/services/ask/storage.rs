//! An app's storage folders, and putting a file the user attached into one.
//!
//! A folder is a class with `@blob` in the app's storage sources
//! ([`source_roots`]). Its name is the one `@blob` gives, or the class's,
//! made into a container name as Rayfin's client makes it ([`folder_name`]).
//!
//! A file goes in by the four steps the app's own client takes, as the user,
//! on the app's storage API: on its published app in Fabric (`ask_helper.mjs`
//! takes them), or on its local backend ([`upload_local`]):
//!
//! 1. `POST /api/storage/upload` opens an upload with the file's name, type,
//!    size and the fields the folder keeps, and answers an operation id;
//! 2. `GET /api/storage/operations/{id}/status` until it gives a signed URL;
//! 3. `PUT` the bytes to that URL: OneLake's for a published app, the local
//!    backend's own on this computer, no sign-in needed;
//! 4. `POST /api/storage/uploads/{id}/commit`, then the status again until the
//!    upload succeeded. The server records who added the file (`owner_id`).

use std::path::Path;
use std::time::{Duration, Instant};

use regex::Regex;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::code;
use crate::services::local_backend::{AppCall, AppResponse, CallAs, ControlClient};
use crate::services::project_layout::{self, is_under};

/// The longest a file's name, and the folders before it, can be.
const MAX_NAME: usize = 255;
const MAX_PREFIX: usize = 400;
/// The most of the fields a file is stored with.
const MAX_FIELDS: usize = 20_000;
/// How long an upload's steps may take on the local backend.
const POLL_DEADLINE: Duration = Duration::from_secs(120);

/// A storage folder an app declares.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
  /// Its name, as the storage API takes it.
  pub folder: String,
  /// The class that declares it.
  pub class: String,
  /// The largest file it takes, in bytes, when its `@blob` says.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub max_size: Option<u64>,
  /// The project file that declares it.
  pub file: String,
}

/// A container name as Rayfin's client makes one (`normalizeContainerName`):
/// lowercase letters, digits and single hyphens, from 3 to 63 of them.
pub fn folder_name(input: &str) -> String {
  let mut name = String::new();
  for c in input.to_lowercase().chars() {
    let c = if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { '-' };
    if !(c == '-' && name.ends_with('-')) {
      name.push(c);
    }
  }
  let mut name = name.trim_matches('-').to_string();
  if name.is_empty() {
    name = "container".into();
  }
  while name.len() < 3 {
    name.push('0');
  }
  name.truncate(63);
  let mut name = name.trim_end_matches('-').to_string();
  while name.len() < 3 {
    name.push('0');
  }
  name
}

/// The folder of the storage service's package, from `rayfin/rayfin.yml`
/// (`services.storage.path`); `""` for the project root.
pub(super) fn storage_package(dir: &Path) -> Option<String> {
  let text = ["rayfin.yml", "rayfin.yaml"].iter().find_map(|name| std::fs::read_to_string(dir.join("rayfin").join(name)).ok())?;
  let doc: serde_yaml::Value = serde_yaml::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()?;
  doc.get("services")?.get("storage")?.get("path")?.as_str().and_then(project_layout::service_folder)
}

/// The project-relative folders that hold an app's storage classes:
/// `rayfin/storage`, and the storage package's `rayfin/storage` and `src`.
pub fn source_roots(dir: &Path) -> Vec<String> {
  let mut roots = vec!["rayfin/storage".to_string()];
  if let Some(package) = storage_package(dir).filter(|package| !package.is_empty()) {
    roots.push(project_layout::join(&package, "rayfin/storage"));
    roots.push(project_layout::join(&package, "src"));
  }
  roots
}

/// The storage folders the app in `dir` declares, each once.
pub fn folders(dir: &Path) -> Vec<Folder> {
  let roots = source_roots(dir);
  let mut found: Vec<Folder> = Vec::new();
  for file in code::files(dir) {
    if !roots.iter().any(|root| is_under(&file.path, root)) {
      continue;
    }
    let Some(text) = code::text_of(dir, &file) else { continue };
    for folder in declared(&text, &file.path) {
      if !found.iter().any(|f| f.folder == folder.folder) {
        found.push(folder);
      }
    }
  }
  found
}

/// A size given as `kb(n)`, `mb(n)`, `gb(n)`, or bytes.
fn size_of(text: &str) -> Option<u64> {
  static SIZE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
  let size = SIZE.get_or_init(|| Regex::new(r"^\s*(?:(kb|mb|gb)\s*\(\s*([0-9]+(?:\.[0-9]+)?)\s*\)|([0-9][0-9_]*))").unwrap());
  let found = size.captures(text)?;
  if let Some(bytes) = found.get(3) {
    return bytes.as_str().replace('_', "").parse().ok();
  }
  let n: f64 = found.get(2)?.as_str().parse().ok()?;
  let unit = match found.get(1)?.as_str() {
    "kb" => 1024.0,
    "mb" => 1024.0 * 1024.0,
    _ => 1024.0 * 1024.0 * 1024.0,
  };
  Some((n * unit) as u64)
}

/// The folders `@blob` declares in a storage source's `text`.
fn declared(text: &str, file: &str) -> Vec<Folder> {
  static PATTERNS: std::sync::OnceLock<(Regex, Regex, Regex, Regex, Regex)> = std::sync::OnceLock::new();
  let (blob, class, first, named, max) = PATTERNS.get_or_init(|| {
    (
      Regex::new(r"@blob\s*\(").unwrap(),
      Regex::new(r"\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap(),
      Regex::new(r#"^\s*['"`]([^'"`]+)['"`]"#).unwrap(),
      Regex::new(r#"\bname\s*:\s*['"`]([^'"`]+)['"`]"#).unwrap(),
      Regex::new(r"\bmaxSize\s*:").unwrap(),
    )
  });
  let mut out = Vec::new();
  for found in blob.find_iter(text) {
    // The decorator's arguments, to the parenthesis that closes it.
    let rest = &text[found.end()..];
    let mut depth = 1usize;
    let mut end = None;
    for (i, c) in rest.char_indices() {
      match c {
        '(' => depth += 1,
        ')' => {
          depth -= 1;
          if depth == 0 {
            end = Some(i);
            break;
          }
        }
        _ => {}
      }
    }
    let Some(end) = end else { continue };
    let args = &rest[..end];
    let after: String = rest[end..].chars().take(2_000).collect();
    let Some(class_name) = class.captures(&after).map(|c| c[1].to_string()) else { continue };
    let name = first.captures(args).or_else(|| named.captures(args)).map(|c| c[1].to_string());
    let max_size = max.find(args).and_then(|m| size_of(&args[m.end()..]));
    out.push(Folder {
      folder: folder_name(name.as_deref().unwrap_or(&class_name)),
      class: class_name,
      max_size,
      file: file.to_string(),
    });
  }
  out
}

/* ---------------------------------- upload --------------------------------- */

/// What putting a file into a folder takes.
#[derive(Clone, Debug, PartialEq)]
pub struct UploadSpec {
  pub folder: String,
  /// The file's name in the folder.
  pub name: String,
  /// The folders before its name, if any.
  pub prefix: Option<String>,
  pub content_type: String,
  /// The folder's own fields, such as the row it belongs to.
  pub fields: Option<Map<String, Value>>,
  pub size: u64,
}

impl UploadSpec {
  /// What step 1 opens the upload with.
  pub fn body(&self) -> Value {
    let mut body = json!({
      "folder": self.folder,
      "fileName": self.name,
      "contentType": self.content_type,
      "maxBytes": self.size,
    });
    if let Some(prefix) = &self.prefix {
      body["prefix"] = json!(prefix);
    }
    if let Some(fields) = &self.fields {
      body["fields"] = Value::Object(fields.clone());
    }
    body
  }

  /// Where the file is in its folder.
  pub fn path(&self) -> String {
    match &self.prefix {
      Some(prefix) => format!("{prefix}/{}", self.name),
      None => self.name.clone(),
    }
  }

  /// What the agent reads of an upload that succeeded.
  pub fn uploaded(&self) -> Value {
    json!({ "uploaded": {
      "folder": self.folder,
      "path": self.path(),
      "name": self.name,
      "size": self.size,
      "contentType": self.content_type,
    } })
  }
}

/// A file's name in a folder: no folders in it (they go in the prefix), and
/// not too long.
pub fn object_name(name: &str) -> Result<String, String> {
  let name = name.trim();
  if name.is_empty() || name == "." || name == ".." {
    return Err("Give the file a name.".into());
  }
  if name.contains(['/', '\\']) {
    return Err("A file's name can't have folders in it: put them in `prefix`.".into());
  }
  if name.chars().any(char::is_control) || name.chars().count() > MAX_NAME {
    return Err(format!("A file's name has at most {MAX_NAME} characters, and none that can't be typed."));
  }
  Ok(name.to_string())
}

/// The folders before a file's name, such as `invoices/2026`.
pub fn prefix_of(prefix: &str) -> Result<Option<String>, String> {
  let prefix = prefix.trim().trim_matches('/');
  if prefix.is_empty() {
    return Ok(None);
  }
  let bad = |segment: &str| segment.is_empty() || segment == "." || segment == ".." || segment.contains('\\');
  if prefix.chars().count() > MAX_PREFIX || prefix.chars().any(char::is_control) || prefix.split('/').any(bad) {
    return Err("`prefix` is folder names joined with /, such as invoices/2026.".into());
  }
  Ok(Some(prefix.to_string()))
}

/// A content type, such as `application/pdf`; else `fallback`.
pub fn content_type_of(given: Option<&str>, fallback: &str) -> Result<String, String> {
  let Some(given) = given.map(str::trim).filter(|g| !g.is_empty()) else { return Ok(fallback.to_string()) };
  let token = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "!#$&-^_.+".contains(c));
  match given.split_once('/') {
    Some((kind, sub)) if token(kind) && token(sub.split(';').next().unwrap_or_default().trim()) => Ok(given.to_string()),
    _ => Err(format!("{given:?} isn't a content type, such as application/pdf.")),
  }
}

/// The fields a file is stored with: names of the folder's own fields, with
/// text, numbers, yes or no, or nothing.
pub fn fields_of(value: Option<Value>) -> Result<Option<Map<String, Value>>, String> {
  let fields = match value {
    None | Some(Value::Null) => return Ok(None),
    Some(Value::Object(fields)) if fields.is_empty() => return Ok(None),
    Some(Value::Object(fields)) => fields,
    Some(_) => return Err("`fields` has to be a JSON object.".into()),
  };
  let named = |key: &str| {
    let mut chars = key.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
  };
  if let Some(key) = fields.keys().find(|key| !named(key)) {
    return Err(format!("{key:?} isn't a field's name."));
  }
  if fields.values().any(|value| value.is_object() || value.is_array()) {
    return Err("A field holds text, a number, true or false, or null.".into());
  }
  if Value::Object(fields.clone()).to_string().len() > MAX_FIELDS {
    return Err(format!("The fields are longer than {MAX_FIELDS} characters."));
  }
  Ok(Some(fields))
}

/// How an upload on the local backend ended: its result, or the step that
/// failed, as the app answered.
#[derive(Clone, Debug, PartialEq)]
pub struct Done {
  pub status: u16,
  pub body: String,
  pub user_id: Option<String>,
}

fn error_body(code: &str, message: &str) -> String {
  json!({ "error": { "code": code, "message": message } }).to_string()
}

async fn call(control: &ControlClient, method: Method, path: String, body: Option<Value>) -> Result<AppResponse, String> {
  let call = AppCall { method, path: path.clone(), body, call_as: CallAs::Developer };
  control.call_app(call).await.map_err(|error| format!("Calling {path} on the app's local backend failed: {error}"))
}

fn ok(status: u16) -> bool {
  (200..300).contains(&status)
}

/// An operation id that's safe in a path.
fn operation_id(body: &str) -> Result<String, String> {
  let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
  value["operationId"]
    .as_str()
    .filter(|id| !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)))
    .map(String::from)
    .ok_or_else(|| "The app's storage didn't open the upload: it gave no operation id.".to_string())
}

#[derive(Clone, Copy, PartialEq)]
enum Want {
  /// The signed URL to put the bytes at.
  Url,
  /// The upload's end.
  Done,
}

/// What an operation's status says, for `want`: `Ok` with the status when
/// it's there, `Err` with how it failed, as the app would answer.
fn settled(status: &Value, want: Want) -> Option<Result<(), (u16, String)>> {
  let state = status["status"].as_str().unwrap_or_default();
  if state.eq_ignore_ascii_case("Failed") || status["success"] == json!(false) {
    let code = status["errorCode"].as_str().unwrap_or("Failed");
    let message = status["errorMessage"].as_str().unwrap_or("The upload failed.");
    return Some(Err((400, error_body(code, message))));
  }
  match want {
    Want::Url if status["signedUrl"].as_str().is_some_and(|url| !url.is_empty()) => Some(Ok(())),
    Want::Url if state.eq_ignore_ascii_case("Succeeded") => {
      Some(Err((502, error_body("Unexpected", "The upload ended without an address to put the file at."))))
    }
    Want::Done if state.eq_ignore_ascii_case("Succeeded") => Some(Ok(())),
    _ => None,
  }
}

/// Wait for operation `id` to give what's wanted.
async fn poll(control: &ControlClient, id: &str, want: Want) -> Result<Result<Value, Done>, String> {
  let deadline = Instant::now() + POLL_DEADLINE;
  let mut wait = Duration::from_millis(300);
  loop {
    let response = call(control, Method::GET, format!("/api/storage/operations/{id}/status"), None).await?;
    if !ok(response.status) {
      return Ok(Err(Done { status: response.status, body: response.body, user_id: response.user_id }));
    }
    let status: Value = serde_json::from_str(&response.body).unwrap_or(Value::Null);
    match settled(&status, want) {
      Some(Ok(())) => return Ok(Ok(status)),
      Some(Err((code, body))) => return Ok(Err(Done { status: code, body, user_id: response.user_id })),
      None => {}
    }
    if Instant::now() + wait > deadline {
      return Err("The app's storage didn't finish the upload in time.".into());
    }
    tokio::time::sleep(wait).await;
    wait = (wait * 2).min(Duration::from_secs(5));
  }
}

/// Put `file` into the app's storage on its local backend, as `spec` says,
/// as the developer.
pub async fn upload_local(control: &ControlClient, file: &Path, spec: &UploadSpec) -> Result<Done, String> {
  let opened = call(control, Method::POST, "/api/storage/upload".into(), Some(spec.body())).await?;
  let user_id = opened.user_id.clone();
  if !ok(opened.status) {
    return Ok(Done { status: opened.status, body: opened.body, user_id });
  }
  let id = operation_id(&opened.body)?;
  let signed = match poll(control, &id, Want::Url).await? {
    Ok(status) => status["signedUrl"].as_str().unwrap_or_default().to_string(),
    Err(done) => return Ok(done),
  };
  let bytes = tokio::fs::read(file).await.map_err(|e| format!("Fabricator couldn't read the file: {e}"))?;
  let abort = || async {
    let _ = call(control, Method::DELETE, format!("/api/storage/uploads/{id}"), None).await;
  };
  match control.transfer(&signed, bytes, &spec.content_type).await {
    Ok(status) if ok(status) => {}
    Ok(status) => {
      abort().await;
      let message = format!("Putting the file in storage failed (HTTP {status}).");
      return Ok(Done { status, body: error_body("TransferFailed", &message), user_id });
    }
    Err(error) => {
      abort().await;
      return Err(format!("Putting the file in the app's local storage failed: {error}"));
    }
  }
  let committed = call(control, Method::POST, format!("/api/storage/uploads/{id}/commit"), None).await?;
  if !ok(committed.status) {
    return Ok(Done { status: committed.status, body: committed.body, user_id });
  }
  if let Err(done) = poll(control, &id, Want::Done).await? {
    return Ok(done);
  }
  Ok(Done { status: 200, body: spec.uploaded().to_string(), user_id })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn folder_names_are_made_as_rayfin_makes_them() {
    assert_eq!(folder_name("Attachment"), "attachment");
    assert_eq!(folder_name("dependency-files"), "dependency-files");
    assert_eq!(folder_name("Team Files!!"), "team-files");
    assert_eq!(folder_name("a"), "a00");
    assert_eq!(folder_name("--"), "container");
    assert_eq!(folder_name(&format!("{}-x", "b".repeat(62))), "b".repeat(62));
  }

  #[test]
  fn blob_classes_are_found_with_their_names_and_sizes() {
    let source = r#"
import { blob, mb, role, StorageObject } from '@microsoft/rayfin-core';

@blob({ name: 'dependency-files', onConflict: 'error', maxSize: mb(25) })
@authenticated(['read', 'create'])
export class DependencyFile extends StorageObject {}

@blob({ maxSize: kb(512) })
@role('authenticated', '*', { policy: (claims, item) => claims.sub.eq(item.owner_id) })
export class Attachment extends StorageObject {}

@blob('team-files')
class TeamFiles extends StorageObject { @text() team_id!: string; }
"#;
    let found = declared(source, "rayfin/storage/files.ts");
    let summary: Vec<(&str, &str, Option<u64>)> = found.iter().map(|f| (f.folder.as_str(), f.class.as_str(), f.max_size)).collect();
    assert_eq!(
      summary,
      vec![
        ("dependency-files", "DependencyFile", Some(25 * 1024 * 1024)),
        ("attachment", "Attachment", Some(512 * 1024)),
        ("team-files", "TeamFiles", None),
      ]
    );
  }

  #[test]
  fn storage_classes_are_read_from_the_storage_package() {
    let dir = std::env::temp_dir().join(format!("fab-ask-storage-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("rayfin")).unwrap();
    std::fs::create_dir_all(dir.join("packages/storage/rayfin/storage")).unwrap();
    std::fs::write(dir.join("rayfin/rayfin.yml"), "services:\n  storage:\n    enabled: true\n    path: packages/storage\n").unwrap();
    std::fs::write(
      dir.join("packages/storage/rayfin/storage/Attachment.ts"),
      "@blob({ maxSize: mb(10) })\nexport class Attachment extends StorageObject {}\n",
    )
    .unwrap();
    assert_eq!(source_roots(&dir), ["rayfin/storage", "packages/storage/rayfin/storage", "packages/storage/src"]);
    let found = folders(&dir);
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].folder.as_str(), found[0].file.as_str()), ("attachment", "packages/storage/rayfin/storage/Attachment.ts"));
    assert!(code::roots(&dir).contains(&"packages/storage/rayfin/storage".to_string()), "the agent can read it too");
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn an_uploads_name_prefix_type_and_fields_are_checked() {
    assert_eq!(object_name(" Invoice March.pdf ").unwrap(), "Invoice March.pdf");
    assert!(object_name("a/b.pdf").unwrap_err().contains("prefix"));
    assert!(object_name("..").is_err() && object_name("").is_err());
    assert_eq!(prefix_of("/invoices/2026/").unwrap().as_deref(), Some("invoices/2026"));
    assert_eq!(prefix_of(" ").unwrap(), None);
    assert!(prefix_of("a/../b").is_err() && prefix_of("a//b").is_err());
    assert_eq!(content_type_of(None, "image/png").unwrap(), "image/png");
    assert_eq!(content_type_of(Some("text/csv; charset=utf-8"), "x").unwrap(), "text/csv; charset=utf-8");
    assert!(content_type_of(Some("not a type"), "x").is_err());
    let fields = fields_of(Some(json!({ "team_id": "t1", "count": 2, "done": false }))).unwrap().unwrap();
    assert_eq!(fields.len(), 3);
    assert_eq!(fields_of(Some(json!({}))).unwrap(), None);
    assert!(fields_of(Some(json!({ "bad key": 1 }))).is_err());
    assert!(fields_of(Some(json!({ "nested": { "a": 1 } }))).is_err());
    assert!(fields_of(Some(json!([1]))).is_err());
  }

  #[test]
  fn an_upload_opens_with_what_the_storage_api_takes() {
    let spec = UploadSpec {
      folder: "dependency-files".into(),
      name: "deps.zip".into(),
      prefix: Some("notes/n1".into()),
      content_type: "application/zip".into(),
      fields: fields_of(Some(json!({ "team_id": "t1" }))).unwrap(),
      size: 2048,
    };
    assert_eq!(
      spec.body(),
      json!({ "folder": "dependency-files", "fileName": "deps.zip", "contentType": "application/zip", "maxBytes": 2048, "prefix": "notes/n1", "fields": { "team_id": "t1" } })
    );
    assert_eq!(spec.uploaded()["uploaded"]["path"], "notes/n1/deps.zip");
    assert_eq!(operation_id(r#"{"operationId":"op-1"}"#).unwrap(), "op-1");
    assert!(operation_id(r#"{"operationId":"../x"}"#).is_err() && operation_id("{}").is_err());
  }

  #[test]
  fn an_operations_status_says_when_to_go_on() {
    assert_eq!(settled(&json!({ "status": "Running" }), Want::Url), None);
    assert_eq!(settled(&json!({ "status": "Running", "signedUrl": "http://localhost:7171/.rayfin-local/storage/o/1" }), Want::Url), Some(Ok(())));
    assert_eq!(settled(&json!({ "status": "Succeeded" }), Want::Done), Some(Ok(())));
    let failed = settled(&json!({ "status": "Failed", "errorCode": "Conflict", "errorMessage": "deps.zip already exists." }), Want::Done);
    let (status, body) = failed.unwrap().unwrap_err();
    assert_eq!(status, 400);
    assert!(body.contains("Conflict") && body.contains("already exists"));
    assert!(settled(&json!({ "status": "Succeeded" }), Want::Url).unwrap().is_err(), "no address to put it at");
  }
}
