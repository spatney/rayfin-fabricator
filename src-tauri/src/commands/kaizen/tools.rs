//! The tools Copilot reports through in a run. Nothing it says is taken on
//! trust: the numbers a suggestion cites must be ones the telemetry gave, and
//! code it quotes must be in the file. The cards show both from the source.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use github_copilot_sdk::tool::ToolHandler;
use github_copilot_sdk::types::{ToolInvocation, ToolResultExpanded};
use github_copilot_sdk::{Error as SdkError, Tool, ToolResult};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};

use super::model::{Answer, Evidence, KaizenEvent, Kind, Level, Place, Signals, Size, Status, Suggestion};
use super::signals::{clean, unrecorded_event, Row, Telemetry, DAYS};
use crate::commands::advisor::{evidence, mask_secrets};
use crate::commands::util::now_iso;
use crate::types::{ChatToolCall, ChatToolState};

pub const SUGGEST: &str = "fabricator_kaizen_suggest";
pub const QUERY: &str = "fabricator_kaizen_query";
pub const DONE: &str = "fabricator_kaizen_done";

/// Most questions Copilot can ask the telemetry in a run.
pub const MAX_QUERIES: usize = 10;
/// Most new suggestions in a run to record more. They only help the people who
/// use the app by way of later suggestions, so they mustn't crowd out the others.
pub const MAX_TELEMETRY: usize = 2;
const MAX_QUERY_DAYS: u32 = 30;
const ANSWER_ROWS: u32 = 50;
/// How many rows of an answer a card shows.
const SHOWN_ROWS: usize = 5;
const MAX_KQL: usize = 4_000;
const MAX_ANSWER: usize = 8_000;
const MAX_EVIDENCE: usize = 4;
const MAX_PLACES: usize = 4;
const MAX_TITLE: usize = 120;
const MAX_WHY: usize = 600;
const MAX_CHANGE: usize = 1_500;
const MAX_SUMMARY: usize = 500;

/// What Copilot reported so far.
#[derive(Default)]
pub struct Log {
  /// New suggestions, and earlier ones found again.
  pub found: Vec<Suggestion>,
  pub added: usize,
  pub summary: Option<String>,
  pub done: bool,
  answers: Vec<Answer>,
  asked: usize,
}

pub struct Context {
  pub root: PathBuf,
  pub signals: Signals,
  pub earlier: Vec<Suggestion>,
  /// Most new suggestions this run can make.
  pub max: usize,
  pub telemetry: Arc<dyn Telemetry>,
  pub tell: Arc<dyn Fn(KaizenEvent) + Send + Sync>,
  pub log: Mutex<Log>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceParams {
  file: String,
  #[serde(default)]
  line: Option<u32>,
  excerpt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestParams {
  kind: Kind,
  title: String,
  why: String,
  change: String,
  impact: Level,
  effort: Size,
  evidence: Vec<String>,
  #[serde(default)]
  places: Vec<PlaceParams>,
  #[serde(default)]
  watch: Option<String>,
  /// The event that telemetry adds.
  #[serde(default)]
  event: Option<String>,
  #[serde(default)]
  repeats: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryParams {
  question: String,
  kql: String,
  #[serde(default)]
  days: Option<u32>,
}

#[derive(Deserialize)]
struct DoneParams {
  summary: String,
}

fn clip(text: &str, max: usize) -> String {
  let text = text.trim();
  if text.chars().count() <= max {
    return text.to_string();
  }
  text.chars().take(max - 1).chain(['…']).collect()
}

fn same_title(a: &str, b: &str) -> bool {
  let words = |text: &str| text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
  words(a) == words(b)
}

/// The code a suggestion is about, as it is in the file.
fn place(ctx: &Context, params: &PlaceParams) -> Result<Place, String> {
  let file = params.file.trim();
  let rel = evidence::normalize_rel(file, &ctx.root)
    .ok_or_else(|| format!("`{file}` isn't a file in this project. Give a path from the project's folder, such as src/App.tsx."))?;
  let content = evidence::read_text(&ctx.root, &rel).ok_or_else(|| format!("`{rel}` can't be read."))?;
  let (start, end) = evidence::locate(&content, &params.excerpt, params.line)
    .ok_or_else(|| format!("That code isn't in {rel}. Read the file again and copy the exact lines, without line numbers."))?;
  let (excerpt, first) = evidence::window(&content, start, end);
  Ok(Place { file: rel, line: start, excerpt: mask_secrets(&excerpt), first })
}

/// Check a suggestion and keep it. `Err` tells Copilot what to put right.
pub fn record(ctx: &Context, params: SuggestParams) -> Result<Suggestion, String> {
  let (title, why, change) = (clip(&params.title, MAX_TITLE), clip(&params.why, MAX_WHY), clip(&params.change, MAX_CHANGE));
  if title.is_empty() || why.is_empty() || change.is_empty() {
    return Err("A suggestion needs a title, why and change.".into());
  }
  let places = params.places.iter().take(MAX_PLACES).map(|p| place(ctx, p)).collect::<Result<Vec<_>, _>>()?;
  if places.is_empty() && params.kind != Kind::Feature {
    return Err("Only a new feature has no code yet: quote the code this changes in `places`. Find it first, or leave this one out.".into());
  }
  let telemetry = params.kind == Kind::Telemetry;

  let mut log = ctx.log.lock().unwrap();
  let mut cited: Vec<Evidence> = Vec::new();
  for id in params.evidence.iter().map(|id| id.trim().trim_matches('`')) {
    let evidence = ctx
      .signals
      .get(id)
      .map(|metric| Evidence::Metric { metric: metric.clone() })
      .or_else(|| log.answers.iter().find(|a| a.id == id).map(|answer| Evidence::Answer { answer: answer.clone() }))
      .ok_or_else(|| format!("`{id}` isn't a number or an answer you were given. Cite ids exactly as they're written, such as `queries.errorRate` or `query:1`."))?;
    if !telemetry && matches!(&evidence, Evidence::Answer { answer } if answer.total == 0) {
      return Err(format!("`{id}` had no rows, which can mean the app doesn't report it. Only a `telemetry` suggestion can rest on that."));
    }
    if cited.len() < MAX_EVIDENCE && !cited.iter().any(|c| c.id() == id) {
      cited.push(evidence);
    }
  }
  let Some(first) = cited.first() else {
    return Err("Cite at least one number or answer in `evidence`. Without one, leave this suggestion out.".into());
  };
  let watch = if telemetry {
    let name = params.event.as_deref().map(|name| name.trim().trim_matches(['`', '"'])).filter(|name| !name.is_empty());
    let event = name.map(unrecorded_event);
    if let Some(known) = event.as_ref().and_then(|event| ctx.signals.get(&event.id)) {
      return Err(format!(
        "The app already records the event {:?}. Look at what it says, or leave `event` out if you only add detail to it.",
        known.label
      ));
    }
    event
  } else {
    params
      .watch
      .as_deref()
      .and_then(|id| ctx.signals.get(id.trim().trim_matches('`')))
      .or_else(|| cited.iter().find_map(|c| match c { Evidence::Metric { metric } => Some(metric), _ => None }))
      .cloned()
  };

  if log.found.iter().any(|s| same_title(&s.title, &title)) {
    return Err("You already made that suggestion in this run.".into());
  }
  // The same code for the same reason is the same suggestion, whatever it's called.
  // So is the same event.
  let same_code = |s: &Suggestion| {
    s.evidence.first().is_some_and(|e| e.id() == first.id())
      && s.places.first().zip(places.first()).is_some_and(|(a, b)| a.file == b.file && a.excerpt == b.excerpt)
  };
  let same_event = |s: &Suggestion| telemetry && s.watch.as_ref().zip(watch.as_ref()).is_some_and(|(a, b)| a.id == b.id);
  let alike = |s: &Suggestion| same_title(&s.title, &title) || (s.kind == params.kind && (same_code(s) || same_event(s)));
  let repeats = params.repeats.as_deref().map(|id| id.trim().trim_matches('`')).filter(|id| !id.is_empty());
  let earlier = match repeats {
    Some(id) => Some(ctx.earlier.iter().find(|s| s.id == id).ok_or_else(|| format!("There's no earlier suggestion `{id}`."))?),
    None => ctx.earlier.iter().find(|s| alike(s)),
  };
  let now = now_iso();
  let (id, at, again_at) = match earlier {
    Some(s) if s.status == Status::Dismissed => {
      return Err(format!("The user dismissed \"{}\". Don't suggest it again.", s.title));
    }
    Some(s) if s.status == Status::Sent => {
      return Err(format!("The user already sent \"{}\" to chat. Don't suggest it again.", s.title));
    }
    Some(s) if log.found.iter().any(|f| f.id == s.id) => return Err("You already reported that one in this run.".into()),
    Some(s) => (s.id.clone(), s.at.clone(), Some(now)),
    None if log.added >= ctx.max => {
      return Err(format!("That's all {} new suggestions for this run. Finish with `{DONE}`.", ctx.max));
    }
    None if telemetry && log.found.iter().filter(|s| s.kind == Kind::Telemetry && s.again_at.is_none()).count() >= MAX_TELEMETRY => {
      return Err(format!("That's all {MAX_TELEMETRY} suggestions to record more for this run. Suggest what the app can do better, or finish with `{DONE}`."));
    }
    None => {
      log.added += 1;
      (uuid::Uuid::new_v4().simple().to_string()[..8].to_string(), now, None)
    }
  };
  let suggestion = Suggestion {
    id,
    kind: params.kind,
    title,
    why,
    change,
    impact: params.impact,
    effort: params.effort,
    evidence: cited,
    places,
    watch,
    latest: None,
    status: Status::Open,
    at,
    again_at,
    closed_at: None,
  };
  log.found.push(suggestion.clone());
  Ok(suggestion)
}

/// Reaching past the app's own telemetry. A comment can stand before the parenthesis.
static ELSEWHERE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r#"(?i)\b(externaldata|external_table|cluster|database|workspace|app|resource|adx|arg|ai_\w+|\w+_request(_post)?)['"\]]*\s*(\(|//)"#,
  )
  .unwrap()
});
/// Who someone is, or where they are.
static PERSON: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)\b(user_AuthenticatedId|user_AccountId|client_(IP|City|StateOrProvince|CountryOrRegion))\b").unwrap()
});
/// Columns brought along without saying which, under another name: those hide the above.
static UNNAMED: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)\b(pack_all|column_ifexists)\b|\bpack\s*\(\s*\*|\bnarrow\s*(\(|//)|\bproject-(keep|reorder)\b[^|]*\*",
  )
  .unwrap()
});
/// The columns that say it, or tell one visit from another, by the names a query
/// brings them along under: `any_user_Id`, `client_City1`.
static PRIVATE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)((user_(Authenticated|Account)?|session_|operation_(Parent)?|item)Id|client_(IP|City|StateOrProvince|CountryOrRegion))\d*$",
  )
  .unwrap()
});
/// The steps that turn events into totals.
static TOTALS: Lazy<Regex> = Lazy::new(|| {
  Regex::new(
    r"(?i)^\s*(summarize|count|distinct|make-series|top-nested|top-hitters|sample-distinct|evaluate\s+(autocluster|basket|diffpatterns|pivot))\b",
  )
  .unwrap()
});
/// Totals of each visit, request or event, which is a list of them.
static EACH: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"(?i)\bby\b.*\b(session_Id|user_Id|operation_(Parent)?Id|itemId)\b").unwrap());

/// The steps of a query's last statement, which decide what comes back, without
/// what's in parentheses or quotes.
fn steps(kql: &str) -> String {
  let (mut steps, mut depth, mut quote, mut escaped) = (String::new(), 0usize, None, false);
  for c in kql.trim_end_matches(|c: char| c == ';' || c.is_whitespace()).chars() {
    match (quote, c) {
      (Some(_), _) if escaped => escaped = false,
      (Some(_), '\\') => escaped = true,
      (Some(open), _) if c == open => quote = None,
      (Some(_), _) => {}
      (None, '\'' | '"') => quote = Some(c),
      (None, '(') => depth += 1,
      (None, ')') => depth = depth.saturating_sub(1),
      (None, ';') if depth == 0 => steps.clear(),
      (None, _) if depth == 0 => steps.push(if c == '\n' { ' ' } else { c }),
      _ => {}
    }
  }
  steps
}

/// Whether a query answers with totals, rather than with what happened one by one.
fn totals(kql: &str) -> bool {
  steps(kql).split('|').rfind(|step| TOTALS.is_match(step)).is_some_and(|step| !EACH.is_match(step))
}

/// Whether a column tells who someone is or where, or whose visit it was. How
/// many there were doesn't.
fn private(column: &str) -> bool {
  let name = column.to_ascii_lowercase();
  PRIVATE.is_match(&name) && !name.starts_with("dcount") && !name.starts_with("count")
}

/// `value` without what's private in it, for columns that hold others.
fn without_private(value: &Value) -> Value {
  match value {
    Value::Object(map) => {
      map.iter().filter(|(key, _)| !private(key)).map(|(key, value)| (key.clone(), without_private(value))).collect()
    }
    Value::Array(all) => all.iter().map(without_private).collect(),
    Value::String(text) if text.trim_start().starts_with(['{', '[']) => {
      serde_json::from_str::<Value>(text).map_or_else(|_| value.clone(), |inner| without_private(&inner))
    }
    other => other.clone(),
  }
}

const NOT_WHO: &str = "Don't look up who did something. Count sessions instead.";

fn check(kql: &str) -> Result<(), String> {
  if kql.is_empty() || kql.len() > MAX_KQL {
    return Err(format!("Write a KQL query of at most {MAX_KQL} characters."));
  }
  if kql.split(';').any(|statement| statement.trim_start().starts_with('.')) {
    return Err("Only queries can run here, not commands.".into());
  }
  if ELSEWHERE.is_match(kql) {
    return Err("A query can only read this app's own telemetry. If this one does, leave its comments out.".into());
  }
  if PERSON.is_match(kql) {
    return Err(NOT_WHO.into());
  }
  if UNNAMED.is_match(kql) {
    return Err("Name the columns you need, instead of packing them or looking them up.".into());
  }
  if !totals(kql) {
    return Err(
      "Ask for totals: end in a summary, such as `summarize count() by name`, with no row for each visit or event. \
       For an example of a value, summarize `take_any()` of it."
        .into(),
    );
  }
  Ok(())
}

fn cell(value: &Value) -> String {
  match &without_private(value) {
    Value::Null => String::new(),
    Value::String(text) => clean(text),
    Value::Number(n) if n.is_f64() => n.as_f64().map_or(String::new(), |n| ((n * 100.0).round() / 100.0).to_string()),
    other => clean(&other.to_string()),
  }
}

/// Put a question to the telemetry, and keep the answer to cite.
pub async fn query(ctx: &Context, params: QueryParams) -> Result<String, String> {
  let kql = params.kql.trim();
  check(kql)?;
  {
    let mut log = ctx.log.lock().unwrap();
    if log.asked >= MAX_QUERIES {
      return Err(format!("That's all {MAX_QUERIES} questions for this run. Work with the answers you have."));
    }
    log.asked += 1;
  }
  let days = params.days.unwrap_or(DAYS).clamp(1, MAX_QUERY_DAYS);
  let rows: Vec<Row> = ctx.telemetry.query(kql, days, ANSWER_ROWS).await.map_err(|problem| {
    format!("The query failed: {}", problem.detail.unwrap_or_else(|| format!("{:?}", problem.kind)))
  })?;
  // A query that doesn't name its columns gets all of them.
  let columns: Vec<String> =
    rows.first().into_iter().flat_map(Row::keys).filter(|column| !private(column)).cloned().collect();
  if columns.is_empty() && !rows.is_empty() {
    return Err(NOT_WHO.into());
  }
  let text: Vec<Vec<String>> = rows.iter().map(|row| columns.iter().map(|c| row.get(c).map_or(String::new(), cell)).collect()).collect();
  let mut log = ctx.log.lock().unwrap();
  let id = format!("query:{}", log.answers.len() + 1);
  let said = if text.is_empty() {
    format!("No rows. That can mean the app doesn't report it, not that it never happened. Only a `telemetry` suggestion can cite this, as `{id}`.")
  } else {
    let table: Vec<String> = std::iter::once(columns.join(" | ")).chain(text.iter().map(|row| row.join(" | "))).collect();
    format!("Cite this answer as `{id}`.\n{}", clip(&table.join("\n"), MAX_ANSWER))
  };
  log.answers.push(Answer {
    id,
    label: clip(&params.question, MAX_TITLE),
    kql: kql.to_string(),
    columns,
    total: text.len(),
    rows: text.into_iter().take(SHOWN_ROWS).collect(),
  });
  Ok(said)
}

fn reply(result: Result<String, String>) -> ToolResult {
  match result {
    Ok(text) => ToolResult::Expanded(ToolResultExpanded::new(text, "success")),
    Err(text) => ToolResult::Expanded(ToolResultExpanded::new(text.clone(), "failure").with_error(text)),
  }
}

struct SuggestTool(Arc<Context>);
struct QueryTool(Arc<Context>);
struct DoneTool(Arc<Context>);

#[async_trait]
impl ToolHandler for SuggestTool {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let result = match invocation.params::<SuggestParams>() {
      Ok(params) => record(&self.0, params),
      Err(e) => Err(format!("That isn't a suggestion: {e}")),
    };
    Ok(reply(result.map(|suggestion| {
      let kept = format!("Kept \"{}\". Carry on, or finish with `{DONE}`.", suggestion.title);
      (self.0.tell)(KaizenEvent::Suggestion { suggestion: Box::new(suggestion) });
      kept
    })))
  }
}

#[async_trait]
impl ToolHandler for QueryTool {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let params = match invocation.params::<QueryParams>() {
      Ok(params) => params,
      Err(e) => return Ok(reply(Err(format!("That isn't a question: {e}")))),
    };
    let now = || Some(chrono::Utc::now().timestamp_millis() as f64);
    let mut step = ChatToolCall {
      id: uuid::Uuid::new_v4().to_string(),
      name: QUERY.into(),
      title: clip(&params.question, MAX_TITLE),
      state: ChatToolState::Running,
      started_at: now(),
      ..Default::default()
    };
    let tell = |step: &ChatToolCall| (self.0.tell)(KaizenEvent::Activity { tool: Box::new(step.clone()) });
    tell(&step);
    let result = query(&self.0, params).await;
    step.state = if result.is_ok() { ChatToolState::Success } else { ChatToolState::Error };
    step.output = Some(match &result { Ok(text) | Err(text) => text.clone() });
    step.ended_at = now();
    tell(&step);
    Ok(reply(result))
  }
}

#[async_trait]
impl ToolHandler for DoneTool {
  async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, SdkError> {
    let summary = invocation.params::<DoneParams>().map(|p| clip(&p.summary, MAX_SUMMARY)).unwrap_or_default();
    let mut log = self.0.log.lock().unwrap();
    log.done = true;
    log.summary = Some(summary).filter(|s| !s.is_empty());
    Ok(reply(Ok("Done. Reply with one short sentence and stop.".into())))
  }
}

pub fn all(ctx: Arc<Context>) -> Vec<Tool> {
  let text = |about: &str| json!({ "type": "string", "description": about });
  let suggest = Tool::new(SUGGEST)
    .with_description(
      "Make ONE suggestion, once you've checked it against the telemetry and the code. Fabricator checks \
       the ids you cite and the code you quote, and shows the user both beside your words.",
    )
    .with_parameters(json!({
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "kind": { "type": "string", "enum": ["fix", "improve", "feature", "telemetry"], "description": "fix: something fails. improve: something works but could be better. feature: something new. telemetry: something for the app to record, so a later run can tell what you couldn't." },
        "title": text("What to do, in at most 10 words, starting with a verb."),
        "why": text("What the numbers show and what it means for the people who use the app, in 1-3 sentences. Leave the figures out: they're shown beside it. For telemetry: what nobody can tell now, and what knowing it would help decide."),
        "change": text("What to change, concretely enough for a coding agent to build: which screen, data or function, and how it should behave after. For telemetry: what to record, when, and with which attributes."),
        "impact": { "type": "string", "enum": ["high", "medium", "low"], "description": "How much it would matter to the people who use the app. For telemetry, how much better you could tell what they need." },
        "effort": { "type": "string", "enum": ["small", "medium", "large"] },
        "evidence": { "type": "array", "minItems": 1, "maxItems": MAX_EVIDENCE, "items": { "type": "string" }, "description": "Ids of the numbers and answers it rests on, the most telling first. For telemetry, the ones that raise the question, or a query that had no rows." },
        "places": {
          "type": "array",
          "maxItems": MAX_PLACES,
          "description": "The code to change. Required, except for a feature. For telemetry, where what it records happens.",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "file": text("Path from the project's folder."),
              "line": { "type": "integer", "minimum": 1 },
              "excerpt": text("1-10 lines copied exactly from the file, without line numbers."),
            },
            "required": ["file", "excerpt"]
          }
        },
        "watch": text("Id of the number that should move once it's built. Not for telemetry."),
        "event": text("For telemetry that adds an event: its name, in the style of the app's other events, such as `order.left`. With more than one, the main one. The user is told once it's recorded."),
        "repeats": text("Id of the earlier open suggestion this one repeats."),
      },
      "required": ["kind", "title", "why", "change", "impact", "effort", "evidence"]
    }))
    .with_skip_permission(true)
    .with_handler(Arc::new(SuggestTool(ctx.clone())));
  let query = Tool::new(QUERY)
    .with_description(
      "Ask this app's telemetry a follow-up question in KQL, such as which page an error happens on. \
       Read-only, and for totals only: single events and visits can't be listed. The answer gets an id you can cite.",
    )
    .with_parameters(json!({
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "question": text("What you're asking, in a few plain words. The user sees it."),
        "kql": text("A KQL query over pageViews, customEvents, exceptions, traces, requests or customMetrics. Filter on timestamp, end in a summary such as `summarize count() by name`, and leave comments out. The user sees the answer, so give it few, short columns with plain names."),
        "days": { "type": "integer", "minimum": 1, "maximum": MAX_QUERY_DAYS },
      },
      "required": ["question", "kql"]
    }))
    .with_skip_permission(true)
    .with_handler(Arc::new(QueryTool(ctx.clone())));
  let done = Tool::new(DONE)
    .with_description("Finish the run, after your last suggestion or when there's nothing to suggest.")
    .with_parameters(json!({
      "type": "object",
      "additionalProperties": false,
      "properties": { "summary": text("How the app is doing, in one or two plain sentences.") },
      "required": ["summary"]
    }))
    .with_skip_permission(true)
    .with_handler(Arc::new(DoneTool(ctx)));
  vec![suggest, query, done]
}

#[cfg(test)]
pub mod tests {
  use super::super::model::{Group, Metric, Unit};
  use super::super::saved::tests::suggestion;
  use super::super::signals::tests::{metric, Tables};
  use super::*;

  const APP: &str = "export function Orders() {\n  const total = order.lines.reduce(sum);\n  return total;\n}\n";

  /// An app with one source file, whose data queries fail.
  fn context(earlier: Vec<Suggestion>, telemetry: Tables) -> (Context, PathBuf) {
    let root = std::env::temp_dir().join(format!("fab-kaizen-app-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/Orders.tsx"), APP).unwrap();
    let metrics = vec![
      metric("queries.errorRate", Group::App, Unit::Percent, 9.0),
      metric("error:1", Group::Error, Unit::Count, 12.0),
    ];
    let ctx = Context {
      root: root.clone(),
      signals: Signals { metrics, ..Default::default() },
      earlier,
      max: 2,
      telemetry: Arc::new(telemetry),
      tell: Arc::new(|_| {}),
      log: Default::default(),
    };
    (ctx, root)
  }

  pub fn params(value: Value) -> SuggestParams {
    let mut all = json!({
      "kind": "fix", "title": "Handle orders without lines", "why": "Opening one fails.", "change": "Treat no lines as zero.",
      "impact": "high", "effort": "small", "evidence": ["error:1"],
      "places": [{ "file": "src/Orders.tsx", "excerpt": "const total = order.lines.reduce(sum);" }],
    });
    for (key, value) in value.as_object().unwrap() {
      all[key] = value.clone();
    }
    serde_json::from_value(all).unwrap()
  }

  #[test]
  fn a_suggestion_shows_the_telemetrys_numbers_and_the_files_code() {
    let (ctx, root) = context(Vec::new(), Tables::default());
    let kept = record(&ctx, params(json!({ "watch": "queries.errorRate" }))).unwrap();
    assert!(matches!(&kept.evidence[..], [Evidence::Metric { metric }] if metric.now == Some(12.0)));
    assert_eq!((kept.places[0].line, kept.places[0].first, kept.places[0].excerpt.as_str()), (2, 1, APP.trim_end()));
    assert_eq!(kept.watch.unwrap().id, "queries.errorRate");
    let _ = std::fs::remove_dir_all(root);
  }

  #[test]
  fn a_suggestion_without_proof_is_sent_back() {
    let (ctx, root) = context(Vec::new(), Tables::default());
    let refused = |value: Value| record(&ctx, params(value)).unwrap_err();
    assert!(refused(json!({ "evidence": [] })).contains("Cite at least one"));
    assert!(refused(json!({ "evidence": ["queries.made-up"] })).contains("isn't a number"));
    assert!(refused(json!({ "places": [] })).contains("quote the code"));
    assert!(refused(json!({ "places": [{ "file": "src/Orders.tsx", "excerpt": "order.lines.map(x)" }] })).contains("isn't in src/Orders.tsx"));
    assert!(refused(json!({ "places": [{ "file": "../other/secret.ts", "excerpt": "const a = 1" }] })).contains("isn't a file"));
    assert_eq!(ctx.log.lock().unwrap().added, 0);
    // A new feature has no code yet.
    assert!(record(&ctx, params(json!({ "kind": "feature", "places": [] }))).is_ok());
    let _ = std::fs::remove_dir_all(root);
  }

  #[test]
  fn what_the_user_turned_down_or_sent_to_chat_isnt_suggested_again() {
    let earlier = |status| Suggestion { title: "Handle orders without lines".into(), ..suggestion("old", status) };
    for (status, says) in [(Status::Dismissed, "dismissed"), (Status::Sent, "already sent")] {
      let (ctx, root) = context(vec![earlier(status)], Tables::default());
      assert!(record(&ctx, params(json!({ "title": "Handle orders without lines!" }))).unwrap_err().contains(says));
      assert!(record(&ctx, params(json!({ "title": "Other words", "repeats": "old" }))).unwrap_err().contains(says));
      let _ = std::fs::remove_dir_all(root);
    }
    // The same code for the same reason, in other words.
    let (ctx, root) = context(Vec::new(), Tables::default());
    let first = Suggestion { status: Status::Dismissed, ..record(&ctx, params(json!({}))).unwrap() };
    let (ctx, second) = context(vec![first], Tables::default());
    assert!(record(&ctx, params(json!({ "title": "Stop the crash" }))).unwrap_err().contains("dismissed"));
    for dir in [root, second] {
      let _ = std::fs::remove_dir_all(dir);
    }
  }

  #[test]
  fn an_open_suggestion_found_again_keeps_its_place_and_isnt_a_new_one() {
    let (ctx, root) = context(vec![suggestion("old", Status::Open)], Tables::default());
    let again = record(&ctx, params(json!({ "repeats": "old" }))).unwrap();
    assert_eq!((again.id.as_str(), again.at.as_str(), again.again_at.is_some()), ("old", "2026-12-01T10:00:00.000Z", true));
    for title in ["One", "Two"] {
      record(&ctx, params(json!({ "title": title }))).unwrap();
    }
    assert!(record(&ctx, params(json!({ "title": "Three" }))).unwrap_err().contains("all 2 new"));
    let log = ctx.log.lock().unwrap();
    assert_eq!((log.found.len(), log.added), (3, 2));
    drop(log);
    let _ = std::fs::remove_dir_all(root);
  }

  /// Telemetry that would tell why people leave an order without saving it.
  fn telemetry(value: Value) -> SuggestParams {
    let mut all = json!({ "kind": "telemetry", "title": "Record when people leave an order", "event": "order.left" });
    for (key, value) in value.as_object().unwrap() {
      all[key] = value.clone();
    }
    params(all)
  }

  #[tokio::test]
  async fn only_telemetry_can_rest_on_a_question_that_had_no_answer() {
    let (ctx, root) = context(Vec::new(), Tables::default());
    let kql = "customEvents | where name == 'order.left' | summarize count() by name";
    let asked = QueryParams { question: "Where do people leave an order?".into(), kql: kql.into(), days: None };
    assert!(query(&ctx, asked).await.unwrap().contains("as `query:1`"));
    let cites = json!({ "evidence": ["query:1"] });
    assert!(record(&ctx, params(cites.clone())).unwrap_err().contains("had no rows"));
    let kept = record(&ctx, telemetry(cites)).unwrap();
    assert!(matches!(&kept.evidence[..], [Evidence::Answer { answer }] if (answer.total, answer.kql.as_str()) == (0, kql)));
    // It still has to say where in the code.
    assert!(record(&ctx, telemetry(json!({ "title": "Other", "places": [] }))).unwrap_err().contains("quote the code"));
    let _ = std::fs::remove_dir_all(root);
  }

  #[test]
  fn telemetry_waits_for_the_event_it_adds_and_not_for_the_number_behind_it() {
    let (mut ctx, root) = context(Vec::new(), Tables::default());
    ctx.signals.metrics.push(Metric { now: Some(31.0), ..unrecorded_event("order.saved") });
    let kept = record(&ctx, telemetry(json!({ "watch": "error:1", "event": "`order.left`" }))).unwrap();
    assert_eq!(kept.watch, Some(unrecorded_event("order.left")));
    assert!(record(&ctx, telemetry(json!({ "title": "Record saves", "event": "order.saved" }))).unwrap_err().contains("already records"));
    // More about an event that's there isn't an event to wait for.
    let more = record(&ctx, telemetry(json!({ "title": "Record how orders are saved", "event": null }))).unwrap();
    assert_eq!(more.watch, None);
    let _ = std::fs::remove_dir_all(root);
  }

  #[test]
  fn telemetry_leaves_room_for_other_suggestions_and_isnt_made_again_in_other_words() {
    let (mut ctx, root) = context(Vec::new(), Tables::default());
    ctx.max = 5;
    let mut first = None;
    for event in ["order.left", "order.printed"] {
      let kept = record(&ctx, telemetry(json!({ "title": event, "event": event }))).unwrap();
      first.get_or_insert(kept);
    }
    let third = telemetry(json!({ "title": "order.shared", "event": "order.shared" }));
    assert!(record(&ctx, third).unwrap_err().contains("all 2 suggestions to record more"));
    assert!(record(&ctx, params(json!({}))).is_ok());

    let sent = Suggestion { status: Status::Sent, ..first.unwrap() };
    let (ctx, second) = context(vec![sent], Tables::default());
    let again = telemetry(json!({ "title": "See who gives up", "evidence": ["queries.errorRate"] }));
    assert!(record(&ctx, again).unwrap_err().contains("already sent"));
    for dir in [root, second] {
      let _ = std::fs::remove_dir_all(dir);
    }
  }

  #[tokio::test]
  async fn an_answer_can_be_cited_and_names_no_one() {
    let rows = json!([{ "page": "Orders", "who": "ana@contoso.com", "errors": 7.123 }]);
    let (ctx, root) = context(Vec::new(), Tables { answers: vec![("exceptions", Ok(rows))], ..Default::default() });
    let ask = |kql: &str| QueryParams { question: "Where does it fail?".into(), kql: kql.into(), days: None };
    let said = query(&ctx, ask("exceptions | summarize errors = count() by page")).await.unwrap();
    assert!(said.contains("`query:1`") && said.contains("7.12") && !said.contains("contoso"), "{said}");
    let kept = record(&ctx, params(json!({ "evidence": ["query:1"] }))).unwrap();
    assert!(matches!(&kept.evidence[..], [Evidence::Answer { answer }] if answer.label == "Where does it fail?"));
    assert!(query(&ctx, ask("traces | count")).await.unwrap().starts_with("No rows"));
    let _ = std::fs::remove_dir_all(root);
  }

  #[tokio::test]
  async fn an_answer_leaves_out_who_and_where_someone_is() {
    // What `*` gives: every column, some with more of them inside.
    let packed = json!({ "user_Id": "u-9", "page": "Orders", "inner": "{\"client_City\":\"Lisbon\",\"ok\":1}" });
    let rows = json!([{
      "outerMessage": "Failed for 6f9619ff-8b86-d011-b42d-00c04fc964ff", "user_AuthenticatedId": "ana.p", "user_Id1": "u-1",
      "client_City": "Porto", "any_client_IP": "10.1.2.3", "dcount_user_Id": 4, "pack_": packed, "customDimensions": packed.to_string(),
      "session_Id": "76c6668f77534918", "operation_Id": "aa11bb22",
    }]);
    let (ctx, root) = context(Vec::new(), Tables { answers: vec![("exceptions", Ok(rows))], ..Default::default() });
    let ask = |kql: &str| QueryParams { question: "q".into(), kql: kql.into(), days: None };
    let said = query(&ctx, ask("exceptions | summarize arg_max(timestamp, *) by type")).await.unwrap();
    for hidden in ["ana.p", "u-1", "u-9", "Porto", "Lisbon", "10.1.2.3", "6f9619ff", "76c6668f", "aa11bb22"] {
      assert!(!said.contains(hidden), "{hidden} in {said}");
    }
    assert!(said.contains("Failed for (id)") && said.contains("dcount_user_Id") && said.contains("Orders"), "{said}");
    let _ = std::fs::remove_dir_all(root);
  }

  #[test]
  fn an_answer_is_totals_and_not_what_one_person_did() {
    for kql in [
      "exceptions | take 5",
      "exceptions | project timestamp, type, session_Id",
      "let bad = exceptions | distinct session_Id; union pageViews, customEvents | where session_Id in (bad) | order by timestamp asc",
      "pageViews | where session_Id in ((exceptions | distinct session_Id)) | project name",
      "pageViews | where name == '| summarize' | take 5",
      "exceptions | evaluate bag_unpack(customDimensions)",
      "pageViews | summarize make_list(name) by session_Id",
      "pageViews\n| summarize n = count()\n  by name, operation_Id\n| order by n desc",
    ] {
      assert!(!totals(kql), "{kql}");
    }
    for kql in [
      "exceptions | summarize errors = count(), take_any(details) by problemId;",
      "pageViews | where name == 'it\\'s (new' | count",
      "let bad = exceptions | distinct session_Id; pageViews | where session_Id in (bad) | summarize count() by name | top 5 by count_",
      "pageViews | summarize path = make_list(name) by session_Id | summarize visits = count() by tostring(path) | order by visits desc",
      "requests | make-series n = count() on timestamp step 1d by name",
      "exceptions | project type, outerMessage | evaluate autocluster()",
    ] {
      assert!(totals(kql), "{kql}");
    }
  }

  #[tokio::test]
  async fn a_query_only_reads_the_apps_own_telemetry() {
    let (ctx, root) = context(Vec::new(), Tables::default());
    for kql in [
      "",
      ".drop table traces",
      "let a = 1; .show tables",
      "workspace('other').AppTraces",
      "app(\"other\").requests | take 5",
      "externaldata (x: string) ['https://example.com']",
      "print 'https://a' | union (externaldata // a comment\n(x: string) ['https://example.com'])",
      "evaluate http_request('https://example.com')",
      "evaluate http_request_post // a comment\r('https://example.com')",
      "pageViews | distinct user_AuthenticatedId",
      "pageViews | summarize count() by client_CountryOrRegion",
      "exceptions | take 5 | project everything = tostring(pack_all())",
      "find in (exceptions) where true project pack(*)",
      "exceptions | take 5 | evaluate narrow()",
      "print who = toscalar(exceptions | project-keep *Auth*)",
      "pageViews | extend who = column_ifexists(strcat('user_', 'AuthenticatedId'), '')",
    ] {
      let asked = QueryParams { question: "q".into(), kql: kql.into(), days: None };
      assert!(query(&ctx, asked).await.is_err(), "{kql}");
    }
    assert_eq!(ctx.log.lock().unwrap().asked, 0);
    // Names that only look like those.
    for kql in ["requests | summarize failed_requests = countif(success == false), people = dcount(user_Id)", "pageViews | where name == 'app' | count"] {
      assert_eq!(check(kql), Ok(()), "{kql}");
    }
    for n in 0..=MAX_QUERIES {
      let asked = QueryParams { question: "q".into(), kql: "traces | count".into(), days: None };
      assert_eq!(query(&ctx, asked).await.is_ok(), n < MAX_QUERIES);
    }
    let _ = std::fs::remove_dir_all(root);
  }
}
