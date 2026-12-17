//! The Ask agent's tools. Each one reports itself in the work log as it runs
//! (its own step, by the call's id), and every app read is added to the
//! answer's sources.
//!
//! - `ask_find_apps` shortlists apps for a question by the words they share.
//! - `ask_app_schema` gives an app's entities (with their exact query names),
//!   functions and connectors, how to read them, and the code files that read
//!   them ([`code::map`]).
//! - `ask_search_app_code` and `ask_read_app_code` search and read an app's
//!   own code and settings ([`code`]): how the app itself reads and calculates
//!   what it shows, which points at the queries, fields and measures with an
//!   answer, and what it runs on. A search without an app searches every app,
//!   for which apps use something.
//! - `ask_query_app` sends one GraphQL query to an app's data API, or to a SQL
//!   connector's, once [`gate::read_only`] lets it through.
//! - `ask_query_semantic_model` runs DAX on a semantic model connector
//!   (`executeQuery`, which only reads).
//! - `ask_run_app_function` runs a function, or another connector operation,
//!   once the user approves that very call ([`approvals`]).
//! - `ask_change_app_data` adds, changes or deletes an app's own data with
//!   one GraphQL mutation ([`gate::one_change`]), once the user approves that
//!   very change. An approved call goes only where its approval said
//!   ([`source::approved`]).
//! - `ask_find_app_files`, `ask_show_file` and `ask_show_web_file` find and
//!   show pictures, audio, video and documents in the answer ([`media`]), and
//!   `ask_show_chart` draws a chart of rows it read ([`chart`]).
//! - `ask_read_attached_file` reads the text of a file the user attached
//!   ([`uploads`]), and `ask_upload_file_to_app` puts one into an app's
//!   storage folder ([`storage`]), once the user approves that very upload.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use github_copilot_sdk::tool::ToolHandler;
use github_copilot_sdk::types::ToolInvocation;
use github_copilot_sdk::{Error as SdkError, Tool, ToolResult};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tauri::AppHandle;

use super::code::{self, CodeMap, Excerpt, Search};
use super::deployment::{self, Deployment};
use super::facts::{clip, Connector, Entity, Field, READ_OPERATION};
use super::index::{self, Entry};
use super::media::{self, MediaKind, Target};
use super::rank::Doc;
use super::settings::{self, Settings};
use super::source::{self, Plan, Reply, Route};
use super::storage::{self, UploadSpec};
use super::uploads::{self, AskFile};
use super::{approvals, chart, gate, prompt};
use super::{
  AppState, ApprovalOutcome, AskApproval, AskAttachment, AskCover, AskEvent, AskSource, DataSource, MediaFrom,
  SetupReason,
};
use crate::services::exec::CancelToken;
use crate::types::{ChatToolCall, ChatToolState, StudioProject};

pub const FIND_APPS_TOOL: &str = "ask_find_apps";
pub const APP_SCHEMA_TOOL: &str = "ask_app_schema";
pub const SEARCH_CODE_TOOL: &str = "ask_search_app_code";
pub const READ_CODE_TOOL: &str = "ask_read_app_code";
pub const QUERY_APP_TOOL: &str = "ask_query_app";
pub const QUERY_MODEL_TOOL: &str = "ask_query_semantic_model";
pub const RUN_FUNCTION_TOOL: &str = "ask_run_app_function";
pub const CHANGE_DATA_TOOL: &str = "ask_change_app_data";
pub const FIND_FILES_TOOL: &str = "ask_find_app_files";
pub const SHOW_FILE_TOOL: &str = "ask_show_file";
pub const SHOW_WEB_FILE_TOOL: &str = "ask_show_web_file";
pub const CHART_TOOL: &str = "ask_show_chart";
pub const READ_FILE_TOOL: &str = "ask_read_attached_file";
pub const UPLOAD_TOOL: &str = "ask_upload_file_to_app";

/// The most an answer shows.
const MAX_ATTACHMENTS: usize = 12;
/// What a show tool tells the agent to do with what it returns.
const PLACE: &str = "Put `markdown` on a line of its own where this belongs in your answer, exactly as it is. Don't \
                     link to the file as well.";

/// The most of an app's answer the agent reads at once.
const RESULT_CHARS: usize = 24_000;
/// Apps the find tool returns.
const FOUND_APPS: usize = 6;
/// Apps named when nothing matches.
const ALL_APPS_LISTED: usize = 40;
/// Code files the schema names as reading data.
const MAPPED_FILES: usize = 40;
/// What a search of every app returns: the apps, and the files and lines of each.
const SEARCH_ALL_APPS: usize = 12;
const SEARCH_ALL_FILES: usize = 3;
const SEARCH_ALL_LINES: usize = 2;
const MAX_DAX: usize = 20_000;
const MAX_INPUT: usize = 20_000;
/// The most mutations one approved change makes.
const MAX_CHANGES: usize = 10;
/// What the work log shows of a query.
const STEP_COMMAND_CHARS: usize = 4_000;
const STEP_OUTPUT_CHARS: usize = 600;
/// What the work log shows of why an app's answer failed.
const ERROR_LINE_CHARS: usize = 240;

const HOW_TO_READ: &str = "The data API is GraphQL in the style of Data API builder. Each entity has a list query, \
named `query` above:\n\
{ orders(filter: { status: { eq: \"open\" } }, orderBy: { createdAt: DESC }, first: 20) { items { id total \
customer { name } lines { items { quantity } } } endCursor hasNextPage } }\n\
- Filters: eq, neq, gt, gte, lt, lte, contains, notContains, startsWith, endsWith, in, isNull; combine with \
and: [ … ] and or: [ … ]. Filter on a relation's foreign key field (such as customer_id), not on the relation itself.\n\
- orderBy: { field: ASC } or DESC. Paging: first (100 rows by default) and after: \"<endCursor>\".\n\
- A relation to one is an object ({ name }); a relation to many is a list ({ items { … } }).\n\
- Totals: { orders(filter: { … }) { groupBy(fields: [status]) { fields { status } aggregations { \
total: sum(field: total) orders: count(field: total) } } } }. Leave out (fields: …) and fields { … } to total \
everything. Aggregations are sum, avg, min, max and count, and each takes a number field only: never an id, text, \
date or yes/no field. count(field: f) counts the rows where number field f has a value. A groupBy goes alone: no \
items, first, after or orderBy beside it.\n\
- To count rows without a number field, page through them selecting one short field, first: 100 at a time, and \
add up the items. totalCount is never filled in.\n\
- Dates are ISO 8601 strings, such as \"2026-01-31T00:00:00Z\".\n\
- Read several entities in one query with aliases: { open: orders(filter: { … }) { items { id } } recent: \
customers(first: 5) { items { name } } }.\n\
- An app's code reads its data with Rayfin's client, which sends these same queries: \
client.data.Order.select(['id', 'total']).where({ status: { eq: 'open' } }).orderBy({ createdAt: 'desc' }).first(20) \
is { orders(filter: { status: { eq: \"open\" } }, orderBy: { createdAt: DESC }, first: 20) { items { id total } } }, \
and client.data.Order.where({ … }).groupBy(['status']).aggregate({ total: { sum: 'total' } }) is { orders(filter: { … \
}) { groupBy(fields: [status]) { fields { status } aggregations { total: sum(field: total) } } } }.\n\
Introspection is off: use the fields listed here. A SQL source connector's entities are read the same way, with \
`connector` set.";

const HOW_TO_CHANGE: &str = "Add, change or delete an entity's rows with one GraphQL mutation, with \
ask_change_app_data, once you've read what you change. An entity's mutations are create, update and delete plus its \
name:\n\
- Add: mutation { createTask(item: { title: \"Pick up the car\", done: false }) { id title } }\n\
- Change: mutation { updateTask(id: \"<id>\", item: { done: true }) { id done } }. Only the fields in item change.\n\
- Delete: mutation { deleteTask(id: \"<id>\") { id } }\n\
- Set a relation to one with its foreign key field, the relation's name plus _id: project_id: \"<id>\".\n\
- Leave out id when adding: the app makes it. Give every field that isn't optional, as the app's own code does when \
it adds one (a date as an ISO 8601 string, such as the current time for a createdAt the code fills in).\n\
- A field that holds who owns a row, such as owner_id, which the app's code fills with the signed-in user's id, \
takes the userId that the app's answers carry.\n\
- Several changes go in one mutation with aliases (a: createTask(…) { id } b: createTask(…) { id }), and the user \
approves them together.";

const HOW_TO_UPLOAD: &str = "Put a file the user attached into one of these folders with ask_upload_file_to_app, \
which the user approves first. Read how the app's own code uploads to the folder first (search its code for the \
folder's class, or for upload): the name it gives the file (`name`; often the file's own name, or an id it makes), \
the folders before the name (`prefix`, such as notes/<id>; a path such as `${user.id}/${name}` in the code is the \
prefix and the name), and the fields it stores with it (`fields`, such as the row it belongs to; who added it is \
filled in by the app). Where the code uses the signed-in user's id (session.user.id), use the userId that the app's \
answers carry: read its data first to get it. When its code also adds a row that points at the file, add it with \
ask_change_app_data after the upload, with the values its code uses.";

pub type Emit = Arc<dyn Fn(AskEvent) + Send + Sync>;

/// An app the agent can read: its project, what Ask knows of it, where its
/// data is read, and what its settings say it runs on.
pub struct Known {
  pub project: StudioProject,
  pub entry: Entry,
  pub state: AppState,
  pub reason: Option<SetupReason>,
  pub deployment: Option<Deployment>,
  pub settings: Settings,
}

impl Known {
  pub fn new(project: StudioProject, entry: Entry) -> Known {
    let dir = PathBuf::from(&project.path);
    let deployment = deployment::published(&dir);
    let (state, reason) = index::state_of(&entry, deployment.as_ref());
    let settings = settings::read(&dir);
    Known { project, entry, state, reason, deployment, settings }
  }

  /// What the app is matched on.
  pub fn doc(&self) -> Doc<'_> {
    fn strs(items: Option<&Vec<String>>) -> Vec<&str> {
      items.map(|i| i.iter().map(String::as_str).collect()).unwrap_or_default()
    }
    let facts = &self.entry.facts;
    let summary = self.entry.summary.as_ref();
    let mut keywords = strs(summary.map(|s| &s.keywords));
    keywords.extend(self.settings.keywords());
    Doc {
      name: &self.project.name,
      summary: summary.map(|s| s.text.as_str()),
      keywords,
      questions: strs(summary.map(|s| &s.questions)),
      entities: facts
        .entities
        .iter()
        .chain(facts.connectors.iter().flat_map(|c| c.entities.iter()))
        .map(|e| e.name.as_str())
        .collect(),
      fields: facts.entities.iter().flat_map(|e| e.fields.iter().map(|f| f.name.as_str())).collect(),
      functions: facts.functions.iter().map(|f| f.name.as_str()).collect(),
      connectors: facts.connectors.iter().map(|c| c.name.as_str()).collect(),
    }
  }
}

/// What one question's tools share.
pub struct Turn {
  pub app: AppHandle,
  pub emit: Emit,
  pub token: CancelToken,
  pub known: Vec<Known>,
  /// The files the user attached in the conversation: the only ones the
  /// agent reads or puts into an app.
  pub files: Vec<AskFile>,
  sources: Mutex<Vec<AskSource>>,
  steps: Mutex<HashMap<String, ChatToolCall>>,
  attachments: Mutex<Vec<AskAttachment>>,
  /// The web addresses the apps' answers and code named.
  seen: Mutex<HashSet<String>>,
}

fn now_ms() -> f64 {
  chrono::Utc::now().timestamp_millis() as f64
}

impl Turn {
  pub fn new(app: AppHandle, emit: Emit, token: CancelToken, known: Vec<Known>, files: Vec<AskFile>) -> Turn {
    Turn {
      app,
      emit,
      token,
      known,
      files,
      sources: Mutex::default(),
      steps: Mutex::default(),
      attachments: Mutex::default(),
      seen: Mutex::default(),
    }
  }

  /// An attached file, by its id, or by its name when only one has it.
  fn file(&self, wanted: &str) -> Result<&AskFile, String> {
    find_file(&self.files, wanted)
  }

  /// The apps the answer read, in the order first read.
  pub fn sources(&self) -> Vec<AskSource> {
    self.sources.lock().unwrap_or_else(|e| e.into_inner()).clone()
  }

  /// What the answer shows, in the order shown.
  pub fn attachments(&self) -> Vec<AskAttachment> {
    self.attachments.lock().unwrap_or_else(|e| e.into_inner()).clone()
  }

  /// Show `attachment` in the answer, unless it shows the most it can.
  fn attach(&self, attachment: AskAttachment) -> Result<(), String> {
    let mut all = self.attachments.lock().unwrap_or_else(|e| e.into_inner());
    if all.len() >= MAX_ATTACHMENTS {
      return Err(format!("An answer shows {MAX_ATTACHMENTS} things at most: show the ones that matter most."));
    }
    all.push(attachment.clone());
    drop(all);
    (self.emit)(AskEvent::Attachment { attachment });
    Ok(())
  }

  /// Remember the web addresses in what an app returned, or in its code.
  fn saw(&self, text: &str) {
    self.seen.lock().unwrap_or_else(|e| e.into_inner()).extend(urls_in(text));
  }

  /// Whether an app's answer or code named `url`.
  fn seen(&self, url: &str) -> bool {
    self.seen.lock().unwrap_or_else(|e| e.into_inner()).contains(url)
  }

  fn record(&self, known: &Known, route: &Route, reply: &Reply) {
    let connector = route.connector().map(str::to_string);
    let source = AskSource {
      project_id: known.project.id.clone(),
      name: known.project.name.clone(),
      source: reply.source,
      fallback: reply.fallback && connector.is_none(),
      connector,
      hosting_url: if reply.source == DataSource::Published {
        known.deployment.as_ref().and_then(|d| d.hosting_url.clone())
      } else {
        None
      },
    };
    let mut sources = self.sources.lock().unwrap_or_else(|e| e.into_inner());
    if !sources.iter().any(|s| s.same(&source)) {
      sources.push(source.clone());
      drop(sources);
      (self.emit)(AskEvent::Source { source });
    }
  }

  /// Show a step starting in the work log.
  fn begin(&self, id: &str, name: &str, title: String, command: Option<String>) {
    let tool = ChatToolCall {
      id: id.to_string(),
      name: name.to_string(),
      title,
      state: ChatToolState::Running,
      command: command.map(|c| clip_block(&c, STEP_COMMAND_CHARS)),
      started_at: Some(now_ms()),
      ..Default::default()
    };
    self.steps.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), tool.clone());
    (self.emit)(AskEvent::Activity { tool });
  }

  /// Show a step ending.
  fn end(&self, id: &str, ok: bool, output: Option<String>) {
    let tool = {
      let mut steps = self.steps.lock().unwrap_or_else(|e| e.into_inner());
      let Some(tool) = steps.get_mut(id) else { return };
      tool.state = if ok { ChatToolState::Success } else { ChatToolState::Error };
      tool.output = output.map(|o| clip_block(&o, STEP_OUTPUT_CHARS));
      tool.ended_at = Some(now_ms());
      tool.clone()
    };
    (self.emit)(AskEvent::Activity { tool });
  }
}

/// The https addresses in `text`, as an app's answer or code writes them.
fn urls_in(text: &str) -> Vec<String> {
  static URL: OnceLock<regex::Regex> = OnceLock::new();
  let url = URL.get_or_init(|| regex::Regex::new(r#"https://[^\s"'<>\\`)\]]+"#).unwrap());
  url.find_iter(text).take(2_000).map(|found| found.as_str().trim_end_matches(['.', ',', ';']).to_string()).collect()
}

/// `text` cut to `chars` characters, keeping its lines.
fn clip_block(text: &str, chars: usize) -> String {
  let mut out: String = text.chars().take(chars).collect();
  if out.len() < text.len() {
    out.push('…');
  }
  out
}

fn failure(message: impl Into<String>) -> ToolResult {
  ToolResult::Text(json!({ "error": message.into() }).to_string())
}

/// An attached file among `files`, by its id, or by its name when only one has it.
fn find_file<'a>(files: &'a [AskFile], wanted: &str) -> Result<&'a AskFile, String> {
  let wanted = wanted.trim().trim_matches('`').trim_matches('"');
  if files.is_empty() {
    return Err("The user hasn't attached any files to this conversation.".into());
  }
  if let Some(file) = files.iter().find(|f| f.id == wanted) {
    return Ok(file);
  }
  let named: Vec<&AskFile> = files.iter().filter(|f| f.name.eq_ignore_ascii_case(wanted)).collect();
  match named.as_slice() {
    [file] => Ok(file),
    [] => Err(format!(
      "No file {wanted:?} is attached. The files attached are: {}.",
      files.iter().map(|f| format!("{} (`{}`)", f.name, f.id)).collect::<Vec<_>>().join(", ")
    )),
    _ => Err(format!("Several files are named {wanted:?}: give the one's file id.")),
  }
}

/// The app the agent means: by id, else by its name, else by part of its name
/// when only one app has it.
pub fn find_app<'a>(known: &'a [Known], app: &str) -> Result<&'a Known, String> {
  let wanted = app.trim().trim_matches('`').trim();
  if let Some(found) = known.iter().find(|k| k.project.id == wanted) {
    return Ok(found);
  }
  let named: Vec<&Known> = known.iter().filter(|k| k.project.name.eq_ignore_ascii_case(wanted)).collect();
  if named.len() == 1 {
    return Ok(named[0]);
  }
  let lower = wanted.to_lowercase();
  let partly: Vec<&Known> =
    known.iter().filter(|k| !lower.is_empty() && k.project.name.to_lowercase().contains(&lower)).collect();
  match partly.as_slice() {
    [one] => Ok(one),
    [] => Err(format!("No app is called {wanted:?}. Use an app id from the catalog, or call {FIND_APPS_TOOL}.")),
    many => Err(format!(
      "Several apps match {wanted:?}: {}. Use an app id.",
      many.iter().map(|k| format!("{} (`{}`)", k.project.name, k.project.id)).collect::<Vec<_>>().join(", ")
    )),
  }
}

/* ---------------------------------- find ---------------------------------- */

fn brief(known: &Known) -> Value {
  let facts = &known.entry.facts;
  let mut out = json!({
    "app": known.project.id,
    "name": known.project.name,
    "reads": prompt::reads(known.state, known.reason),
    "summary": known.entry.summary.as_ref().map(|s| s.text.clone()),
    "entities": facts.entities.iter().chain(facts.connectors.iter().flat_map(|c| c.entities.iter())).map(|e| e.name.clone()).collect::<Vec<_>>(),
    "functions": facts.functions.iter().map(|f| f.name.clone()).collect::<Vec<_>>(),
    "connectors": facts.connectors.iter().map(|c| format!("{} ({})", c.name, c.kind)).collect::<Vec<_>>(),
  });
  if let Some(line) = known.settings.line() {
    out["settings"] = json!(line);
  }
  out
}

/// The apps that fit `query` best, for the agent, and how many there are.
pub fn find_apps(known: &[Known], query: &str) -> (Value, usize) {
  let found: Vec<&Known> =
    prompt::ranked(known, query).into_iter().filter(|(_, score)| *score > 0.0).take(FOUND_APPS).map(|(k, _)| k).collect();
  if found.is_empty() {
    let all: Vec<String> =
      known.iter().take(ALL_APPS_LISTED).map(|k| format!("{} (`{}`)", k.project.name, k.project.id)).collect();
    return (
      json!({
        "apps": [],
        "note": "No app's name, summary or data model has these words. Try other words, or look at an app's data model. The apps are:",
        "all": all,
      }),
      0,
    );
  }
  let count = found.len();
  (json!({ "apps": found.into_iter().map(brief).collect::<Vec<_>>() }), count)
}

/* --------------------------------- schema --------------------------------- */

fn field_text(field: &Field) -> String {
  let mut text = match &field.to {
    Some(to) => format!("{}: {} {to}", field.name, if field.many { "many" } else { "one" }),
    None => format!("{}: {}", field.name, field.kind),
  };
  if !field.values.is_empty() {
    text.push_str(&format!(" ({})", field.values.join(" | ")));
  }
  if field.optional {
    text.push_str(", optional");
  }
  text
}

fn entity_json(entity: &Entity) -> Value {
  let mut out = json!({
    "name": entity.name,
    "query": entity.root,
    "fields": entity.fields.iter().map(field_text).collect::<Vec<_>>(),
  });
  if let Some(access) = &entity.access {
    out["access"] = json!(access);
  }
  out
}

fn connector_json(connector: &Connector) -> Value {
  let read = if connector.is_semantic_model() {
    format!("DAX, with {QUERY_MODEL_TOOL}")
  } else if connector.has_graphql() {
    format!("GraphQL, with {QUERY_APP_TOOL} and connector = \"{}\"", connector.name)
  } else {
    format!("only through its operations, each approved by the user, with {RUN_FUNCTION_TOOL}")
  };
  let mut out = json!({ "name": connector.name, "type": connector.kind, "read": read });
  if !connector.operations.is_empty() {
    out["operations"] = json!(connector.operations);
  }
  if !connector.entities.is_empty() {
    out["entities"] = json!(connector.entities.iter().map(entity_json).collect::<Vec<_>>());
  }
  out
}

/// Where the app's own code reads and calculates its data, for the schema.
fn code_json(code: &CodeMap) -> Option<Value> {
  if code.files == 0 {
    return None;
  }
  let mut out = json!({
    "files": code.files,
    "how": format!(
      "The app's own code shows how it reads and calculates what it shows. Search it with {SEARCH_CODE_TOOL}, and \
       read a file with {READ_CODE_TOOL}."
    ),
  });
  if !code.uses.is_empty() {
    out["readData"] = json!(code.uses.iter().take(MAPPED_FILES).collect::<Vec<_>>());
    if code.uses.len() > MAPPED_FILES {
      out["moreFilesReadData"] = json!(code.uses.len() - MAPPED_FILES);
    }
  }
  Some(out)
}

/// What the app's settings say it runs on, for the schema.
fn settings_json(settings: &Settings) -> Option<Value> {
  let file = settings.file?;
  let mut out = json!({ "file": file, "services": settings.services });
  if let Some(database) = &settings.database {
    out["database"] = json!(database.describe());
  }
  out["how"] = json!(format!(
    "{file} has the rest of the app's settings, such as its sign-in, hosting and connectors, and its package.json \
     files the libraries it uses: search and read them with {SEARCH_CODE_TOOL} and {READ_CODE_TOOL}."
  ));
  Some(out)
}

/// What the agent needs to read an app, with `code`, the app's [`code::map`],
/// and `storage`, the folders it keeps files in.
pub fn schema(known: &Known, code: Option<&CodeMap>, storage: &[storage::Folder]) -> Value {
  let facts = &known.entry.facts;
  let own = |entity: &Entity| {
    let mut out = entity_json(entity);
    out["mutations"] = json!(["create", "update", "delete"].map(|verb| format!("{verb}{}", entity.name)));
    out
  };
  let mut out = json!({
    "app": known.project.id,
    "name": known.project.name,
    "reads": prompt::reads(known.state, known.reason),
    "entities": facts.entities.iter().map(own).collect::<Vec<_>>(),
  });
  if let Some(summary) = &known.entry.summary {
    out["summary"] = json!(summary.text);
  }
  if let Some(settings) = settings_json(&known.settings) {
    out["settings"] = settings;
  }
  if !facts.functions.is_empty() {
    out["functions"] = json!(facts
      .functions
      .iter()
      .map(|f| json!({ "name": f.name, "handler": f.signature }))
      .collect::<Vec<_>>());
    out["functionInput"] = json!(
      "A function's input is a JSON object with a property for each of its handler's parameters, leaving out the \
       RayfinContext one. It runs only once the user approves the call."
    );
  }
  if !facts.connectors.is_empty() {
    out["connectors"] = json!(facts.connectors.iter().map(connector_json).collect::<Vec<_>>());
  }
  if !facts.entities.is_empty() || facts.connectors.iter().any(Connector::has_graphql) {
    out["howToRead"] = json!(HOW_TO_READ);
  }
  if !facts.entities.is_empty() {
    out["howToChange"] = json!(HOW_TO_CHANGE);
  }
  if !storage.is_empty() {
    out["storage"] = json!(storage
      .iter()
      .map(|folder| {
        let mut out = json!({ "folder": folder.folder, "class": folder.class, "declaredIn": folder.file });
        if let Some(max) = folder.max_size {
          out["maxBytes"] = json!(max);
        }
        out
      })
      .collect::<Vec<_>>());
    out["howToUpload"] = json!(HOW_TO_UPLOAD);
  }
  if let Some(code) = code.and_then(code_json) {
    out["code"] = code;
  }
  out
}

/// A search of an app's code, for the agent.
fn search_report(name: &str, search: &Search) -> String {
  if search.terms.is_empty() {
    return "Give the words to look for, such as the names of the entities, fields, tables or measures the question \
            is about."
      .into();
  }
  let words = search.terms.iter().map(|term| format!("\"{term}\"")).collect::<Vec<_>>().join(", ");
  if search.found.is_empty() {
    return format!(
      "None of {name}'s {} code files has {words}. Try other words: the names of the entities, fields, tables or \
       measures the question is about, or words the app's pages show.",
      search.searched
    );
  }
  let mut out = format!("{} of {name}'s {} code files have some of {words}, the best first:\n", search.matched, search.searched);
  for found in &search.found {
    out.push_str(&format!("\n{} ({} of {} words, on {} lines)\n", found.path, found.words, search.terms.len(), found.hits));
    for (number, line) in &found.lines {
      out.push_str(&format!("{number:>5}| {line}\n"));
    }
  }
  if search.matched > search.found.len() {
    out.push_str(&format!("\nAnd {} more files.\n", search.matched - search.found.len()));
  }
  out.push_str(&format!("\nRead a file with {READ_CODE_TOOL} to see the code around these lines."));
  out
}

/// Whether a search's `app` means every app: none given, or `*` or `all`.
fn every_app(app: &str) -> bool {
  let app = app.trim().trim_matches('`').trim().to_ascii_lowercase();
  app.is_empty() || matches!(app.as_str(), "*" | "all" | "all apps" | "every app")
}

/// The most words one file of a search has.
fn best_words(search: &Search) -> usize {
  search.found.first().map_or(0, |found| found.words)
}

/// Searches of every app's code and settings, for the agent: the apps with the
/// most of the words first, a few of each one's files and lines, and how many
/// apps have any.
fn search_all_report(results: &[(&Known, Search)]) -> (String, usize) {
  let Some(terms) = results.iter().map(|(_, search)| &search.terms).find(|terms| !terms.is_empty()) else {
    return ("Give the words to look for, such as the name of a library, a setting or an API.".into(), 0);
  };
  let words = terms.iter().map(|term| format!("\"{term}\"")).collect::<Vec<_>>().join(", ");
  let mut hits: Vec<&(&Known, Search)> = results.iter().filter(|(_, search)| search.matched > 0).collect();
  hits.sort_by(|a, b| {
    best_words(&b.1)
      .cmp(&best_words(&a.1))
      .then(b.1.matched.cmp(&a.1.matched))
      .then(a.0.project.name.cmp(&b.0.project.name))
  });
  let matched = hits.len();
  if matched == 0 {
    return (
      format!(
        "None of the {} apps has {words} in its code or settings. Try other words, such as another name for it.",
        results.len()
      ),
      0,
    );
  }
  let mut out =
    format!("{matched} of the {} apps have some of {words} in their code or settings, the best first:\n", results.len());
  for (known, search) in hits.iter().take(SEARCH_ALL_APPS) {
    let files = if search.matched == 1 { "1 file".to_string() } else { format!("{} files", search.matched) };
    out.push_str(&format!("\n{} (app id `{}`): {files}\n", known.project.name, known.project.id));
    for found in search.found.iter().take(SEARCH_ALL_FILES) {
      out.push_str(&format!("  {} ({} of {} words)\n", found.path, found.words, terms.len()));
      for (number, line) in found.lines.iter().take(SEARCH_ALL_LINES) {
        out.push_str(&format!("  {number:>5}| {line}\n"));
      }
    }
  }
  if matched > SEARCH_ALL_APPS {
    let rest: Vec<String> =
      hits[SEARCH_ALL_APPS..].iter().map(|(known, _)| format!("{} (`{}`)", known.project.name, known.project.id)).collect();
    out.push_str(&format!("\nAnd {} more apps: {}.\n", rest.len(), rest.join(", ")));
  }
  out.push_str(&format!(
    "\nA word in a file isn't always a use: check the lines. Search one app with its `app` to see more of its \
     matches, and read a file with {READ_CODE_TOOL}."
  ));
  (out, matched)
}

/// Search every app's code and settings for `query`, as one step of the work log.
async fn search_every_app(turn: &Turn, id: &str, query: &str) -> ToolResult {
  turn.begin(id, SEARCH_CODE_TOOL, t!("assist.ask.step.searchAllCode", query = clip(&search_words(query), 60)), None);
  let dirs: Vec<PathBuf> = turn.known.iter().map(|known| PathBuf::from(&known.project.path)).collect();
  let wanted = query.to_string();
  let searches = tokio::task::spawn_blocking(move || dirs.iter().map(|dir| code::search(dir, &wanted)).collect::<Vec<_>>())
    .await
    .unwrap_or_default();
  let results: Vec<(&Known, Search)> = turn.known.iter().zip(searches).collect();
  let (report, matched) = search_all_report(&results);
  let line = if matched > 0 { t!("assist.ask.step.codeApps", count = matched) } else { t!("assist.ask.step.codeAppsNone") };
  turn.end(id, true, Some(line));
  turn.saw(&report);
  ToolResult::Text(report)
}

/// Lines of an app's code file, for the agent.
fn excerpt_report(excerpt: &Excerpt) -> String {
  if excerpt.total == 0 {
    return format!("{} is empty.", excerpt.path);
  }
  let mut out =
    format!("{}, lines {}–{} of {}:\n{}", excerpt.path, excerpt.from, excerpt.to, excerpt.total, excerpt.text);
  if excerpt.to < excerpt.total {
    out.push_str(&format!("\nThe rest: call {READ_CODE_TOOL} with from_line {}.", excerpt.to + 1));
  }
  out
}

/// The words of a code search as the work log shows them: its phrases and
/// other words, between commas instead of the model's quotes.
fn search_words(query: &str) -> String {
  let query = query.replace(['“', '”'], "\"");
  let mut words: Vec<String> = Vec::new();
  for (i, part) in query.split('"').enumerate() {
    if i % 2 == 1 {
      let phrase = part.split_whitespace().collect::<Vec<_>>().join(" ");
      words.extend((!phrase.is_empty()).then_some(phrase));
    } else {
      words.extend(part.split_whitespace().map(str::to_string));
    }
  }
  words.join(", ")
}

/// A whole number the model may send as a number or as text.
fn number(value: Option<&Value>) -> Option<usize> {
  match value? {
    Value::Number(n) => n.as_u64().and_then(|n| usize::try_from(n).ok()),
    Value::String(s) => s.trim().parse().ok(),
    _ => None,
  }
}

/* --------------------------------- results --------------------------------- */

fn json_len(value: &Value) -> usize {
  serde_json::to_string(value).map(|s| s.len()).unwrap_or(0)
}

fn escape_pointer(key: &str) -> String {
  key.replace('~', "~0").replace('/', "~1")
}

/// The list in `value` (by JSON pointer) that takes up the most room, of those
/// with more than one item.
fn longest_list(value: &Value, at: &str, best: &mut Option<(String, usize, usize)>) {
  match value {
    Value::Array(items) => {
      if items.len() > 1 {
        let size = json_len(value);
        if best.as_ref().is_none_or(|(_, _, s)| size > *s) {
          *best = Some((at.to_string(), items.len(), size));
        }
      }
      for (i, item) in items.iter().enumerate() {
        longest_list(item, &format!("{at}/{i}"), best);
      }
    }
    Value::Object(map) => {
      for (key, item) in map {
        longest_list(item, &format!("{at}/{}", escape_pointer(key)), best);
      }
    }
    _ => {}
  }
}

/// `value`, with its longest lists halved until it fits in `limit` characters
/// of JSON; each shortened list ends with how many items it left out. Whether
/// anything was left out.
pub fn fit(mut value: Value, limit: usize) -> (Value, bool) {
  let mut originals: HashMap<String, usize> = HashMap::new();
  for _ in 0..64 {
    if json_len(&value) <= limit {
      break;
    }
    let mut best = None;
    longest_list(&value, "", &mut best);
    let Some((pointer, length, _)) = best else { break };
    originals.entry(pointer.clone()).or_insert(length);
    if let Some(items) = value.pointer_mut(&pointer).and_then(Value::as_array_mut) {
      items.truncate((length / 2).max(1));
    }
  }
  let cut = !originals.is_empty();
  for (pointer, original) in &originals {
    if let Some(items) = value.pointer_mut(pointer).and_then(Value::as_array_mut) {
      let left = original.saturating_sub(items.len());
      if left > 0 {
        items.push(json!(format!("…and {left} more, left out")));
      }
    }
  }
  if json_len(&value) > limit + limit / 10 {
    let text = serde_json::to_string(&value).unwrap_or_default();
    return (json!(clip_block(&text, limit)), true);
  }
  (value, cut)
}

/// GraphQL errors in an answer, if it has any.
fn graphql_errors(answer: &Value) -> Option<&Value> {
  answer.get("errors").filter(|e| e.as_array().is_some_and(|a| !a.is_empty()))
}

/// What a failed answer says went wrong, for the work log: its first GraphQL
/// error, another error body's message, or else its HTTP status.
fn failure_line(status: u16, answer: Option<&Value>) -> String {
  let said = answer.and_then(|answer| {
    let first = graphql_errors(answer).and_then(|errors| errors.get(0)).and_then(|error| error.get("message"));
    [first, answer.get("message"), answer.pointer("/error/message"), answer.get("error")]
      .into_iter()
      .flatten()
      .find_map(Value::as_str)
  });
  match said {
    Some(message) if !message.trim().is_empty() => clip(message, ERROR_LINE_CHARS),
    _ => format!("HTTP {status}"),
  }
}

/// The rows a GraphQL answer holds, counted across its lists of `items`.
fn rows(value: &Value) -> usize {
  match value {
    Value::Object(map) => map
      .iter()
      .map(|(key, item)| if key == "items" { item.as_array().map_or(0, Vec::len) } else { rows(item) })
      .sum(),
    Value::Array(items) => items.iter().map(rows).sum(),
    _ => 0,
  }
}

/// Where an answer came from, for the agent. A connector's data is in Fabric
/// whichever way the app was read.
fn from_text(route: &Route, reply: &Reply) -> String {
  match (route.connector(), reply.source) {
    (Some(connector), DataSource::Published) => {
      format!("the {connector} connector's data in Microsoft Fabric, read as the user through the published app")
    }
    (Some(connector), DataSource::Local) => format!(
      "the {connector} connector's data in Microsoft Fabric, read through the app's local backend on this computer: \
       the same data the published app reads, not local data"
    ),
    (None, DataSource::Published) => "its published app in Fabric".into(),
    (None, DataSource::Local) => "its local data on this computer".into(),
  }
}

/// Where an answer came from, for the work log.
fn from_line(route: &Route, reply: &Reply) -> String {
  match (route.connector(), reply.source) {
    (Some(connector), DataSource::Published) => t!("assist.ask.step.fromConnectorPublished", connector = connector),
    (Some(connector), DataSource::Local) => t!("assist.ask.step.fromConnectorLocal", connector = connector),
    (None, DataSource::Published) => t!("assist.ask.step.fromPublished"),
    (None, DataSource::Local) if reply.fallback => t!("assist.ask.step.fromLocalFallback"),
    (None, DataSource::Local) => t!("assist.ask.step.fromLocal"),
  }
}

/// What the agent reads of an app's answer to a call of `route`, and a line
/// for the work log.
fn report(known: &Known, route: &Route, reply: &Reply) -> (String, bool, String) {
  let mut out = Map::new();
  out.insert("app".into(), json!(known.project.name));
  out.insert("from".into(), json!(from_text(route, reply)));
  if let (Route::Graphql, Some(id)) = (route, &reply.user_id) {
    out.insert("userId".into(), json!(id));
  }
  if !reply.notes.is_empty() {
    out.insert("notes".into(), json!(reply.notes));
  }
  out.insert("status".into(), json!(reply.status));
  let parsed: Option<Value> = serde_json::from_str(&reply.body).ok();
  let failed = reply.status >= 400 || parsed.as_ref().and_then(graphql_errors).is_some();
  let mut line = from_line(route, reply);
  match parsed {
    Some(answer) => {
      if failed {
        line = format!("{line} · {}", failure_line(reply.status, Some(&answer)));
      } else {
        let count = rows(&answer);
        if count > 0 {
          line = format!("{line} · {}", t!("assist.ask.step.rows", count = count));
        }
      }
      let (fitted, cut) = fit(answer, RESULT_CHARS);
      out.insert("answer".into(), fitted);
      if cut {
        out.insert(
          "shortened".into(),
          json!("The answer was too long to read at once, so its longest lists were shortened. Read fewer rows or fields, filter, or aggregate."),
        );
      }
    }
    None => {
      if failed {
        line = format!("{line} · {}", failure_line(reply.status, None));
      }
      out.insert("answer".into(), json!(clip_block(&reply.body, RESULT_CHARS)));
    }
  }
  if reply.truncated {
    out.insert("truncated".into(), json!("The app's answer was cut short before you got it."));
  }
  (serde_json::to_string_pretty(&Value::Object(out)).unwrap_or_default(), !failed, line)
}

/* ---------------------------------- tools ---------------------------------- */

/// The Ask agent's tools, sharing `turn`.
pub fn tools(turn: Arc<Turn>) -> Vec<Tool> {
  vec![
    Tool::new(FIND_APPS_TOOL)
      .with_description(
        "Find the user's apps that can answer a question, by the words they share with the question: the apps' \
         names, summaries, entities, fields, functions and connectors. Returns up to 6 apps, best first, each with \
         its app id, where its data is read, and what it holds. Call it when the catalog doesn't clearly name the \
         app, or names it only.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": { "query": { "type": "string", "description": "The question, or the words that matter in it." } },
        "required": ["query"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(FindApps(turn.clone()))),
    Tool::new(APP_SCHEMA_TOOL)
      .with_description(
        "An app's data model: each entity with its exact GraphQL list query and fields, its functions with their \
         handlers' parameters, and its connectors, plus how to read them, and which of the app's code files read \
         them. Call it before you read an app.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": { "app": { "type": "string", "description": "The app id from the catalog (its name works when it's unique)." } },
        "required": ["app"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(AppSchema(turn.clone()))),
    Tool::new(SEARCH_CODE_TOOL)
      .with_description(
        "Search an app's own code and settings for words: its pages, components, services, queries, data model and \
         functions, its rayfin/rayfin.yml (the services it runs, its database as services.data.dialect, its sign-in \
         and hosting) and its package.json files (the libraries it uses); never its dependencies, build output or \
         secrets. Use it to find where the app reads or calculates something: the names of the entities, fields, \
         tables or measures a question is about, words its pages show (such as \"win rate\"), or EVALUATE for its \
         DAX queries. Leave out `app` to search every app at once, to find which apps use something, such as a \
         library, a setting or an API. Put a phrase in double quotes to find it whole. Returns the files with the \
         most of the words, best first, with their matching lines.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id. Leave it out to search every app." },
          "query": { "type": "string", "description": "The words to look for, such as \"win rate\" stage, EVALUATE or postgresql." }
        },
        "required": ["query"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(SearchCode(turn.clone()))),
    Tool::new(READ_CODE_TOOL)
      .with_description(
        "Read one of an app's code or settings files, with numbered lines: a path from the search or from the \
         schema's code or settings, such as rayfin/rayfin.yml (a file name works when only one file has it). \
         Returns up to 250 lines from `from_line`.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "path": { "type": "string", "description": "The file's path, such as src/services/metrics.ts." },
          "from_line": { "type": "integer", "description": "The first line to read, from 1." },
          "lines": { "type": "integer", "description": "How many lines to read, at most 400." }
        },
        "required": ["app", "path"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ReadCode(turn.clone()))),
    Tool::new(QUERY_APP_TOOL)
      .with_description(
        "Read an app's data with one GraphQL query, as the user, from its published app in Fabric (or its local data \
         when it has no published app that Fabricator can sign in to). Queries only: to add, change or delete data, \
         use ask_change_app_data. With `connector`, the query goes to that SQL source connector's GraphQL instead of \
         the app's own data. Returns the app's answer, with long lists shortened, where the data came from, and the \
         user's id in the app (userId).",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "query": { "type": "string", "description": "One GraphQL query, such as { orders(first: 10) { items { id total } } }." },
          "variables": { "type": "object", "description": "The query's variables, if it has any." },
          "connector": { "type": "string", "description": "A SQL source connector's name, to read its tables instead of the app's own data." }
        },
        "required": ["app", "query"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(QueryApp(turn.clone()))),
    Tool::new(QUERY_MODEL_TOOL)
      .with_description(
        "Run a DAX query on one of an app's semantic model connectors (its executeQuery operation, which only \
         reads), as the user. Write a full query that starts with EVALUATE, such as EVALUATE SUMMARIZECOLUMNS(...). \
         Returns the model's rows, with long lists shortened.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "connector": { "type": "string", "description": "The semantic model connector's name." },
          "dax": { "type": "string", "description": "The DAX query." }
        },
        "required": ["app", "connector", "dax"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(QueryModel(turn.clone()))),
    Tool::new(RUN_FUNCTION_TOOL)
      .with_description(
        "Run one of an app's functions, or one of its connector's operations other than a semantic model's query, \
         after the user approves this very call: they see the app, the function, its input and your reason, and \
         choose. Functions can change data or cost money, so use this only when reading can't answer, and never to \
         change something the user didn't ask to change. Give `function`, or `connector` and `operation`.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "function": { "type": "string", "description": "The function's name." },
          "connector": { "type": "string", "description": "A connector's name, with `operation`." },
          "operation": { "type": "string", "description": "The connector operation's name." },
          "input": { "type": "object", "description": "The input: for a function, a property for each of its handler's parameters." },
          "reason": { "type": "string", "description": "Why, in one short sentence the user reads before approving." }
        },
        "required": ["app", "reason"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(RunFunction(turn.clone()))),
    Tool::new(CHANGE_DATA_TOOL)
      .with_description(
        "Add, change or delete an app's own data (its entities' rows) with one GraphQL mutation, after the user \
         approves this very change: they see the app, the mutation, where it runs and your reason, and choose. A \
         published app changes as the user, with the app's own permissions; an app that isn't published changes its \
         local data. Use it only when the user asks for the change. Read first to find the exact rows and ids, \
         change only what they asked, and never delete unless they asked to. The schema's howToChange says how to \
         write the mutation.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "mutation": { "type": "string", "description": "One GraphQL mutation, such as mutation { createTask(item: { title: \"Call Ana\" }) { id title } }." },
          "variables": { "type": "object", "description": "The mutation's variables, if it has any." },
          "reason": { "type": "string", "description": "What changes, in one short sentence the user reads before approving, such as: Adds the task \"Call Ana\"." }
        },
        "required": ["app", "mutation", "reason"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ChangeData(turn.clone()))),
    Tool::new(FIND_FILES_TOOL)
      .with_description(
        "Find an app's own files that can be shown in the answer: pictures, audio, video, PDFs, text (md, txt, csv, \
         json, lrc) and documents (Word, Excel, PowerPoint), by the words in their paths or their kind (cover art, \
         song, video, logo, report). Returns each file's path and kind, and for a file in the app's public folder \
         the path its pages and data use for it (such as /cover-art/x.png). Without `query`, lists the first files, \
         and how many of each kind there are.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "query": { "type": "string", "description": "Words in the files' names or folders, or their kind, such as: neon nights cover." }
        },
        "required": ["app"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(FindFiles(turn.clone()))),
    Tool::new(SHOW_FILE_TOOL)
      .with_description(
        "Show one of an app's own files in the answer: a picture, audio or video to play, a PDF, text or a document. \
         `path` is its path in the project, or the path the app's pages use for it (/images/logo.png, in its public \
         folder). Give audio its `cover`: a picture's path, or an https address. Returns Markdown that places it in \
         your answer.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "path": { "type": "string", "description": "The file's path, such as public/music/neon-nights.mp3 or /cover-art/neon-nights.webp." },
          "title": { "type": "string", "description": "What it is, in a few words: a song's or document's name." },
          "caption": { "type": "string", "description": "A short line under it, such as an artist and album." },
          "cover": { "type": "string", "description": "For audio or video: a picture to show with it, as a path in the app or an https address." }
        },
        "required": ["app", "path"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ShowFile(turn.clone()))),
    Tool::new(SHOW_WEB_FILE_TOOL)
      .with_description(
        "Show a file on the web in the answer: a picture, audio or video to play, a PDF, text or a document, at its \
         full https address, such as one an app's data holds, or its code builds from a base address and a file \
         name. Name `kind` when the address doesn't end in the file's extension. Give audio its `cover`. The user \
         sees which site it's from, and a file whose address no app returned loads only once they ask. Returns \
         Markdown that places it in your answer.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "url": { "type": "string", "description": "The file's full https address." },
          "kind": { "type": "string", "enum": ["image", "audio", "video", "pdf", "text", "document"] },
          "title": { "type": "string", "description": "What it is, in a few words." },
          "caption": { "type": "string", "description": "A short line under it." },
          "app": { "type": "string", "description": "The app id it's from, when one is." },
          "cover": { "type": "string", "description": "For audio or video: a picture to show with it, as a path in the app or an https address." }
        },
        "required": ["url"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ShowWebFile(turn.clone()))),
    Tool::new(READ_FILE_TOOL)
      .with_description(
        "Read the text of a file the user attached to the conversation (a document, spreadsheet, presentation, PDF \
         or text file), with numbered lines: spreadsheets as tab-separated rows under each sheet's name, \
         presentations slide by slide, PDFs page by page. `file` is its file id, or its name. Returns up to 300 lines \
         from `from_line`.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "file": { "type": "string", "description": "The file id from the list of attached files (its name works when it's unique)." },
          "from_line": { "type": "integer", "description": "The first line to read, from 1." },
          "lines": { "type": "integer", "description": "How many lines to read, at most 600." }
        },
        "required": ["file"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ReadFile(turn.clone()))),
    Tool::new(UPLOAD_TOOL)
      .with_description(
        "Put a file the user attached into one of an app's storage folders (the schema's `storage`), as the app's \
         own code uploads files, after the user approves this very upload: they see the file, the app, the folder \
         and path, the fields and your reason, and choose. A published app gets it as the user, with the app's own \
         permissions; an app that isn't published gets it in its local storage. Use it only when the user asks to \
         put the file into the app. Returns where the file went, or why the app refused it.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "app": { "type": "string", "description": "The app id." },
          "file": { "type": "string", "description": "The attached file's id." },
          "folder": { "type": "string", "description": "The storage folder, as the schema names it." },
          "name": { "type": "string", "description": "The file's name in the folder, as the app's code names its files, or its path there (folders/name); the file's own name if left out." },
          "prefix": { "type": "string", "description": "Folders before the name, as the app's code uses them, such as notes/<id>." },
          "content_type": { "type": "string", "description": "The file's type, such as application/pdf, when the app's code sets one; the file's own if left out." },
          "fields": { "type": "object", "description": "The values of the folder's own fields the app's code sets, such as the row it belongs to." },
          "reason": { "type": "string", "description": "What happens, in one short sentence the user reads before approving, such as: Adds the receipt to the March expense report." }
        },
        "required": ["app", "file", "folder", "reason"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(UploadFile(turn.clone()))),
    Tool::new(CHART_TOOL)
      .with_description(
        "Draw a chart in the answer from rows you read: bar, line, area, pie or scatter. `rows` are objects, such as \
         a query's items, or a groupBy's results with their fields and aggregations side by side ({ \"stage\": \
         \"Won\", \"total\": 120 }); `x` names the field with each point's category or date (a number, on a \
         scatter chart), and `y` the field or fields with the numbers, one series each. Bars draw up to 100 \
         categories, a pie 24 slices, lines 1,000 points, and 8 series at most. Draw one when it shows a \
         comparison, a share or a trend better than a table. Returns Markdown that places it in your answer.",
      )
      .with_parameters(json!({
        "type": "object",
        "properties": {
          "title": { "type": "string", "description": "What it shows, such as: Open deals by stage." },
          "type": { "type": "string", "enum": ["bar", "line", "area", "pie", "scatter"] },
          "x": { "type": "string", "description": "The field with each point's category or date (a number, on a scatter chart)." },
          "y": { "type": "array", "items": { "type": "string" }, "description": "The field or fields with the numbers." },
          "rows": { "type": "array", "items": { "type": "object" }, "description": "The rows, in the order to draw them." },
          "xLabel": { "type": "string" },
          "yLabel": { "type": "string" },
          "stacked": { "type": "boolean", "description": "Stack a bar or area chart's series." },
          "horizontal": { "type": "boolean", "description": "Draw bars across, for long category names." },
          "format": { "type": "string", "enum": ["number", "percent", "currency"] },
          "currency": { "type": "string", "description": "The ISO code of the values' currency, such as USD." }
        },
        "required": ["title", "type", "x", "y", "rows"]
      }))
      .with_skip_permission(true)
      .with_handler(Arc::new(ShowChart(turn))),
  ]
}

struct FindApps(Arc<Turn>);
struct AppSchema(Arc<Turn>);
struct SearchCode(Arc<Turn>);
struct ReadCode(Arc<Turn>);
struct QueryApp(Arc<Turn>);
struct QueryModel(Arc<Turn>);
struct RunFunction(Arc<Turn>);
struct ChangeData(Arc<Turn>);
struct FindFiles(Arc<Turn>);
struct ShowFile(Arc<Turn>);
struct ShowWebFile(Arc<Turn>);
struct ShowChart(Arc<Turn>);
struct ReadFile(Arc<Turn>);
struct UploadFile(Arc<Turn>);

#[derive(Deserialize, Default)]
#[serde(default)]
struct FindParams {
  query: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SchemaParams {
  app: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchCodeParams {
  app: String,
  query: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ReadCodeParams {
  app: String,
  path: String,
  from_line: Option<Value>,
  lines: Option<Value>,
}

#[derive(Deserialize)]
struct QueryParams {
  app: String,
  query: String,
  #[serde(default)]
  variables: Option<Value>,
  #[serde(default)]
  connector: Option<String>,
}

#[derive(Deserialize)]
struct DaxParams {
  app: String,
  connector: String,
  dax: String,
}

#[derive(Deserialize)]
struct RunParams {
  app: String,
  #[serde(default)]
  function: Option<String>,
  #[serde(default)]
  connector: Option<String>,
  #[serde(default)]
  operation: Option<String>,
  #[serde(default)]
  input: Option<Value>,
  #[serde(default)]
  reason: String,
}

#[derive(Deserialize)]
struct ChangeParams {
  app: String,
  mutation: String,
  #[serde(default)]
  variables: Option<Value>,
  #[serde(default)]
  reason: String,
}

/// A query's or mutation's variables: an object, or nothing.
fn variables_of(variables: Option<Value>) -> Result<Option<Value>, String> {
  match variables {
    None | Some(Value::Null) => Ok(None),
    Some(Value::Object(variables)) if variables.is_empty() => Ok(None),
    Some(variables @ Value::Object(_)) => Ok(Some(variables)),
    Some(_) => Err("`variables` has to be a JSON object.".into()),
  }
}

#[async_trait]
impl ToolHandler for FindApps {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: FindParams = invocation.params().unwrap_or_default();
    let id = &invocation.tool_call_id;
    turn.begin(id, FIND_APPS_TOOL, t!("assist.ask.step.find", query = clip(&params.query, 60)), None);
    let (found, count) = find_apps(&turn.known, &params.query);
    turn.end(id, true, Some(t!("assist.ask.step.found", count = count)));
    Ok(ToolResult::Text(serde_json::to_string_pretty(&found).unwrap_or_default()))
  }
}

#[async_trait]
impl ToolHandler for AppSchema {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: SchemaParams = invocation.params().unwrap_or_default();
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    turn.begin(id, APP_SCHEMA_TOOL, t!("assist.ask.step.schema", app = known.project.name), None);
    let dir = PathBuf::from(&known.project.path);
    let facts = known.entry.facts.clone();
    let (code_map, folders) =
      tokio::task::spawn_blocking(move || (code::map(&dir, &facts), storage::folders(&dir))).await.unwrap_or_default();
    let schema = schema(known, Some(&code_map), &folders);
    turn.end(id, true, None);
    Ok(ToolResult::Text(serde_json::to_string_pretty(&schema).unwrap_or_default()))
  }
}

#[async_trait]
impl ToolHandler for SearchCode {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: SearchCodeParams = invocation.params().unwrap_or_default();
    if every_app(&params.app) {
      return Ok(search_every_app(turn, &invocation.tool_call_id, &params.query).await);
    }
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    let title = t!("assist.ask.step.searchCode", query = clip(&search_words(&params.query), 60), app = known.project.name);
    turn.begin(id, SEARCH_CODE_TOOL, title, None);
    let dir = PathBuf::from(&known.project.path);
    let query = params.query.clone();
    let search = tokio::task::spawn_blocking(move || code::search(&dir, &query)).await.unwrap_or_default();
    let line = if search.matched > 0 {
      t!("assist.ask.step.codeFiles", count = search.matched)
    } else {
      t!("assist.ask.step.codeNone")
    };
    turn.end(id, true, Some(line));
    let report = search_report(&known.project.name, &search);
    turn.saw(&report);
    Ok(ToolResult::Text(report))
  }
}

#[async_trait]
impl ToolHandler for ReadCode {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: ReadCodeParams = invocation.params().unwrap_or_default();
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    let dir = PathBuf::from(&known.project.path);
    let path = params.path.clone();
    let from = number(params.from_line.as_ref()).unwrap_or(1);
    let lines = number(params.lines.as_ref()).unwrap_or(code::READ_LINES);
    let excerpt = tokio::task::spawn_blocking(move || code::read(&dir, &path, from, lines))
      .await
      .unwrap_or_else(|error| Err(error.to_string()));
    match excerpt {
      Ok(excerpt) => {
        let title = t!("assist.ask.step.readCode", file = excerpt.path, app = known.project.name);
        turn.begin(id, READ_CODE_TOOL, title, None);
        let line = (excerpt.total > 0)
          .then(|| t!("assist.ask.step.codeLines", from = excerpt.from, to = excerpt.to, total = excerpt.total));
        turn.end(id, true, line);
        let report = excerpt_report(&excerpt);
        turn.saw(&report);
        Ok(ToolResult::Text(report))
      }
      Err(message) => {
        let title = t!("assist.ask.step.readCode", file = clip(&params.path, 80), app = known.project.name);
        turn.begin(id, READ_CODE_TOOL, title, None);
        turn.end(id, false, Some(message.clone()));
        Ok(failure(message))
      }
    }
  }
}

/// What a call does, for the work log's line when it works.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Did {
  Read,
  Change,
  Upload,
}

/// Make the call, record the app as a source, end the step, and report.
async fn read(turn: &Turn, step: &str, known: &Known, route: &Route, body: Value) -> ToolResult {
  let result = source::call(&turn.app, &known.project, &known.entry, route, body).await;
  finish(turn, step, known, route, result, Did::Read)
}

/// Make a call the user approved, where its approval said it goes, and report
/// it as [`read`] does.
async fn run_approved(turn: &Turn, step: &str, known: &Known, planned: Plan, route: &Route, body: Value, did: Did) -> ToolResult {
  let result = source::approved(&turn.app, &known.project, planned, route, body).await;
  finish(turn, step, known, route, result, did)
}

fn finish(turn: &Turn, step: &str, known: &Known, route: &Route, result: Result<Reply, String>, did: Did) -> ToolResult {
  match result {
    Ok(reply) => {
      let (text, ok, line) = report(known, route, &reply);
      if reply.status < 400 {
        turn.record(known, route, &reply);
        turn.saw(&reply.body);
      }
      let line = match (ok, did, reply.source) {
        (true, Did::Change, DataSource::Published) => t!("assist.ask.step.changedPublished"),
        (true, Did::Change, DataSource::Local) => t!("assist.ask.step.changedLocal"),
        (true, Did::Upload, DataSource::Published) => t!("assist.ask.step.uploadedPublished"),
        (true, Did::Upload, DataSource::Local) => t!("assist.ask.step.uploadedLocal"),
        _ => line,
      };
      turn.end(step, ok, Some(line));
      ToolResult::Text(text)
    }
    Err(message) => {
      turn.end(step, false, Some(message.clone()));
      failure(message)
    }
  }
}

#[async_trait]
impl ToolHandler for QueryApp {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: QueryParams = match invocation.params() {
      Ok(p) => p,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let (route, title) = match params.connector.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
      None => (Route::Graphql, t!("assist.ask.step.query", app = known.project.name)),
      Some(name) => match known.entry.facts.connector(name) {
        Some(c) if c.has_graphql() => (
          Route::ConnectorGraphql(c.name.clone()),
          t!("assist.ask.step.queryConnector", connector = c.name, app = known.project.name),
        ),
        Some(c) if c.is_semantic_model() => {
          return Ok(failure(format!("{} is a semantic model: read it with DAX, with {QUERY_MODEL_TOOL}.", c.name)))
        }
        Some(c) => return Ok(failure(format!("{} has no GraphQL to read; it has only operations.", c.name))),
        None => return Ok(failure(format!("{} has no connector called {name:?}.", known.project.name))),
      },
    };
    if let Err(why) = gate::read_only(&params.query) {
      return Ok(failure(why));
    }
    let mut body = json!({ "query": params.query });
    match variables_of(params.variables) {
      Ok(None) => {}
      Ok(Some(variables)) => body["variables"] = variables,
      Err(message) => return Ok(failure(message)),
    }
    let step = &invocation.tool_call_id;
    turn.begin(step, QUERY_APP_TOOL, title, Some(params.query.clone()));
    Ok(read(turn, step, known, &route, body).await)
  }
}

#[async_trait]
impl ToolHandler for QueryModel {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: DaxParams = match invocation.params() {
      Ok(p) => p,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let connector = match known.entry.facts.connector(params.connector.trim()) {
      Some(c) if c.is_semantic_model() => c,
      _ => {
        let models: Vec<&str> =
          known.entry.facts.connectors.iter().filter(|c| c.is_semantic_model()).map(|c| c.name.as_str()).collect();
        return Ok(failure(if models.is_empty() {
          format!("{} has no semantic model connector.", known.project.name)
        } else {
          format!("{}'s semantic model connectors are: {}.", known.project.name, models.join(", "))
        }));
      }
    };
    let dax = params.dax.trim();
    if dax.is_empty() || dax.len() > MAX_DAX {
      return Ok(failure(format!("Write one DAX query of at most {MAX_DAX} characters.")));
    }
    let step = &invocation.tool_call_id;
    turn.begin(
      step,
      QUERY_MODEL_TOOL,
      t!("assist.ask.step.dax", connector = connector.name, app = known.project.name),
      Some(dax.to_string()),
    );
    let body = json!({ "operation": READ_OPERATION, "input": { "query": dax } });
    Ok(read(turn, step, known, &Route::ConnectorInvoke(connector.name.clone()), body).await)
  }
}

/// What a run would call: its route, the card's kind and target, and the body.
fn run_target(known: &Known, params: &RunParams) -> Result<(Route, &'static str, String, Value), String> {
  let input = match &params.input {
    None | Some(Value::Null) => json!({}),
    Some(input @ Value::Object(_)) => input.clone(),
    Some(_) => return Err("`input` has to be a JSON object.".into()),
  };
  if json_len(&input) > MAX_INPUT {
    return Err(format!("The input is longer than {MAX_INPUT} characters."));
  }
  let facts = &known.entry.facts;
  let text = |value: &Option<String>| value.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
  match (text(&params.function), text(&params.connector), text(&params.operation)) {
    (Some(name), None, None) => match facts.function(&name) {
      Some(f) => Ok((Route::Function(f.name.clone()), "function", f.name.clone(), input)),
      None => Err(format!(
        "{} has no function called {name:?}. Its functions are: {}.",
        known.project.name,
        if facts.functions.is_empty() {
          "none".to_string()
        } else {
          facts.functions.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(", ")
        }
      )),
    },
    (None, Some(connector), Some(operation)) => {
      let Some(c) = facts.connector(&connector) else {
        return Err(format!("{} has no connector called {connector:?}.", known.project.name));
      };
      if !super::facts::is_route_name(&operation) {
        return Err(format!("{operation:?} isn't an operation name."));
      }
      if c.is_semantic_model() && operation.eq_ignore_ascii_case(READ_OPERATION) {
        return Err(format!("Read a semantic model with {QUERY_MODEL_TOOL}: it needs no approval."));
      }
      if !c.operations.is_empty() && !c.operations.iter().any(|o| o.eq_ignore_ascii_case(&operation)) {
        return Err(format!("{} has no operation {operation:?}; it has: {}.", c.name, c.operations.join(", ")));
      }
      let body = json!({ "operation": operation, "input": input });
      Ok((Route::ConnectorInvoke(c.name.clone()), "connector", format!("{}.{operation}", c.name), body))
    }
    _ => Err("Give `function`, or both `connector` and `operation`.".into()),
  }
}

#[async_trait]
impl ToolHandler for RunFunction {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: RunParams = match invocation.params() {
      Ok(p) => p,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let (route, kind, target, body) = match run_target(known, &params) {
      Ok(target) => target,
      Err(message) => return Ok(failure(message)),
    };
    let step = &invocation.tool_call_id;
    turn.begin(step, RUN_FUNCTION_TOOL, t!("assist.ask.step.run", target = target, app = known.project.name), None);
    let input = if kind == "function" { body.clone() } else { body["input"].clone() };
    let planned = source::plan(&known.project, &known.entry);
    let approval = AskApproval {
      id: uuid::Uuid::new_v4().to_string(),
      project_id: known.project.id.clone(),
      app_name: known.project.name.clone(),
      kind: kind.to_string(),
      target: target.clone(),
      input,
      document: None,
      file: None,
      reason: clip(&params.reason, 300),
      source: planned.source(),
      fallback: planned.falls_back(),
    };
    match approvals::request(approval, &*turn.emit, &turn.token, approvals::WAIT).await {
      ApprovalOutcome::Approved => Ok(run_approved(turn, step, known, planned, &route, body, Did::Read).await),
      ApprovalOutcome::Declined => {
        turn.end(step, false, Some(t!("assist.ask.step.declined")));
        Ok(failure(format!(
          "The user declined running {target}. Don't run it again unless they ask; answer without it, and say what \
           it would have told you."
        )))
      }
      ApprovalOutcome::Expired => {
        turn.end(step, false, Some(t!("assist.ask.step.expired")));
        Ok(failure(format!("Nobody approved running {target}, so it didn't run. Answer without it.")))
      }
    }
  }
}

/// Why `params` can't be sent as a change, or the mutations it makes and its body.
fn change_of(known: &Known, params: &ChangeParams) -> Result<(Vec<String>, Value), String> {
  if known.entry.facts.entities.is_empty() {
    return Err(format!("{} has no data of its own (no entities) to change.", known.project.name));
  }
  let changes = gate::one_change(&params.mutation)?;
  if changes.len() > MAX_CHANGES {
    return Err(format!("Make at most {MAX_CHANGES} changes at once."));
  }
  if params.reason.trim().is_empty() {
    return Err("Give `reason`: what changes, in one short sentence the user reads before approving.".into());
  }
  let mut body = json!({ "query": params.mutation });
  if let Some(variables) = variables_of(params.variables.clone())? {
    if variables.to_string().len() > MAX_INPUT {
      return Err(format!("The variables are longer than {MAX_INPUT} characters."));
    }
    body["variables"] = variables;
  }
  Ok((changes, body))
}

#[async_trait]
impl ToolHandler for ChangeData {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: ChangeParams = match invocation.params() {
      Ok(p) => p,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let (changes, body) = match change_of(known, &params) {
      Ok(change) => change,
      Err(message) => return Ok(failure(message)),
    };
    let target = changes.join(", ");
    let step = &invocation.tool_call_id;
    let title = t!("assist.ask.step.change", target = clip(&target, 80), app = known.project.name);
    turn.begin(step, CHANGE_DATA_TOOL, title, Some(params.mutation.clone()));
    let planned = source::plan(&known.project, &known.entry);
    let approval = AskApproval {
      id: uuid::Uuid::new_v4().to_string(),
      project_id: known.project.id.clone(),
      app_name: known.project.name.clone(),
      kind: "change".into(),
      target: target.clone(),
      input: body.get("variables").cloned().unwrap_or(Value::Null),
      document: Some(params.mutation.trim().to_string()),
      file: None,
      reason: clip(params.reason.trim(), 300),
      source: planned.source(),
      fallback: planned.falls_back(),
    };
    match approvals::request(approval, &*turn.emit, &turn.token, approvals::WAIT).await {
      ApprovalOutcome::Approved => Ok(run_approved(turn, step, known, planned, &Route::Graphql, body, Did::Change).await),
      ApprovalOutcome::Declined => {
        turn.end(step, false, Some(t!("assist.ask.step.declinedChange")));
        Ok(failure(
          "The user declined this change, so nothing changed. Don't make it again unless they ask; say that nothing \
           changed.",
        ))
      }
      ApprovalOutcome::Expired => {
        turn.end(step, false, Some(t!("assist.ask.step.expiredChange")));
        Ok(failure("Nobody approved the change in time, so nothing changed. Say so."))
      }
    }
  }
}

/* ------------------------------ attached files ------------------------------ */

#[derive(Deserialize, Default)]
#[serde(default)]
struct ReadFileParams {
  file: String,
  from_line: Option<Value>,
  lines: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct UploadParams {
  app: String,
  file: String,
  folder: String,
  name: Option<String>,
  prefix: Option<String>,
  content_type: Option<String>,
  fields: Option<Value>,
  reason: String,
}

/// Why `params` can't put `file` into the app, or what the upload takes.
fn upload_of(known: &Known, file: &AskFile, folders: &[storage::Folder], params: &UploadParams) -> Result<UploadSpec, String> {
  if folders.is_empty() {
    return Err(format!(
      "{} keeps no files: it has no storage folders (classes with @blob in its storage code).",
      known.project.name
    ));
  }
  let wanted = params.folder.trim();
  let folder = folders
    .iter()
    .find(|f| f.folder == wanted || f.class.eq_ignore_ascii_case(wanted) || f.folder == storage::folder_name(wanted))
    .ok_or_else(|| {
      format!(
        "{} has no storage folder {wanted:?}. Its folders are: {}.",
        known.project.name,
        folders.iter().map(|f| f.folder.as_str()).collect::<Vec<_>>().join(", ")
      )
    })?;
  if let Some(max) = folder.max_size.filter(|max| file.size > *max) {
    return Err(format!(
      "{} is {} bytes; the {} folder takes files of up to {max} bytes.",
      file.name, file.size, folder.folder
    ));
  }
  if params.reason.trim().is_empty() {
    return Err("Give `reason`: what happens, in one short sentence the user reads before approving.".into());
  }
  // A path in `name` goes as Rayfin's client sends one: its folders before the name.
  let given = params.name.as_deref().map(str::trim).filter(|name| !name.is_empty()).unwrap_or(&file.name);
  let (folders_in_name, name) = match given.rsplit_once('/') {
    Some((before, name)) => (before, name),
    None => ("", given),
  };
  let prefix = [params.prefix.as_deref().unwrap_or_default().trim().trim_matches('/'), folders_in_name.trim_matches('/')]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("/");
  Ok(UploadSpec {
    folder: folder.folder.clone(),
    name: storage::object_name(name)?,
    prefix: storage::prefix_of(&prefix)?,
    content_type: storage::content_type_of(params.content_type.as_deref(), &file.mime)?,
    fields: storage::fields_of(params.fields.clone())?,
    size: file.size,
  })
}

#[async_trait]
impl ToolHandler for ReadFile {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: ReadFileParams = invocation.params().unwrap_or_default();
    let file = match turn.file(&params.file) {
      Ok(file) => file.clone(),
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    turn.begin(id, READ_FILE_TOOL, t!("assist.ask.step.readFile", file = clip(&file.name, 80)), None);
    let from = number(params.from_line.as_ref()).unwrap_or(1);
    let count = number(params.lines.as_ref()).unwrap_or(uploads::READ_LINES);
    let file_id = file.id.clone();
    let read = tokio::task::spawn_blocking(move || match uploads::read_lines(&file_id, from, count) {
      Ok(lines) => Ok(lines),
      Err(error) => Err(uploads::unreadable(&file_id).map(|why| format!("Its text can't be read: {why}")).unwrap_or(error)),
    })
    .await
    .unwrap_or_else(|error| Err(error.to_string()));
    match read {
      Ok(lines) => {
        turn.end(id, true, Some(t!("assist.ask.step.codeLines", from = lines.from, to = lines.to, total = lines.total)));
        let mut out = json!({
          "file": file.name,
          "lines": format!("{}-{} of {}", lines.from, lines.to, lines.total),
          "text": lines.text,
        });
        if lines.to < lines.total {
          out["more"] = json!(format!("Read on from line {}.", lines.to + 1));
        }
        Ok(ToolResult::Text(serde_json::to_string_pretty(&out).unwrap_or_default()))
      }
      Err(message) => {
        let message = match file.kind {
          MediaKind::Image => format!(
            "{} is a picture, with no text to read: you see it with the question, unless the list of files says you \
             don't.",
            file.name
          ),
          _ => format!("{}: {message}", file.name),
        };
        turn.end(id, false, Some(message.clone()));
        Ok(failure(message))
      }
    }
  }
}

#[async_trait]
impl ToolHandler for UploadFile {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: UploadParams = match invocation.params() {
      Ok(p) => p,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let file = match turn.file(&params.file) {
      Ok(file) => file.clone(),
      Err(message) => return Ok(failure(message)),
    };
    let dir = PathBuf::from(&known.project.path);
    let folders = tokio::task::spawn_blocking(move || storage::folders(&dir)).await.unwrap_or_default();
    let spec = match upload_of(known, &file, &folders, &params) {
      Ok(spec) => spec,
      Err(message) => return Ok(failure(message)),
    };
    let Some((path, ..)) = uploads::stored(&file.id) else {
      return Ok(failure(format!("{} isn't attached anymore: the user has to attach it again.", file.name)));
    };
    let step = &invocation.tool_call_id;
    let target = format!("{}/{}", spec.folder, spec.path());
    let title = t!("assist.ask.step.upload", file = clip(&file.name, 60), app = known.project.name);
    turn.begin(step, UPLOAD_TOOL, title, None);
    let planned = source::plan(&known.project, &known.entry);
    let approval = AskApproval {
      id: uuid::Uuid::new_v4().to_string(),
      project_id: known.project.id.clone(),
      app_name: known.project.name.clone(),
      kind: "upload".into(),
      target: target.clone(),
      input: spec.fields.clone().map(Value::Object).unwrap_or(Value::Null),
      document: None,
      file: Some(file.clone()),
      reason: clip(params.reason.trim(), 300),
      source: planned.source(),
      fallback: planned.falls_back(),
    };
    match approvals::request(approval, &*turn.emit, &turn.token, approvals::WAIT).await {
      ApprovalOutcome::Approved => {
        let result = source::upload(&turn.app, &known.project, planned, &path, &spec).await;
        Ok(finish(turn, step, known, &Route::Graphql, result, Did::Upload))
      }
      ApprovalOutcome::Declined => {
        turn.end(step, false, Some(t!("assist.ask.step.declinedUpload")));
        Ok(failure(
          "The user declined this upload, so nothing was uploaded. Don't upload it again unless they ask; say that \
           nothing was uploaded.",
        ))
      }
      ApprovalOutcome::Expired => {
        turn.end(step, false, Some(t!("assist.ask.step.expiredUpload")));
        Ok(failure("Nobody approved the upload in time, so nothing was uploaded. Say so."))
      }
    }
  }
}

/* ---------------------------------- media ---------------------------------- */

#[derive(Deserialize, Default)]
#[serde(default)]
struct FindFilesParams {
  app: String,
  query: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ShowFileParams {
  app: String,
  path: String,
  title: String,
  caption: Option<String>,
  cover: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ShowWebParams {
  url: String,
  kind: Option<String>,
  title: String,
  caption: Option<String>,
  app: Option<String>,
  cover: Option<String>,
}

/// Something to show, from `from`, with a fresh id for `attachment:<id>`.
fn attachment(kind: MediaKind, title: String, from: MediaFrom) -> AskAttachment {
  AskAttachment {
    id: format!("m{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
    kind,
    title,
    caption: None,
    from,
    project_id: None,
    app: None,
    url: None,
    name: None,
    size: None,
    mime: None,
    web_url: None,
    ask_first: false,
    cover: None,
    chart: None,
  }
}

/// What a show tool returns: the Markdown that places `attachment`.
fn shown(attachment: &AskAttachment, note: Option<&str>) -> ToolResult {
  let alt = attachment.title.replace(['[', ']'], "").replace(['\n', '\r'], " ");
  let mut out = json!({
    "shown": attachment.title,
    "markdown": format!("![{}](attachment:{})", alt.trim(), attachment.id),
    "how": PLACE,
  });
  if let Some(note) = note {
    out["note"] = json!(note);
  }
  ToolResult::Text(out.to_string())
}

/// A file's name, from its path or address.
fn file_name(path: &str) -> String {
  let path = path.split(['?', '#']).next().unwrap_or(path).trim_end_matches('/');
  media::unescape(path.rsplit('/').next().unwrap_or(path))
}

/// The title the agent gave, or the file's name without its extension.
fn title_of(given: &str, name: &str) -> String {
  let given = clip(given.trim(), 120);
  if !given.is_empty() {
    return given;
  }
  clip(name.rsplit_once('.').map_or(name, |(stem, _)| stem), 120)
}

fn caption_of(given: Option<&str>) -> Option<String> {
  given.map(|caption| clip(caption.trim(), 200)).filter(|caption| !caption.is_empty())
}

/// The picture the agent gave to show with audio or video: one in `known`'s
/// project, or on the web.
async fn cover_of(turn: &Turn, known: Option<&Known>, cover: Option<&str>) -> Result<Option<AskCover>, String> {
  let Some(cover) = cover.map(str::trim).filter(|cover| !cover.is_empty()) else { return Ok(None) };
  if cover.contains("://") {
    let url = media::web_url(cover).map_err(|why| format!("The cover: {why}"))?;
    return Ok(Some(AskCover {
      url: media::url(&Target::Web { u: url.to_string(), k: MediaKind::Image }),
      ask_first: !(turn.seen(cover) || turn.seen(url.as_str())),
    }));
  }
  let Some(known) = known else {
    return Err("A cover in an app's project needs `app`.".into());
  };
  let dir = PathBuf::from(&known.project.path);
  let path = cover.to_string();
  let file = tokio::task::spawn_blocking(move || media::project_file(&dir, &path)).await.map_err(|e| e.to_string())??;
  if file.kind != MediaKind::Image {
    return Err(format!("The cover {} isn't a picture.", file.path));
  }
  Ok(Some(AskCover { url: media::url(&Target::File { p: known.project.id.clone(), f: file.path }), ask_first: false }))
}

/// What a search for an app's files found, for the agent.
fn files_report(name: &str, query: &str, files: &media::Files) -> String {
  let kinds: Map<String, Value> = files.kinds.iter().map(|(kind, count)| (kind.name().to_string(), json!(count))).collect();
  let mut out = json!({ "app": name, "filesInAll": files.total, "kinds": kinds });
  let listing = query.trim().is_empty();
  if listing || files.matched > 0 {
    out[if listing { "first" } else { "found" }] = json!(files.files);
    if files.matched > files.files.len() {
      out["more"] = json!(files.matched - files.files.len());
    }
    out["how"] = json!(format!(
      "Show one with {SHOW_FILE_TOOL} and its path. A file in the app's public folder has a url: the path the app's \
       pages and data use for it."
    ));
  } else {
    out["found"] = json!([]);
    out["how"] = json!("No file's path has those words. Look with other words, or leave out query to list the first files.");
  }
  serde_json::to_string_pretty(&out).unwrap_or_default()
}

#[async_trait]
impl ToolHandler for FindFiles {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: FindFilesParams = invocation.params().unwrap_or_default();
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    turn.begin(id, FIND_FILES_TOOL, t!("assist.ask.step.findFiles", app = known.project.name), None);
    let dir = PathBuf::from(&known.project.path);
    let query = params.query.clone();
    let files = tokio::task::spawn_blocking(move || media::find_files(&dir, &query)).await.unwrap_or_default();
    let line = if files.matched > 0 {
      t!("assist.ask.step.filesFound", count = files.matched)
    } else {
      t!("assist.ask.step.filesNone")
    };
    turn.end(id, true, Some(line));
    Ok(ToolResult::Text(files_report(&known.project.name, &params.query, &files)))
  }
}

#[async_trait]
impl ToolHandler for ShowFile {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: ShowFileParams = invocation.params().unwrap_or_default();
    let known = match find_app(&turn.known, &params.app) {
      Ok(known) => known,
      Err(message) => return Ok(failure(message)),
    };
    let dir = PathBuf::from(&known.project.path);
    let path = params.path.clone();
    let file = tokio::task::spawn_blocking(move || media::project_file(&dir, &path))
      .await
      .unwrap_or_else(|error| Err(error.to_string()));
    let id = &invocation.tool_call_id;
    let shown_name = file.as_ref().map(|file| file_name(&file.path)).unwrap_or_else(|_| file_name(&params.path));
    turn.begin(id, SHOW_FILE_TOOL, t!("assist.ask.step.showFile", file = clip(&shown_name, 80), app = known.project.name), None);
    let result = async {
      let file = file?;
      let cover = match file.kind {
        MediaKind::Audio | MediaKind::Video => cover_of(turn, Some(known), params.cover.as_deref()).await?,
        _ => None,
      };
      let mut shown = attachment(file.kind, title_of(&params.title, &file_name(&file.path)), MediaFrom::Project);
      shown.caption = caption_of(params.caption.as_deref());
      shown.project_id = Some(known.project.id.clone());
      shown.app = Some(known.project.name.clone());
      shown.url = Some(media::url(&Target::File { p: known.project.id.clone(), f: file.path.clone() }));
      shown.name = Some(file.path.clone());
      shown.size = Some(file.size);
      shown.mime = Some(file.mime.to_string());
      shown.cover = cover;
      turn.attach(shown.clone())?;
      Ok::<_, String>(shown)
    }
    .await;
    match result {
      Ok(attachment) => {
        turn.end(id, true, None);
        Ok(shown(&attachment, None))
      }
      Err(message) => {
        turn.end(id, false, Some(message.clone()));
        Ok(failure(message))
      }
    }
  }
}

#[async_trait]
impl ToolHandler for ShowWebFile {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let params: ShowWebParams = invocation.params().unwrap_or_default();
    let known = match params.app.as_deref().map(str::trim).filter(|app| !app.is_empty()) {
      Some(app) => match find_app(&turn.known, app) {
        Ok(known) => Some(known),
        Err(message) => return Ok(failure(message)),
      },
      None => None,
    };
    let url = match media::web_url(&params.url) {
      Ok(url) => url,
      Err(message) => return Ok(failure(message)),
    };
    let name = file_name(url.path());
    let kind = params
      .kind
      .as_deref()
      .and_then(MediaKind::parse)
      .or_else(|| media::type_of(url.path()).map(|(kind, _)| kind));
    let Some(kind) = kind else {
      return Ok(failure("Say what kind of file it is in `kind`: image, audio, video, pdf, text or document."));
    };
    let host = url.host_str().unwrap_or_default().to_string();
    let id = &invocation.tool_call_id;
    turn.begin(id, SHOW_WEB_FILE_TOOL, t!("assist.ask.step.showWeb", file = clip(&name, 80), host = host), None);
    let result = async {
      let cover = match kind {
        MediaKind::Audio | MediaKind::Video => cover_of(turn, known, params.cover.as_deref()).await?,
        _ => None,
      };
      let address = url.to_string();
      let mut shown = attachment(kind, title_of(&params.title, &name), MediaFrom::Web);
      shown.caption = caption_of(params.caption.as_deref());
      shown.project_id = known.map(|known| known.project.id.clone());
      shown.app = known.map(|known| known.project.name.clone());
      shown.url = Some(media::url(&Target::Web { u: address.clone(), k: kind }));
      shown.name = Some(name.clone());
      shown.mime = Some(media::mime_for(kind, url.path()).to_string());
      shown.ask_first = !(turn.seen(params.url.trim()) || turn.seen(&address));
      shown.web_url = Some(address);
      shown.cover = cover;
      turn.attach(shown.clone())?;
      Ok::<_, String>(shown)
    }
    .await;
    match result {
      Ok(attachment) => {
        turn.end(id, true, None);
        let note = attachment.ask_first.then_some(
          "No app returned this address, so it loads only once the user asks: say in a few words what it is.",
        );
        Ok(shown(&attachment, note))
      }
      Err(message) => {
        turn.end(id, false, Some(message.clone()));
        Ok(failure(message))
      }
    }
  }
}

#[async_trait]
impl ToolHandler for ShowChart {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let turn = &self.0;
    let request: chart::ChartRequest = match invocation.params() {
      Ok(request) => request,
      Err(e) => return Ok(failure(format!("Invalid arguments: {e}"))),
    };
    let (title, drawn) = match chart::chart(request) {
      Ok(chart) => chart,
      Err(message) => return Ok(failure(message)),
    };
    let id = &invocation.tool_call_id;
    turn.begin(id, CHART_TOOL, t!("assist.ask.step.chart", title = clip(&title, 80)), None);
    let mut shown_chart = attachment(MediaKind::Chart, title, MediaFrom::Data);
    shown_chart.chart = Some(drawn);
    match turn.attach(shown_chart.clone()) {
      Ok(()) => {
        turn.end(id, true, None);
        Ok(shown(&shown_chart, None))
      }
      Err(message) => {
        turn.end(id, false, Some(message.clone()));
        Ok(failure(message))
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::facts::{AppFacts, Function};

  fn known(id: &str, name: &str, facts: AppFacts) -> Known {
    let project: StudioProject = serde_json::from_value(json!({
      "id": id, "name": name, "path": format!("C:/apps/{id}"), "addedAt": "2026-01-01"
    }))
    .unwrap();
    Known {
      project,
      entry: Entry { facts, ..Default::default() },
      state: AppState::Local,
      reason: None,
      deployment: None,
      settings: Settings::default(),
    }
  }

  fn sales() -> Known {
    known(
      "p-sales",
      "Sales Tracker",
      AppFacts {
        entities: vec![Entity {
          name: "Deal".into(),
          root: "deals".into(),
          fields: vec![
            Field { name: "amount".into(), kind: "decimal".into(), ..Default::default() },
            Field { name: "stage".into(), kind: "enum".into(), values: vec!["open".into(), "won".into()], ..Default::default() },
            Field { name: "owner".into(), kind: "relation".into(), to: Some("Rep".into()), ..Default::default() },
            Field { name: "lines".into(), kind: "relation".into(), to: Some("Line".into()), many: true, ..Default::default() },
          ],
          access: Some("Any signed-in user".into()),
        }],
        functions: vec![Function { name: "closeMonth".into(), signature: Some("(month: string)".into()) }],
        connectors: vec![
          Connector { name: "model".into(), kind: "fabric-semanticmodel".into(), operations: vec!["executeQuery".into()], ..Default::default() },
          Connector { name: "agent".into(), kind: "fabric-dataagent".into(), operations: vec!["ask".into()], ..Default::default() },
        ],
        ..Default::default()
      },
    )
  }

  #[test]
  fn apps_are_found_by_id_name_or_a_unique_part_of_it() {
    let apps = vec![sales(), known("p-sales-2", "Sales Forecast", AppFacts::default()), known("p-r", "Recipes", AppFacts::default())];
    assert_eq!(find_app(&apps, "p-r").unwrap().project.name, "Recipes");
    assert_eq!(find_app(&apps, "`sales tracker`").unwrap().project.id, "p-sales");
    assert_eq!(find_app(&apps, "recip").unwrap().project.id, "p-r");
    assert!(find_app(&apps, "sales").err().unwrap().contains("Several apps"));
    assert!(find_app(&apps, "weather").err().unwrap().contains("No app"));
    assert!(find_app(&apps, "").is_err());
  }

  #[test]
  fn the_schema_says_how_to_read_each_part() {
    let schema = schema(&sales(), None, &[]);
    let deal = &schema["entities"][0];
    assert_eq!(deal["query"], "deals");
    assert_eq!(deal["fields"], json!(["amount: decimal", "stage: enum (open | won)", "owner: one Rep", "lines: many Line"]));
    assert!(schema["connectors"][0]["read"].as_str().unwrap().contains(QUERY_MODEL_TOOL));
    assert!(schema["connectors"][1]["read"].as_str().unwrap().contains(RUN_FUNCTION_TOOL));
    assert_eq!(schema["functions"][0]["handler"], "(month: string)");
    assert!(schema["howToRead"].as_str().unwrap().contains("groupBy"));
    assert!(schema.get("code").is_none(), "an app without code on this computer");
    assert_eq!(deal["mutations"], json!(["createDeal", "updateDeal", "deleteDeal"]));
    assert!(schema["howToChange"].as_str().unwrap().contains(CHANGE_DATA_TOOL));
    let model = &schema["connectors"][0];
    assert!(model.get("mutations").is_none() && model.get("entities").is_none(), "a connector's data isn't changed here");
  }

  #[test]
  fn a_change_is_one_mutation_of_the_apps_own_data_with_a_reason() {
    let change = |mutation: &str, variables: Option<Value>, reason: &str| ChangeParams {
      app: "p-sales".into(),
      mutation: mutation.into(),
      variables,
      reason: reason.into(),
    };
    let add = "mutation($item: CreateDealInput!) { createDeal(item: $item) { id } }";
    let item = json!({ "item": { "amount": 10, "stage": "open" } });
    let (changes, body) = change_of(&sales(), &change(add, Some(item.clone()), "Adds a deal.")).unwrap();
    assert_eq!(changes, vec!["createDeal".to_string()]);
    assert_eq!(body, json!({ "query": add, "variables": item }));
    let (_, body) = change_of(&sales(), &change(add, Some(json!({})), "Adds a deal.")).unwrap();
    assert!(body.get("variables").is_none(), "no empty variables");

    let refused = |params: ChangeParams| change_of(&sales(), &params).unwrap_err();
    assert!(refused(change("{ deals { items { id } } }", None, "Reads.")).contains(QUERY_APP_TOOL));
    assert!(refused(change(add, None, " ")).contains("reason"));
    assert!(refused(change(add, Some(json!([1])), "Adds.")).contains("JSON object"));
    let many = (0..=MAX_CHANGES).map(|i| format!("d{i}: deleteDeal(id: {i}) {{ id }}")).collect::<Vec<_>>().join(" ");
    assert!(refused(change(&format!("mutation {{ {many} }}"), None, "Deletes.")).contains("at most"));
    let empty = known("p-empty", "Empty", AppFacts::default());
    assert!(change_of(&empty, &change(add, None, "Adds.")).unwrap_err().contains("no data of its own"));
  }

  #[test]
  fn what_an_answer_shows_is_placed_with_markdown() {
    let mut song = attachment(MediaKind::Audio, title_of("", &file_name("/music/neon%20nights.mp3?v=2")), MediaFrom::Web);
    assert_eq!(song.title, "neon nights");
    song.title = "Neon [Nights]\nlive".into();
    let ToolResult::Text(text) = shown(&song, Some("loads once asked")) else { panic!() };
    let out: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(out["markdown"], format!("![Neon Nights live](attachment:{})", song.id));
    assert!(song.id.len() <= 64 && song.id.chars().all(|c| c.is_ascii_alphanumeric()));
    assert_eq!(out["note"], "loads once asked");
    assert_eq!(title_of(" Q3 report ", "q3.pdf"), "Q3 report");
  }

  #[test]
  fn the_web_addresses_an_app_names_are_remembered_as_written() {
    let found = urls_in(
      "{\"cover\":\"https://cdn.example.com/a.png\"} const MUSIC = 'https://files.example.com/music'; see https://x.example.com/doc.pdf.",
    );
    assert_eq!(found, ["https://cdn.example.com/a.png", "https://files.example.com/music", "https://x.example.com/doc.pdf"]);
    assert!(urls_in("http://plain.example.com/a.png").is_empty());
  }

  #[test]
  fn found_files_say_how_to_show_them() {
    let files = media::Files {
      total: 3,
      kinds: vec![(MediaKind::Image, 2), (MediaKind::Audio, 1)],
      files: vec![media::FoundFile {
        path: "public/cover.webp".into(),
        kind: MediaKind::Image,
        size: 10,
        url: Some("/cover.webp".into()),
      }],
      matched: 3,
    };
    let found: Value = serde_json::from_str(&files_report("Beats", "cover", &files)).unwrap();
    assert_eq!(found["kinds"], json!({ "image": 2, "audio": 1 }));
    assert_eq!(found["found"][0], json!({ "path": "public/cover.webp", "kind": "image", "size": 10, "url": "/cover.webp" }));
    assert_eq!(found["more"], 2);
    assert!(found["how"].as_str().unwrap().contains(SHOW_FILE_TOOL));
    let none: Value =
      serde_json::from_str(&files_report("Beats", "invoice", &media::Files { matched: 0, files: vec![], ..files })).unwrap();
    assert_eq!(none["found"], json!([]));
    assert!(none["how"].as_str().unwrap().contains("other words"));
  }

  #[test]
  fn reads_of_the_apps_own_data_carry_the_users_id() {
    let reply = Reply {
      source: DataSource::Published,
      fallback: false,
      status: 200,
      body: "{\"data\":{}}".into(),
      truncated: false,
      notes: vec![],
      user_id: Some("u-42".into()),
    };
    let (own, ..) = report(&sales(), &Route::Graphql, &reply);
    assert_eq!(serde_json::from_str::<Value>(&own).unwrap()["userId"], "u-42");
    let (connector, ..) = report(&sales(), &Route::ConnectorGraphql("warehouse".into()), &reply);
    assert!(serde_json::from_str::<Value>(&connector).unwrap().get("userId").is_none());
  }

  #[test]
  fn the_schema_points_at_the_code_that_reads_data() {
    let uses = |file: &str| code::Uses { file: file.into(), reads: vec!["Deal".into()], ..Default::default() };
    let map = CodeMap { files: 120, uses: (0..45).map(|i| uses(&format!("src/f{i}.ts"))).collect() };
    let full = schema(&sales(), Some(&map), &[]);
    let code = &full["code"];
    assert_eq!(code["files"], 120);
    assert_eq!(code["readData"][0], json!({ "file": "src/f0.ts", "reads": ["Deal"] }));
    assert_eq!(code["readData"].as_array().unwrap().len(), MAPPED_FILES);
    assert_eq!(code["moreFilesReadData"], 5);
    assert!(code["how"].as_str().unwrap().contains(SEARCH_CODE_TOOL));
    assert!(schema(&sales(), Some(&CodeMap::default()), &[]).get("code").is_none());
  }

  #[test]
  fn the_schema_says_what_the_app_runs_on() {
    let mut app = sales();
    app.settings = settings::parse(
      settings::FILES[0],
      "services:\n  data:\n    enabled: true\n    dialect: postgresql\n  storage:\n    enabled: true\n",
    );
    let out = schema(&app, None, &[]);
    assert_eq!(out["settings"]["database"], "PostgreSQL (services.data.dialect: postgresql)");
    assert_eq!(out["settings"]["services"], json!(["data", "storage"]));
    assert!(out["settings"]["how"].as_str().unwrap().starts_with("rayfin/rayfin.yml has the rest"));
    assert!(schema(&sales(), None, &[]).get("settings").is_none(), "an app without a settings file");
    assert_eq!(brief(&app)["settings"], "Database: PostgreSQL. Keeps files (storage).");
  }

  #[test]
  fn a_search_of_every_app_lists_the_apps_with_the_most_of_the_words() {
    let found = |path: &str, line: &str| code::Found { path: path.into(), words: 1, hits: 1, lines: vec![(5, line.into())] };
    let search = |found: Vec<code::Found>| Search { terms: vec!["postgresql".into()], searched: 10, matched: found.len(), found };
    let pg = known("p-pg", "PGLife", AppFacts::default());
    let todos = known("p-todo", "My Todos", AppFacts::default());
    let recipes = known("p-r", "Recipes", AppFacts::default());
    let results = vec![
      (&todos, search(vec![found("src/slides/roadmap.tsx", "PostgreSQL support is coming")])),
      (&recipes, search(vec![])),
      (&pg, search(vec![found("rayfin/rayfin.yml", "dialect: postgresql"), found("packages/data/src/Task.ts", "// Kept in PostgreSQL")])),
    ];
    let (report, matched) = search_all_report(&results);
    assert_eq!(matched, 2);
    assert!(report.starts_with("2 of the 3 apps have some of \"postgresql\" in their code or settings"), "{report}");
    let pg_at = report.find("PGLife (app id `p-pg`): 2 files").unwrap();
    assert!(pg_at < report.find("My Todos (app id `p-todo`): 1 file").unwrap(), "more files first when the words tie");
    assert!(report.contains("  rayfin/rayfin.yml (1 of 1 words)\n      5| dialect: postgresql\n"), "{report}");
    assert!(!report.contains("Recipes") && report.contains("isn't always a use"));
    let (none, zero) = search_all_report(&[(&recipes, search(vec![]))]);
    assert!(zero == 0 && none.starts_with("None of the 1 apps"), "{none}");
    assert!(every_app("") && every_app(" * ") && every_app("All") && !every_app("p-pg"));
  }

  #[test]
  fn long_answers_are_shortened_where_they_are_longest() {
    let rows: Vec<Value> = (0..2_000).map(|i| json!({ "id": i, "name": format!("customer number {i}") })).collect();
    let answer = json!({ "data": { "customers": { "items": rows, "hasNextPage": false }, "region": { "items": [{ "id": 1 }] } } });
    let (fitted, cut) = fit(answer, 4_000);
    assert!(cut);
    assert!(json_len(&fitted) <= 4_400);
    let items = fitted["data"]["customers"]["items"].as_array().unwrap();
    assert!(items.last().unwrap().as_str().unwrap().contains("more, left out"));
    assert_eq!(fitted["data"]["region"]["items"].as_array().unwrap().len(), 1, "short lists stay whole");
    let small = json!({ "data": { "x": 1 } });
    assert_eq!(fit(small.clone(), 4_000), (small, false));
  }

  #[test]
  fn rows_are_counted_across_lists() {
    let answer = json!({ "data": { "a": { "items": [1, 2, 3] }, "b": { "items": [{ "lines": { "items": [1] } }] } } });
    assert_eq!(rows(&answer), 4);
  }

  #[test]
  fn a_failed_answer_says_why_in_the_work_log() {
    let graphql = json!({ "errors": [{ "message": "The field `id` is not\n a number field." }, { "message": "later" }] });
    assert_eq!(failure_line(200, Some(&graphql)), "The field `id` is not a number field.");
    assert_eq!(failure_line(403, Some(&json!({ "error": "Forbidden" }))), "Forbidden");
    assert_eq!(failure_line(500, None), "HTTP 500", "a body that isn't JSON");
    assert_eq!(failure_line(400, Some(&json!({ "errors": [{ "message": " " }] }))), "HTTP 400");
    let storage = json!({ "error": { "code": "Conflict", "message": "deps.zip already exists." } });
    assert_eq!(failure_line(400, Some(&storage)), "deps.zip already exists.", "a storage error's message");
  }

  fn attached(id: &str, name: &str, size: u64) -> AskFile {
    AskFile {
      id: id.into(),
      name: name.into(),
      kind: MediaKind::Pdf,
      mime: "application/pdf".into(),
      size,
      added_at: "2026-03-01T10:00:00Z".into(),
      text: None,
      parts: None,
      part_kind: None,
      pictures: 0,
      preparing: false,
      url: None,
    }
  }

  #[test]
  fn attached_files_are_found_by_id_or_a_unique_name() {
    let files = vec![attached("aaaaaaaaaaaaaaaa", "Q3.pdf", 10), attached("bbbbbbbbbbbbbbbb", "notes.pdf", 10), attached("cccccccccccccccc", "notes.pdf", 10)];
    assert_eq!(find_file(&files, "`bbbbbbbbbbbbbbbb`").unwrap().id, "bbbbbbbbbbbbbbbb");
    assert_eq!(find_file(&files, "q3.PDF").unwrap().id, "aaaaaaaaaaaaaaaa");
    assert!(find_file(&files, "notes.pdf").unwrap_err().contains("Several"));
    assert!(find_file(&files, "other.pdf").unwrap_err().contains("Q3.pdf (`aaaaaaaaaaaaaaaa`)"));
    assert!(find_file(&[], "Q3.pdf").unwrap_err().contains("hasn't attached"));
  }

  #[test]
  fn an_upload_goes_into_a_folder_the_app_declares_as_its_code_names_it() {
    let app = sales();
    let file = attached("aaaaaaaaaaaaaaaa", "Q3 report.pdf", 2_000);
    let folders = vec![
      storage::Folder { folder: "attachment".into(), class: "Attachment".into(), max_size: Some(1_000_000), file: "rayfin/storage/a.ts".into() },
      storage::Folder { folder: "tiny".into(), class: "Tiny".into(), max_size: Some(100), file: "rayfin/storage/t.ts".into() },
    ];
    let params = |folder: &str| UploadParams {
      app: "p-sales".into(),
      file: file.id.clone(),
      folder: folder.into(),
      reason: "Adds the report to the deal.".into(),
      ..Default::default()
    };
    let spec = upload_of(&app, &file, &folders, &params("Attachment")).unwrap();
    assert_eq!((spec.folder.as_str(), spec.name.as_str(), spec.prefix, spec.content_type.as_str(), spec.size), ("attachment", "Q3 report.pdf", None, "application/pdf", 2_000));
    let named = UploadParams {
      name: Some("d-1.pdf".into()),
      prefix: Some("/deals/d-1/".into()),
      fields: Some(json!({ "deal_id": "d-1" })),
      ..params("attachment")
    };
    let spec = upload_of(&app, &file, &folders, &named).unwrap();
    assert_eq!((spec.path(), spec.fields.unwrap()["deal_id"].clone()), ("deals/d-1/d-1.pdf".to_string(), json!("d-1")));
    assert!(upload_of(&app, &file, &folders, &params("photos")).unwrap_err().contains("Its folders are: attachment, tiny"));
    assert!(upload_of(&app, &file, &folders, &params("tiny")).unwrap_err().contains("up to 100 bytes"));
    assert!(upload_of(&app, &file, &[], &params("attachment")).unwrap_err().contains("keeps no files"));
    assert!(upload_of(&app, &file, &folders, &UploadParams { reason: " ".into(), ..params("attachment") }).unwrap_err().contains("reason"));
    let pathed = UploadParams { name: Some("u-7/Q3.pdf".into()), prefix: Some("docs".into()), ..params("attachment") };
    let spec = upload_of(&app, &file, &folders, &pathed).unwrap();
    assert_eq!((spec.prefix.as_deref(), spec.name.as_str()), (Some("docs/u-7"), "Q3.pdf"), "a path in the name, as the client splits one");
    assert!(upload_of(&app, &file, &folders, &UploadParams { name: Some("a\\b.pdf".into()), ..params("attachment") }).is_err());

    let with = schema(&app, None, &folders);
    assert_eq!(with["storage"][0], json!({ "folder": "attachment", "class": "Attachment", "declaredIn": "rayfin/storage/a.ts", "maxBytes": 1_000_000 }));
    assert!(with["howToUpload"].as_str().unwrap().contains(UPLOAD_TOOL));
    assert!(schema(&app, None, &[]).get("storage").is_none());
  }

  #[test]
  fn a_connectors_data_is_in_fabric_whichever_way_the_app_is_read() {
    let local = Reply {
      source: DataSource::Local,
      fallback: true,
      status: 200,
      body: "{}".into(),
      truncated: false,
      notes: vec![],
      user_id: None,
    };
    let model = Route::ConnectorInvoke("usage".into());
    assert_eq!(from_line(&model, &local), t!("assist.ask.step.fromConnectorLocal", connector = "usage"));
    assert!(from_text(&model, &local).contains("not local data"));
    assert_eq!(from_line(&Route::Graphql, &local), t!("assist.ask.step.fromLocalFallback"));
    assert_eq!(from_text(&Route::Graphql, &local), "its local data on this computer");

    let source = |connector: Option<&str>, source: DataSource| AskSource {
      project_id: "p".into(),
      name: "Ops".into(),
      source,
      fallback: false,
      connector: connector.map(str::to_string),
      hosting_url: None,
    };
    let usage = source(Some("usage"), DataSource::Local);
    assert!(usage.same(&source(Some("usage"), DataSource::Published)), "one connector, whichever way it was read");
    assert!(!usage.same(&source(None, DataSource::Local)), "the app's own data is another source");
    assert!(!source(None, DataSource::Local).same(&source(None, DataSource::Published)));
  }

  #[test]
  fn runs_name_what_they_call() {
    let app = sales();
    let run = |function: Option<&str>, connector: Option<&str>, operation: Option<&str>, input: Option<Value>| {
      run_target(
        &app,
        &RunParams {
          app: "p-sales".into(),
          function: function.map(str::to_string),
          connector: connector.map(str::to_string),
          operation: operation.map(str::to_string),
          input,
          reason: "why".into(),
        },
      )
    };
    let (route, kind, target, body) = run(Some("closeMonth"), None, None, Some(json!({ "month": "2026-11" }))).unwrap();
    assert_eq!((route, kind, target.as_str()), (Route::Function("closeMonth".into()), "function", "closeMonth"));
    assert_eq!(body, json!({ "month": "2026-11" }));
    let (route, kind, target, body) = run(None, Some("agent"), Some("ask"), None).unwrap();
    assert_eq!((route, kind, target.as_str()), (Route::ConnectorInvoke("agent".into()), "connector", "agent.ask"));
    assert_eq!(body, json!({ "operation": "ask", "input": {} }));
    assert!(run(Some("dropAll"), None, None, None).unwrap_err().contains("closeMonth"));
    assert!(run(None, Some("model"), Some("executeQuery"), None).unwrap_err().contains(QUERY_MODEL_TOOL));
    assert!(run(None, Some("agent"), Some("other"), None).unwrap_err().contains("has no operation"));
    assert!(run(Some("closeMonth"), Some("agent"), Some("ask"), None).is_err());
    assert!(run(Some("closeMonth"), None, None, Some(json!([1]))).is_err());
  }

  #[test]
  fn finding_apps_ranks_and_falls_back_to_all() {
    let apps = vec![known("p-r", "Recipes", AppFacts::default()), sales()];
    let (found, count) = find_apps(&apps, "Which deals are still open?");
    assert_eq!(count, 1);
    assert_eq!(found["apps"][0]["app"], "p-sales");
    let (none, count) = find_apps(&apps, "weather tomorrow");
    assert_eq!(count, 0);
    assert_eq!(none["all"].as_array().unwrap().len(), 2);
  }
}
