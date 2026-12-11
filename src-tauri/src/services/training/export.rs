//! Exporting a dataset: the recorded turns the user picks, as chat examples in
//! the format fine-tuning tools take (`{"messages": [...], "tools": [...]}` per
//! line, as Hugging Face TRL, Unsloth, Axolotl and OpenAI's fine-tuning read
//! it), split by chat into `train.jsonl` and `eval.jsonl`, with
//! `metadata.jsonl` (what each example is, line for line), `stats.json` and a
//! `README.md` ([`super::readme`]) on fine-tuning Gemma 4 with it.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::convert::{self, Style};
use super::store::{Store, TurnMeta, TurnRecord};
use crate::services::diagnostics;
use crate::types::{TrainingExportOptions, TrainingExportProgress, TrainingExportResult, TrainingSkip};

/// How often an export says how it's going.
const PROGRESS_EVERY: Duration = Duration::from_millis(150);

/// Why a turn was left out: stable ids the Training data dialog names.
pub mod skip {
  pub const NOT_TEACHER: &str = "notTeacher";
  pub const NOT_FINISHED: &str = "notFinished";
  pub const RATED_BAD: &str = "ratedBad";
  pub const NOT_RATED_GOOD: &str = "notRatedGood";
  pub const WORK_IQ: &str = "workIq";
  pub const IMAGES: &str = "images";
  pub const UNREADABLE: &str = "unreadable";
  pub const NO_TOOLS: &str = "noTools";
  pub const STUDENT_TOOLS: &str = "studentTools";
  pub const EMPTY: &str = "empty";
  pub const TOO_LONG: &str = "tooLong";
}

/// About 4 characters make a token, near enough to size examples.
const CHARS_PER_TOKEN: u64 = 4;

/// What the student is, as far as the store knows it.
#[derive(Default)]
pub struct Student {
  pub id: String,
  pub name: String,
  /// The tools it's offered, from its own recorded turns.
  pub tools: Option<HashSet<String>>,
  /// Its own `<model_information>`, from its own recorded turns.
  pub block: Option<String>,
}

/// What an export did, for its README and `stats.json`.
#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Report {
  pub created_at: String,
  pub app_version: String,
  pub train: u32,
  pub eval: u32,
  pub tokens: u64,
  pub longest: u64,
  /// Examples by the models that answered them.
  pub teachers: BTreeMap<String, u32>,
  pub good: u32,
  pub skipped: BTreeMap<String, u32>,
  pub student: Option<String>,
  pub student_tools_checked: bool,
  pub reasoning: bool,
  pub history: String,
  pub masked: bool,
  pub eval_percent: u32,
  pub max_tokens: u64,
  /// Examples whose tools came from another recorded turn.
  pub tools_borrowed: u32,
  /// Examples cut short where their chat compacted its history mid-turn.
  pub cut: u32,
}

/// The student's tools and identity, from the turns it answered alone, else
/// its tools from `synthesized` (the runtime's built-in tools for it).
pub fn student(store: &Store, id: &str, name: &str, synthesized: &[(String, Value)]) -> Student {
  let mut student = Student { id: id.to_string(), name: name.to_string(), ..Default::default() };
  let mut tools: HashSet<String> = HashSet::new();
  let mut hashes: HashSet<&str> = HashSet::new();
  for meta in store.metas().iter().rev().filter(|m| m.models.len() == 1 && m.models[0] == id) {
    if let Some(hash) = meta.tools.as_deref().filter(|h| hashes.insert(h)) {
      if let Some(value) = store.blob(hash) {
        tools.extend(convert::tool_names(&value));
      }
    }
    if student.block.is_none() {
      let system = meta.system.as_deref().and_then(|h| store.blob(h));
      student.block = system.as_ref().and_then(Value::as_str).and_then(convert::identity_block).map(str::to_string);
    }
  }
  if tools.is_empty() {
    if let Some((_, value)) = synthesized.iter().find(|(model, _)| model == id) {
      tools.extend(convert::tool_names(value));
    }
  }
  if !tools.is_empty() {
    student.tools = Some(tools);
  }
  student
}

/// The models among `opts`' teachers and student that no recorded turn has a
/// tool set for: the ones the export needs the runtime's built-in tools of.
pub fn models_needing_tools(store: &Store, opts: &TrainingExportOptions) -> Vec<String> {
  let mut models: Vec<String> = opts.teachers.clone();
  if let Some(student) = &opts.student {
    models.push(student.id.clone());
  }
  models.sort();
  models.dedup();
  models.retain(|model| !store.metas().iter().any(|m| m.tools.is_some() && m.models.iter().any(|x| x == model)));
  models
}

/// A tool set some recorded turn was offered, to lend to turns recorded
/// without theirs.
struct ToolSet {
  models: Vec<String>,
  names: HashSet<String>,
  value: Value,
}

/// The distinct tool sets recorded turns were offered, newest first.
fn tool_sets(store: &Store) -> Vec<ToolSet> {
  let mut seen = HashSet::new();
  let mut sets = Vec::new();
  let mut metas: Vec<&TurnMeta> = store.metas().iter().filter(|m| m.tools.is_some()).collect();
  metas.sort_by(|a, b| b.recorded_at.cmp(&a.recorded_at));
  for meta in metas {
    let Some(hash) = meta.tools.as_deref().filter(|h| seen.insert(*h)) else { continue };
    if let Some(value) = store.blob(hash) {
      let names = convert::tool_names(&value).into_iter().collect();
      sets.push(ToolSet { models: meta.models.clone(), names, value });
    }
  }
  sets
}

/// The tools to give a turn recorded without its own: a set a turn of the same
/// models was offered, else any, that has every tool the turn called.
fn borrow_tools<'a>(sets: &'a [ToolSet], models: &[String], calls: &[String]) -> Option<&'a Value> {
  let fits = |set: &&ToolSet| calls.iter().all(|c| set.names.contains(c));
  sets
    .iter()
    .filter(fits)
    .find(|s| s.models == models)
    .or_else(|| sets.iter().filter(fits).find(|s| s.models.iter().any(|m| models.contains(m))))
    .or_else(|| sets.iter().find(fits))
    .map(|s| &s.value)
}

/// Whether a chat's examples go to `eval.jsonl`: a stable share of chats, so
/// no chat lands in both files.
fn is_eval(session_id: &str, percent: u32) -> bool {
  let digest = Sha256::digest(session_id.as_bytes());
  let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 100;
  n < percent.min(50)
}

/// The number of characters in the strings of `value`.
fn chars(value: &Value) -> u64 {
  match value {
    Value::String(s) => s.chars().count() as u64,
    Value::Array(a) => a.iter().map(chars).sum(),
    Value::Object(o) => o.iter().map(|(k, v)| k.len() as u64 + chars(v)).sum(),
    _ => 0,
  }
}

/// Every string in `value`, put through `f`.
fn map_strings(value: &mut Value, f: &dyn Fn(&str) -> String) {
  match value {
    Value::String(s) => *s = f(s),
    Value::Array(a) => a.iter_mut().for_each(|v| map_strings(v, f)),
    Value::Object(o) => o.values_mut().for_each(|v| map_strings(v, f)),
    _ => {}
  }
}

/// The home folder every recorded path is moved to when masking: a plain one,
/// so paths still read as paths to the tools.
pub fn neutral_home() -> &'static str {
  if cfg!(windows) {
    r"C:\Users\user"
  } else if cfg!(target_os = "macos") {
    "/Users/user"
  } else {
    "/home/user"
  }
}

/// `text` with `home` written as `neutral` (see [`Rehome`]).
pub fn rehome(text: &str, home: &str, neutral: &str) -> String {
  Rehome::new(home, neutral).apply(text)
}

/// Writes a home folder as another: as it is, with its backslashes escaped
/// (inside JSON) or turned into slashes, and only the whole folder
/// (`C:\Users\sam` is not the start of `C:\Users\samantha`). Its patterns are
/// compiled once, for every string of an export.
pub struct Rehome {
  rules: Vec<(regex::Regex, String)>,
}

impl Rehome {
  pub fn new(home: &str, neutral: &str) -> Rehome {
    let home = home.trim_end_matches(['\\', '/']);
    let mut rules = Vec::new();
    if home.len() < 4 {
      return Rehome { rules };
    }
    let forms = [
      (home.replace('\\', "\\\\"), neutral.replace('\\', "\\\\")),
      (home.to_string(), neutral.to_string()),
      (home.replace('\\', "/"), neutral.replace('\\', "/")),
    ];
    let mut done: Vec<&str> = Vec::new();
    for (form, replacement) in &forms {
      if done.contains(&form.as_str()) {
        continue;
      }
      done.push(form);
      let Ok(re) = regex::Regex::new(&format!(r#"(?i){}([\\/"'\s,;:)\]}}`]|$)"#, regex::escape(form))) else {
        continue;
      };
      rules.push((re, format!("{}${{1}}", replacement.replace('$', "$$"))));
    }
    Rehome { rules }
  }

  pub fn apply(&self, text: &str) -> String {
    let mut out = text.to_string();
    for (re, replacement) in &self.rules {
      if re.is_match(&out) {
        out = re.replace_all(&out, replacement.as_str()).into_owned();
      }
    }
    out
  }
}

/// The chat messages of a recorded turn with the history the model saw, and the
/// tools it was offered: one example.
pub struct Built {
  pub line: Value,
  pub calls: Vec<String>,
  pub history_turns: usize,
  pub cut: bool,
  pub unresolved: bool,
}

/// Build the example for `record`, given the earlier turns of its chat the
/// model still saw (`history`), its system prompt and the tool metadata it was
/// offered.
pub fn build(
  record: &TurnRecord,
  history: &[&TurnRecord],
  system: Option<&str>,
  tools: &Value,
  opts: &TrainingExportOptions,
  student: Option<&Student>,
) -> Result<Built, &'static str> {
  let mut messages: Vec<Value> = Vec::new();
  if let Some(system) = system {
    let identity = student.map(|s| (s.id.as_str(), s.name.as_str()));
    let text = convert::rewrite_identity(system, identity, student.and_then(|s| s.block.as_deref()));
    messages.push(json!({ "role": "system", "content": text }));
  }
  let mut history_turns = 0;
  if opts.history != "none" {
    if let Some(summary) = &record.summary {
      messages.push(json!({ "role": "user", "content": summary }));
    }
    let style = Style { context: true, brief: opts.history != "full", reasoning: false };
    for turn in history {
      let built = convert::messages(&turn.events, style);
      history_turns += usize::from(!built.messages.is_empty());
      messages.extend(built.messages);
    }
  }
  let own = convert::messages(&record.events, Style { reasoning: opts.reasoning, ..Default::default() });
  if !own.messages.iter().any(|m| m["role"] == "assistant") {
    return Err(skip::EMPTY);
  }
  messages.extend(own.messages);
  let line = json!({
    "messages": convert::join_user_runs(messages),
    "tools": convert::tool_specs(tools, &own.calls),
  });
  Ok(Built { line, calls: own.calls, history_turns, cut: own.cut, unresolved: own.unresolved })
}

/// Why `meta` can't be an example under `opts`, before reading its record.
fn screen(meta: &TurnMeta, opts: &TrainingExportOptions) -> Option<&'static str> {
  if meta.models.is_empty() || !meta.models.iter().all(|m| opts.teachers.contains(m)) {
    return Some(skip::NOT_TEACHER);
  }
  if meta.outcome != "ok" {
    return Some(skip::NOT_FINISHED);
  }
  match meta.rating.as_deref() {
    Some("bad") => return Some(skip::RATED_BAD),
    Some("good") => {}
    _ if opts.only_good => return Some(skip::NOT_RATED_GOOD),
    _ => {}
  }
  if opts.skip_work_iq && meta.work_iq {
    return Some(skip::WORK_IQ);
  }
  if opts.skip_images && meta.has_images {
    return Some(skip::IMAGES);
  }
  None
}

/// Write the dataset `opts` describes into a new folder in `opts.folder`, and
/// say what went in, telling `progress` how it's going. `synthesized` holds
/// tool sets for models no recorded turn has one for (see
/// [`models_needing_tools`]), lent to turns recorded without theirs after any
/// recorded set.
pub fn export(
  store: &Store,
  opts: &TrainingExportOptions,
  app_version: &str,
  synthesized: &[(String, Value)],
  progress: &mut dyn FnMut(TrainingExportProgress),
) -> Result<TrainingExportResult, String> {
  let parent = PathBuf::from(opts.folder.trim());
  if opts.folder.trim().is_empty() || !parent.is_dir() {
    return Err(t!("services.training.folderMissing", folder = opts.folder));
  }
  let now = chrono::Local::now();
  let dir = unique_dir(&parent, &format!("fabricator-training-{}", now.format("%Y%m%d-%H%M%S")));
  std::fs::create_dir_all(&dir).map_err(|e| t!("services.training.writeFailed", error = e))?;
  let report = write(store, opts, app_version, synthesized, &dir, now.to_rfc3339(), progress)
    .map_err(|e| t!("services.training.writeFailed", error = e))?;
  Ok(TrainingExportResult {
    folder: dir.to_string_lossy().to_string(),
    train: report.train,
    eval: report.eval,
    tokens: report.tokens,
    skipped: report.skipped.iter().map(|(reason, count)| TrainingSkip { reason: reason.clone(), count: *count }).collect(),
    student_tools_checked: report.student_tools_checked,
  })
}

fn unique_dir(parent: &Path, name: &str) -> PathBuf {
  let mut dir = parent.join(name);
  let mut n = 2;
  while dir.exists() {
    dir = parent.join(format!("{name}-{n}"));
    n += 1;
  }
  dir
}

/// Write the files into `dir`, returning what went in.
fn write(
  store: &Store,
  opts: &TrainingExportOptions,
  app_version: &str,
  synthesized: &[(String, Value)],
  dir: &Path,
  created_at: String,
  progress: &mut dyn FnMut(TrainingExportProgress),
) -> std::io::Result<Report> {
  let mut report = Report {
    created_at,
    app_version: app_version.to_string(),
    reasoning: opts.reasoning,
    history: opts.history.clone(),
    masked: opts.mask,
    eval_percent: opts.eval_percent.min(50),
    max_tokens: opts.max_tokens,
    ..Default::default()
  };
  let student = opts.student.as_ref().map(|s| student(store, &s.id, &s.name, synthesized));
  report.student = opts.student.as_ref().map(|s| s.id.clone());
  report.student_tools_checked = student.as_ref().is_some_and(|s| s.tools.is_some());
  let mut sets = tool_sets(store);
  sets.extend(synthesized.iter().map(|(model, value)| ToolSet {
    models: vec![model.clone()],
    names: convert::tool_names(value).into_iter().collect(),
    value: value.clone(),
  }));
  let home = crate::services::paths::home_dir().to_string_lossy().to_string();
  let rehome = Rehome::new(&home, neutral_home());
  // Secrets, email addresses and the home folder masked, as in a shared file.
  let mask = |value: &mut Value| {
    if opts.mask {
      map_strings(value, &|s| rehome.apply(&diagnostics::redact_secrets_and_emails(s)));
    }
  };

  let file = |name: &str| -> std::io::Result<BufWriter<std::fs::File>> { Ok(BufWriter::new(std::fs::File::create(dir.join(name))?)) };
  let (mut train, mut eval, mut metadata) = (file("train.jsonl")?, file("eval.jsonl")?, file("metadata.jsonl")?);

  let mut metas: Vec<&TurnMeta> = store.metas().iter().filter(|m| !m.context_only).collect();
  metas.sort_by(|a, b| a.session_id.cmp(&b.session_id).then(a.index.cmp(&b.index)));
  let mut by_session: HashMap<&str, Vec<&TurnMeta>> = HashMap::new();
  for meta in store.metas() {
    by_session.entry(meta.session_id.as_str()).or_default().push(meta);
  }
  let mut skipped: BTreeMap<String, u32> = BTreeMap::new();
  let mut skip_for = |reason: &str| *skipped.entry(reason.to_string()).or_default() += 1;
  // System prompts and tool sets are shared by many turns: read each once.
  let blobs: RefCell<HashMap<String, Option<Rc<Value>>>> = RefCell::new(HashMap::new());
  let blob = |hash: &str| -> Option<Rc<Value>> {
    if let Some(value) = blobs.borrow().get(hash) {
      return value.clone();
    }
    let value = store.blob(hash).map(Rc::new);
    blobs.borrow_mut().insert(hash.to_string(), value.clone());
    value
  };
  // The current chat's records, read once each.
  let mut session = String::new();
  let mut cache: HashMap<u32, Option<Rc<TurnRecord>>> = HashMap::new();
  let total = metas.len() as u32;
  // Progress goes out every so often, not once per turn: most turns are only screened.
  let mut reported: Option<Instant> = None;
  for (done, meta) in metas.into_iter().enumerate() {
    if reported.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
      progress(TrainingExportProgress { done: done as u32, total });
      reported = Some(Instant::now());
    }
    if let Some(reason) = screen(meta, opts) {
      skip_for(reason);
      continue;
    }
    let session_metas = by_session.get(meta.session_id.as_str()).map(Vec::as_slice).unwrap_or_default();
    // The rest of what leaves a turn out is in its own and its history's
    // metadata: check it before reading any record.
    let window: Vec<&TurnMeta> = if opts.history == "none" {
      Vec::new()
    } else {
      session_metas.iter().copied().filter(|m| m.index >= meta.window_start && m.index < meta.index).collect()
    };
    if opts.skip_work_iq && window.iter().any(|m| m.work_iq) {
      skip_for(skip::WORK_IQ);
      continue;
    }
    if opts.skip_images && opts.history == "full" && window.iter().any(|m| m.has_images) {
      skip_for(skip::IMAGES);
      continue;
    }
    let own_tools = meta.tools.as_deref().and_then(&blob);
    let borrowed = own_tools.is_none();
    let tools: &Value = match &own_tools {
      Some(tools) => tools.as_ref(),
      None => match borrow_tools(&sets, &meta.models, &meta.tools_called) {
        Some(tools) => tools,
        None => {
          skip_for(skip::NO_TOOLS);
          continue;
        }
      },
    };
    if meta.session_id != session {
      session = meta.session_id.clone();
      cache.clear();
    }
    let mut load = |index: u32| -> Option<Rc<TurnRecord>> {
      cache
        .entry(index)
        .or_insert_with(|| session_metas.iter().find(|m| m.index == index).and_then(|m| store.record(m)).map(Rc::new))
        .clone()
    };
    let Some(record) = load(meta.index) else {
      skip_for(skip::UNREADABLE);
      continue;
    };
    let history: Vec<Rc<TurnRecord>> = if opts.history == "none" {
      Vec::new()
    } else {
      (meta.window_start..meta.index).filter_map(&mut load).collect()
    };
    let earlier: Vec<&TurnRecord> = history.iter().map(Rc::as_ref).collect();
    let system = record.system.as_deref().and_then(&blob);
    let built = match build(&record, &earlier, system.as_deref().and_then(Value::as_str), tools, opts, student.as_ref()) {
      Ok(built) => built,
      Err(reason) => {
        skip_for(reason);
        continue;
      }
    };
    if let Some(allowed) = student.as_ref().and_then(|s| s.tools.as_ref()) {
      if built.calls.iter().any(|c| !allowed.contains(c)) {
        skip_for(skip::STUDENT_TOOLS);
        continue;
      }
    }
    let mut line = built.line;
    mask(&mut line);
    let tokens = chars(&line) / CHARS_PER_TOKEN;
    if opts.max_tokens > 0 && tokens > opts.max_tokens {
      skip_for(skip::TOO_LONG);
      continue;
    }
    let in_eval = is_eval(&meta.session_id, opts.eval_percent);
    let mut meta_line = json!({
      "id": meta.key,
      "split": if in_eval { "eval" } else { "train" },
      "project": meta.project_name,
      "models": meta.models,
      "outcome": meta.outcome,
      "rating": meta.rating,
      "source": meta.source,
      "recordedAt": meta.recorded_at,
      "startedAt": meta.started_at,
      "tokens": tokens,
      "toolsCalled": built.calls,
      "toolsBorrowed": borrowed,
      "historyTurns": built.history_turns,
      "historyMissing": opts.history != "none" && history.len() < (meta.index - meta.window_start) as usize,
      "cutAtCompaction": built.cut,
      "unresolvedContext": built.unresolved,
    });
    mask(&mut meta_line);
    let out = if in_eval { &mut eval } else { &mut train };
    serde_json::to_writer(&mut *out, &line)?;
    out.write_all(b"\n")?;
    serde_json::to_writer(&mut metadata, &meta_line)?;
    metadata.write_all(b"\n")?;
    if in_eval {
      report.eval += 1;
    } else {
      report.train += 1;
    }
    report.tokens += tokens;
    report.longest = report.longest.max(tokens);
    report.good += u32::from(meta.rating.as_deref() == Some("good"));
    report.tools_borrowed += u32::from(borrowed);
    report.cut += u32::from(built.cut);
    *report.teachers.entry(meta.models.join(" + ")).or_default() += 1;
  }
  progress(TrainingExportProgress { done: total, total });
  train.flush()?;
  eval.flush()?;
  metadata.flush()?;
  report.skipped = skipped;
  std::fs::write(dir.join("stats.json"), serde_json::to_vec_pretty(&report)?)?;
  std::fs::write(dir.join("README.md"), super::readme::render(&report))?;
  Ok(report)
}
