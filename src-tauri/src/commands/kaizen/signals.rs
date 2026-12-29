//! How a published app is doing, read from its telemetry: the numbers Fabric
//! keeps for every app, and the pages, events and errors the app reports.
//!
//! `rayfin telemetry query` runs each question in the app's own Application
//! Insights, as the Fabric account in use. Emails, ids and numbers in errors
//! are replaced there, before anything reaches this computer, and what looks
//! like a secret is masked here.

use std::path::Path;

use async_trait::async_trait;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::model::{Change, Direction, Group, Metric, Problem, ProblemKind, Signals, Unit};
use crate::commands::advisor::mask_secrets;
use crate::commands::util::now_iso;
use crate::services::exec::{self, CancelToken, RunOptions, RunResult};
use crate::services::fabric_auth;

/// How many days a period has. Two are read, to tell what changed.
pub const DAYS: u32 = 7;
const QUERY_TIMEOUT_MS: u64 = 60_000;
const MAX_ROWS: u32 = 200;
/// Most things of a kind kept: pages, events, errors or functions.
const MOST: usize = 25;
const MAX_LABEL: usize = 200;

pub type Row = Map<String, Value>;

/// Part of the telemetry, read with one question.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Source {
  App,
  Pages,
  Events,
  Errors,
  Logs,
  Functions,
}

impl Source {
  pub const ALL: [Source; 6] =
    [Source::App, Source::Pages, Source::Events, Source::Errors, Source::Logs, Source::Functions];

  /// What the prompt calls it.
  pub fn name(self) -> &'static str {
    match self {
      Source::App => "Fabric's own numbers for the app",
      Source::Pages => "page views",
      Source::Events => "custom events",
      Source::Errors => "exceptions",
      Source::Logs => "error logs",
      Source::Functions => "function requests",
    }
  }

  fn kql(self) -> String {
    let (both, days) = (DAYS * 2, DAYS);
    let recent =
      format!("where timestamp >= ago({both}d) | extend period = iff(timestamp >= ago({days}d), 'now', 'before')");
    // Emails, then ids and numbers: they're personal, or make one error look like many.
    let plain = |text: &str| {
      format!(
        r"substring(replace_regex(replace_regex({text}, @'[^\s@]+@[^\s@]+', '(email)'), @'[0-9a-fA-F]{{8}}-[0-9a-fA-F-]{{27}}|\d+', '#'), 0, 300)"
      )
    };
    // What runs on a server has no session.
    let counted = "total = count(), sessions = dcountif(session_Id, isnotempty(session_Id))";
    let ranked = "by what, period | order by total desc";
    match self {
      Source::App => format!(
        "customMetrics | {recent} | where name == 'BaaSIncomingRequest' \
         | extend what = tostring(customDimensions.OperationName), failed = tostring(customDimensions.Success) == 'False' \
         | summarize total = sum(valueCount), failures = sumif(valueCount, failed), duration = sum(valueSum) by what, period"
      ),
      Source::Pages => {
        format!("pageViews | {recent} | extend what = {} | summarize {counted} {ranked}", plain("name"))
      }
      Source::Events => format!("customEvents | {recent} | extend what = name | summarize {counted} {ranked}"),
      Source::Errors => format!(
        "exceptions | {recent} | extend what = {} | summarize {counted} {ranked}",
        plain("iff(isempty(outerMessage), type, strcat(type, ': ', outerMessage))")
      ),
      Source::Logs => format!(
        "traces | {recent} | where severityLevel >= 3 | extend what = {} | summarize {counted} {ranked}",
        plain("message")
      ),
      Source::Functions => format!(
        "requests | {recent} | extend what = name \
         | summarize total = count(), failures = countif(success == false), slow = percentile(duration, 95) {ranked}"
      ),
    }
  }
}

/// Where the answers come from: the app's telemetry, or a test's stand-in.
#[async_trait]
pub trait Telemetry: Send + Sync {
  /// The rows of `kql` over the last `days`, `max_rows` of them at most.
  async fn query(&self, kql: &str, days: u32, max_rows: u32) -> Result<Vec<Row>, Problem>;
}

/// Ask the telemetry of the app published from `root`.
pub async fn ask(root: &Path, token: &CancelToken, kql: &str, days: u32, max_rows: u32) -> Result<Vec<Row>, Problem> {
  let _signed_in = crate::commands::auth::rayfin_auth_read().await;
  let (span, max) = (format!("P{days}D"), max_rows.to_string());
  let args = ["telemetry", "query", kql, "--timespan", &span, "--max-rows", &max, "--json"];
  let opts = RunOptions { cancel: Some(token.clone()), ..RunOptions::timeout(QUERY_TIMEOUT_MS) };
  let res = fabric_auth::one_at_a_time(exec::run_project_rayfin(root, &args, opts)).await;
  if token.is_cancelled() {
    return Err(Problem::new(ProblemKind::Stopped));
  }
  rows_of(&res)
}

/// The CLI answers with one line of JSON, after anything it had to say first.
fn rows_of(res: &RunResult) -> Result<Vec<Row>, Problem> {
  let answer = res
    .stdout
    .lines()
    .rev()
    .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
    .find(|value| value["status"].is_string());
  match answer {
    Some(answer) if answer["status"] == "success" => {
      Ok(answer["rows"].as_array().into_iter().flatten().filter_map(|row| row.as_object().cloned()).collect())
    }
    Some(answer) => {
      let text = |key: &str| answer["error"][key].as_str().unwrap_or_default();
      Err(problem(text("code"), text("message")))
    }
    // It took too long.
    None if res.stopped => Err(Problem::new(ProblemKind::Unreachable)),
    None => Err(Problem::with(ProblemKind::Failed, fabric_auth::failure_message(res))),
  }
}

fn problem(code: &str, message: &str) -> Problem {
  let says = |text: &str| code == text || message.contains(text);
  let kind = match code {
    "DEPLOYMENT_NOT_CONFIGURED" => ProblemKind::NotPublished,
    "AUTHENTICATION_REQUIRED" => ProblemKind::SignIn,
    "TELEMETRY_QUERY_REQUEST_FAILED" => ProblemKind::Unreachable,
    _ if says("TELEMETRY_NOT_ENABLED") => ProblemKind::NotEnabled,
    _ if says("FEATURE_NOT_ENABLED") => ProblemKind::NotAvailable,
    _ if says("HTTP 401") => ProblemKind::SignIn,
    _ if says("HTTP 403") => ProblemKind::Denied,
    _ => ProblemKind::Failed,
  };
  Problem::with(kind, fabric_auth::redact(message))
}

/// Read everything Kaizen looks at. A part that can't be read is noted, and
/// the rest still counts, unless it says nothing.
pub async fn collect(
  telemetry: &(impl Telemetry + ?Sized),
  token: &CancelToken,
  mut reading: impl FnMut(Source) + Send,
) -> Result<Signals, Problem> {
  let mut signals = Signals { at: now_iso(), days: DAYS, ..Default::default() };
  let mut first = None;
  for source in Source::ALL {
    if token.is_cancelled() {
      return Err(Problem::new(ProblemKind::Stopped));
    }
    reading(source);
    match telemetry.query(&source.kql(), DAYS * 2, MAX_ROWS).await {
      Ok(rows) => {
        let metrics = metrics(source, &rows);
        if metrics.is_empty() {
          signals.empty.push(source);
        }
        add(&mut signals.metrics, metrics);
      }
      // The others would fail the same way.
      Err(problem) if problem.kind != ProblemKind::Failed => return Err(problem),
      Err(problem) => {
        let why = problem.detail.as_deref().unwrap_or("no reason given");
        log::warn!("Kaizen couldn't read {}: {why}", source.name());
        signals.unread.push(source);
        first.get_or_insert(problem);
      }
    }
  }
  match first {
    // The part that's missing may be the one with the activity.
    Some(problem) if !signals.active() => Err(problem),
    _ => Ok(signals),
  }
}

/// An error both thrown and logged counts once, as the larger of the two.
fn add(all: &mut Vec<Metric>, more: Vec<Metric>) {
  for metric in more {
    match all.iter_mut().find(|m| m.id == metric.id) {
      Some(known) if metric.now > known.now => *known = metric,
      Some(_) => {}
      None => all.push(metric),
    }
  }
}

fn text<'a>(row: &'a Row, key: &str) -> &'a str {
  row.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// A number, which the service may write as text.
fn number(row: &Row, key: &str) -> Option<f64> {
  match row.get(key)? {
    Value::Number(n) => n.as_f64(),
    Value::String(s) => s.trim().parse().ok(),
    _ => None,
  }
  .filter(|n: &f64| n.is_finite())
}

/// A duration in milliseconds, which can also be a time span: `00:00:01.2500000`.
fn millis(row: &Row, key: &str) -> Option<f64> {
  number(row, key).or_else(|| {
    let mut parts = text(row, key).split(':').map(|part| part.parse::<f64>().ok());
    let (hours, minutes, seconds) = (parts.next()??, parts.next()??, parts.next()??);
    Some(((hours * 60.0 + minutes) * 60.0 + seconds) * 1000.0)
  })
}

fn round(value: f64, places: i32) -> f64 {
  let scale = 10f64.powi(places);
  (value * scale).round() / scale
}

fn larger(a: Option<f64>, b: Option<f64>) -> Option<f64> {
  match (a, b) {
    (Some(a), Some(b)) => Some(a.max(b)),
    (a, b) => a.or(b),
  }
}

static EMAIL: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+").unwrap());
/// An id such as the one a directory gives each person.
static GUID: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"\b[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\b").unwrap());

/// Text from the telemetry, fit to keep and to show: on one line, not too
/// long, and without emails, ids or secrets.
pub fn clean(text: &str) -> String {
  let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
  let line = EMAIL.replace_all(&mask_secrets(&line), "(email)").into_owned();
  let line = GUID.replace_all(&line, "(id)").into_owned();
  if line.chars().count() <= MAX_LABEL {
    return line;
  }
  line.chars().take(MAX_LABEL - 1).chain(['…']).collect()
}

/// A short id that stays the same for the same thing from run to run.
fn hashed(kind: &str, label: &str) -> String {
  format!("{kind}:{}", &hex::encode(Sha256::digest(label.as_bytes()))[..8])
}

/// What Fabric calls each operation, and what Kaizen does.
const OPERATIONS: [(&str, &str); 6] = [
  ("SignIn", "signIns"),
  ("AppLoad", "appLoads"),
  ("Query", "queries"),
  ("FunctionInvoke", "functions"),
  ("ConnectorInvoke", "connectors"),
  ("Storage", "storage"),
];

/// One period of a thing: how often it happened and failed, and how long it took.
#[derive(Clone, Copy, Default)]
struct Period {
  total: f64,
  failures: f64,
  sessions: Option<f64>,
  ms: Option<f64>,
}

impl Period {
  fn error_rate(&self) -> Option<f64> {
    (self.total > 0.0).then(|| round(100.0 * self.failures / self.total, 2))
  }
}

/// Each thing's rows, this period's and the one before's, in the order they came.
fn periods(rows: &[Row], ms: impl Fn(&Row) -> Option<f64>) -> Vec<(String, Period, Period)> {
  let mut all: Vec<(String, Period, Period)> = Vec::new();
  for row in rows {
    let what = clean(text(row, "what"));
    if what.is_empty() {
      continue;
    }
    let index = match all.iter().position(|(name, ..)| *name == what) {
      Some(index) => index,
      None => {
        all.push((what, Period::default(), Period::default()));
        all.len() - 1
      }
    };
    let period = if text(row, "period") == "now" { &mut all[index].1 } else { &mut all[index].2 };
    // Two things can read the same once they're cleaned.
    period.total += number(row, "total").unwrap_or(0.0);
    period.failures += number(row, "failures").unwrap_or(0.0);
    period.sessions = larger(period.sessions, number(row, "sessions"));
    period.ms = larger(period.ms, ms(row));
  }
  all
}

fn metrics(source: Source, rows: &[Row]) -> Vec<Metric> {
  match source {
    Source::App => app_metrics(rows),
    Source::Pages => counts(rows, Group::Page, "page"),
    Source::Events => counts(rows, Group::Event, "event"),
    Source::Errors | Source::Logs => counts(rows, Group::Error, "error"),
    Source::Functions => function_metrics(rows),
  }
}

fn counts(rows: &[Row], group: Group, kind: &str) -> Vec<Metric> {
  let mut metrics: Vec<Metric> = periods(rows, |_| None)
    .into_iter()
    .map(|(label, now, before)| Metric {
      id: hashed(kind, &label),
      group,
      label,
      unit: Unit::Count,
      now: Some(now.total),
      before: Some(before.total),
      sessions: now.sessions.filter(|n| *n > 0.0),
    })
    .collect();
  metrics.sort_by(|a, b| b.now.partial_cmp(&a.now).unwrap_or(std::cmp::Ordering::Equal));
  metrics.truncate(MOST);
  metrics
}

/// An event the app doesn't record yet, as the number it'll be once it does.
pub fn unrecorded_event(name: &str) -> Metric {
  let label = clean(name);
  Metric { id: hashed("event", &label), group: Group::Event, label, unit: Unit::Count, now: Some(0.0), before: None, sessions: None }
}

/// How often something ran and failed, and how long it took, as numbers of their own.
fn measured(id: &str, group: Group, label: &str, slow: &str, now: Period, before: Period) -> Vec<Metric> {
  let metric = |measure: &str, unit, now, before| Metric {
    id: format!("{id}.{measure}"),
    group,
    label: label.to_string(),
    unit,
    now,
    before,
    sessions: None,
  };
  let ms = |period: Period| period.ms.map(|ms| round(ms, 0));
  let mut all = vec![
    metric("calls", Unit::Count, Some(now.total), Some(before.total)),
    metric("errors", Unit::Count, Some(now.failures), Some(before.failures)),
    metric("errorRate", Unit::Percent, now.error_rate(), before.error_rate()),
  ];
  if now.ms.is_some() || before.ms.is_some() {
    all.push(metric(slow, Unit::Ms, ms(now), ms(before)));
  }
  all
}

fn app_metrics(rows: &[Row]) -> Vec<Metric> {
  let average = |row: &Row| {
    let calls = number(row, "total").filter(|n| *n > 0.0)?;
    Some(number(row, "duration")? / calls)
  };
  let all = periods(rows, average);
  OPERATIONS
    .iter()
    .filter_map(|(operation, id)| Some((id, all.iter().find(|(what, ..)| what == operation)?)))
    .flat_map(|(id, (_, now, before))| measured(id, Group::App, "", "avgMs", *now, *before))
    .collect()
}

fn function_metrics(rows: &[Row]) -> Vec<Metric> {
  periods(rows, |row| millis(row, "slow"))
    .into_iter()
    .take(MOST)
    .flat_map(|(label, now, before)| {
      measured(&hashed("function", &label), Group::Function, &label, "p95Ms", now, before)
    })
    .collect()
}

/// A change in how much something is used has to be this large, on this many uses.
const USE_SHARE: f64 = 0.3;
const USE_LEAST: f64 = 20.0;
/// How often an error has to happen to be worth a look.
const ERROR_LEAST: f64 = 3.0;
/// How many points an error rate has to rise, on this many errors.
const RATE_POINTS: f64 = 1.0;
const RATE_LEAST: f64 = 5.0;
/// How much slower something has to get, and how slow it has to be.
const SLOWER: f64 = 1.5;
const SLOW_MS: f64 = 500.0;
/// How often an event Copilot had the app record has to happen to tell something.
const AWAITED_LEAST: f64 = 5.0;

/// What moved enough since Copilot last looked at the numbers for it to look
/// again. Small and rare things don't count, so a quiet app costs nothing.
/// `awaited` are the ids of events the app was to record so Copilot could tell
/// more: it looks at those once there are enough.
pub fn notable(then: &Signals, now: &Signals, awaited: &[&str]) -> Vec<Change> {
  // Another number of the same thing: how often it ran, for how long it took.
  let beside = |metric: &Metric, measure: &str| {
    let id = metric.id.rsplit_once('.').map_or("", |(id, _)| id);
    now.get(&format!("{id}.{measure}")).and_then(|m| m.now).unwrap_or(0.0)
  };
  let direction = |metric: &Metric, is: f64, was: Option<f64>| -> Option<Direction> {
    let old = was.unwrap_or(0.0);
    let up = if was.is_none() { Direction::New } else { Direction::Up };
    let moved = match (metric.unit, metric.group) {
      (Unit::Percent, _) => is >= old + RATE_POINTS && beside(metric, "errors") >= RATE_LEAST,
      (Unit::Ms, _) => was.is_some() && is >= old * SLOWER && is >= SLOW_MS && beside(metric, "calls") >= USE_LEAST,
      (Unit::Count, Group::Error) => is >= ERROR_LEAST && is >= old * 2.0,
      // The error rate says it.
      (Unit::Count, _) if metric.id.ends_with(".errors") => false,
      (Unit::Count, _) if old < AWAITED_LEAST && awaited.contains(&metric.id.as_str()) => is >= AWAITED_LEAST,
      (Unit::Count, _) if is.max(old) < USE_LEAST => false,
      (Unit::Count, _) if is <= old * (1.0 - USE_SHARE) => return Some(Direction::Down),
      (Unit::Count, _) => is >= old * (1.0 + USE_SHARE),
    };
    moved.then_some(up)
  };
  now
    .metrics
    .iter()
    .filter_map(|metric| {
      let was = then.get(&metric.id).and_then(|m| m.now);
      let direction = direction(metric, metric.now?, was)?;
      Some(Change { direction, metric: metric.clone(), was })
    })
    .collect()
}

/// How the number a suggestion watches is now, when that can be told. An error
/// nobody runs into anymore has no rows, so one missing from a full list is 0.
pub fn latest(signals: &Signals, watch: &Metric) -> Option<Metric> {
  // Without anyone in the app, nothing fails either.
  if !signals.active() {
    return None;
  }
  if let Some(metric) = signals.get(&watch.id) {
    return metric.now.map(|_| metric.clone());
  }
  let reported = |source: Source| !signals.empty.contains(&source);
  let read = |source: Source| !signals.unread.contains(&source);
  let full = signals.metrics.iter().filter(|m| m.group == watch.group).count() < MOST
    && match watch.group {
      Group::Page => read(Source::Pages) && reported(Source::Pages),
      Group::Event => read(Source::Events) && reported(Source::Events),
      Group::Error => read(Source::Errors) && read(Source::Logs),
      Group::App | Group::Function => false,
    };
  full.then(|| Metric { now: Some(0.0), before: None, sessions: None, ..watch.clone() })
}

#[cfg(test)]
pub mod tests {
  use std::sync::Mutex;

  use serde_json::json;

  use super::*;

  /// Answers each question from its table: rows, or a problem.
  #[derive(Default)]
  pub struct Tables {
    pub answers: Vec<(&'static str, Result<Value, Problem>)>,
    pub asked: Mutex<Vec<String>>,
  }

  #[async_trait]
  impl Telemetry for Tables {
    async fn query(&self, kql: &str, _: u32, _: u32) -> Result<Vec<Row>, Problem> {
      self.asked.lock().unwrap().push(kql.to_string());
      match self.answers.iter().find(|(table, _)| kql.starts_with(table)) {
        Some((_, Ok(rows))) => Ok(rows.as_array().unwrap().iter().map(|r| r.as_object().unwrap().clone()).collect()),
        Some((_, Err(problem))) => Err(problem.clone()),
        None => Ok(Vec::new()),
      }
    }
  }

  pub fn metric(id: &str, group: Group, unit: Unit, now: f64) -> Metric {
    Metric { id: id.into(), group, label: String::new(), unit, now: Some(now), before: None, sessions: None }
  }

  fn answer(stdout: &str) -> RunResult {
    RunResult { ok: true, exit_code: Some(0), stdout: stdout.into(), stderr: String::new(), not_found: false, stopped: false }
  }

  #[test]
  fn reads_the_clis_answer_after_what_it_says_first() {
    let said = "A new version is available\n{\"status\":\"success\",\"count\":1,\"rows\":[{\"total\":2}]}\n";
    assert_eq!(rows_of(&answer(said)).unwrap()[0]["total"], 2);
  }

  #[test]
  fn says_why_a_question_failed() {
    let failed = |code: &str, message: &str| {
      let said = json!({ "status": "failed", "error": { "code": code, "message": message } }).to_string();
      rows_of(&answer(&said)).unwrap_err().kind
    };
    let service = |message: &str| failed("TELEMETRY_QUERY_FAILED", message);
    assert_eq!(failed("DEPLOYMENT_NOT_CONFIGURED", ""), ProblemKind::NotPublished);
    assert_eq!(failed("AUTHENTICATION_REQUIRED", ""), ProblemKind::SignIn);
    assert_eq!(failed("TELEMETRY_QUERY_REQUEST_FAILED", ""), ProblemKind::Unreachable);
    assert_eq!(service("The service returned HTTP 400. Code: TELEMETRY_NOT_ENABLED."), ProblemKind::NotEnabled);
    assert_eq!(service("The service returned HTTP 403. Code: FEATURE_NOT_ENABLED."), ProblemKind::NotAvailable);
    assert_eq!(service("The service returned HTTP 403."), ProblemKind::Denied);
    assert_eq!(service("The service returned HTTP 500."), ProblemKind::Failed);
    assert_eq!(rows_of(&answer("not json")).unwrap_err().kind, ProblemKind::Failed);
  }

  #[tokio::test]
  async fn turns_the_answers_into_numbers_a_suggestion_can_cite() {
    let tables = Tables {
      answers: vec![
        (
          "customMetrics",
          Ok(json!([
            { "what": "Query", "period": "now", "total": "200", "failures": 9, "duration": 50_000 },
            { "what": "Query", "period": "before", "total": 100, "failures": 0, "duration": 10_000.0 },
            { "what": "Elsewhere", "period": "now", "total": 5 },
          ])),
        ),
        ("pageViews", Ok(json!([{ "what": "Orders", "period": "now", "total": 40, "sessions": 12 }]))),
        (
          "exceptions",
          Ok(json!([
            { "what": "TypeError: x for ana@contoso.com", "period": "now", "total": 3, "sessions": 2 },
            { "what": "TypeError: x for bo@contoso.com", "period": "now", "total": 4, "sessions": 3 },
          ])),
        ),
        ("traces", Ok(json!([{ "what": "TypeError: x for (email)", "period": "now", "total": 5 }]))),
        (
          "requests",
          Ok(json!([{ "what": "send", "period": "now", "total": 10, "failures": 1, "slow": "00:00:01.2500000" }])),
        ),
      ],
      ..Default::default()
    };
    let mut read = Vec::new();
    let signals = collect(&tables, &CancelToken::new(), |source| read.push(source)).await.unwrap();
    assert_eq!(read, Source::ALL);
    let of = |id: &str| signals.get(id).map(|m| (m.now, m.before)).unwrap();
    assert_eq!(of("queries.calls"), (Some(200.0), Some(100.0)));
    assert_eq!(of("queries.errorRate"), (Some(4.5), Some(0.0)));
    assert_eq!(of("queries.avgMs"), (Some(250.0), Some(100.0)));
    let labelled = |group: Group| signals.metrics.iter().filter(|m| m.group == group).collect::<Vec<_>>();
    assert_eq!(labelled(Group::Page)[0].sessions, Some(12.0));
    // Thrown for two people and logged too: one error, without anyone's email.
    let errors = labelled(Group::Error);
    assert_eq!((errors.len(), errors[0].label.as_str(), errors[0].now), (1, "TypeError: x for (email)", Some(7.0)));
    assert_eq!(labelled(Group::Function).iter().find(|m| m.unit == Unit::Ms).unwrap().now, Some(1250.0));
    assert_eq!(signals.empty, [Source::Events]);
    assert!(signals.active());
  }

  #[tokio::test]
  async fn one_part_that_fails_leaves_the_rest_but_a_missing_sign_in_stops() {
    let token = CancelToken::new();
    let failed = || Err(Problem::with(ProblemKind::Failed, "HTTP 500"));
    let calls = Ok(json!([{ "what": "Query", "period": "now", "total": 5 }]));
    let part = Tables { answers: vec![("customMetrics", calls), ("pageViews", failed())], ..Default::default() };
    assert_eq!(collect(&part, &token, |_| {}).await.unwrap().unread, [Source::Pages]);
    // With nothing in the rest, that isn't an app nobody used.
    let only = Tables { answers: vec![("customMetrics", failed())], ..Default::default() };
    assert_eq!(collect(&only, &token, |_| {}).await.unwrap_err().kind, ProblemKind::Failed);

    let tables = ["customMetrics", "pageViews", "customEvents", "exceptions", "traces", "requests"];
    let all = Tables { answers: tables.map(|table| (table, failed())).into(), ..Default::default() };
    assert_eq!(collect(&all, &token, |_| {}).await.unwrap_err().kind, ProblemKind::Failed);

    let signed_out = Err(Problem::new(ProblemKind::SignIn));
    let out = Tables { answers: vec![("customMetrics", signed_out)], ..Default::default() };
    assert_eq!(collect(&out, &token, |_| {}).await.unwrap_err().kind, ProblemKind::SignIn);
    assert_eq!(out.asked.lock().unwrap().len(), 1);
  }

  #[test]
  fn an_error_that_stopped_happening_counts_as_none() {
    let calls = metric("queries.calls", Group::App, Unit::Count, 50.0);
    let gone = metric("error:1", Group::Error, Unit::Count, 37.0);
    let rate = Metric { now: None, ..metric("queries.errorRate", Group::App, Unit::Percent, 0.0) };
    let signals = Signals { metrics: vec![calls, rate.clone()], empty: vec![Source::Pages, Source::Errors], ..Default::default() };
    let now = |signals: &Signals, watch: &Metric| latest(signals, watch).and_then(|m| m.now);
    assert_eq!(now(&signals, &gone), Some(0.0));
    // Nothing to measure, or to tell it from: a rate of no queries, pages the app
    // doesn't report, a part that wasn't read, and an app nobody used.
    assert_eq!(now(&signals, &rate), None);
    assert_eq!(now(&signals, &metric("page:1", Group::Page, Unit::Count, 9.0)), None);
    assert_eq!(now(&Signals { unread: vec![Source::Logs], ..signals.clone() }, &gone), None);
    assert_eq!(now(&Signals { metrics: Vec::new(), ..signals }, &gone), None);
  }

  #[tokio::test]
  async fn an_event_a_suggestion_adds_is_known_by_its_name_once_its_recorded() {
    let left = unrecorded_event("order.left");
    let read = |events: Value| async move {
      let tables = Tables { answers: vec![("customEvents", Ok(events))], ..Default::default() };
      collect(&tables, &CancelToken::new(), |_| {}).await.unwrap()
    };
    let saved = json!({ "what": "order.saved", "period": "now", "total": 31 });
    let before = read(json!([saved])).await;
    assert_eq!(latest(&before, &left).and_then(|m| m.now), Some(0.0));
    let after = read(json!([saved, { "what": "order.left", "period": "now", "total": 12 }])).await;
    assert_eq!(latest(&after, &left).and_then(|m| m.now), Some(12.0));
  }

  #[test]
  fn only_a_change_that_matters_is_notable() {
    let signals = |metrics: Vec<Metric>| Signals { metrics, ..Default::default() };
    let moved = |then: Vec<Metric>, now: Vec<Metric>| {
      let changes = notable(&signals(then), &signals(now), &["event:1"]);
      changes.iter().map(|c| format!("{} {:?}", c.metric.id, c.direction)).collect::<Vec<_>>().join(", ")
    };
    let calls = |n| metric("queries.calls", Group::App, Unit::Count, n);
    let errors = |n| metric("queries.errors", Group::App, Unit::Count, n);
    let rate = |n| metric("queries.errorRate", Group::App, Unit::Percent, n);
    let ms = |n| metric("queries.avgMs", Group::App, Unit::Ms, n);
    let error = |n| metric("error:1", Group::Error, Unit::Count, n);
    let page = |n| metric("page:1", Group::Page, Unit::Count, n);

    assert_eq!(moved(vec![calls(100.0), rate(0.5)], vec![calls(110.0), errors(2.0), rate(1.8)]), "", "two errors");
    assert_eq!(
      moved(vec![calls(100.0), rate(0.5)], vec![calls(110.0), errors(9.0), rate(8.0)]),
      "queries.errorRate Up"
    );
    assert_eq!(moved(vec![calls(100.0), ms(200.0)], vec![calls(100.0), ms(450.0)]), "", "still quick");
    assert_eq!(moved(vec![calls(100.0), ms(400.0)], vec![calls(100.0), ms(900.0)]), "queries.avgMs Up");
    assert_eq!(moved(vec![], vec![error(1.0)]), "", "it happened once");
    assert_eq!(moved(vec![], vec![error(3.0)]), "error:1 New");
    assert_eq!(moved(vec![error(4.0)], vec![error(5.0)]), "");
    assert_eq!(moved(vec![page(4.0)], vec![page(12.0)]), "", "too few to tell");
    assert_eq!(moved(vec![page(100.0)], vec![page(40.0)]), "page:1 Down");
    assert_eq!(moved(vec![], vec![page(30.0)]), "page:1 New");

    let awaited = |n| metric("event:1", Group::Event, Unit::Count, n);
    assert_eq!(moved(vec![], vec![awaited(4.0)]), "", "too few to tell");
    assert_eq!(moved(vec![], vec![awaited(5.0)]), "event:1 New");
    assert_eq!(moved(vec![awaited(2.0)], vec![awaited(6.0)]), "event:1 Up", "there were too few before");
    assert_eq!(moved(vec![awaited(5.0)], vec![awaited(9.0)]), "", "Copilot looked at it already");
    assert_eq!(moved(vec![], vec![metric("event:2", Group::Event, Unit::Count, 9.0)]), "", "nobody waits for it");
  }
}
