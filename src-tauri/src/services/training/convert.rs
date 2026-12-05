//! Reading a Copilot session's events: where its Build chat turns start, what
//! of a turn the store keeps, and how a recorded turn becomes chat messages in
//! the format fine-tuning tools take (Hugging Face / OpenAI `messages`).
//!
//! The events are the session's persisted timeline, as `Session::get_events`
//! returns it and the Copilot CLI saves it (`events.jsonl`), as JSON values:
//! `{ id, timestamp, type, data, agentId? }`. Only the main agent's count: a
//! subagent's work reaches the main agent as its tool's result.

use std::collections::HashMap;
use std::ops::Range;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::services::byok::CONTINUE_PROMPT;
use crate::services::iq::Iq;

/// How every Build chat message starts: Fabricator's note on how the app's
/// changes go live (see `commands::chat::turn_text`).
pub const TURN_NOTE: &str = "[Fabricator: ";

/// The event's type, such as `assistant.message`.
pub fn kind(ev: &Value) -> &str {
  ev.get("type").and_then(Value::as_str).unwrap_or_default()
}

pub fn event_id(ev: &Value) -> &str {
  ev.get("id").and_then(Value::as_str).unwrap_or_default()
}

fn data(ev: &Value) -> &Value {
  ev.get("data").unwrap_or(&Value::Null)
}

fn field<'a>(v: &'a Value, key: &str) -> &'a str {
  v.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// The event is the main agent's (or the session's), not a subagent's.
pub fn is_main(ev: &Value) -> bool {
  ev.get("agentId").and_then(Value::as_str).is_none_or(str::is_empty)
}

/// Whether the session's Build chat messages carry Fabricator's note, as every
/// one sent since Fabricator began adding it does.
pub fn is_marked(events: &[Value]) -> bool {
  events.iter().any(|e| {
    let content = field(data(e), "content");
    kind(e) == "user.message" && is_main(e) && content.starts_with(TURN_NOTE) && !content.starts_with(CONTINUE_PROMPT)
  })
}

/// A user message that starts a Build chat turn: one sent as a message of its
/// own, not one steering a running turn, context Copilot added, or the prompt
/// asking a model to go on; in a session that marks its turns, one with
/// Fabricator's note.
pub fn starts_turn(ev: &Value, marked: bool) -> bool {
  if kind(ev) != "user.message" || !is_main(ev) {
    return false;
  }
  let d = data(ev);
  let content = field(d, "content");
  let source = field(d, "source");
  let delivery = field(d, "delivery");
  !content.trim().is_empty()
    && (source.is_empty() || source == "user")
    && (delivery.is_empty() || delivery == "idle")
    && !content.starts_with(CONTINUE_PROMPT)
    && (!marked || content.starts_with(TURN_NOTE))
}

/// A session's turns, as ranges of its events: each from the message that
/// starts it to the next one's.
pub fn turn_ranges(events: &[Value], marked: bool) -> Vec<Range<usize>> {
  let starts: Vec<usize> =
    events.iter().enumerate().filter(|(_, e)| starts_turn(e, marked)).map(|(i, _)| i).collect();
  starts.iter().enumerate().map(|(n, &s)| s..starts.get(n + 1).copied().unwrap_or(events.len())).collect()
}

/// Where the turn's first answer is, or its end when nothing answered.
fn first_answer(events: &[Value], turn: &Range<usize>) -> usize {
  events[turn.clone()]
    .iter()
    .position(|e| kind(e) == "assistant.message" && is_main(e))
    .map_or(turn.end, |i| turn.start + i)
}

/// The model the chat had picked at event `at`: the session's latest
/// `session.start` or `session.model_change` before it, as Fabricator names
/// models (`ollama/gemma4:latest` for one on the user's own key or server).
pub fn selected_model(events: &[Value], at: usize) -> Option<String> {
  events[..at.min(events.len())]
    .iter()
    .rev()
    .filter(|e| is_main(e))
    .find_map(|e| match kind(e) {
      "session.model_change" => Some(field(data(e), "newModel")),
      "session.start" => Some(field(data(e), "selectedModel")),
      _ => None,
    })
    .filter(|m| !m.is_empty())
    .map(str::to_string)
}

/// A model as Fabricator names it: the runtime names one on the user's own key
/// or server by the provider's id alone (`gemma4:latest`), so it takes the
/// provider from the chat's pick (`ollama/gemma4:latest`).
pub fn selection_id(model: &str, selected: Option<&str>) -> String {
  match selected.and_then(|s| s.split_once('/')) {
    Some((provider, id)) if !model.contains('/') && id == model => format!("{provider}/{model}"),
    _ => model.to_string(),
  }
}

/// The system prompt a turn's model calls ran with: the session's latest
/// before the turn's first answer (a session writes it as its first message
/// goes, after the message itself).
pub fn system_prompt(events: &[Value], turn: &Range<usize>) -> Option<String> {
  events[..first_answer(events, turn)]
    .iter()
    .rev()
    .find(|e| kind(e) == "system.message" && is_main(e) && field(data(e), "role") != "developer")
    .map(|e| field(data(e), "content").to_string())
    .filter(|s| !s.trim().is_empty())
}

/// The text of each skill invoked in the session, by the content id the events
/// that deliver it name (`sha256:<hex>` of the text).
pub fn skill_texts(events: &[Value]) -> HashMap<String, String> {
  events
    .iter()
    .filter(|e| kind(e) == "skill.invoked")
    .filter_map(|e| {
      let text = data(e).get("content")?.as_str()?;
      Some((format!("sha256:{}", hex::encode(Sha256::digest(text.as_bytes()))), text.to_string()))
    })
    .collect()
}

/// The last compaction or truncation among `events`: the summary a compaction
/// left (`Some(None)` for a truncation, which leaves none).
fn last_boundary(events: &[Value]) -> Option<Option<String>> {
  events.iter().rev().filter(|e| is_main(e)).find_map(|e| match kind(e) {
    "session.compaction_complete" if data(e).get("success").and_then(Value::as_bool) != Some(false) => {
      Some(Some(field(data(e), "summaryContent").to_string()).filter(|s| !s.trim().is_empty()))
    }
    "session.truncation" => Some(None),
    _ => None,
  })
}

/// Where the history the model saw in turn `i` begins: the first turn after the
/// session last compacted (or truncated) its history before then, with the
/// summary that compaction left. One early in turn `i` itself, before its first
/// answer, starts the history at turn `i`.
pub fn history_window(events: &[Value], turns: &[Range<usize>], i: usize) -> (usize, Option<String>) {
  let turn = &turns[i];
  if let Some(summary) = last_boundary(&events[turn.start..first_answer(events, turn)]) {
    return (i, summary);
  }
  for j in (0..i).rev() {
    if let Some(summary) = last_boundary(&events[turns[j].clone()]) {
      return (j + 1, summary);
    }
  }
  (0, None)
}

/// What [`trim`] learns about a turn from its events.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Facts {
  /// The models that answered, in the order they first did.
  pub models: Vec<String>,
  pub tools_called: Vec<String>,
  pub work_iq: bool,
  pub has_images: bool,
  /// The session compacted or truncated its history after the turn's first answer.
  pub compacted: bool,
  pub model_calls: u32,
  pub tokens: u64,
  pub started_at: Option<String>,
  /// How the turn ended, as far as its events tell: `ok` (a final reply),
  /// `error`, `cancelled` or `incomplete`.
  pub outcome: String,
}

/// A turn's events as the store keeps them, and what they say about it.
pub struct Trimmed {
  pub events: Vec<Value>,
  pub facts: Facts,
}

fn pick(d: &Value, keys: &[&str]) -> Map<String, Value> {
  keys.iter().filter_map(|k| Some((k.to_string(), d.get(*k)?.clone()))).filter(|(_, v)| !v.is_null()).collect()
}

fn is_image_path(path: &str) -> bool {
  let lower = path.to_ascii_lowercase();
  [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].iter().any(|ext| lower.ends_with(ext))
}

/// The tokens a `session.usage_record` event says one model call read and wrote.
pub fn usage_of(ev: &Value) -> Option<(u64, u64)> {
  if kind(ev) != "session.usage_record" || !is_main(ev) {
    return None;
  }
  let usage = data(ev).get("usage")?;
  let tokens = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
  Some((tokens("inputTokens"), tokens("outputTokens")))
}

/// What the store keeps of a turn's events: the main agent's messages, tool
/// calls and results, the context Copilot added (skill text resolved from
/// `skills`), compactions and errors; not permission prompts, telemetry,
/// encrypted reasoning or image bytes.
pub fn trim(events: &[Value], skills: &HashMap<String, String>) -> Trimmed {
  let mut out = Vec::new();
  let mut f = Facts {
    started_at: events.first().and_then(|e| e.get("timestamp")).and_then(Value::as_str).map(str::to_string),
    ..Default::default()
  };
  let (mut max_input, mut output) = (0u64, 0u64);
  let (mut answered, mut final_reply, mut errored, mut aborted) = (false, false, false, false);
  for ev in events.iter().filter(|e| is_main(e)) {
    let d = data(ev);
    let kept = match kind(ev) {
      "user.message" => {
        let mut keep = pick(d, &["content", "transformedContent", "source", "delivery"]);
        let attachments: Vec<Value> = d
          .get("attachments")
          .and_then(Value::as_array)
          .map(|list| {
            list
              .iter()
              .map(|a| {
                let mime = field(a, "mimeType");
                if mime.starts_with("image/") || is_image_path(field(a, "path")) {
                  f.has_images = true;
                }
                json!({ "type": field(a, "type"), "displayName": field(a, "displayName"), "mimeType": mime })
              })
              .collect()
          })
          .unwrap_or_default();
        if !attachments.is_empty() {
          keep.insert("attachments".into(), Value::Array(attachments));
        }
        Some(keep)
      }
      "system.notification" => Some(pick(d, &["content"])),
      "assistant.message" => {
        answered = true;
        errored = false;
        let model = field(d, "model");
        if !model.is_empty() && !f.models.iter().any(|m| m == model) {
          f.models.push(model.to_string());
        }
        let calls: Vec<Value> = d
          .get("toolRequests")
          .and_then(Value::as_array)
          .map(|list| {
            list.iter().map(|c| json!({ "toolCallId": field(c, "toolCallId"), "name": field(c, "name"), "arguments": c.get("arguments").cloned().unwrap_or(Value::Null) })).collect()
          })
          .unwrap_or_default();
        for call in &calls {
          let name = field(call, "name");
          if name.starts_with(&format!("{}-", Iq::Work.server())) {
            f.work_iq = true;
          }
          if !name.is_empty() && !f.tools_called.iter().any(|t| t == name) {
            f.tools_called.push(name.to_string());
          }
        }
        final_reply = calls.is_empty() && !field(d, "content").trim().is_empty();
        let mut keep = pick(d, &["content", "reasoningText", "model"]);
        if !calls.is_empty() {
          keep.insert("toolRequests".into(), Value::Array(calls));
        }
        Some(keep)
      }
      "tool.execution_start" => {
        if field(d, "mcpServerName") == Iq::Work.server() {
          f.work_iq = true;
        }
        Some(pick(d, &["toolCallId", "toolName", "arguments", "mcpServerName", "mcpToolName"]))
      }
      "tool.execution_complete" => {
        let content = d
          .pointer("/result/content")
          .and_then(Value::as_str)
          .or_else(|| d.pointer("/error/message").and_then(Value::as_str))
          .or_else(|| d.get("error").and_then(Value::as_str))
          .unwrap_or_default();
        let mut keep = Map::new();
        keep.insert("toolCallId".into(), json!(field(d, "toolCallId")));
        keep.insert("success".into(), json!(d.get("success").and_then(Value::as_bool).unwrap_or(false)));
        keep.insert("content".into(), json!(content));
        Some(keep)
      }
      "skill.context_delivered_ref" => {
        let text = skills.get(field(d, "contentId"));
        let content = format!("{}{}{}", field(d, "prefix"), text.map(String::as_str).unwrap_or_default(), field(d, "suffix"));
        out.push(json!({
          "type": "context.injected",
          "id": event_id(ev),
          "data": { "content": content, "source": field(d, "source"), "resolved": text.is_some() },
        }));
        None
      }
      "session.compaction_complete" if d.get("success").and_then(Value::as_bool) != Some(false) => {
        f.compacted |= answered;
        Some(pick(d, &["summaryContent"]))
      }
      "session.truncation" => {
        f.compacted |= answered;
        Some(Map::new())
      }
      "session.error" => {
        errored = true;
        Some(pick(d, &["message", "errorType"]))
      }
      "abort" => {
        aborted = true;
        Some(pick(d, &["reason"]))
      }
      "session.usage_record" => {
        if let Some((input, out)) = usage_of(ev) {
          f.model_calls += 1;
          max_input = max_input.max(input);
          output += out;
        }
        None
      }
      "session.binary_asset" => {
        if field(d, "type") == "image" {
          f.has_images = true;
        }
        None
      }
      _ => None,
    };
    if let Some(keep) = kept {
      out.push(json!({ "type": kind(ev), "id": event_id(ev), "data": Value::Object(keep) }));
    }
  }
  f.tokens = max_input + output;
  f.outcome = if aborted {
    "cancelled"
  } else if errored {
    "error"
  } else if final_reply {
    "ok"
  } else {
    "incomplete"
  }
  .to_string();
  Trimmed { events: out, facts: f }
}

/// How [`messages`] turns a recorded turn into chat messages.
#[derive(Clone, Copy, Debug, Default)]
pub struct Style {
  /// Add each answer's reasoning summary as `reasoning_content` (the turn's
  /// own answers only: history keeps no reasoning, as models drop it).
  pub reasoning: bool,
  /// The turn is history for a later one: its answers get `"weight": 0`, so
  /// fine-tuning reads them without learning from them.
  pub context: bool,
  /// History in brief: only the user's requests and the turn's final reply.
  pub brief: bool,
}

/// What [`messages`] made of a turn.
#[derive(Debug, Default)]
pub struct Built {
  pub messages: Vec<Value>,
  /// The tools the answers called, each once.
  pub calls: Vec<String>,
  /// The turn was cut where the session compacted its history mid-turn.
  pub cut: bool,
  /// Context Copilot added whose text couldn't be recovered (a skill's).
  pub unresolved: bool,
}

/// The text a user message gave the model: what Copilot made of it (with the
/// date and attached files), else what was sent.
fn user_text(d: &Value) -> &str {
  let transformed = field(d, "transformedContent");
  if transformed.trim().is_empty() {
    field(d, "content")
  } else {
    transformed
  }
}

/// A tool call's arguments as fine-tuning tools take them: an object. Chat
/// templates such as Gemma 4's refuse a string, so the text of a tool that
/// takes free-form input becomes `{"input": text}`.
fn arguments(value: Option<&Value>) -> Value {
  match value {
    Some(Value::Object(o)) => Value::Object(o.clone()),
    Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
      Ok(Value::Object(o)) => Value::Object(o),
      _ => json!({ "input": s }),
    },
    _ => json!({}),
  }
}

/// Drop the calls of the last answer that never got a result (the turn
/// stopped mid-call), so every call in the messages has its result.
fn close_calls(out: &mut Vec<Value>, pending: &mut Vec<String>) {
  if pending.is_empty() {
    return;
  }
  if let Some(i) = out.iter().rposition(|m| m.get("tool_calls").is_some()) {
    let mut emptied = false;
    if let Some(calls) = out[i].get_mut("tool_calls").and_then(Value::as_array_mut) {
      calls.retain(|c| !pending.iter().any(|p| c["id"] == *p));
      emptied = calls.is_empty();
    }
    if emptied {
      if let Some(msg) = out[i].as_object_mut() {
        msg.remove("tool_calls");
        if msg.get("content").and_then(Value::as_str).unwrap_or_default().trim().is_empty() {
          out.remove(i);
        }
      }
    }
  }
  pending.clear();
}

/// The chat messages a recorded turn's events make, in order: the user's
/// messages and the context Copilot added (skills, notifications) as `user`,
/// each answer as `assistant` with its `tool_calls`, and each result as
/// `tool`. Context Copilot added while calls were running goes after their
/// results; an answer with neither text nor a call, the prompt asking a model
/// to go on, and a message sent again after it failed are left out. The
/// turn's own messages end with its last answer and its calls' results.
pub fn messages(events: &[Value], style: Style) -> Built {
  let mut built = Built::default();
  let mut out: Vec<Value> = Vec::new();
  let mut names: HashMap<String, String> = HashMap::new();
  let mut pending: Vec<String> = Vec::new();
  let mut deferred: Vec<Value> = Vec::new();
  let mut answered_since_user = true;
  let mut answered = false;
  let mut last_reply: Option<String> = None;
  for ev in events {
    let d = data(ev);
    match kind(ev) {
      "user.message" => {
        let text = user_text(d);
        if text.trim().is_empty() || field(d, "content").starts_with(CONTINUE_PROMPT) {
          continue;
        }
        let added = !matches!(field(d, "source"), "" | "user");
        if style.brief && added {
          continue;
        }
        let msg = json!({ "role": "user", "content": text });
        if pending.is_empty() {
          out.push(msg);
        } else {
          deferred.push(msg);
        }
        if !added {
          answered_since_user = false;
        }
      }
      "system.notification" | "context.injected" => {
        if style.brief {
          continue;
        }
        if d.get("resolved") == Some(&Value::Bool(false)) {
          built.unresolved = true;
        }
        let text = field(d, "content");
        if text.trim().is_empty() {
          continue;
        }
        let msg = json!({ "role": "user", "content": text });
        if pending.is_empty() {
          out.push(msg);
        } else {
          deferred.push(msg);
        }
      }
      "assistant.message" => {
        close_calls(&mut out, &mut pending);
        out.append(&mut deferred);
        let content = field(d, "content");
        let calls = d.get("toolRequests").and_then(Value::as_array).cloned().unwrap_or_default();
        if calls.is_empty() && content.trim().is_empty() {
          continue;
        }
        answered = true;
        answered_since_user = true;
        if style.brief {
          if calls.is_empty() {
            last_reply = Some(content.to_string());
          }
          continue;
        }
        let mut msg = Map::new();
        msg.insert("role".into(), json!("assistant"));
        msg.insert("content".into(), json!(content));
        let reasoning = field(d, "reasoningText");
        if style.reasoning && !style.context && !reasoning.trim().is_empty() {
          msg.insert("reasoning_content".into(), json!(reasoning));
        }
        let tool_calls: Vec<Value> = calls
          .iter()
          .filter_map(|c| {
            let (id, name) = (field(c, "toolCallId"), field(c, "name"));
            if id.is_empty() || name.is_empty() {
              return None;
            }
            names.insert(id.to_string(), name.to_string());
            pending.push(id.to_string());
            if !built.calls.iter().any(|n| n == name) {
              built.calls.push(name.to_string());
            }
            Some(json!({ "id": id, "type": "function", "function": { "name": name, "arguments": arguments(c.get("arguments")) } }))
          })
          .collect();
        if !tool_calls.is_empty() {
          msg.insert("tool_calls".into(), Value::Array(tool_calls));
        }
        if style.context {
          msg.insert("weight".into(), json!(0));
        }
        out.push(Value::Object(msg));
      }
      "tool.execution_complete" => {
        if style.brief {
          continue;
        }
        let id = field(d, "toolCallId");
        let Some(at) = pending.iter().position(|p| p == id) else {
          continue;
        };
        pending.remove(at);
        out.push(json!({
          "role": "tool",
          "tool_call_id": id,
          "name": names.get(id).cloned().unwrap_or_default(),
          "content": field(d, "content"),
        }));
        if pending.is_empty() {
          out.append(&mut deferred);
        }
      }
      "session.error" => {
        // A message that failed before anything answered it is sent again.
        if !answered_since_user && out.last().is_some_and(|m| m["role"] == "user") {
          out.pop();
          answered_since_user = true;
        }
      }
      "session.compaction_complete" | "session.truncation" if answered && !style.context => {
        built.cut = true;
        break;
      }
      _ => {}
    }
  }
  close_calls(&mut out, &mut pending);
  if style.brief {
    if let Some(reply) = last_reply {
      out.push(json!({ "role": "assistant", "content": reply, "weight": 0 }));
    }
  } else if style.context {
    out.append(&mut deferred);
  } else if let Some(last) = out.iter().rposition(|m| m["role"] == "assistant") {
    // Keep the results of the last answer's calls: every call has its result.
    let end = last + 1 + out[last + 1..].iter().take_while(|m| m["role"] == "tool").count();
    out.truncate(end);
  }
  built.messages = out;
  built
}

/// `messages` with each run of `user` messages joined into one, as chat
/// templates that want turns to alternate take them.
pub fn join_user_runs(messages: Vec<Value>) -> Vec<Value> {
  let mut out: Vec<Value> = Vec::with_capacity(messages.len());
  for msg in messages {
    if msg["role"] == "user" {
      if let Some(prev) = out.last_mut().filter(|p| p["role"] == "user") {
        let joined = format!(
          "{}\n\n{}",
          prev["content"].as_str().unwrap_or_default(),
          msg["content"].as_str().unwrap_or_default()
        );
        prev["content"] = json!(joined);
        continue;
      }
    }
    out.push(msg);
  }
  out
}

/// The system prompt with the model it names (its `<model_information>`) made
/// the student's: `block`, the student's own as a session gave it, else the
/// teacher's with the student's name and id put in; without a student, left
/// out. So the student doesn't learn to call itself the teacher.
pub fn rewrite_identity(system: &str, student: Option<(&str, &str)>, block: Option<&str>) -> String {
  const OPEN: &str = "<model_information>";
  const CLOSE: &str = "</model_information>";
  let Some(start) = system.find(OPEN) else {
    return system.to_string();
  };
  let Some(len) = system[start..].find(CLOSE) else {
    return system.to_string();
  };
  let end = start + len + CLOSE.len();
  let teacher = &system[start..end];
  let replacement = match (block, student) {
    (Some(block), _) => block.to_string(),
    (None, Some((id, name))) => {
      let attr = |key: &str| {
        let marker = format!("{key}=\"");
        let from = teacher.find(&marker)? + marker.len();
        Some(teacher[from..from + teacher[from..].find('"')?].to_string())
      };
      match (attr("name"), attr("id")) {
        (Some(old_name), Some(old_id)) if !old_name.is_empty() && !old_id.is_empty() => teacher
          .replace(&old_name, "\u{0}NAME\u{0}")
          .replace(&old_id, "\u{0}ID\u{0}")
          .replace("\u{0}NAME\u{0}", name)
          .replace("\u{0}ID\u{0}", id),
        _ => String::new(),
      }
    }
    (None, None) => String::new(),
  };
  let mut rest = &system[end..];
  if replacement.is_empty() {
    rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n')).unwrap_or(rest);
  }
  format!("{}{replacement}{rest}", &system[..start])
}

/// The `<model_information>` block of a system prompt.
pub fn identity_block(system: &str) -> Option<&str> {
  let start = system.find("<model_information>")?;
  let len = system[start..].find("</model_information>")?;
  Some(&system[start..start + len + "</model_information>".len()])
}

/// The tools a session offered, as fine-tuning tools take them
/// (`{type: "function", function: {name, description, parameters}}`), from
/// its tool metadata: the ones it offered up front, and of those it loads on
/// demand, the ones in `called`.
pub fn tool_specs(metadata: &Value, called: &[String]) -> Vec<Value> {
  metadata
    .as_array()
    .map(|tools| {
      tools
        .iter()
        .filter(|t| {
          let deferred = t.get("deferLoading").and_then(Value::as_bool).unwrap_or(false);
          !deferred || called.iter().any(|c| c == field(t, "name"))
        })
        .filter(|t| !field(t, "name").is_empty())
        .map(|t| {
          let parameters = t
            .get("input_schema")
            .or_else(|| t.get("inputSchema"))
            .filter(|s| s.is_object())
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
          json!({
            "type": "function",
            "function": { "name": field(t, "name"), "description": field(t, "description"), "parameters": parameters },
          })
        })
        .collect()
    })
    .unwrap_or_default()
}

/// The names in a session's tool metadata.
pub fn tool_names(metadata: &Value) -> Vec<String> {
  metadata
    .as_array()
    .map(|tools| tools.iter().map(|t| field(t, "name").to_string()).filter(|n| !n.is_empty()).collect())
    .unwrap_or_default()
}
