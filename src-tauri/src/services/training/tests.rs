use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::capture::{record_live, LiveTurn};
use super::convert::{self, Style};
use super::export;
use super::store::{Store, TurnMeta, TurnRecord};
use super::{backfill, is_local_model, summary};
use crate::services::byok::CONTINUE_PROMPT;
use crate::types::{TrainingExportOptions, TrainingStudent};

const OPUS: &str = "claude-opus-5.5";
const GEMMA: &str = "ollama/gemma4:latest";

fn tmp(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("fabricator-training-{tag}-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  dir
}

fn ev(id: &str, kind: &str, data: Value) -> Value {
  json!({ "id": id, "type": kind, "timestamp": "2026-12-04T10:00:00Z", "data": data })
}

/// A Build chat message, with the note Fabricator puts first.
fn ask(id: &str, text: &str) -> Value {
  let content = format!("[Fabricator: this app runs on this computer.]\n\n{text}");
  ev(id, "user.message", json!({ "content": content, "transformedContent": format!("<current_datetime>now</current_datetime>\n\n{content}"), "delivery": "idle" }))
}

fn answer(id: &str, model: &str, text: &str, calls: &[(&str, &str, Value)]) -> Value {
  let requests: Vec<Value> =
    calls.iter().map(|(call, name, args)| json!({ "toolCallId": call, "name": name, "arguments": args, "type": "function" })).collect();
  ev(id, "assistant.message", json!({ "content": text, "model": model, "toolRequests": requests, "reasoningText": format!("thinking about {id}"), "reasoningOpaque": "c2VjcmV0" }))
}

fn done(call: &str, content: &str) -> Value {
  ev(&format!("done-{call}"), "tool.execution_complete", json!({ "toolCallId": call, "success": true, "result": { "content": content, "detailedContent": "ui only" }, "toolTelemetry": {} }))
}

fn usage(id: &str, input: u64, output: u64) -> Value {
  ev(id, "session.usage_record", json!({ "usage": { "model": OPUS, "inputTokens": input, "outputTokens": output } }))
}

fn system(id: &str, model: &str) -> Value {
  ev(id, "system.message", json!({ "role": "system", "content": format!("You are GitHub Copilot.\n<model_information>Powered by <model name=\"{model}\" id=\"{model}\" />.\nWhen asked, say \"I'm powered by {model} (model ID: {model}).\"\n</model_information>\nWork in C:\\Users\\sam\\RayfinProjects\\demo.") }))
}

fn roles(messages: &[Value]) -> Vec<&str> {
  messages.iter().map(|m| m["role"].as_str().unwrap()).collect()
}

/// A chat of three turns: the first compacts its history after answering, the
/// second steers and gets a continue prompt, the third reads a skill and a
/// file at once, and Copilot delivers the skill's text between their results.
fn chat() -> Vec<Value> {
  let skill = "# App design\nPick a tone.";
  let digest = hex::encode(Sha256::digest(skill.as_bytes()));
  vec![
    ev("start", "session.start", json!({ "context": { "cwd": "C:\\Users\\sam\\RayfinProjects\\demo" } })),
    ask("u1", "Build an expense tracker"),
    system("sys", OPUS),
    answer("a1", OPUS, "Built it.", &[]),
    ev("c1", "session.compaction_complete", json!({ "success": true, "summaryContent": "<overview>An expense tracker</overview>" })),
    ask("u2", "Add a chart"),
    ev("s2", "user.message", json!({ "content": "make it blue", "delivery": "steering" })),
    answer("a2", OPUS, "", &[]),
    ev("k2", "user.message", json!({ "content": CONTINUE_PROMPT, "delivery": "idle" })),
    answer("a2b", OPUS, "Added a blue chart.", &[]),
    ask("u3", "Make the login page nicer"),
    ev("p3", "permission.requested", json!({ "permissionRequest": { "kind": "read" } })),
    answer("a3", OPUS, "", &[("t1", "skill", json!({ "skill": "app-design" })), ("t2", "view", json!({ "path": "C:\\Users\\sam\\RayfinProjects\\demo\\src\\Login.tsx" }))]),
    usage("r1", 40_000, 200),
    done("t1", "Skill \"app-design\" loaded successfully."),
    ev("si", "skill.invoked", json!({ "name": "app-design", "content": skill })),
    ev("sd", "skill.context_delivered_ref", json!({ "contentId": format!("sha256:{digest}"), "prefix": "<skill-context name=\"app-design\">\n", "suffix": "\n</skill-context>", "source": "skill-app-design" })),
    done("t2", "export function Login() {}"),
    answer("a3b", OPUS, "The login page now has a card. Mail sam@contoso.com if it breaks.", &[]),
    usage("r2", 42_000, 300),
  ]
}

#[test]
fn turns_start_at_fabricators_messages_only() {
  let events = chat();
  assert!(convert::is_marked(&events));
  let turns = convert::turn_ranges(&events, true);
  let starts: Vec<&str> = turns.iter().map(|r| convert::event_id(&events[r.start])).collect();
  // The steering message and the continue prompt stay in the second turn.
  assert_eq!(starts, ["u1", "u2", "u3"]);
  assert_eq!(turns[2].end, events.len());

  // Without Fabricator's note (older chats), every plain message starts a turn.
  let plain = vec![
    ev("x1", "user.message", json!({ "content": "create a mobile view" })),
    answer("y1", OPUS, "Done.", &[]),
    ev("x2", "user.message", json!({ "content": "<skill-context>", "source": "skill-rayfin" })),
    ev("x3", "user.message", json!({ "content": "now dark mode" })),
  ];
  assert!(!convert::is_marked(&plain));
  let starts: Vec<usize> = convert::turn_ranges(&plain, false).iter().map(|r| r.start).collect();
  assert_eq!(starts, [0, 3]);
}

#[test]
fn history_starts_after_the_last_compaction() {
  let events = chat();
  let turns = convert::turn_ranges(&events, true);
  assert_eq!(convert::history_window(&events, &turns, 0), (0, None));
  let summary = Some("<overview>An expense tracker</overview>".to_string());
  assert_eq!(convert::history_window(&events, &turns, 1), (1, summary.clone()));
  assert_eq!(convert::history_window(&events, &turns, 2), (1, summary));

  // A compaction before a turn's first answer starts the history at that turn.
  let early = vec![ask("u1", "one"), answer("a1", OPUS, "ok", &[]), ask("u2", "two"), ev("c", "session.truncation", json!({})), answer("a2", OPUS, "ok", &[])];
  let turns = convert::turn_ranges(&early, true);
  assert_eq!(convert::history_window(&early, &turns, 1), (1, None));
}

#[test]
fn a_turn_becomes_messages_with_calls_results_and_skill_context() {
  let events = chat();
  let turns = convert::turn_ranges(&events, true);
  assert_eq!(convert::system_prompt(&events, &turns[0]).unwrap().lines().next(), Some("You are GitHub Copilot."));
  let trimmed = convert::trim(&events[turns[2].clone()], &convert::skill_texts(&events));
  let kept: Vec<&str> = trimmed.events.iter().map(convert::kind).collect();
  assert!(!kept.contains(&"permission.requested") && !kept.contains(&"session.usage_record"));
  assert!(!serde_json::to_string(&trimmed.events).unwrap().contains("reasoningOpaque"));
  let facts = &trimmed.facts;
  assert_eq!((facts.models.clone(), facts.tools_called.clone()), (vec![OPUS.to_string()], vec!["skill".to_string(), "view".to_string()]));
  assert_eq!((facts.outcome.as_str(), facts.model_calls, facts.tokens), ("ok", 2, 42_000 + 500));

  let built = convert::messages(&trimmed.events, Style { reasoning: true, ..Default::default() });
  let m = &built.messages;
  // The skill's text waits until both calls have their results.
  assert_eq!(roles(m), ["user", "assistant", "tool", "tool", "user", "assistant"]);
  assert!(m[0]["content"].as_str().unwrap().starts_with("<current_datetime>"));
  assert_eq!(m[1]["tool_calls"][1]["function"], json!({ "name": "view", "arguments": { "path": "C:\\Users\\sam\\RayfinProjects\\demo\\src\\Login.tsx" } }));
  assert_eq!(m[1]["reasoning_content"], "thinking about a3");
  assert_eq!((m[2]["tool_call_id"].as_str(), m[2]["name"].as_str()), (Some("t1"), Some("skill")));
  assert_eq!(m[4]["content"], "<skill-context name=\"app-design\">\n# App design\nPick a tone.\n</skill-context>");
  assert!(!built.unresolved && !built.cut);
}

#[test]
fn messages_drop_retries_hiccups_and_unfinished_calls() {
  let events = vec![
    ask("u1", "Add a chart"),
    ev("e1", "session.error", json!({ "message": "502 Bad Gateway" })),
    ask("u1b", "Add a chart"),
    answer("a1", OPUS, "", &[]),
    ev("k", "user.message", json!({ "content": CONTINUE_PROMPT })),
    answer("a2", OPUS, "Working on it.", &[("t1", "edit", json!("{\"path\":\"a.ts\"}"))]),
    done("t1", "ok"),
    answer("a3", OPUS, "", &[("t2", "powershell", json!({ "command": "npm run build" }))]),
    ev("c", "session.compaction_complete", json!({ "success": true, "summaryContent": "s" })),
    answer("a4", OPUS, "Done.", &[]),
  ];
  let built = convert::messages(&events, Style::default());
  // One copy of the message; no empty answer or continue prompt; the call cut
  // off by the compaction is gone, and the turn ends at its last full answer.
  assert_eq!(roles(&built.messages), ["user", "assistant", "tool"]);
  assert_eq!(built.messages[1]["tool_calls"][0]["function"]["arguments"], json!({ "path": "a.ts" }));
  assert!(built.cut);
  // Free-form input (a patch) goes in as an object, as chat templates want.
  let patch = [ask("u", "Patch"), answer("a", OPUS, "", &[("p", "apply_patch", json!("*** Begin Patch"))]), done("p", "ok")];
  let patch = convert::messages(&patch, Style::default());
  assert_eq!(patch.messages[1]["tool_calls"][0]["function"]["arguments"], json!({ "input": "*** Begin Patch" }));

  let brief = convert::messages(&chat()[5..10], Style { context: true, brief: true, reasoning: true });
  // History in brief: the requests, steering included, and the final reply.
  assert_eq!(roles(&brief.messages), ["user", "user", "assistant"]);
  assert_eq!(brief.messages[2], json!({ "role": "assistant", "content": "Added a blue chart.", "weight": 0 }));
}

#[test]
fn the_system_prompt_names_the_student() {
  let teacher = "Intro\n<model_information>Powered by <model name=\"Claude Opus 5.5\" id=\"claude-opus-5.5\" />.\nSay \"I'm powered by Claude Opus 5.5 (model ID: claude-opus-5.5).\"\n</model_information>\nRest";
  let named = convert::rewrite_identity(teacher, Some((GEMMA, "gemma4:latest (Ollama)")), None);
  assert!(named.contains("<model name=\"gemma4:latest (Ollama)\" id=\"ollama/gemma4:latest\" />"));
  assert!(named.contains("(model ID: ollama/gemma4:latest)") && !named.contains("Claude") && named.ends_with("\nRest"));
  let own = "<model_information>Powered by gemma's own words</model_information>";
  assert_eq!(convert::rewrite_identity(teacher, Some((GEMMA, "x")), Some(own)), format!("Intro\n{own}\nRest"));
  assert_eq!(convert::rewrite_identity(teacher, None, None), "Intro\nRest");
}

fn live(first: &str) -> LiveTurn {
  LiveTurn {
    project_id: "p1".into(),
    project_name: "Demo".into(),
    turn_id: format!("turn-{first}"),
    session_id: "s1".into(),
    first_event_id: first.into(),
    outcome: "ok".into(),
    attempts: 1,
    ..Default::default()
  }
}

fn tools(names: &[&str]) -> Value {
  Value::Array(
    names
      .iter()
      .map(|n| json!({ "name": n, "description": format!("{n} things"), "input_schema": { "type": "object", "properties": {} } }))
      .collect(),
  )
}

#[test]
fn a_live_turn_brings_the_history_it_needs_and_keeps_ratings() {
  let dir = tmp("live");
  let mut store = Store::open(&dir);
  let events = chat();
  // The third turn's history is the second turn (the first was compacted away).
  assert_eq!(record_live(&mut store, &events, Some(tools(&["skill", "view"])), &live("u3"), None).unwrap(), 2);
  let keys: Vec<(String, bool)> = store.metas().iter().map(|m| (m.key.clone(), m.context_only)).collect();
  assert_eq!(keys, [("s1:u3".to_string(), false), ("s1:u2".to_string(), true)]);
  assert_eq!(store.ratings("p1"), HashMap::from([("turn-u3".to_string(), String::new())]));
  assert!(store.rate("p1", "turn-u3", Some("good")).unwrap());
  assert!(!store.rate("p1", "turn-missing", Some("good")).unwrap());

  // Recording the second turn itself turns its context into an example.
  record_live(&mut store, &events, None, &live("u2"), None).unwrap();
  assert!(!store.get("s1:u2").unwrap().context_only);
  // Found again in the saved session, a recorded turn stays as it is.
  let mut again = store.record(store.get("s1:u3").unwrap()).unwrap();
  again.meta.source = "backfill".into();
  assert!(!store.insert(again).unwrap());

  // The index comes back from the records, ratings aside.
  std::fs::remove_file(dir.join("index.json")).unwrap();
  let reopened = Store::open(&dir);
  assert_eq!(reopened.metas().len(), 2);
  assert_eq!(summary(&reopened).turns, 2);

  // A turn's usage comes from the session's saved events, which keep it.
  let saved = dir.join("events.jsonl");
  std::fs::write(&saved, events.iter().map(|e| format!("{e}\n")).collect::<String>()).unwrap();
  assert_eq!(super::capture::saved_usage(&saved, "u3", true), Some((2, 42_000 + 500)));
  assert_eq!(super::capture::saved_usage(&saved, "u2", true), Some((0, 0)));
  assert_eq!(super::capture::saved_usage(&saved, "gone", true), None);
  let _ = std::fs::remove_dir_all(&dir);
}

fn opts(folder: &std::path::Path) -> TrainingExportOptions {
  TrainingExportOptions { folder: folder.to_string_lossy().to_string(), teachers: vec![OPUS.into()], eval_percent: 0, ..Default::default() }
}

fn record(key: &str, models: &[&str], calls: &[&str], events: Vec<Value>) -> TurnRecord {
  TurnRecord {
    meta: TurnMeta {
      key: key.into(),
      session_id: key.split(':').next().unwrap().into(),
      models: models.iter().map(|m| m.to_string()).collect(),
      tools_called: calls.iter().map(|c| c.to_string()).collect(),
      outcome: "ok".into(),
      source: "live".into(),
      recorded_at: "2026-12-04T10:00:00Z".into(),
      project_id: Some("p1".into()),
      turn_id: Some(key.into()),
      ..Default::default()
    },
    events,
    ..Default::default()
  }
}

#[test]
fn an_export_keeps_good_teacher_turns_the_student_can_follow() {
  let dir = tmp("export");
  let out = tmp("export-out");
  let mut store = Store::open(&dir);
  let home = crate::services::paths::home_dir().to_string_lossy().to_string();
  let sep = std::path::MAIN_SEPARATOR;
  let project = format!("{home}{sep}RayfinProjects{sep}demo");
  let skill_tools = store.put_blob(&tools(&["edit", "view"])).unwrap();
  let teacher_prompt = store.put_blob(&json!(convert::system_prompt(&[system("x", OPUS)], &(0..1)).unwrap())).unwrap();
  let student_prompt = store.put_blob(&json!(convert::system_prompt(&[system("x", GEMMA)], &(0..1)).unwrap())).unwrap();
  let turn = |calls: &[(&str, &str, Value)], text: &str| {
    let mut events = vec![ask("u", text)];
    events.push(answer("a", OPUS, "", calls));
    events.extend(calls.iter().map(|(id, _, _)| done(id, "ok token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB")));
    events.push(answer("b", OPUS, &format!("Done for sam@contoso.com in {project}."), &[]));
    events
  };
  let edit = [("e1", "edit", json!({ "path": format!("{project}{sep}a.ts") }))];

  let mut good = record("s1:a", &[OPUS], &["edit"], turn(&edit, "Fix the totals"));
  good.system = Some(teacher_prompt.clone());
  good.tools = Some(skill_tools.clone());
  store.insert(good).unwrap();
  // From a saved session, without its tools: it borrows the recorded set.
  let mut borrowed = record("s2:a", &[OPUS], &["edit"], turn(&edit, "Rename the page"));
  borrowed.meta.source = "backfill".into();
  borrowed.system = Some(teacher_prompt.clone());
  store.insert(borrowed).unwrap();
  let mut bad = record("s3:a", &[OPUS], &["edit"], turn(&edit, "Break it"));
  bad.tools = Some(skill_tools.clone());
  store.insert(bad).unwrap();
  store.rate("p1", "s3:a", Some("bad")).unwrap();
  let mut patch = record("s4:a", &[OPUS], &["apply_patch"], turn(&[("p1", "apply_patch", json!("*** Begin Patch"))], "Patch it"));
  patch.tools = Some(store.put_blob(&tools(&["apply_patch"])).unwrap());
  store.insert(patch).unwrap();
  let mut work = record("s5:a", &[OPUS], &["workiq-ask"], turn(&[("w1", "workiq-ask", json!({ "q": "mail" }))], "Use my mail"));
  work.meta.work_iq = true;
  store.insert(work).unwrap();
  // The student's own turn: its tools and how its prompt names it.
  let mut own = record("s6:a", &[GEMMA], &["edit"], turn(&edit, "Hi"));
  own.system = Some(student_prompt);
  own.tools = Some(skill_tools);
  store.insert(own).unwrap();

  let mut options = opts(&out);
  options.student = Some(TrainingStudent { id: GEMMA.into(), name: "gemma4".into() });
  let mut seen = Vec::new();
  let result = export::export(&store, &options, "9.9.9", &[], &mut |p| seen.push((p.done, p.total))).unwrap();
  assert_eq!((result.train, result.eval, result.student_tools_checked), (2, 0, true));
  // It says how it's going, from the first of the six turns to the last.
  assert_eq!((seen.first(), seen.last()), (Some(&(0, 6)), Some(&(6, 6))));
  let skipped: HashMap<String, u32> = result.skipped.iter().map(|s| (s.reason.clone(), s.count)).collect();
  assert_eq!(
    skipped,
    HashMap::from([("ratedBad".into(), 1), ("studentTools".into(), 1), ("workIq".into(), 1), ("notTeacher".into(), 1)])
  );

  let folder = PathBuf::from(&result.folder);
  let train = std::fs::read_to_string(folder.join("train.jsonl")).unwrap();
  let first: Value = serde_json::from_str(train.lines().next().unwrap()).unwrap();
  assert_eq!(roles(first["messages"].as_array().unwrap()), ["system", "user", "assistant", "tool", "assistant"]);
  let system = first["messages"][0]["content"].as_str().unwrap();
  assert!(system.contains(&format!("id=\"{GEMMA}\"")) && !system.contains(OPUS), "{system}");
  assert_eq!(first["tools"][0]["function"]["name"], "edit");
  let text = train.replace("\\\\", "\\");
  assert!(!text.contains("sam@contoso.com") && text.contains("***@contoso.com"));
  assert!(!text.contains("ghp_abcdefghijklmnopqrstuvwxyz0123456789AB"));
  // The home folder is a neutral one, in the tool call and the reply alike.
  assert!(!text.to_lowercase().contains(&home.to_lowercase()), "{text}");
  assert!(text.contains(&format!("{}{sep}RayfinProjects{sep}demo{sep}a.ts", export::neutral_home())));
  let metadata: Vec<Value> = std::fs::read_to_string(folder.join("metadata.jsonl")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
  assert_eq!(metadata.iter().map(|m| m["toolsBorrowed"].as_bool().unwrap()).collect::<Vec<_>>(), [false, true]);
  let readme = std::fs::read_to_string(folder.join("README.md")).unwrap();
  assert!(readme.contains("| Examples | 2 in `train.jsonl`") && readme.contains("ollama create"));
  let _ = std::fs::remove_dir_all(&dir);
  let _ = std::fs::remove_dir_all(&out);
}

#[test]
fn the_home_folder_is_rewritten_whole_in_every_form() {
  let home = r"C:\Users\sam";
  let neutral = r"C:\Users\user";
  assert_eq!(export::rehome(r"cd C:\Users\sam\apps", home, neutral), r"cd C:\Users\user\apps");
  assert_eq!(export::rehome(r#"{"p":"c:\\users\\SAM\\a"}"#, home, neutral), r#"{"p":"C:\\Users\\user\\a"}"#);
  assert_eq!(export::rehome("C:/Users/sam/a and C:/Users/sam", home, neutral), "C:/Users/user/a and C:/Users/user");
  assert_eq!(export::rehome(r"C:\Users\samantha\a", home, neutral), r"C:\Users\samantha\a");
}

#[test]
fn earlier_chats_come_from_fabricators_sessions_in_project_folders() {
  let root = tmp("sessions");
  let store_dir = tmp("backfill-store");
  let write = |id: &str, events: &[Value], tail: &str| {
    std::fs::create_dir_all(root.join(id)).unwrap();
    let mut text: String = events.iter().map(|e| format!("{e}\n")).collect();
    text.push_str(tail);
    std::fs::write(root.join(id).join("events.jsonl"), text).unwrap();
  };
  write("s1", &chat(), "{\"id\":\"half");
  // Fabricator's other work in the project's folder carries no note.
  let start = chat()[0].clone();
  write("s2", &[start.clone(), ev("x", "user.message", json!({ "content": "You are helping a NON-CODER" })), answer("y", OPUS, "Ideas", &[])], "");
  // A chat in another folder.
  let mut elsewhere = chat();
  elsewhere[0] = ev("start", "session.start", json!({ "context": { "cwd": "C:\\code\\other" } }));
  write("s3", &elsewhere, "");

  let projects = [backfill::Project { id: "p1".into(), name: "Demo".into(), path: "c:/users/sam/RayfinProjects/demo/".into(), session_id: None }];
  let store = std::sync::Mutex::new(Store::open(&store_dir));
  let with_store = |f: &mut dyn FnMut(&mut Store)| f(&mut store.lock().unwrap());
  let cancel = AtomicBool::new(false);
  let mut seen = Vec::new();
  let result = backfill::backfill(&root, &projects, &with_store, &cancel, &mut |p| seen.push(p.scanned));
  assert_eq!((result.chats, result.turns, result.known), (1, 3, 0));
  assert_eq!(seen.last(), Some(&3));
  {
    let store = store.lock().unwrap();
    let metas = store.metas();
    assert!(metas.iter().all(|m| m.source == "backfill" && m.tools_approximate && m.project_id.as_deref() == Some("p1")));
    assert_eq!(metas.iter().map(|m| m.outcome.as_str()).collect::<Vec<_>>(), ["ok", "ok", "ok"]);
  }
  let again = backfill::backfill(&root, &projects, &with_store, &cancel, &mut |_| {});
  assert_eq!((again.turns, again.known), (0, 3));
  let _ = std::fs::remove_dir_all(&root);
  let _ = std::fs::remove_dir_all(&store_dir);
}

#[test]
fn own_key_models_take_the_chats_name_and_listed_tools_fill_in() {
  let dir = tmp("own");
  let out = tmp("own-out");
  let mut store = Store::open(&dir);
  // The runtime names a model on the user's own server by the provider's id.
  let events = vec![
    ev("start", "session.start", json!({ "selectedModel": GEMMA, "context": { "cwd": "C:\\x" } })),
    ask("u1", "Hi"),
    answer("a1", "gemma4:latest", "Hello.", &[]),
  ];
  record_live(&mut store, &events, None, &live("u1"), None).unwrap();
  assert_eq!(store.metas()[0].models, [GEMMA]);
  assert!(summary(&store).models[0].local);

  let fix = vec![ask("u", "Fix"), answer("a", OPUS, "", &[("e", "edit", json!({}))]), done("e", "ok"), answer("b", OPUS, "Fixed.", &[])];
  let mut saved = record("s9:a", &[OPUS], &["edit"], fix);
  saved.meta.source = "backfill".into();
  store.insert(saved).unwrap();
  let mut options = opts(&out);
  options.student = Some(TrainingStudent { id: GEMMA.into(), name: "gemma4".into() });
  assert_eq!(export::models_needing_tools(&store, &options), [OPUS.to_string(), GEMMA.to_string()]);

  // The runtime's tools for each model stand in for the ones never recorded:
  // the student isn't offered `edit`, so the teacher's turn is left out...
  let listed = [(OPUS.to_string(), tools(&["edit", "view"])), (GEMMA.to_string(), tools(&["view"]))];
  let result = export::export(&store, &options, "9.9.9", &listed, &mut |_| {}).unwrap();
  assert_eq!((result.train, result.student_tools_checked), (0, true));
  assert!(result.skipped.iter().any(|s| s.reason == "studentTools" && s.count == 1));
  // ...and without a student, it goes in with the teacher's listed tools.
  options.student = None;
  let result = export::export(&store, &options, "9.9.9", &listed[..1], &mut |_| {}).unwrap();
  assert_eq!(result.train, 1);
  let line = std::fs::read_to_string(PathBuf::from(&result.folder).join("train.jsonl")).unwrap();
  let example: Value = serde_json::from_str(line.trim()).unwrap();
  assert_eq!(example["tools"].as_array().unwrap().len(), 2);
  let _ = std::fs::remove_dir_all(&dir);
  let _ = std::fs::remove_dir_all(&out);
}

#[test]
fn models_on_a_server_people_run_are_local_but_an_llm_gateways_are_not() {
  assert!(is_local_model(GEMMA));
  assert!(is_local_model("custom/qwen3-coder-30b"));
  assert!(!is_local_model("gateway/claude-sonnet-5-5"), "a gateway serves its makers' models");
  assert!(!is_local_model("anthropic/claude-opus-5-5"));
  assert!(!is_local_model(OPUS));
}
