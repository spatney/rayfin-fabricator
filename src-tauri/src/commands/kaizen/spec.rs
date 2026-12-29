//! Kaizen's spec: a GitHub Agentic Workflows file (<https://github.github.com/gh-aw/>)
//! kept with the app, Markdown instructions under a short YAML header.
//!
//! Kaizen reads when to run (`on.schedule`), how much to suggest
//! (`safe-outputs.create-issue.max`) and the instructions. Everything else in
//! the header is GitHub's: changes made here keep it, and the comments.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};

use crate::commands::util::safe_resolve;

/// Where GitHub Agentic Workflows keeps its files.
pub const PATH: &str = ".github/workflows/kaizen.md";
const DEFAULT_MAX: usize = 5;
const MOST: usize = 10;
/// When a schedule that names no time runs.
const DEFAULT_TIME: &str = "09:00";
const DEFAULT_DAY: &str = "monday";
const DAYS: [&str; 7] = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/// The longest spec Kaizen reads.
const MAX_BYTES: u64 = 64 * 1024;

const STARTER: &str = "\
---
description: Reads how people use this app and where it fails, and suggests what to build next.
intent: Keep the app reliable and useful for the people who use it.
on:
  workflow_dispatch:
engine: copilot
permissions:
  contents: read
safe-outputs:
  create-issue:
    max: 5
---

# Kaizen

Look at how people use this app and where it fails, then suggest what to do next.

Look for:

- errors people run into, the most frequent first
- pages, queries and functions that are slow
- what people use most, and what nobody uses
- things people try to do that the app doesn't help with
- what the app could record to make later suggestions better

Prefer small changes that fit what the app is for, and whose effect would show in the numbers.
";

/// When Kaizen runs by itself. A time without `utc` is this computer's.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "every", rename_all = "camelCase")]
pub enum Schedule {
  Off,
  Day {
    at: String,
    /// The time's offset from UTC, in minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    utc: Option<i32>,
  },
  Week {
    on: String,
    at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    utc: Option<i32>,
  },
  /// One GitHub runs but Kaizen doesn't, such as every ten minutes.
  Other { text: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Spec {
  pub schedule: Schedule,
  pub max: usize,
  pub instructions: String,
}

impl Default for Spec {
  fn default() -> Self {
    parse(STARTER).unwrap_or(Spec { schedule: Schedule::Off, max: DEFAULT_MAX, instructions: String::new() })
  }
}

/// What the user changed in the window.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
  #[serde(default)]
  pub schedule: Option<Schedule>,
  #[serde(default)]
  pub max_suggestions: Option<usize>,
  #[serde(default)]
  pub instructions: Option<String>,
}

/// The project's spec: `None` while it has none.
pub fn read(root: &Path) -> Option<Result<Spec, String>> {
  let text = text_of(root)?;
  Some(text.and_then(|text| parse(&text)))
}

fn text_of(root: &Path) -> Option<Result<String, String>> {
  let path = safe_resolve(&root.to_string_lossy(), PATH)?;
  let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file())?;
  if meta.len() > MAX_BYTES {
    return Some(Err(format!("{PATH} is larger than {} KB", MAX_BYTES / 1024)));
  }
  Some(std::fs::read_to_string(&path).map_err(|e| e.to_string()))
}

/// Give the project the starter spec, unless it has one.
pub fn create(root: &Path) -> Result<(), String> {
  if text_of(root).is_some() {
    return Ok(());
  }
  write(root, STARTER)
}

/// Change the project's spec, or its starter while it has none.
pub fn change(root: &Path, patch: &Patch) -> Result<(), String> {
  let text = text_of(root).unwrap_or_else(|| Ok(STARTER.to_string()))?;
  write(root, &edit(&text, patch)?)
}

fn write(root: &Path, text: &str) -> Result<(), String> {
  let path = safe_resolve(&root.to_string_lossy(), PATH).ok_or_else(|| PATH.to_string())?;
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  }
  std::fs::write(&path, text).map_err(|e| e.to_string())
}

/// The header and the instructions. A file without a header is all instructions.
fn split(text: &str) -> (Option<&str>, &str) {
  let text = text.strip_prefix('\u{feff}').unwrap_or(text);
  let mut lines = text.split_inclusive('\n');
  let Some(first) = lines.next().filter(|l| l.trim_end() == "---") else { return (None, text) };
  let start = first.len();
  let mut at = start;
  for line in lines {
    if line.trim_end() == "---" {
      return (Some(&text[start..at]), &text[at + line.len()..]);
    }
    at += line.len();
  }
  (None, text)
}

/// The title the text starts with, if any, and the instructions after it.
fn titled(body: &str) -> (Option<&str>, &str) {
  let body = body.trim();
  let (first, rest) = body.split_once('\n').unwrap_or((body, ""));
  if first.starts_with("# ") {
    (Some(first.trim_end()), rest.trim())
  } else {
    (None, body)
  }
}

fn header(yaml: &str) -> Result<Mapping, String> {
  match serde_yaml::from_str::<Value>(yaml).map_err(|e| e.to_string())? {
    Value::Mapping(map) => Ok(map),
    Value::Null => Ok(Mapping::new()),
    _ => Err("the header isn't a list of settings".to_string()),
  }
}

pub fn parse(text: &str) -> Result<Spec, String> {
  let (yaml, body) = split(text);
  let settings = yaml.map(header).transpose()?.unwrap_or_default();
  let max = settings
    .get("safe-outputs")
    .and_then(|s| s.get("create-issue"))
    .and_then(|c| c.get("max"))
    .and_then(Value::as_u64)
    .map_or(DEFAULT_MAX, |max| (max as usize).clamp(1, MOST));
  // A text box has no Windows line ends, so what it shows would never be what's saved.
  let instructions = titled(body).1.replace("\r\n", "\n");
  Ok(Spec { schedule: schedule_in(settings.get("on")), max, instructions })
}

/// The schedule among a workflow's triggers.
fn schedule_in(on: Option<&Value>) -> Schedule {
  let entry = match on {
    Some(Value::Mapping(triggers)) => triggers.get("schedule"),
    // `on: daily` is short for a schedule; `on: push` is another trigger.
    Some(Value::String(text)) if !matches!(schedule(text), Schedule::Other { .. }) => return schedule(text),
    _ => None,
  };
  match entry {
    None | Some(Value::Null) => Schedule::Off,
    Some(Value::String(text)) => schedule(text),
    Some(Value::Sequence(entries)) if entries.len() == 1 => match &entries[0] {
      Value::String(text) => schedule(text),
      // A time in a named time zone isn't one this computer can work out.
      entry if entry.get("timezone").is_some() => other(entry),
      entry => entry.get("cron").and_then(Value::as_str).map_or_else(|| other(entry), schedule),
    },
    Some(entry) => other(entry),
  }
}

fn other(value: &Value) -> Schedule {
  Schedule::Other { text: serde_yaml::to_string(value).unwrap_or_default().trim().to_string() }
}

/// Read a schedule as GitHub Agentic Workflows writes it: `daily around 9am`,
/// `weekly on friday around 17:00 utc-5`, or a daily or weekly cron expression.
fn schedule(text: &str) -> Schedule {
  let lower = text.trim().to_lowercase();
  let words: Vec<&str> = lower.split_whitespace().collect();
  fuzzy(&words).or_else(|| cron(&words)).unwrap_or_else(|| Schedule::Other { text: text.trim().to_string() })
}

fn fuzzy(words: &[&str]) -> Option<Schedule> {
  let (first, mut rest) = words.split_first()?;
  let mut day = DEFAULT_DAY.to_string();
  match *first {
    "daily" => {}
    "weekly" => {
      if let ["on", name, after @ ..] = rest {
        day = DAYS.iter().find(|d| *d == name)?.to_string();
        rest = after;
      }
    }
    _ => return None,
  }
  let mut at = DEFAULT_TIME.to_string();
  match rest {
    ["around", time, after @ ..] => {
      at = clock(time)?;
      rest = after;
    }
    // Any time in between will do, so its start does.
    ["between", from, "and", to, after @ ..] => {
      clock(to)?;
      at = clock(from)?;
      rest = after;
    }
    _ => {}
  }
  let utc = match rest {
    [] => None,
    [offset] => Some(utc_offset(offset)?),
    _ => return None,
  };
  Some(if *first == "daily" { Schedule::Day { at, utc } } else { Schedule::Week { on: day, at, utc } })
}

/// A cron expression for one time a day or a week. Cron times are UTC.
fn cron(words: &[&str]) -> Option<Schedule> {
  let [minute, hour, "*", "*", day] = words else { return None };
  let at = time_text(hour.parse().ok()?, minute.parse().ok()?)?;
  if *day == "*" {
    return Some(Schedule::Day { at, utc: Some(0) });
  }
  let index = match day.parse::<usize>() {
    Ok(number) if number <= 7 => (number + 6) % 7,
    Ok(_) => return None,
    Err(_) => DAYS.iter().position(|d| day.len() == 3 && d.starts_with(*day))?,
  };
  Some(Schedule::Week { on: DAYS[index].to_string(), at, utc: Some(0) })
}

fn time_text(hour: u32, minute: u32) -> Option<String> {
  (hour < 24 && minute < 60).then(|| format!("{hour:02}:{minute:02}"))
}

/// `9am`, `12:30`, `noon` or `midnight`, as `HH:MM`.
fn clock(text: &str) -> Option<String> {
  match text {
    "midnight" => return time_text(0, 0),
    "noon" => return time_text(12, 0),
    _ => {}
  }
  let (digits, half) = match (text.strip_suffix("am"), text.strip_suffix("pm")) {
    (Some(digits), _) => (digits, Some(0)),
    (_, Some(digits)) => (digits, Some(12)),
    _ => (text, None),
  };
  let (hour, minute) = digits.split_once(':').unwrap_or((digits, "00"));
  let hour = hour.parse::<u32>().ok()?;
  let minute = Some(minute).filter(|m| m.len() == 2)?.parse::<u32>().ok()?;
  match half {
    Some(half) if (1..=12).contains(&hour) => time_text(hour % 12 + half, minute),
    // A bare number isn't a time.
    None if text.contains(':') => time_text(hour, minute),
    _ => None,
  }
}

/// Minutes since midnight, of a time as a [`Schedule`] has it.
pub fn minutes(at: &str) -> Option<u32> {
  let at = clock(at)?;
  let (hour, minute) = at.split_once(':')?;
  Some(hour.parse::<u32>().ok()? * 60 + minute.parse::<u32>().ok()?)
}

/// Which day of the week a [`Schedule`]'s day is, from Monday.
pub fn weekday(on: &str) -> Option<u32> {
  DAYS.iter().position(|d| *d == on).map(|n| n as u32)
}

/// `utc-5` or `utc+05:30`, in minutes.
fn utc_offset(text: &str) -> Option<i32> {
  let offset = text.strip_prefix("utc")?;
  if offset.is_empty() {
    return Some(0);
  }
  let sign = if offset.starts_with('-') { -1 } else { 1 };
  let digits = offset.strip_prefix(['-', '+'])?;
  let (hours, minutes) = digits.split_once(':').unwrap_or((digits, "0"));
  let (hours, minutes) = (hours.parse::<u8>().ok()?, minutes.parse::<u8>().ok()?);
  (hours <= 14 && minutes < 60).then_some(sign * (i32::from(hours) * 60 + i32::from(minutes)))
}

/// `schedule` as the file has it, or `None` for no schedule.
fn written(schedule: &Schedule) -> Result<Option<String>, String> {
  let time = |at: &str| clock(at).ok_or_else(|| format!("{at} isn't a time"));
  let zone = |utc: Option<i32>| {
    utc.map_or(String::new(), |minutes| {
      let (sign, minutes) = (if minutes < 0 { '-' } else { '+' }, minutes.abs());
      match minutes % 60 {
        0 => format!(" utc{sign}{}", minutes / 60),
        rest => format!(" utc{sign}{}:{rest:02}", minutes / 60),
      }
    })
  };
  Ok(match schedule {
    Schedule::Off => None,
    Schedule::Day { at, utc } => Some(format!("daily around {}{}", time(at)?, zone(*utc))),
    Schedule::Week { on, at, utc } => {
      weekday(on).ok_or_else(|| format!("{on} isn't a day"))?;
      Some(format!("weekly on {on} around {}{}", time(at)?, zone(*utc)))
    }
    Schedule::Other { text } => return Err(format!("Kaizen can't write the schedule {text}")),
  })
}

/// The spec's text with the user's changes in it.
fn edit(text: &str, patch: &Patch) -> Result<String, String> {
  let windows = text.contains("\r\n");
  let text = text.replace("\r\n", "\n");
  let before = parse(&text)?;
  let (yaml, body) = split(&text);
  let mut yaml = yaml.unwrap_or_default().to_string();
  let mut wanted = before.clone();

  if let Some(new) = patch.schedule.as_ref().filter(|s| **s != before.schedule) {
    let line = written(new)?;
    wanted.schedule = line.as_deref().map_or(Schedule::Off, schedule);
    yaml = set(&yaml, &["on", "schedule"], line.map(Value::from), &wanted)?;
  }
  if let Some(max) = patch.max_suggestions.map(|max| max.clamp(1, MOST)).filter(|max| *max != before.max) {
    wanted.max = max;
    yaml = set(&yaml, &["safe-outputs", "create-issue", "max"], Some(Value::from(max as u64)), &wanted)?;
  }
  let body = match patch.instructions.as_deref().map(str::trim) {
    Some(instructions) if instructions != before.instructions => match titled(body).0 {
      Some(title) => format!("\n{title}\n\n{instructions}\n"),
      None => format!("\n{instructions}\n"),
    },
    _ => body.to_string(),
  };
  let text = if yaml.is_empty() { body } else { format!("---\n{yaml}---\n{body}") };
  Ok(if windows { text.replace('\n', "\r\n") } else { text })
}

/// `yaml` with `path` set to `value`, or without it. The line changes in place
/// when the header is laid out plainly; otherwise the header is written again,
/// which keeps its settings but not its comments.
fn set(yaml: &str, path: &[&str], value: Option<Value>, wanted: &Spec) -> Result<String, String> {
  let as_wanted = |yaml: &str| {
    parse(&format!("---\n{yaml}---\n")).is_ok_and(|got| got.schedule == wanted.schedule && got.max == wanted.max)
  };
  let text = value.as_ref().map(|v| match v {
    Value::String(s) => s.clone(),
    v => serde_yaml::to_string(v).unwrap_or_default().trim().to_string(),
  });
  if let Some(edited) = set_line(yaml, path, text.as_deref()).filter(|y| as_wanted(y)) {
    return Ok(edited);
  }
  let mut settings = Value::Mapping(header(yaml)?);
  let mut at = &mut settings;
  let Some((last, parents)) = path.split_last() else { return Ok(yaml.to_string()) };
  for key in parents {
    let Value::Mapping(map) = at else { return Err("the header can't be changed".to_string()) };
    let entry = map.entry(Value::from(*key)).or_insert(Value::Null);
    if !entry.is_mapping() {
      // `on: push` and `on: [push]` are short for `on: {push: }`, but `on: daily` is
      // the schedule being replaced.
      let triggers: Vec<Value> = match &*entry {
        Value::String(text) if matches!(schedule(text), Schedule::Other { .. }) => vec![entry.clone()],
        Value::Sequence(names) => names.iter().filter(|name| name.is_string()).cloned().collect(),
        _ => Vec::new(),
      };
      *entry = Value::Mapping(triggers.into_iter().map(|name| (name, Value::Null)).collect());
    }
    at = entry;
  }
  if let Value::Mapping(map) = at {
    match value {
      Some(value) => map.insert(Value::from(*last), value),
      None => map.remove(*last),
    };
  }
  let edited = serde_yaml::to_string(&settings).map_err(|e| e.to_string())?;
  if as_wanted(&edited) {
    Ok(edited)
  } else {
    Err("the header can't be changed".to_string())
  }
}

fn indent(line: &str) -> usize {
  line.len() - line.trim_start_matches(' ').len()
}

fn blank(line: &str) -> bool {
  let line = line.trim();
  line.is_empty() || line.starts_with('#')
}

/// Set or drop one setting in YAML that has each on a line of its own. `None`
/// when it isn't laid out like that.
fn set_line(yaml: &str, path: &[&str], value: Option<&str>) -> Option<String> {
  let mut lines: Vec<String> = yaml.lines().map(String::from).collect();
  let (mut start, mut end, mut depth) = (0, lines.len(), 0);
  for (i, key) in path.iter().enumerate() {
    let found = (start..end).find(|n| {
      let line = &lines[*n];
      !blank(line) && indent(line) == depth && line.trim_start().strip_prefix(key).is_some_and(|r| r.starts_with(':'))
    });
    let Some(at) = found else {
      let Some(value) = value else { return Some(yaml.to_string()) };
      // After the last setting beside it, before any space that follows.
      let mut insert = end;
      while insert > start && blank(&lines[insert - 1]) {
        insert -= 1;
      }
      let missing = &path[i..];
      let added = missing.iter().enumerate().map(|(n, key)| {
        let pad = " ".repeat(depth + n * 2);
        if n + 1 == missing.len() { format!("{pad}{key}: {value}") } else { format!("{pad}{key}:") }
      });
      let _ = lines.splice(insert..insert, added.collect::<Vec<_>>());
      return Some(lines.join("\n") + "\n");
    };
    // What belongs to the setting: the lines further in, below it. A list's items
    // can be as far out as the setting itself.
    let within = |line: &str| indent(line) > depth || (indent(line) == depth && line.trim_start().starts_with("- "));
    let mut close = at + 1;
    while close < end && (blank(&lines[close]) || within(&lines[close])) {
      close += 1;
    }
    while close > at + 1 && blank(&lines[close - 1]) {
      close -= 1;
    }
    if i + 1 == path.len() {
      let line = value.map(|value| format!("{}{key}: {value}", " ".repeat(depth)));
      let _ = lines.splice(at..close, line);
      return Some(lines.join("\n") + "\n");
    }
    let inline = lines[at].split_once(':').map_or("", |(_, rest)| rest).trim();
    if !(inline.is_empty() || inline.starts_with('#')) {
      return None;
    }
    depth = (at + 1..close).find(|n| !blank(&lines[*n])).map_or(depth + 2, |n| indent(&lines[n]));
    (start, end) = (at + 1, close);
  }
  None
}

#[cfg(test)]
mod tests {
  use super::*;

  fn day(at: &str, utc: Option<i32>) -> Schedule {
    Schedule::Day { at: at.into(), utc }
  }

  fn week(on: &str, at: &str, utc: Option<i32>) -> Schedule {
    Schedule::Week { on: on.into(), at: at.into(), utc }
  }

  #[test]
  fn the_starter_only_runs_by_hand() {
    let spec = Spec::default();
    assert_eq!((spec.schedule, spec.max), (Schedule::Off, 5));
    assert!(spec.instructions.starts_with("Look at how people use this app"));
  }

  #[test]
  fn reads_the_schedules_the_format_documents() {
    for (text, expected) in [
      ("daily", day("09:00", None)),
      ("daily around 14:00", day("14:00", None)),
      ("daily around 3pm utc-5", day("15:00", Some(-300))),
      ("daily around 12am utc+05:30", day("00:00", Some(330))),
      ("daily between 9am and 17:00", day("09:00", None)),
      ("weekly", week("monday", "09:00", None)),
      ("Weekly on Friday around noon", week("friday", "12:00", None)),
      ("30 6 * * 1", week("monday", "06:30", Some(0))),
      ("0 9 * * SUN", week("sunday", "09:00", Some(0))),
      ("0 9 * * 0", week("sunday", "09:00", Some(0))),
      ("15 7 * * *", day("07:15", Some(0))),
    ] {
      assert_eq!(schedule(text), expected, "{text}");
    }
    for text in ["hourly", "every 10 minutes", "0 */2 * * *", "30 9 * * 1-5", "daily around 25:00", "daily at 9", "weekly on someday"] {
      assert_eq!(schedule(text), Schedule::Other { text: text.into() }, "{text}");
    }
  }

  #[test]
  fn finds_the_schedule_among_the_triggers() {
    let read = |on: &str| parse(&format!("---\n{on}\n---\nLook.")).unwrap().schedule;
    assert_eq!(read("on:\n  workflow_dispatch:"), Schedule::Off);
    assert_eq!(read("on: push"), Schedule::Off);
    assert_eq!(read("on: weekly on tuesday"), week("tuesday", "09:00", None));
    assert_eq!(read("on:\n  schedule:\n    - cron: \"0 9 * * 1\""), week("monday", "09:00", Some(0)));
    let elsewhere = read("on:\n  schedule:\n    - cron: \"0 9 * * 1\"\n      timezone: America/New_York");
    assert!(matches!(elsewhere, Schedule::Other { .. }), "{elsewhere:?}");
  }

  #[test]
  fn a_change_keeps_everything_else_in_the_file() {
    let text = "---\n# Ours\ndescription: Watch  the app\non:\n  workflow_dispatch: # by hand\n  schedule: daily\n\nmodel: router\nsafe-outputs:\n  create-issue:\n    title-prefix: \"[f] \"\n---\n\nLook.\n";
    let patch = Patch { schedule: Some(week("friday", "17:30", None)), max_suggestions: Some(3), instructions: None };
    assert_eq!(
      edit(text, &patch).unwrap(),
      text
        .replace("schedule: daily", "schedule: weekly on friday around 17:30")
        .replace("\"[f] \"\n", "\"[f] \"\n    max: 3\n")
    );
    let off = edit(text, &Patch { schedule: Some(Schedule::Off), ..Default::default() }).unwrap();
    assert_eq!(off, text.replace("  schedule: daily\n", ""));
    let said = edit(text, &Patch { instructions: Some("Look harder.".into()), ..Default::default() }).unwrap();
    assert_eq!(said, text.replace("Look.", "Look harder."));
    assert_eq!(edit(text, &Patch::default()).unwrap(), text);
  }

  #[test]
  fn the_files_title_stays_out_of_the_instructions() {
    let text = "---\non: push\n---\n\n# Our kaizen\n\nLook.\n";
    assert_eq!(parse(text).unwrap().instructions, "Look.");
    let said = edit(text, &Patch { instructions: Some("Look harder.".into()), ..Default::default() }).unwrap();
    assert_eq!(said, text.replace("Look.", "Look harder."));
  }

  #[test]
  fn a_change_replaces_a_schedule_written_as_a_list() {
    let text = "---\non:\n  schedule:\n    - cron: \"0 9 * * 1\"\n  workflow_dispatch:\n---\nLook.\n";
    let edited = edit(text, &Patch { schedule: Some(day("08:00", None)), ..Default::default() }).unwrap();
    assert_eq!(edited, "---\non:\n  schedule: daily around 08:00\n  workflow_dispatch:\n---\nLook.\n");
    // The list can be as far out as its key, and comments stay.
    let text = "---\n# Ours\non:\n  schedule:\n  - cron: \"0 9 * * 1\"\n  workflow_dispatch:\n---\nLook.\n";
    let edited = edit(text, &Patch { schedule: Some(day("08:00", None)), ..Default::default() }).unwrap();
    assert_eq!(edited, "---\n# Ours\non:\n  schedule: daily around 08:00\n  workflow_dispatch:\n---\nLook.\n");
  }

  #[test]
  fn a_change_writes_again_a_header_it_cannot_change_in_place() {
    for on in ["on: {workflow_dispatch: }", "on: workflow_dispatch", "on: [push, workflow_dispatch]", "on:\n- push\n- workflow_dispatch"] {
      let text = format!("---\n{on}\nengine: copilot\n---\nLook.\n");
      let edited = edit(&text, &Patch { schedule: Some(day("08:00", Some(-90))), ..Default::default() }).unwrap();
      assert_eq!(parse(&edited).unwrap().schedule, day("08:00", Some(-90)), "{edited}");
      assert!(edited.contains("workflow_dispatch") && edited.contains("engine: copilot"), "{edited}");
      assert_eq!(edited.contains("push"), on.contains("push"), "{edited}");
    }
  }

  #[test]
  fn a_file_without_a_header_is_all_instructions() {
    assert_eq!(parse("Just look.\n").unwrap().instructions, "Just look.");
    let edited = edit("Just look.\n", &Patch { max_suggestions: Some(2), ..Default::default() }).unwrap();
    assert_eq!(edited, "---\nsafe-outputs:\n  create-issue:\n    max: 2\n---\nJust look.\n");
  }

  #[test]
  fn windows_line_ends_stay() {
    let text = "---\r\non:\r\n  workflow_dispatch:\r\n---\r\nLook.\r\n";
    let edited = edit(text, &Patch { schedule: Some(day("9:00", None)), ..Default::default() }).unwrap();
    assert_eq!(edited, "---\r\non:\r\n  workflow_dispatch:\r\n  schedule: daily around 09:00\r\n---\r\nLook.\r\n");
    assert_eq!(parse("---\r\non:\r\n---\r\n- one\r\n- two\r\n").unwrap().instructions, "- one\n- two");
  }

  #[test]
  fn a_header_that_is_not_settings_is_a_problem_to_show() {
    assert!(parse("---\non: [\n---\nLook.").is_err());
    assert!(parse("---\n- a\n---\nLook.").is_err());
  }
}
