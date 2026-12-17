//! Files the user attaches to a question in Ask: documents, spreadsheets,
//! presentations, PDFs, pictures and any other file. Each is copied into Ask's
//! own folder, `<data>/ask/uploads/<id>/`:
//!
//! - `file/<name>`: the file itself;
//! - `meta.json`: what Ask knows of it ([`AskFile`]);
//! - `text.txt`: its text, for the agent ([`super::extract`], or for a PDF
//!   what the renderer read of it with pdf.js, [`prepare`]);
//! - `pictures/<n>.<ext>`: what the model sees of it, made by the renderer:
//!   a picture made small enough, or a scanned PDF's first pages.
//!
//! The agent finds a file by its id, only among the files of the conversation
//! it answers, and the renderer shows it through [`super::media`]. A file no
//! saved conversation shows is deleted after a while ([`prune`]).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use base64::Engine;
use serde::{Deserialize, Serialize};

use super::extract::{self, Parts};
use super::index;
use super::media::{self, MediaKind, Target};

const MB: u64 = 1024 * 1024;
/// The largest file attached.
pub const MAX_FILE: u64 = 100 * MB;
/// The largest file pasted: its bytes cross from the renderer.
pub const MAX_PASTED: u64 = 25 * MB;
/// Files attached to one question.
pub const MAX_FILES: usize = 10;
/// Pictures of one file the model sees, and the largest.
const MAX_PICTURES: usize = 4;
const MAX_PICTURE: usize = 12 * MB as usize;
/// A PDF's pages whose text is kept.
const MAX_PAGES: usize = 2_000;
/// The largest picture the model sees as it is, when the renderer made no copy of it.
const MAX_AS_IS: u64 = 4 * MB;
/// Lines the agent reads at once unless it asks for fewer, and at most.
pub const READ_LINES: usize = 300;
const MAX_READ_LINES: usize = 600;
/// Characters a read returns at most.
const READ_CHARS: usize = 24_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PartKind {
  Pages,
  Slides,
  Sheets,
}

/// A file attached to a question, as the renderer shows it and the agent
/// knows it (mirrored in `src/shared/ipc.ts`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskFile {
  pub id: String,
  /// Its name, as it was attached.
  pub name: String,
  pub kind: MediaKind,
  pub mime: String,
  pub size: u64,
  pub added_at: String,
  /// Characters of text it has to read: none for a picture, or a file Ask can't read.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub text: Option<usize>,
  /// Its pages, slides or sheets.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub parts: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub part_kind: Option<PartKind>,
  /// Pictures of it the model sees.
  #[serde(default)]
  pub pictures: u32,
  /// The renderer is still to read it: a PDF's text, or a picture made small enough.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub preparing: bool,
  /// What the renderer loads it from; made each time it's handed out.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
}

/// What's kept of a file in its folder.
#[derive(Serialize, Deserialize)]
struct Meta {
  #[serde(flatten)]
  file: AskFile,
  /// Its name in its folder.
  stored: String,
  /// Why its text can't be read, for the agent.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  unreadable: Option<String>,
}

/// Where Ask keeps attached files.
pub fn dir() -> PathBuf {
  index::dir().join("uploads")
}

/// Whether `id` is one Ask makes: 16 lowercase hex digits.
pub fn valid_id(id: &str) -> bool {
  id.len() == 16 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn new_id() -> String {
  uuid::Uuid::new_v4().simple().to_string()[..16].to_string()
}

fn now() -> String {
  chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// A name safe to keep a file under, on any system: no separators, reserved
/// characters or names, and not too long, keeping its extension.
fn stored_name(name: &str) -> String {
  let cleaned: String = name
    .chars()
    .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
    .collect();
  let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).trim_start_matches('.');
  let (stem, ext) = match cleaned.rsplit_once('.') {
    Some((stem, ext)) if !ext.is_empty() && ext.len() <= 10 && ext.chars().all(|c| c.is_ascii_alphanumeric()) => {
      (stem.trim_end(), Some(ext))
    }
    _ => (cleaned, None),
  };
  let mut stem: String = stem.chars().take(100).collect();
  let upper = stem.to_ascii_uppercase();
  let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str())
    || ((upper.starts_with("COM") || upper.starts_with("LPT"))
      && upper.len() == 4
      && upper.as_bytes()[3].is_ascii_digit());
  if reserved {
    stem.insert(0, '_');
  }
  if stem.is_empty() {
    stem = "file".into();
  }
  match ext {
    Some(ext) => format!("{stem}.{ext}"),
    None => stem,
  }
}

fn folder_of(root: &Path, id: &str) -> Option<PathBuf> {
  valid_id(id).then(|| root.join(id))
}

fn load(root: &Path, id: &str) -> Option<(Meta, PathBuf)> {
  let folder = folder_of(root, id)?;
  let meta: Meta = serde_json::from_str(&std::fs::read_to_string(folder.join("meta.json")).ok()?).ok()?;
  Some((meta, folder))
}

fn save(folder: &Path, meta: &Meta) -> Result<(), String> {
  let text = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
  std::fs::write(folder.join("meta.json"), text).map_err(|e| e.to_string())
}

/// The file, with the URL the renderer loads it from.
fn handed_out(mut file: AskFile) -> AskFile {
  file.url = Some(media::url(&Target::Upload { u: file.id.clone() }));
  file
}

fn gone() -> String {
  t!("assist.ask.files.gone")
}

/* --------------------------------- adding --------------------------------- */

/// Keep a copy of the file at `from`.
pub fn add(from: &Path) -> Result<AskFile, String> {
  add_in(&dir(), from).map(handed_out)
}

/// Keep a file the user pasted, named `name`.
pub fn add_bytes(name: &str, bytes: &[u8]) -> Result<AskFile, String> {
  add_bytes_in(&dir(), name, bytes).map(handed_out)
}

fn add_in(root: &Path, from: &Path) -> Result<AskFile, String> {
  let name = from.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
  let found = std::fs::metadata(from).map_err(|_| t!("assist.ask.files.notFound", name = name))?;
  if found.is_dir() {
    return Err(t!("assist.ask.files.folder", name = name));
  }
  if !found.is_file() {
    return Err(t!("assist.ask.files.notFound", name = name));
  }
  if found.len() > MAX_FILE {
    return Err(t!("assist.ask.files.tooBig", name = name, size = MAX_FILE / MB));
  }
  let (id, folder, stored) = new_folder(root, &name)?;
  if let Err(error) = std::fs::copy(from, folder.join("file").join(&stored)) {
    let _ = std::fs::remove_dir_all(&folder);
    return Err(t!("assist.ask.files.cantKeep", name = name, error = error));
  }
  finish(&folder, id, name, stored, found.len())
}

fn add_bytes_in(root: &Path, name: &str, bytes: &[u8]) -> Result<AskFile, String> {
  let name = name.trim();
  let name = if name.is_empty() { "pasted" } else { name }.to_string();
  if bytes.len() as u64 > MAX_PASTED {
    return Err(t!("assist.ask.files.tooBig", name = name, size = MAX_PASTED / MB));
  }
  let (id, folder, stored) = new_folder(root, &name)?;
  if let Err(error) = std::fs::write(folder.join("file").join(&stored), bytes) {
    let _ = std::fs::remove_dir_all(&folder);
    return Err(t!("assist.ask.files.cantKeep", name = name, error = error));
  }
  finish(&folder, id, name, stored, bytes.len() as u64)
}

fn new_folder(root: &Path, name: &str) -> Result<(String, PathBuf, String), String> {
  let id = new_id();
  let folder = root.join(&id);
  std::fs::create_dir_all(folder.join("file")).map_err(|error| t!("assist.ask.files.cantKeep", name = name, error = error))?;
  Ok((id, folder, stored_name(name)))
}

/// Find out what the kept file is, and read its text when it has some that Ask reads.
fn finish(folder: &Path, id: String, name: String, stored: String, size: u64) -> Result<AskFile, String> {
  let path = folder.join("file").join(&stored);
  let known = media::type_of(&name);
  let (kind, mime) = known.map_or((MediaKind::Document, "application/octet-stream".to_string()), |(kind, mime)| {
    (kind, mime.to_string())
  });
  let mut meta = Meta {
    file: AskFile {
      id,
      name,
      kind,
      mime,
      size,
      added_at: now(),
      text: None,
      parts: None,
      part_kind: None,
      pictures: 0,
      // The renderer reads a PDF's text, and makes a picture small enough for the model.
      preparing: matches!(kind, MediaKind::Image | MediaKind::Pdf),
      url: None,
    },
    stored,
    unreadable: None,
  };
  if !matches!(kind, MediaKind::Image | MediaKind::Pdf | MediaKind::Audio | MediaKind::Video) {
    match extract::extract(&path) {
      Ok(Some(extracted)) if !extracted.text.trim().is_empty() => {
        if known.is_none() {
          meta.file.kind = MediaKind::Text;
          meta.file.mime = "text/plain; charset=utf-8".into();
        }
        std::fs::write(folder.join("text.txt"), &extracted.text).map_err(|e| e.to_string())?;
        meta.file.text = Some(extracted.text.chars().count());
        set_parts(&mut meta.file, extracted.parts);
      }
      Ok(Some(extracted)) => {
        set_parts(&mut meta.file, extracted.parts);
        meta.unreadable = Some("It has no text.".into());
      }
      Ok(None) => {}
      Err(why) => meta.unreadable = Some(why),
    }
  }
  save(folder, &meta)?;
  Ok(meta.file)
}

fn set_parts(file: &mut AskFile, parts: Option<Parts>) {
  (file.parts, file.part_kind) = match parts {
    Some(Parts::Pages(n)) => (Some(n), Some(PartKind::Pages)),
    Some(Parts::Slides(n)) => (Some(n), Some(PartKind::Slides)),
    Some(Parts::Sheets(n)) => (Some(n), Some(PartKind::Sheets)),
    None => (None, None),
  };
}

/* ------------------------------- preparing -------------------------------- */

/// What the renderer read of a file: a PDF's text, and the pictures of a
/// file the model sees.
#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Prepared {
  /// A PDF's text, a page at a time.
  pub pages: Option<Vec<String>>,
  /// Pictures for the model, as PNG, JPEG or WebP data URLs.
  pub pictures: Vec<String>,
  /// Why the renderer couldn't read it.
  pub failed: Option<String>,
}

/// Keep what the renderer read of file `id`.
pub fn prepare(id: &str, prepared: Prepared) -> Result<AskFile, String> {
  prepare_in(&dir(), id, prepared).map(handed_out)
}

/// A picture's file extension and bytes, from its data URL.
fn picture_of(data_url: &str) -> Result<(&'static str, Vec<u8>), String> {
  let (head, data) = data_url.split_once(',').ok_or("A picture comes as a data URL.")?;
  let ext = match head {
    "data:image/png;base64" => "png",
    "data:image/jpeg;base64" => "jpg",
    "data:image/webp;base64" => "webp",
    _ => return Err("A picture has to be a PNG, JPEG or WebP.".into()),
  };
  if data.len() > MAX_PICTURE / 3 * 4 + 4 {
    return Err("A picture is too big.".into());
  }
  let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| e.to_string())?;
  Ok((ext, bytes))
}

fn prepare_in(root: &Path, id: &str, prepared: Prepared) -> Result<AskFile, String> {
  let (mut meta, folder) = load(root, id).ok_or_else(gone)?;
  if let Some(pages) = prepared.pages {
    let mut text = String::new();
    let mut any = false;
    for (i, page) in pages.iter().take(MAX_PAGES).enumerate() {
      any |= !page.trim().is_empty();
      text.push_str(&format!("--- Page {} ---\n{}\n\n", i + 1, page.trim()));
      if text.len() > extract::MAX_TEXT {
        let mut end = extract::MAX_TEXT;
        while !text.is_char_boundary(end) {
          end -= 1;
        }
        text.truncate(end);
        break;
      }
    }
    set_parts(&mut meta.file, Some(Parts::Pages(pages.len().min(MAX_PAGES) as u32)));
    if any {
      let text = text.trim_end().to_string();
      std::fs::write(folder.join("text.txt"), &text).map_err(|e| e.to_string())?;
      meta.file.text = Some(text.chars().count());
      meta.unreadable = None;
    } else {
      let _ = std::fs::remove_file(folder.join("text.txt"));
      meta.file.text = None;
      meta.unreadable = Some("Its pages have no text: they may be scanned pictures.".into());
    }
  }
  let pictures: Vec<(&str, Vec<u8>)> =
    prepared.pictures.iter().take(MAX_PICTURES).map(|data_url| picture_of(data_url)).collect::<Result<_, _>>()?;
  let folder_of_pictures = folder.join("pictures");
  let _ = std::fs::remove_dir_all(&folder_of_pictures);
  if !pictures.is_empty() {
    std::fs::create_dir_all(&folder_of_pictures).map_err(|e| e.to_string())?;
  }
  for (n, (ext, bytes)) in pictures.iter().enumerate() {
    std::fs::write(folder_of_pictures.join(format!("{}.{ext}", n + 1)), bytes).map_err(|e| e.to_string())?;
  }
  meta.file.pictures = pictures.len() as u32;
  if let Some(why) = prepared.failed.filter(|why| !why.trim().is_empty()) {
    meta.unreadable = Some(why.chars().take(300).collect());
  }
  meta.file.preparing = false;
  save(&folder, &meta)?;
  Ok(meta.file)
}

/* --------------------------------- reading --------------------------------- */

/// File `id`, with the URL the renderer loads it from.
pub fn get(id: &str) -> Result<AskFile, String> {
  load(&dir(), id).map(|(meta, _)| handed_out(meta.file)).ok_or_else(gone)
}

/// Why file `id`'s text can't be read, when it can't.
pub fn unreadable(id: &str) -> Option<String> {
  load(&dir(), id).and_then(|(meta, _)| meta.unreadable)
}

/// The kept file `id`: where it is, its type and kind.
pub fn stored(id: &str) -> Option<(PathBuf, String, MediaKind)> {
  let (meta, folder) = load(&dir(), id)?;
  Some((folder.join("file").join(&meta.stored), meta.file.mime, meta.file.kind))
}

/// What the model sees of file `id`: the pictures the renderer made of it,
/// else a small picture as it is.
pub fn pictures(id: &str) -> Vec<PathBuf> {
  pictures_in(&dir(), id)
}

fn pictures_in(root: &Path, id: &str) -> Vec<PathBuf> {
  let Some((meta, folder)) = load(root, id) else { return Vec::new() };
  let mut found: Vec<(u32, PathBuf)> = std::fs::read_dir(folder.join("pictures"))
    .map(|entries| {
      entries
        .flatten()
        .filter_map(|entry| {
          let name = entry.file_name().to_string_lossy().into_owned();
          Some((name.split('.').next()?.parse().ok()?, entry.path()))
        })
        .collect()
    })
    .unwrap_or_default();
  found.sort();
  if found.is_empty() && meta.file.kind == MediaKind::Image && meta.file.size <= MAX_AS_IS {
    let ext = meta.stored.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).unwrap_or_default();
    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
      return vec![folder.join("file").join(&meta.stored)];
    }
  }
  found.into_iter().map(|(_, path)| path).collect()
}

/// Lines of a file's text.
#[derive(Clone, Debug, PartialEq)]
pub struct Lines {
  pub from: usize,
  pub to: usize,
  pub total: usize,
  pub text: String,
}

/// File `id`'s text from line `from` (1 on), at most `count` lines.
pub fn read_lines(id: &str, from: usize, count: usize) -> Result<Lines, String> {
  read_lines_in(&dir(), id, from, count)
}

fn read_lines_in(root: &Path, id: &str, from: usize, count: usize) -> Result<Lines, String> {
  let (_, folder) = load(root, id).ok_or_else(gone)?;
  let text = std::fs::read_to_string(folder.join("text.txt")).map_err(|_| "This file has no text to read.".to_string())?;
  let lines: Vec<&str> = text.lines().collect();
  let total = lines.len();
  let from = from.max(1);
  if from > total.max(1) {
    return Err(format!("It has {total} lines: read from a line up to {total}."));
  }
  let count = count.clamp(1, MAX_READ_LINES);
  let mut out = String::new();
  let mut to = from - 1;
  for line in lines.iter().skip(from - 1).take(count) {
    if out.len() + line.len() + 1 > READ_CHARS && to >= from {
      break;
    }
    let line: String = line.chars().take(READ_CHARS).collect();
    out.push_str(&line);
    out.push('\n');
    to += 1;
  }
  Ok(Lines { from, to, total, text: out })
}

/// The start of file `id`'s text, at most `chars` characters, and whether it has more.
pub fn head(id: &str, chars: usize) -> Option<(String, bool)> {
  let (_, folder) = load(&dir(), id)?;
  let text = std::fs::read_to_string(folder.join("text.txt")).ok()?;
  let head: String = text.chars().take(chars).collect();
  let more = head.len() < text.len();
  Some((head, more))
}

/* --------------------------------- removing -------------------------------- */

/// Delete the files `ids`: ones the user took off a question before asking it.
pub fn remove(ids: &[String]) {
  let root = dir();
  for id in ids {
    if let Some(folder) = folder_of(&root, id) {
      let _ = std::fs::remove_dir_all(folder);
    }
  }
}

/// Delete the files not in `keep` (the ones the saved conversation shows)
/// that are older than `grace`: a file on a question still being written is
/// newer than that.
pub fn prune(keep: &HashSet<String>, grace: Duration) {
  prune_in(&dir(), keep, grace)
}

fn prune_in(root: &Path, keep: &HashSet<String>, grace: Duration) {
  let Ok(entries) = std::fs::read_dir(root) else { return };
  let now = SystemTime::now();
  for entry in entries.flatten() {
    let id = entry.file_name().to_string_lossy().into_owned();
    if !valid_id(&id) || keep.contains(&id) {
      continue;
    }
    let path = entry.path();
    let modified = std::fs::metadata(path.join("meta.json")).or_else(|_| entry.metadata()).and_then(|m| m.modified());
    let old = modified.is_ok_and(|modified| now.duration_since(modified).unwrap_or_default() > grace);
    if old {
      let _ = std::fs::remove_dir_all(path);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn root() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fab-ask-uploads-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn source(name: &str, bytes: &[u8]) -> PathBuf {
    let path = root().join(name);
    std::fs::write(&path, bytes).unwrap();
    path
  }

  #[test]
  fn a_document_is_kept_with_its_text() {
    let root = root();
    let file = add_bytes_in(&root, "Tasks: March.csv", b"title,done\nPick up the car,false\n").unwrap();
    assert!(valid_id(&file.id));
    assert_eq!((file.name.as_str(), file.kind, file.size), ("Tasks: March.csv", MediaKind::Text, 33));
    assert_eq!(file.text, Some(32));
    assert!(!file.preparing && file.url.is_none(), "the URL is made when it's handed out");
    let (meta, folder) = load(&root, &file.id).unwrap();
    assert_eq!(meta.stored, "Tasks_ March.csv");
    assert!(folder.join("file").join("Tasks_ March.csv").is_file());
    let lines = read_lines_in(&root, &file.id, 2, 10).unwrap();
    assert_eq!(lines, Lines { from: 2, to: 2, total: 2, text: "Pick up the car,false\n".into() });
    assert!(read_lines_in(&root, &file.id, 9, 10).unwrap_err().contains("2 lines"));
  }

  #[test]
  fn pictures_and_pdfs_wait_for_the_renderer_and_others_are_kept_as_they_are() {
    let root = root();
    let photo = add_in(&root, &source("receipt.png", b"\x89PNG fake")).unwrap();
    assert_eq!((photo.kind, photo.preparing, photo.text), (MediaKind::Image, true, None));
    assert_eq!(pictures_in(&root, &photo.id), vec![root.join(&photo.id).join("file").join("receipt.png")], "small: as it is");
    let pdf = add_in(&root, &source("Q3 Report.pdf", b"%PDF-1.4")).unwrap();
    assert_eq!((pdf.kind, pdf.preparing), (MediaKind::Pdf, true));
    let archive = add_in(&root, &source("deps.zip", b"PK\x03\x04\x00")).unwrap();
    assert_eq!((archive.kind, archive.mime.as_str(), archive.text, archive.preparing), (MediaKind::Document, "application/octet-stream", None, false));
    let script = add_in(&root, &source("job.custom", b"print('hi')")).unwrap();
    assert_eq!((script.kind, script.text), (MediaKind::Text, Some(11)));
    let folder = root.join("a-folder");
    std::fs::create_dir_all(&folder).unwrap();
    assert!(add_in(&root, &folder).is_err());
    assert!(add_in(&root, &root.join("missing.txt")).is_err());
  }

  #[test]
  fn what_the_renderer_read_is_kept() {
    let root = root();
    let pdf = add_in(&root, &source("Q3 Report.pdf", b"%PDF-1.4")).unwrap();
    let png = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b"\x89PNG page"));
    let read = prepare_in(
      &root,
      &pdf.id,
      Prepared { pages: Some(vec!["Summary ".into(), "".into(), "Details".into()]), pictures: vec![], failed: None },
    )
    .unwrap();
    assert_eq!((read.parts, read.part_kind, read.preparing), (Some(3), Some(PartKind::Pages), false));
    let lines = read_lines_in(&root, &pdf.id, 1, 50).unwrap();
    assert_eq!(lines.text, "--- Page 1 ---\nSummary\n\n--- Page 2 ---\n\n\n--- Page 3 ---\nDetails\n");
    let scanned = prepare_in(&root, &pdf.id, Prepared { pages: Some(vec![" ".into()]), pictures: vec![png.clone(), png], failed: None }).unwrap();
    assert_eq!((scanned.text, scanned.pictures), (None, 2));
    assert!(load(&root, &pdf.id).unwrap().0.unreadable.unwrap().contains("scanned"));
    assert_eq!(pictures_in(&root, &pdf.id).len(), 2);
    let refused = Prepared { pictures: vec!["data:image/svg+xml;base64,PHN2Zy8+".into()], ..Default::default() };
    assert!(prepare_in(&root, &pdf.id, refused).unwrap_err().contains("PNG"));
    assert!(prepare_in(&root, "0123456789abcdef", Prepared::default()).is_err(), "no such file");
    assert!(prepare_in(&root, "../escape", Prepared::default()).is_err());
  }

  #[test]
  fn names_are_kept_safely() {
    assert_eq!(stored_name("Q3: plan/v2?.docx"), "Q3_ plan_v2_.docx");
    assert_eq!(stored_name("CON.txt"), "_CON.txt");
    assert_eq!(stored_name("com1"), "_com1");
    assert_eq!(stored_name(" ..hidden. "), "hidden");
    assert_eq!(stored_name("..."), "file");
    assert_eq!(stored_name(&format!("{}.pdf", "x".repeat(300))), format!("{}.pdf", "x".repeat(100)));
    assert_eq!(stored_name("archive.tar.gz"), "archive.tar.gz");
    assert!(valid_id("0123456789abcdef") && !valid_id("0123456789ABCDEF") && !valid_id("../x") && !valid_id("abc"));
  }

  #[test]
  fn files_no_conversation_shows_go_once_they_are_old() {
    let root = root();
    let kept = add_in(&root, &source("a.txt", b"a")).unwrap();
    let old = add_in(&root, &source("b.txt", b"b")).unwrap();
    std::fs::create_dir_all(root.join("not-an-upload")).unwrap();
    prune_in(&root, &HashSet::from([kept.id.clone()]), Duration::from_secs(3600));
    assert!(root.join(&old.id).exists(), "a new file stays");
    std::thread::sleep(Duration::from_millis(30));
    prune_in(&root, &HashSet::from([kept.id.clone()]), Duration::from_millis(10));
    assert!(!root.join(&old.id).exists());
    assert!(root.join(&kept.id).exists() && root.join("not-an-upload").exists());
  }
}
