//! Copilot's summary of each app for Ask: what it's for, questions its data can
//! answer, and words people would use about it. Written from the app's facts,
//! README and first chat requests, one app at a time in the background, and
//! again only when those change ([`index::Entry::needs_summary`]). An app
//! without a summary is still found by its name and data model.

use std::collections::{HashSet, VecDeque};
use std::sync::{Mutex, MutexGuard};

use once_cell::sync::Lazy;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use super::facts::{clip, AppFacts};
use super::index::{self, Summary};
use crate::commands::util::now_iso;
use crate::services::{history, store};

const SUMMARY_CHARS: usize = 400;
const QUESTIONS: usize = 5;
const QUESTION_CHARS: usize = 160;
const KEYWORDS: usize = 20;
const KEYWORD_CHARS: usize = 40;
/// The user's first requests in the app's chat: what they asked Copilot to build.
const REQUESTS: usize = 4;
const REQUEST_CHARS: usize = 400;
const FIELDS_LISTED: usize = 25;

#[derive(Default)]
struct Queue {
  waiting: VecDeque<String>,
  running: Option<String>,
  /// A worker is taking the queue.
  working: bool,
}

static QUEUE: Lazy<Mutex<Queue>> = Lazy::new(Default::default);

fn queue() -> MutexGuard<'static, Queue> {
  QUEUE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The projects whose summaries are being written, or waiting to be.
pub fn pending() -> HashSet<String> {
  let q = queue();
  q.waiting.iter().cloned().chain(q.running.clone()).collect()
}

/// Write `project_id`'s summary once the ones before it are done.
pub fn enqueue(app: &AppHandle, project_id: &str) {
  let start = {
    let mut q = queue();
    if q.running.as_deref() != Some(project_id) && !q.waiting.iter().any(|id| id == project_id) {
      q.waiting.push_back(project_id.to_string());
    }
    !std::mem::replace(&mut q.working, true)
  };
  if start {
    let app = app.clone();
    tauri::async_runtime::spawn(work(app));
  }
}

/// Forget the summaries waiting: the experiment was turned off.
pub fn clear() {
  queue().waiting.clear();
}

async fn work(app: AppHandle) {
  loop {
    let next = {
      let mut q = queue();
      let next = if store::ask_apps_enabled() { q.waiting.pop_front() } else { None };
      if next.is_none() {
        q.waiting.clear();
        q.working = false;
      }
      q.running = next.clone();
      next
    };
    let Some(project_id) = next else {
      super::emit_index(&app);
      return;
    };
    super::emit_index(&app);
    if let Err(error) = summarize(&app, &project_id).await {
      log::warn!("Ask couldn't summarize an app: {error}");
    }
    queue().running = None;
  }
}

/// The user's first requests in a project's chat.
pub fn first_requests(project_id: &str) -> Vec<String> {
  history::load_history(project_id)
    .into_iter()
    .filter(|m| m.role == "user" && !m.text.trim().is_empty())
    .take(REQUESTS)
    .map(|m| clip(&m.text, REQUEST_CHARS))
    .collect()
}

/// The language the summary is written in: the one Fabricator is shown in.
fn language_name() -> &'static str {
  match crate::i18n::language() {
    "es" => "Spanish",
    "de" => "German",
    "ja" => "Japanese",
    "pt-BR" => "Brazilian Portuguese",
    _ => "English",
  }
}

fn prompt(name: &str, facts: &AppFacts, requests: &[String], language: &str) -> String {
  let mut parts = vec![format!(
    "Describe this app for an assistant that answers people's questions from their own apps, so it can tell which \
app answers what. Reply with JSON only, written in {language}:\n\
{{\"summary\": \"<one or two sentences: what the app is for and what data it keeps>\", \
\"questions\": [\"<up to {QUESTIONS} questions its data can answer>\"], \
\"keywords\": [\"<up to 15 words people would use about it, in {language} and English>\"]}}"
  )];
  parts.push(format!("App name: {name}"));
  if !requests.is_empty() {
    let asked: Vec<String> = requests.iter().map(|r| format!("- {r}")).collect();
    parts.push(format!("What its maker asked Copilot to build:\n{}", asked.join("\n")));
  }
  let entities: Vec<String> = facts
    .entities
    .iter()
    .chain(facts.connectors.iter().flat_map(|c| c.entities.iter()))
    .map(|e| {
      let fields: Vec<String> = e
        .fields
        .iter()
        .take(FIELDS_LISTED)
        .map(|f| match (&f.to, f.values.is_empty()) {
          (Some(to), _) => format!("{} → {to}", f.name),
          (None, false) => format!("{} ({})", f.name, f.values.join("|")),
          (None, true) => format!("{} ({})", f.name, f.kind),
        })
        .collect();
      format!("- {}: {}", e.name, fields.join(", "))
    })
    .collect();
  if !entities.is_empty() {
    parts.push(format!("Its data (entities and their fields):\n{}", entities.join("\n")));
  }
  if !facts.functions.is_empty() {
    let functions: Vec<String> =
      facts.functions.iter().map(|f| format!("- {}{}", f.name, f.signature.as_deref().unwrap_or(""))).collect();
    parts.push(format!("Its functions:\n{}", functions.join("\n")));
  }
  if !facts.connectors.is_empty() {
    let connectors: Vec<String> = facts.connectors.iter().map(|c| format!("- {} ({})", c.name, c.kind)).collect();
    parts.push(format!("Its connectors to Microsoft Fabric data:\n{}", connectors.join("\n")));
  }
  if let Some(readme) = &facts.readme {
    parts.push(format!("README.md:\n{readme}"));
  }
  parts.join("\n\n")
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Reply {
  summary: String,
  questions: Vec<String>,
  keywords: Vec<String>,
}

/// The summary in the model's reply: the JSON object in it, its texts limited.
fn parse(reply: &str) -> Option<(String, Vec<String>, Vec<String>)> {
  let start = reply.find('{')?;
  let end = reply.rfind('}')?;
  let parsed: Reply = serde_json::from_str(reply.get(start..=end)?).ok()?;
  let summary = clip(&parsed.summary, SUMMARY_CHARS);
  if summary.is_empty() {
    return None;
  }
  let list = |items: Vec<String>, most: usize, chars: usize| -> Vec<String> {
    items.iter().map(|i| clip(i, chars)).filter(|i| !i.is_empty()).take(most).collect()
  };
  Some((summary, list(parsed.questions, QUESTIONS, QUESTION_CHARS), list(parsed.keywords, KEYWORDS, KEYWORD_CHARS)))
}

async fn summarize(app: &AppHandle, project_id: &str) -> Result<(), String> {
  let (Some(project), Some(entry)) = (store::find_project(project_id), index::get(project_id)) else {
    return Ok(());
  };
  if !entry.needs_summary() {
    return Ok(());
  }
  let text = prompt(&project.name, &entry.facts, &first_requests(project_id), language_name());
  // A folder of Ask's own, so the session reads none of the app's files as instructions.
  let cwd = index::dir();
  std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
  let state = app.state::<crate::state::AppState>();
  let reply =
    crate::commands::transient::run_transient(state.inner(), &cwd.to_string_lossy(), None, None, text, &[], None).await?;
  let (summary, questions, keywords) = parse(&reply).ok_or("the reply had no summary")?;
  index::set_summary(
    project_id,
    Summary { text: summary, questions, keywords, facts_hash: entry.facts_hash, written_at: now_iso() },
  )?;
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::facts::{Connector, Entity, Field, Function};

  #[test]
  fn the_prompt_carries_what_the_app_is_made_of() {
    let facts = AppFacts {
      entities: vec![Entity {
        name: "Deal".into(),
        root: "deals".into(),
        fields: vec![
          Field { name: "amount".into(), kind: "decimal".into(), ..Default::default() },
          Field { name: "stage".into(), kind: "enum".into(), values: vec!["open".into(), "won".into()], ..Default::default() },
          Field { name: "owner".into(), kind: "relation".into(), to: Some("Rep".into()), ..Default::default() },
        ],
        ..Default::default()
      }],
      functions: vec![Function { name: "forecast".into(), signature: Some("(quarter: string): number".into()) }],
      connectors: vec![Connector { name: "sales".into(), kind: "fabric-semanticmodel".into(), ..Default::default() }],
      readme: Some("# Pipeline\nOur sales pipeline.".into()),
      ..Default::default()
    };
    let text = prompt("Pipeline", &facts, &["Build a sales pipeline tracker".into()], "German");
    assert!(text.contains("written in German"));
    assert!(text.contains("App name: Pipeline"));
    assert!(text.contains("- Build a sales pipeline tracker"));
    assert!(text.contains("- Deal: amount (decimal), stage (open|won), owner → Rep"));
    assert!(text.contains("- forecast(quarter: string): number"));
    assert!(text.contains("- sales (fabric-semanticmodel)"));
    assert!(text.contains("Our sales pipeline."));
  }

  #[test]
  fn the_reply_is_read_from_its_json() {
    let reply = "Here you go:\n```json\n{\"summary\": \"Tracks deals.\", \"questions\": [\"Which deals closed?\", \"\"], \
                 \"keywords\": [\"sales\", \"pipeline\"]}\n```";
    let (summary, questions, keywords) = parse(reply).unwrap();
    assert_eq!(summary, "Tracks deals.");
    assert_eq!(questions, ["Which deals closed?"]);
    assert_eq!(keywords, ["sales", "pipeline"]);
    assert_eq!(parse("{\"summary\": \"  \"}"), None);
    assert_eq!(parse("no json here"), None);
    let long = format!("{{\"summary\": \"{}\", \"keywords\": {:?}}}", "word ".repeat(200), vec!["k"; 50]);
    let (summary, _, keywords) = parse(&long).unwrap();
    assert!(summary.chars().count() <= SUMMARY_CHARS + 1);
    assert_eq!(keywords.len(), KEYWORDS);
  }
}
