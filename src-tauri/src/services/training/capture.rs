//! Recording a Build chat turn as it finishes (see `commands::chat::run_turn`):
//! the turn's events from its session, the tools the session offered, and the
//! earlier turns of the chat the model still saw, as context, when they aren't
//! recorded yet.

use std::collections::HashMap;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use github_copilot_sdk::session::Session;
use serde_json::Value;

use super::convert;
use super::store::{self, Store, TurnMeta, TurnRecord};

/// How long reading the session's events may take: the whole chat comes back.
const EVENTS_WAIT: Duration = Duration::from_secs(60);
const TOOLS_WAIT: Duration = Duration::from_secs(15);

/// What the chat knows about a turn that just finished.
#[derive(Clone, Debug, Default)]
pub struct LiveTurn {
  pub project_id: String,
  pub project_name: String,
  /// The chat's id for the turn, which a rating names.
  pub turn_id: String,
  pub session_id: String,
  /// The id of the event of the message that started the turn.
  pub first_event_id: String,
  /// How the turn ended (`ok`, `error`, `cancelled`, `timed_out`, `incomplete`).
  pub outcome: String,
  pub attempts: u32,
  pub mode: Option<String>,
  pub requested_model: Option<String>,
  pub effort: Option<String>,
  pub plugins: Vec<String>,
}

/// Record `turn`, reading its `session`. Best effort: a failure is logged and
/// the turn goes unrecorded; the chat never waits on it.
pub async fn capture(session: Arc<Session>, turn: LiveTurn) {
  let events = match tokio::time::timeout(EVENTS_WAIT, session.get_events()).await {
    Ok(Ok(events)) => events,
    Ok(Err(e)) => {
      log::warn!("training data: couldn't read the chat's events: {e}");
      return;
    }
    Err(_) => {
      log::warn!("training data: reading the chat's events timed out");
      return;
    }
  };
  let tools = match tokio::time::timeout(TOOLS_WAIT, session.rpc().tools().get_current_metadata()).await {
    Ok(Ok(result)) => result.tools.and_then(|tools| serde_json::to_value(tools).ok()),
    Ok(Err(e)) => {
      log::warn!("training data: couldn't read the chat's tools: {e}");
      None
    }
    Err(_) => None,
  };
  let events: Vec<Value> = events.into_iter().filter_map(|e| serde_json::to_value(e).ok()).collect();
  let recorded = tokio::task::spawn_blocking(move || {
    let file = super::backfill::sessions_dir().join(&turn.session_id).join("events.jsonl");
    let usage = saved_usage(&file, &turn.first_event_id, convert::is_marked(&events));
    store::with(|s| record_live(s, &events, tools, &turn, usage))
  })
  .await;
  match recorded {
    Ok(Ok(written)) => log::info!("training data: recorded a chat turn ({written} records)"),
    Ok(Err(e)) => log::warn!("training data: couldn't record the chat turn: {e}"),
    Err(e) => log::warn!("training data: recording the chat turn failed: {e}"),
  }
}

/// The record of turn `i` of a session's `events`, with what its events tell
/// (the meta's chat-side fields are left for the caller); its system prompt
/// goes into a blob.
pub(super) fn record_for(
  store: &Store,
  events: &[Value],
  turns: &[Range<usize>],
  i: usize,
  skills: &HashMap<String, String>,
  session_id: &str,
  now: &str,
) -> std::io::Result<TurnRecord> {
  let turn = turns[i].clone();
  let trimmed = convert::trim(&events[turn.clone()], skills);
  let (window_start, summary) = convert::history_window(events, turns, i);
  let system = match convert::system_prompt(events, &turn) {
    Some(text) => Some(store.put_blob(&Value::String(text))?),
    None => None,
  };
  let facts = trimmed.facts;
  let selected = convert::selected_model(events, turn.start);
  let models = facts.models.iter().map(|m| convert::selection_id(m, selected.as_deref())).collect();
  Ok(TurnRecord {
    meta: TurnMeta {
      key: format!("{session_id}:{}", convert::event_id(&events[turn.start])),
      session_id: session_id.to_string(),
      index: i as u32,
      window_start: window_start as u32,
      started_at: facts.started_at,
      recorded_at: now.to_string(),
      models,
      outcome: facts.outcome,
      attempts: 1,
      tools_called: facts.tools_called,
      work_iq: facts.work_iq,
      has_images: facts.has_images,
      compacted: facts.compacted,
      model_calls: facts.model_calls,
      tokens: facts.tokens,
      ..Default::default()
    },
    system,
    summary,
    events: trimmed.events,
    ..Default::default()
  })
}

/// The model calls a turn made and their tokens (the largest prompt one read,
/// plus what they all wrote), from its usage records. `Session::get_events`
/// leaves those out, so a turn recorded as it finishes reads them from the
/// session's saved events: from its first event to the next turn's.
pub fn saved_usage(file: &Path, first_event_id: &str, marked: bool) -> Option<(u32, u64)> {
  let text = std::fs::read_to_string(file).ok()?;
  let (mut in_turn, mut calls, mut max_input, mut output) = (false, 0u32, 0u64, 0u64);
  for line in text.lines() {
    if !line.contains("\"session.usage_record\"") && !line.contains("\"user.message\"") {
      continue;
    }
    let Ok(ev) = serde_json::from_str::<Value>(line) else { continue };
    if !in_turn {
      in_turn = convert::event_id(&ev) == first_event_id;
      continue;
    }
    if convert::starts_turn(&ev, marked) {
      break;
    }
    if let Some((input, out)) = convert::usage_of(&ev) {
      calls += 1;
      max_input = max_input.max(input);
      output += out;
    }
  }
  in_turn.then_some((calls, max_input + output))
}

/// Record `turn` from its session's `events` and the `tools` it offered, with
/// the earlier turns of the chat its history holds, as context, when they
/// aren't recorded yet; `usage` is its model calls and tokens, when the events
/// leave them out (see [`saved_usage`]). Returns how many records were written.
pub fn record_live(
  store: &mut Store,
  events: &[Value],
  tools: Option<Value>,
  turn: &LiveTurn,
  usage: Option<(u32, u64)>,
) -> Result<u32, String> {
  let marked = convert::is_marked(events);
  let turns = convert::turn_ranges(events, marked);
  let i = turns
    .iter()
    .position(|r| convert::event_id(&events[r.start]) == turn.first_event_id)
    .ok_or("the turn's message isn't among the chat's events")?;
  let skills = convert::skill_texts(events);
  let now = chrono::Utc::now().to_rfc3339();
  let io = |e: std::io::Error| e.to_string();
  let mut record = record_for(store, events, &turns, i, &skills, &turn.session_id, &now).map_err(io)?;
  record.tools = match &tools {
    Some(tools) => Some(store.put_blob(tools).map_err(io)?),
    None => None,
  };
  let window_start = record.meta.window_start as usize;
  let meta = &mut record.meta;
  meta.source = "live".into();
  meta.project_id = Some(turn.project_id.clone());
  meta.project_name = Some(turn.project_name.clone());
  meta.turn_id = Some(turn.turn_id.clone());
  meta.outcome = turn.outcome.clone();
  meta.attempts = turn.attempts.max(1);
  meta.mode = turn.mode.clone();
  meta.requested_model = turn.requested_model.clone();
  meta.effort = turn.effort.clone();
  meta.plugins = turn.plugins.clone();
  meta.tools_approximate = tools.is_none();
  if let Some((calls, tokens)) = usage.filter(|_| meta.model_calls == 0) {
    meta.model_calls = calls;
    meta.tokens = tokens;
  }
  let mut written = u32::from(store.insert(record).map_err(io)?);
  for j in window_start..i {
    let key = format!("{}:{}", turn.session_id, convert::event_id(&events[turns[j].start]));
    if store.get(&key).is_some() {
      continue;
    }
    let mut context = record_for(store, events, &turns, j, &skills, &turn.session_id, &now).map_err(io)?;
    context.meta.source = "live".into();
    context.meta.context_only = true;
    context.meta.project_id = Some(turn.project_id.clone());
    context.meta.project_name = Some(turn.project_name.clone());
    written += u32::from(store.insert(context).map_err(io)?);
  }
  Ok(written)
}
