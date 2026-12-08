//! The recorded turns, under `<dataDir>/training-data/`:
//!
//! - `index.json`: one [`TurnMeta`] per turn, cached in memory and written
//!   whole (to a temporary file, then renamed) whenever it changes.
//! - `turns/<hash>.json.gz`: each turn's [`TurnRecord`], written once.
//! - `blobs/<sha256>.json.gz`: what many turns share, such as the system prompt
//!   (~70 KB) and the tools offered, kept once each.
//!
//! A record holds its own meta, so the index can be rebuilt from `turns/` when
//! it's missing or can't be read; only ratings live in the index alone.

use std::collections::HashMap;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use once_cell::sync::Lazy;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The layout of records and metas; a later change bumps it.
pub const SCHEMA: u32 = 1;

const INDEX: &str = "index.json";
const TURNS: &str = "turns";
const BLOBS: &str = "blobs";

/// One recorded turn, as the index keeps it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnMeta {
  pub schema: u32,
  /// `<sessionId>:<id of the turn's first event>`: the same turn recorded
  /// live and found again by backfill has the same key.
  pub key: String,
  pub session_id: String,
  /// The turn's place among its session's turns, from 0.
  pub index: u32,
  /// The first of the session's turns the model still saw in this one: the
  /// turns since the last compaction (see `convert::history_window`).
  pub window_start: u32,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project_id: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub project_name: Option<String>,
  /// The chat's own id for the turn, when it was recorded as it finished:
  /// what a rating in the chat names.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub turn_id: Option<String>,
  /// When the turn started (its first event), as the session wrote it.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub started_at: Option<String>,
  /// When it was recorded (RFC 3339).
  pub recorded_at: String,
  /// `live` (recorded as it finished) or `backfill` (from a saved session).
  pub source: String,
  /// Kept only as history for a later turn: recorded because a turn recorded
  /// live needed it, not to be an example itself.
  pub context_only: bool,
  /// The models that answered, in the order they first did.
  pub models: Vec<String>,
  /// The model, effort and mode the chat asked for (live turns).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub requested_model: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub effort: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mode: Option<String>,
  /// `ok`, `error`, `cancelled`, `timed_out`, `incomplete` or `send_error`.
  pub outcome: String,
  pub attempts: u32,
  /// `good` or `bad`, as the user rated it in the chat.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub rating: Option<String>,
  /// The chat's plugins that were on: `fabric-iq`, `work-iq`, `mcp:<id>`,
  /// `supporting-items`.
  pub plugins: Vec<String>,
  /// The tools the model called, each once.
  pub tools_called: Vec<String>,
  /// The model called Work IQ, so the turn holds Microsoft 365 data.
  pub work_iq: bool,
  /// The model saw an image: one attached to a message or a tool's.
  pub has_images: bool,
  /// The session compacted (or truncated) its history during the turn.
  pub compacted: bool,
  /// The tools offered weren't recorded with the turn (from a saved session).
  pub tools_approximate: bool,
  pub model_calls: u32,
  /// Tokens the turn's model calls read (the largest prompt) and wrote, as
  /// their usage reported them.
  pub tokens: u64,
  /// The record's file name under `turns/`.
  pub file: String,
  /// Its size on disk.
  pub bytes: u64,
  /// The blobs of the record's system prompt and tools, as in the record.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub system: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tools: Option<String>,
}

/// What a recorded turn keeps (its file under `turns/`).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnRecord {
  pub schema: u32,
  pub meta: TurnMeta,
  /// The blob of the system prompt the turn ran with.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub system: Option<String>,
  /// The blob of the tools the model was offered.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub tools: Option<String>,
  /// The summary the history before the turn was compacted into, when it was.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub summary: Option<String>,
  /// The turn's own events, trimmed (see `convert::trim`).
  pub events: Vec<Value>,
}

/// The recorded turns in one folder.
pub struct Store {
  dir: PathBuf,
  index: Vec<TurnMeta>,
}

impl Store {
  /// The store in `dir`, reading its index, or rebuilding it from the records
  /// when it's missing or can't be read.
  pub fn open(dir: &Path) -> Store {
    let index = std::fs::read(dir.join(INDEX))
      .ok()
      .and_then(|raw| serde_json::from_slice::<Vec<TurnMeta>>(&raw).ok())
      .unwrap_or_else(|| rebuild(dir));
    Store { dir: dir.to_path_buf(), index }
  }

  pub fn dir(&self) -> &Path {
    &self.dir
  }

  /// The store as it is now, to read without holding the app's store: records
  /// and blobs never change once written (they're replaced whole).
  pub fn snapshot(&self) -> Store {
    Store { dir: self.dir.clone(), index: self.index.clone() }
  }

  pub fn metas(&self) -> &[TurnMeta] {
    &self.index
  }

  pub fn get(&self, key: &str) -> Option<&TurnMeta> {
    self.index.iter().find(|m| m.key == key)
  }

  /// Add a turn, or replace the one with its key when this one knows more: an
  /// example replaces history-only context, and a turn recorded as it
  /// finished replaces one found in a saved session. A rating stays. Returns
  /// whether the record was written.
  pub fn insert(&mut self, mut record: TurnRecord) -> std::io::Result<bool> {
    let existing = self.index.iter().position(|m| m.key == record.meta.key);
    if let Some(i) = existing {
      let old = &self.index[i];
      let upgrade = (old.context_only && !record.meta.context_only)
        || (old.source != "live" && record.meta.source == "live" && old.context_only == record.meta.context_only);
      if !upgrade {
        return Ok(false);
      }
      record.meta.rating = old.rating.clone();
      if record.meta.turn_id.is_none() {
        record.meta.turn_id = old.turn_id.clone();
      }
    }
    record.schema = SCHEMA;
    record.meta.schema = SCHEMA;
    record.meta.system = record.system.clone();
    record.meta.tools = record.tools.clone();
    record.meta.file = format!("{}.json.gz", &hex(&record.meta.key)[..32]);
    let path = self.dir.join(TURNS).join(&record.meta.file);
    record.meta.bytes = write_gz(&path, &record)?;
    match existing {
      Some(i) => self.index[i] = record.meta,
      None => self.index.push(record.meta),
    }
    self.save_index()?;
    Ok(true)
  }

  /// Keep `value` once, by the hash of its JSON, and return that hash.
  pub fn put_blob(&self, value: &Value) -> std::io::Result<String> {
    let text = serde_json::to_string(value)?;
    let hash = hex(&text);
    let path = self.dir.join(BLOBS).join(format!("{hash}.json.gz"));
    if !path.exists() {
      write_gz(&path, value)?;
    }
    Ok(hash)
  }

  pub fn blob(&self, hash: &str) -> Option<Value> {
    if !hash.chars().all(|c| c.is_ascii_hexdigit()) {
      return None;
    }
    read_gz(&self.dir.join(BLOBS).join(format!("{hash}.json.gz")))
  }

  /// A recorded turn's record, when its file can be read.
  pub fn record(&self, meta: &TurnMeta) -> Option<TurnRecord> {
    if meta.file.contains(['/', '\\']) || meta.file.contains("..") {
      return None;
    }
    read_gz(&self.dir.join(TURNS).join(&meta.file))
  }

  /// Rate the turn the chat knows as `turn_id` in `project_id`: `good`, `bad`,
  /// or `None` to clear it. False when no such turn was recorded.
  pub fn rate(&mut self, project_id: &str, turn_id: &str, rating: Option<&str>) -> std::io::Result<bool> {
    let rating = rating.filter(|r| matches!(*r, "good" | "bad"));
    let Some(meta) = self
      .index
      .iter_mut()
      .find(|m| m.project_id.as_deref() == Some(project_id) && m.turn_id.as_deref() == Some(turn_id) && !m.context_only)
    else {
      return Ok(false);
    };
    meta.rating = rating.map(str::to_string);
    self.save_index()?;
    Ok(true)
  }

  /// The chat's turns recorded in `project_id`: each turn id with its rating,
  /// `""` when it has none.
  pub fn ratings(&self, project_id: &str) -> HashMap<String, String> {
    self
      .index
      .iter()
      .filter(|m| m.project_id.as_deref() == Some(project_id) && !m.context_only)
      .filter_map(|m| Some((m.turn_id.clone()?, m.rating.clone().unwrap_or_default())))
      .collect()
  }

  /// Delete every recording.
  pub fn delete_all(&mut self) -> std::io::Result<()> {
    for sub in [TURNS, BLOBS] {
      match std::fs::remove_dir_all(self.dir.join(sub)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
      }
    }
    self.index.clear();
    self.save_index()
  }

  /// The recordings' size on disk.
  pub fn bytes(&self) -> u64 {
    let turns: u64 = self.index.iter().map(|m| m.bytes).sum();
    let blobs: u64 = std::fs::read_dir(self.dir.join(BLOBS))
      .map(|rd| rd.flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum())
      .unwrap_or(0);
    turns + blobs
  }

  fn save_index(&self) -> std::io::Result<()> {
    std::fs::create_dir_all(&self.dir)?;
    let tmp = self.dir.join(format!("{INDEX}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec(&self.index)?)?;
    std::fs::rename(&tmp, self.dir.join(INDEX))
  }
}

/// The metas of the records in `dir/turns`, for an index that's gone.
fn rebuild(dir: &Path) -> Vec<TurnMeta> {
  let Ok(rd) = std::fs::read_dir(dir.join(TURNS)) else {
    return Vec::new();
  };
  let mut metas: Vec<TurnMeta> = rd
    .flatten()
    .filter(|e| e.file_name().to_string_lossy().ends_with(".json.gz"))
    .filter_map(|e| {
      let mut record: TurnRecord = read_gz(&e.path())?;
      record.meta.file = e.file_name().to_string_lossy().to_string();
      record.meta.bytes = e.metadata().map(|m| m.len()).unwrap_or(0);
      Some(record.meta)
    })
    .collect();
  metas.sort_by(|a, b| a.recorded_at.cmp(&b.recorded_at));
  metas
}

fn hex(text: &str) -> String {
  hex::encode(Sha256::digest(text.as_bytes()))
}

/// Write `value` as gzipped JSON, through a temporary file; returns the size.
fn write_gz(path: &Path, value: &impl Serialize) -> std::io::Result<u64> {
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent)?;
  }
  let tmp = path.with_extension("tmp");
  {
    let mut gz = GzEncoder::new(BufWriter::new(std::fs::File::create(&tmp)?), Compression::default());
    serde_json::to_writer(&mut gz, value)?;
    gz.finish()?.flush()?;
  }
  std::fs::rename(&tmp, path)?;
  Ok(std::fs::metadata(path)?.len())
}

fn read_gz<T: DeserializeOwned>(path: &Path) -> Option<T> {
  let file = std::fs::File::open(path).ok()?;
  serde_json::from_reader(GzDecoder::new(BufReader::new(file))).ok()
}

static STORE: Lazy<Mutex<Option<Store>>> = Lazy::new(|| Mutex::new(None));

/// Run `f` on the app's store (`paths::training_dir`), opening it the first
/// time. One at a time: recording and rating never interleave. Keep `f` short:
/// the dialog, ratings and recording all wait for it (an export reads a
/// [`Store::snapshot`] instead).
pub fn with<R>(f: impl FnOnce(&mut Store) -> R) -> R {
  let mut guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
  let store = guard.get_or_insert_with(|| Store::open(&crate::services::paths::training_dir()));
  f(store)
}
