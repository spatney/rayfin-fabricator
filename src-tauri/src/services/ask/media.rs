//! Media in Ask's answers: an app's own pictures, audio, video, PDFs, text and
//! documents, files on the web, and charts ([`super::chart`]), which the
//! renderer shows inline.
//!
//! The renderer loads a file through Fabricator's `askmedia` scheme
//! ([`serve`]), by a token that names it and that Fabricator signed with a key
//! only it knows ([`url`]). A URL the model writes itself, or finds in an
//! app's data, isn't signed, so it loads nothing. What a token names is
//! checked again each time it's served:
//!
//! - A project file ([`project_file`]) is one of the project's own: no folder
//!   or file whose name starts with a dot (`.env`, `.rayfin-local`), no
//!   dependencies or build output, nothing reached through a link, of a kind
//!   Ask shows, and not too big to show.
//! - A file Ask kept for the conversation is in Ask's media folder, which
//!   keeps what saved conversations show ([`prune`]).
//! - A file on the web is on a public https address ([`web_url`]): a named
//!   host whose addresses are all public. Fabricator fetches it for the
//!   renderer a piece at a time, so audio and video play while they load.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::http::{header, Method, Request, Response, StatusCode};

use super::index;
use crate::services::project_layout::{self, ProjectLayout};
use crate::services::store;

/// The scheme the renderer loads media from.
pub const SCHEME: &str = "askmedia";

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;
const MB: u64 = 1024 * 1024;
/// The most of a file served at once to a request for a range of it.
const FILE_CHUNK: u64 = 4 * MB;
/// The most of a web file fetched at once for a range of it.
const WEB_CHUNK: u64 = 2 * MB;
/// The largest web file kept whole, when its site doesn't serve parts of it.
const WEB_WHOLE: u64 = 64 * MB;
const MAX_REDIRECTS: usize = 3;
/// Files [`find_files`] walks past at most, and returns.
const MAX_WALKED: usize = 50_000;
const MAX_DEPTH: usize = 12;
const FOUND_FILES: usize = 25;
const LISTED_FILES: usize = 40;
/// Folders whose files Ask never shows: dependencies and build output.
const SKIP_DIRS: &[&str] = &["node_modules", "dist", "build", "out", "coverage", "target", "bin", "obj"];
/// Files about the project rather than of the app.
const PROJECT_FILES: &[&str] = &[
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "jsconfig.json",
  "components.json",
  "turbo.json",
  "vercel.json",
  "renovate.json",
  "lerna.json",
  "nx.json",
  "agents.md",
  "claude.md",
  "code_of_conduct.md",
  "security.md",
  "support.md",
  "contributing.md",
  "changelog.md",
];
/// Host name endings that name no public site.
const PRIVATE_SUFFIXES: &[&str] =
  &[".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".localdomain", ".corp", ".private", ".arpa"];
/// The pages that may load media: the app's own, and its dev server's.
const ORIGINS: &[&str] = &["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"];
const DEV_ORIGIN: &str = "http://localhost:1420";

/// What a thing an answer shows is.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
  Image,
  Audio,
  Video,
  Pdf,
  Text,
  Document,
  Chart,
}

impl MediaKind {
  pub fn name(self) -> &'static str {
    match self {
      MediaKind::Image => "image",
      MediaKind::Audio => "audio",
      MediaKind::Video => "video",
      MediaKind::Pdf => "pdf",
      MediaKind::Text => "text",
      MediaKind::Document => "document",
      MediaKind::Chart => "chart",
    }
  }

  /// The kind the agent names: `image`, `audio`…
  pub fn parse(text: &str) -> Option<MediaKind> {
    Some(match text.trim().to_ascii_lowercase().as_str() {
      "image" | "picture" | "photo" => MediaKind::Image,
      "audio" | "song" | "music" | "sound" => MediaKind::Audio,
      "video" | "movie" => MediaKind::Video,
      "pdf" => MediaKind::Pdf,
      "text" => MediaKind::Text,
      "document" | "doc" => MediaKind::Document,
      _ => return None,
    })
  }

  /// Words a search for this kind of file uses.
  fn words(self) -> &'static str {
    match self {
      MediaKind::Image => "image picture photo art",
      MediaKind::Audio => "audio sound music song track",
      MediaKind::Video => "video movie clip recording",
      MediaKind::Pdf => "pdf document",
      MediaKind::Text => "text",
      MediaKind::Document => "document",
      MediaKind::Chart => "chart",
    }
  }
}

/// The kinds of file Ask shows, by extension, with their types.
const TYPES: &[(&str, MediaKind, &str)] = &[
  ("png", MediaKind::Image, "image/png"),
  ("jpg", MediaKind::Image, "image/jpeg"),
  ("jpeg", MediaKind::Image, "image/jpeg"),
  ("gif", MediaKind::Image, "image/gif"),
  ("webp", MediaKind::Image, "image/webp"),
  ("avif", MediaKind::Image, "image/avif"),
  ("svg", MediaKind::Image, "image/svg+xml"),
  ("bmp", MediaKind::Image, "image/bmp"),
  ("ico", MediaKind::Image, "image/x-icon"),
  ("mp3", MediaKind::Audio, "audio/mpeg"),
  ("m4a", MediaKind::Audio, "audio/mp4"),
  ("aac", MediaKind::Audio, "audio/aac"),
  ("wav", MediaKind::Audio, "audio/wav"),
  ("ogg", MediaKind::Audio, "audio/ogg"),
  ("oga", MediaKind::Audio, "audio/ogg"),
  ("opus", MediaKind::Audio, "audio/ogg"),
  ("flac", MediaKind::Audio, "audio/flac"),
  ("weba", MediaKind::Audio, "audio/webm"),
  ("mp4", MediaKind::Video, "video/mp4"),
  ("m4v", MediaKind::Video, "video/mp4"),
  ("webm", MediaKind::Video, "video/webm"),
  ("mov", MediaKind::Video, "video/quicktime"),
  ("ogv", MediaKind::Video, "video/ogg"),
  ("pdf", MediaKind::Pdf, "application/pdf"),
  ("md", MediaKind::Text, "text/markdown; charset=utf-8"),
  ("markdown", MediaKind::Text, "text/markdown; charset=utf-8"),
  ("txt", MediaKind::Text, "text/plain; charset=utf-8"),
  ("csv", MediaKind::Text, "text/csv; charset=utf-8"),
  ("tsv", MediaKind::Text, "text/tab-separated-values; charset=utf-8"),
  ("json", MediaKind::Text, "application/json; charset=utf-8"),
  ("lrc", MediaKind::Text, "text/plain; charset=utf-8"),
  ("srt", MediaKind::Text, "text/plain; charset=utf-8"),
  ("vtt", MediaKind::Text, "text/vtt; charset=utf-8"),
  ("log", MediaKind::Text, "text/plain; charset=utf-8"),
  ("docx", MediaKind::Document, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
  ("doc", MediaKind::Document, "application/msword"),
  ("xlsx", MediaKind::Document, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
  ("xls", MediaKind::Document, "application/vnd.ms-excel"),
  ("pptx", MediaKind::Document, "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
  ("ppt", MediaKind::Document, "application/vnd.ms-powerpoint"),
  ("rtf", MediaKind::Document, "application/rtf"),
  ("odt", MediaKind::Document, "application/vnd.oasis.opendocument.text"),
  ("ods", MediaKind::Document, "application/vnd.oasis.opendocument.spreadsheet"),
  ("odp", MediaKind::Document, "application/vnd.oasis.opendocument.presentation"),
  ("epub", MediaKind::Document, "application/epub+zip"),
];

/// A file name's or path's kind and type, by its extension.
pub fn type_of(name: &str) -> Option<(MediaKind, &'static str)> {
  let file = name.rsplit(['/', '\\']).next().unwrap_or(name);
  let ext = file.rsplit_once('.')?.1.to_ascii_lowercase();
  TYPES.iter().find(|(e, ..)| *e == ext).map(|(_, kind, mime)| (*kind, *mime))
}

/// The type of `kind` files named `name`, or the kind's usual one.
pub fn mime_for(kind: MediaKind, name: &str) -> &'static str {
  match type_of(name) {
    Some((found, mime)) if found == kind => mime,
    _ => match kind {
      MediaKind::Image => "image/png",
      MediaKind::Audio => "audio/mpeg",
      MediaKind::Video => "video/mp4",
      MediaKind::Pdf => "application/pdf",
      MediaKind::Text => "text/plain; charset=utf-8",
      MediaKind::Document | MediaKind::Chart => "application/octet-stream",
    },
  }
}

/// The largest file of `kind` served whole: what the renderer reads at once.
fn whole_limit(kind: MediaKind) -> u64 {
  match kind {
    MediaKind::Image => 50 * MB,
    MediaKind::Pdf => 100 * MB,
    MediaKind::Text => 5 * MB,
    _ => 128 * MB,
  }
}

/// Whether `kind` files are shown from their bytes, so a bigger one can't be.
fn read_whole(kind: MediaKind) -> bool {
  matches!(kind, MediaKind::Image | MediaKind::Pdf | MediaKind::Text)
}

/* --------------------------------- tokens --------------------------------- */

/// What a media URL names.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "t")]
pub enum Target {
  /// A project's file: its project id and project-relative path.
  #[serde(rename = "f")]
  File { p: String, f: String },
  /// A file in Ask's media folder, by name.
  #[serde(rename = "c")]
  Cached { c: String },
  /// A file on the web, and its kind.
  #[serde(rename = "w")]
  Web { u: String, k: MediaKind },
  /// A file the user attached to a question ([`super::uploads`]), by its id.
  #[serde(rename = "u")]
  Upload { u: String },
}

fn hmac(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
  let mut block = [0u8; 64];
  block[..32].copy_from_slice(key);
  let inner = Sha256::new().chain_update(block.map(|b| b ^ 0x36)).chain_update(message).finalize();
  let outer = Sha256::new().chain_update(block.map(|b| b ^ 0x5c)).chain_update(inner).finalize();
  let mut out = [0u8; 32];
  out.copy_from_slice(&outer);
  out
}

fn sign_with(key: &[u8; 32], target: &Target) -> String {
  let body = B64.encode(serde_json::to_vec(target).unwrap_or_default());
  let mac = B64.encode(hmac(key, body.as_bytes()));
  format!("{body}.{mac}")
}

fn verify_with(key: &[u8; 32], token: &str) -> Option<Target> {
  let (body, mac) = token.split_once('.')?;
  let given = B64.decode(mac).ok()?;
  let expected = hmac(key, body.as_bytes());
  if given.len() != expected.len() || given.iter().zip(expected).fold(0u8, |diff, (a, b)| diff | (a ^ b)) != 0 {
    return None;
  }
  serde_json::from_slice(&B64.decode(body).ok()?).ok()
}

fn fresh_key() -> [u8; 32] {
  let mut key = [0u8; 32];
  key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
  key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
  key
}

/// The key in `dir`, made the first time; kept so the media of a saved
/// conversation still loads after Fabricator starts again.
fn kept_key(dir: &Path) -> std::io::Result<[u8; 32]> {
  let path = dir.join("media.key");
  let read = |path: &Path| -> std::io::Result<[u8; 32]> {
    std::fs::read(path)?.try_into().map_err(|_| std::io::Error::other("the media key isn't 32 bytes"))
  };
  if let Ok(key) = read(&path) {
    return Ok(key);
  }
  std::fs::create_dir_all(dir)?;
  let key = fresh_key();
  match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
    Ok(mut file) => file.write_all(&key).map(|()| key),
    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => read(&path),
    Err(error) => Err(error),
  }
}

fn key() -> &'static [u8; 32] {
  static KEY: OnceLock<[u8; 32]> = OnceLock::new();
  KEY.get_or_init(|| kept_key(&index::dir()).unwrap_or_else(|_| fresh_key()))
}

/// The URL the renderer loads `target` from.
pub fn url(target: &Target) -> String {
  let token = sign_with(key(), target);
  if cfg!(windows) {
    format!("http://{SCHEME}.localhost/{token}")
  } else {
    format!("{SCHEME}://localhost/{token}")
  }
}

/// What a media URL Fabricator made names; `None` for any other.
pub fn target_of(url: &str) -> Option<Target> {
  let token = url.split(['?', '#']).next()?.rsplit('/').next()?;
  verify_with(key(), token)
}

/* ------------------------------ project files ------------------------------ */

/// A project file Ask shows.
#[derive(Clone, Debug, PartialEq)]
pub struct ProjectFile {
  /// Project-relative, with `/`.
  pub path: String,
  pub abs: PathBuf,
  pub size: u64,
  pub kind: MediaKind,
  pub mime: &'static str,
}

/// A project-relative path's parts, or why it isn't one Ask shows.
fn parts_of(path: &str) -> Result<Vec<&str>, String> {
  let mut parts = Vec::new();
  for part in path.split('/') {
    match part {
      "" | "." => {}
      ".." => return Err("A path can't go up out of the project (..).".into()),
      p if p.starts_with('.') => {
        return Err(format!("Ask doesn't show {p}: what's named with a dot first is private."));
      }
      p if SKIP_DIRS.contains(&p.to_ascii_lowercase().as_str()) => {
        return Err(format!("Ask doesn't show files in {p}: they aren't the app's own."));
      }
      p => parts.push(p),
    }
  }
  if parts.is_empty() {
    return Err("Give the file's path.".into());
  }
  Ok(parts)
}

/// `dir` joined with `parts`, when that's a file reached through no link or
/// junction, and inside `dir` once resolved; with its size.
fn real_file(dir: &Path, parts: &[&str]) -> Option<(PathBuf, u64)> {
  let mut path = dir.to_path_buf();
  for (i, part) in parts.iter().enumerate() {
    path.push(part);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    let last = i + 1 == parts.len();
    if meta.file_type().is_symlink() || (last && !meta.is_file()) || (!last && !meta.is_dir()) {
      return None;
    }
  }
  let root = std::fs::canonicalize(dir).ok()?;
  let resolved = std::fs::canonicalize(&path).ok()?;
  if !resolved.starts_with(&root) {
    return None;
  }
  let size = std::fs::metadata(&resolved).ok()?.len();
  Some((path, size))
}

/// `%XX` escapes in a path from a URL, decoded.
pub fn unescape(path: &str) -> String {
  let bytes = path.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    let hex = |b: u8| (b as char).to_digit(16);
    match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
      (b'%', Some(high), Some(low)) => {
        out.push((high * 16 + low) as u8);
        i += 3;
      }
      (byte, ..) => {
        out.push(byte);
        i += 1;
      }
    }
  }
  String::from_utf8(out).unwrap_or_else(|_| path.to_string())
}

/// The file at `path` in the project in `dir`, if Ask shows it: a
/// project-relative path, or a path the app's pages use (`/images/logo.png`),
/// which is in its frontend's `public` folder.
pub fn project_file(dir: &Path, path: &str) -> Result<ProjectFile, String> {
  let wanted = path.trim().replace('\\', "/");
  let wanted = wanted.split(['?', '#']).next().unwrap_or_default().to_string();
  if wanted.contains(':') {
    return Err("Give a path inside the app's project, such as public/logo.png.".into());
  }
  let Some((kind, mime)) = type_of(&wanted) else {
    return Err(format!(
      "{path:?} isn't a kind of file Ask shows: pictures, audio, video, PDFs, text (md, txt, csv, json, lrc) and \
       documents."
    ));
  };
  let mut candidates = Vec::new();
  if wanted.starts_with('/') {
    let public = project_layout::join(&ProjectLayout::read(dir).frontend_root, "public");
    candidates.push(format!("{public}{wanted}"));
  }
  candidates.push(wanted.trim_start_matches('/').to_string());
  if wanted.contains('%') {
    let decoded: Vec<String> = candidates.iter().map(|c| unescape(c)).collect();
    candidates.extend(decoded);
  }
  let mut refused = None;
  for candidate in &candidates {
    let parts = match parts_of(candidate) {
      Ok(parts) => parts,
      Err(why) => {
        refused.get_or_insert(why);
        continue;
      }
    };
    if let Some((abs, size)) = real_file(dir, &parts) {
      if read_whole(kind) && size > whole_limit(kind) {
        return Err(format!("{} is too big to show ({} MB).", parts.join("/"), size / MB));
      }
      return Ok(ProjectFile { path: parts.join("/"), abs, size, kind, mime });
    }
  }
  Err(refused.unwrap_or_else(|| format!("The app has no file {path:?}. Look for it with ask_find_app_files.")))
}

/// A file [`find_files`] found.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FoundFile {
  pub path: String,
  pub kind: MediaKind,
  pub size: u64,
  /// The path the app's pages use, for a file in its frontend's public folder.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub url: Option<String>,
}

/// What [`find_files`] found.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Files {
  /// The files Ask shows in the project, and how many of each kind.
  pub total: usize,
  pub kinds: Vec<(MediaKind, usize)>,
  /// Those that fit the search best, or the first ones.
  pub files: Vec<FoundFile>,
  /// How many fit the search.
  pub matched: usize,
}

fn walk(abs: &Path, rel: &str, depth: usize, walked: &mut usize, out: &mut Vec<(String, MediaKind, u64)>) {
  if depth > MAX_DEPTH {
    return;
  }
  let Ok(entries) = std::fs::read_dir(abs) else { return };
  let mut entries: Vec<_> = entries.flatten().collect();
  entries.sort_by_key(|entry| entry.file_name());
  for entry in entries {
    *walked += 1;
    if *walked > MAX_WALKED {
      return;
    }
    let name = entry.file_name().to_string_lossy().into_owned();
    let lower = name.to_ascii_lowercase();
    // Neither follows a symbolic link or junction.
    let Ok(kind) = entry.file_type() else { continue };
    if name.starts_with('.') {
      continue;
    }
    let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
    if kind.is_dir() {
      if !SKIP_DIRS.contains(&lower.as_str()) {
        walk(&entry.path(), &path, depth + 1, walked, out);
      }
    } else if kind.is_file()
      && !PROJECT_FILES.contains(&lower.as_str())
      && !lower.starts_with("license")
      && !(lower.starts_with("tsconfig") && lower.ends_with(".json"))
    {
      if let Some((kind, _)) = type_of(&name) {
        out.push((path, kind, entry.metadata().map(|meta| meta.len()).unwrap_or(0)));
      }
    }
  }
}

/// The files of the project in `dir` that Ask shows, those that fit `query`
/// best first (its words, in their paths, or their kind: "cover art", "song").
pub fn find_files(dir: &Path, query: &str) -> Files {
  let mut all = Vec::new();
  walk(dir, "", 0, &mut 0, &mut all);
  let public = format!("{}/", project_layout::join(&ProjectLayout::read(dir).frontend_root, "public"));
  let mut kinds: Vec<(MediaKind, usize)> = Vec::new();
  for (_, kind, _) in &all {
    match kinds.iter_mut().find(|(k, _)| k == kind) {
      Some((_, count)) => *count += 1,
      None => kinds.push((*kind, 1)),
    }
  }
  kinds.sort();
  let terms = super::code::terms(query);
  let mut scored: Vec<(usize, &(String, MediaKind, u64))> = all
    .iter()
    .map(|file| {
      let (path, kind, _) = file;
      let lower = path.to_lowercase();
      let name = lower.rsplit('/').next().unwrap_or(&lower).to_string();
      let words = format!("{} {}", lower.replace(['/', '_', '-', '.'], " "), kind.words());
      let score = terms
        .iter()
        .map(|term| if name.contains(term.as_str()) { 3 } else if words.contains(term.as_str()) { 2 } else { 0 })
        .sum();
      (score, file)
    })
    .collect();
  let matched = if terms.is_empty() { all.len() } else { scored.iter().filter(|(score, _)| *score > 0).count() };
  if !terms.is_empty() {
    scored.retain(|(score, _)| *score > 0);
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1 .0.len().cmp(&b.1 .0.len())).then_with(|| a.1 .0.cmp(&b.1 .0)));
  }
  let most = if terms.is_empty() { LISTED_FILES } else { FOUND_FILES };
  let files = scored
    .into_iter()
    .take(most)
    .map(|(_, (path, kind, size))| FoundFile {
      path: path.clone(),
      kind: *kind,
      size: *size,
      url: path.strip_prefix(&public).map(|rest| format!("/{rest}")),
    })
    .collect();
  Files { total: all.len(), kinds, files, matched }
}

/* ------------------------------ kept files ------------------------------ */

/// Where Ask keeps the files its conversations show.
pub fn media_dir() -> PathBuf {
  index::dir().join("media")
}

/// A kept file's path, when `name` is one Ask makes.
pub fn kept_path(name: &str) -> Option<PathBuf> {
  let (stem, ext) = name.rsplit_once('.')?;
  let plain = |s: &str, most: usize| {
    !s.is_empty() && s.len() <= most && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
  };
  (plain(stem, 120) && plain(ext, 10)).then(|| media_dir().join(name))
}

/// What a saved conversation's text shows: kept files by name, and the
/// files the user attached by id.
#[derive(Default, Debug, PartialEq)]
pub struct Shown {
  pub kept: HashSet<String>,
  pub uploads: HashSet<String>,
}

/// What a saved conversation's text shows, from the media URLs in it.
pub fn shown_in(saved: &str) -> Shown {
  static TOKEN: OnceLock<regex::Regex> = OnceLock::new();
  let token = TOKEN
    .get_or_init(|| regex::Regex::new(r"askmedia(?:\.localhost/|://localhost/)([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)").unwrap());
  let mut shown = Shown::default();
  for target in token.captures_iter(saved).filter_map(|c| verify_with(key(), &c[1])) {
    match target {
      Target::Cached { c } => {
        shown.kept.insert(c);
      }
      Target::Upload { u } => {
        shown.uploads.insert(u);
      }
      _ => {}
    }
  }
  shown
}

/// Delete the kept files not in `shown` (what the saved conversation shows),
/// once they're older than `grace`: a file an answer still arriving shows is
/// newer than that.
pub fn prune(shown: &HashSet<String>, grace: Duration) {
  let Ok(entries) = std::fs::read_dir(media_dir()) else { return };
  let now = SystemTime::now();
  for entry in entries.flatten() {
    let name = entry.file_name().to_string_lossy().into_owned();
    let old = entry
      .metadata()
      .and_then(|meta| meta.modified())
      .is_ok_and(|modified| now.duration_since(modified).unwrap_or_default() > grace);
    if old && !shown.contains(&name) {
      let _ = std::fs::remove_file(entry.path());
    }
  }
}

/* ---------------------------------- web ---------------------------------- */

/// Whether `ip` is a public address: not this computer's, a private
/// network's, or one set aside.
fn public(ip: IpAddr) -> bool {
  match ip {
    IpAddr::V4(v4) => {
      let [a, b, c, _] = v4.octets();
      !(v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        || a == 0
        || a >= 240
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (18..20).contains(&b)))
    }
    IpAddr::V6(v6) => {
      if let Some(v4) = v6.to_ipv4_mapped() {
        return public(IpAddr::V4(v4));
      }
      let s = v6.segments();
      !(v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] == 0x2001 && s[1] == 0x0db8)
        || (s[0] == 0x0064 && s[1] == 0xff9b))
    }
  }
}

/// `text` as a web address Ask may fetch: https, on the usual port, on a
/// named host of a public site. Its addresses are checked when it's fetched.
pub fn web_url(text: &str) -> Result<reqwest::Url, String> {
  let url = reqwest::Url::parse(text.trim()).map_err(|_| format!("{text:?} isn't a web address."))?;
  if url.scheme() != "https" {
    return Err("Ask shows files from https addresses only.".into());
  }
  if !url.username().is_empty() || url.password().is_some() || url.port().is_some_and(|port| port != 443) {
    return Err("Ask shows files from plain https addresses, without a sign-in or another port.".into());
  }
  let host = url.host_str().unwrap_or_default().trim_end_matches('.').to_ascii_lowercase();
  if host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok() {
    return Err("Ask shows files from named sites, not from IP addresses.".into());
  }
  if host == "localhost" || !host.contains('.') || PRIVATE_SUFFIXES.iter().any(|suffix| host.ends_with(suffix)) {
    return Err(format!("{host} isn't a public site."));
  }
  Ok(url)
}

/// One public address of `host`, when all of them are public.
async fn resolve(host: &str) -> Result<SocketAddr, String> {
  let name = host.to_string();
  let found = tokio::task::spawn_blocking(move || (name.as_str(), 443).to_socket_addrs().map(Iterator::collect::<Vec<_>>))
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Fabricator couldn't find {host} ({e})."))?;
  match found.first() {
    Some(first) if found.iter().all(|addr| public(addr.ip())) => Ok(*first),
    Some(_) => Err(format!("{host} isn't a public site.")),
    None => Err(format!("Fabricator couldn't find {host}.")),
  }
}

/// GET `url`, following up to [`MAX_REDIRECTS`] redirects to other public
/// https addresses, connecting only to the public address each resolved to.
async fn fetch(url: reqwest::Url, range: Option<&str>) -> Result<reqwest::Response, String> {
  let mut url = url;
  for _ in 0..=MAX_REDIRECTS {
    let host = url.host_str().unwrap_or_default().to_string();
    let addr = resolve(&host).await?;
    let client = reqwest::Client::builder()
      .resolve(&host, addr)
      .redirect(reqwest::redirect::Policy::none())
      .connect_timeout(Duration::from_secs(10))
      .timeout(Duration::from_secs(60))
      .user_agent(concat!("Fabricator/", env!("CARGO_PKG_VERSION")))
      .build()
      .map_err(|e| e.to_string())?;
    let mut request = client.get(url.clone());
    if let Some(range) = range {
      request = request.header(reqwest::header::RANGE, range);
    }
    let response = request.send().await.map_err(|e| format!("Fabricator couldn't fetch the file from {host} ({e})."))?;
    if !response.status().is_redirection() {
      return Ok(response);
    }
    let location = response
      .headers()
      .get(reqwest::header::LOCATION)
      .and_then(|value| value.to_str().ok())
      .ok_or_else(|| format!("{host} redirected nowhere."))?;
    url = web_url(url.join(location).map_err(|e| e.to_string())?.as_str())?;
  }
  Err("The file's address redirects too many times.".into())
}

/// Read at most `most` bytes of `response`'s body, or why not.
async fn body_of(mut response: reqwest::Response, most: u64) -> Result<Vec<u8>, String> {
  if response.content_length().is_some_and(|length| length > most) {
    return Err(format!("The file is bigger than {} MB.", most / MB));
  }
  let mut out = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
    if (out.len() + chunk.len()) as u64 > most {
      return Err(format!("The file is bigger than {} MB.", most / MB));
    }
    out.extend_from_slice(&chunk);
  }
  Ok(out)
}

/// Whether a web file's `content_type` fits `kind`, as the file `name`.
fn fits(kind: MediaKind, content_type: &str, name: &str) -> bool {
  let ty = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
  let family = match kind {
    MediaKind::Image => ty.starts_with("image/"),
    MediaKind::Audio => ty.starts_with("audio/") || (ty == "video/mp4" || ty == "video/webm" || ty == "video/ogg"),
    MediaKind::Video => ty.starts_with("video/"),
    MediaKind::Pdf => ty == "application/pdf",
    MediaKind::Text => ty.starts_with("text/") || ty == "application/json",
    MediaKind::Document => TYPES.iter().any(|(_, k, mime)| *k == MediaKind::Document && *mime == ty),
    MediaKind::Chart => false,
  };
  family
    || (matches!(ty.as_str(), "" | "application/octet-stream" | "binary/octet-stream")
      && type_of(name).is_some_and(|(found, _)| found == kind))
}

/* --------------------------------- serving -------------------------------- */

/// The range a request asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Wanted {
  /// From a byte, to another or the end.
  From(u64, Option<u64>),
  /// The last bytes.
  Last(u64),
}

fn wanted_of(value: Option<&str>) -> Option<Wanted> {
  let spec = value?.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
  let (start, end) = spec.split_once('-')?;
  match (start.trim(), end.trim()) {
    ("", last) => last.parse().ok().map(Wanted::Last),
    (start, "") => start.parse().ok().map(|start| Wanted::From(start, None)),
    (start, end) => {
      let (start, end) = (start.parse().ok()?, end.parse().ok()?);
      (start <= end).then_some(Wanted::From(start, Some(end)))
    }
  }
}

/// The bytes of a `size`-byte file to send for `wanted`, at most `chunk` of
/// them; `None` when it asks for none of them.
fn span(wanted: Wanted, size: u64, chunk: u64) -> Option<(u64, u64)> {
  if size == 0 {
    return None;
  }
  let (start, end) = match wanted {
    Wanted::From(start, end) => (start, end.unwrap_or(size - 1).min(size - 1)),
    Wanted::Last(count) => (size.saturating_sub(count), size - 1),
  };
  (start <= end && start < size).then(|| (start, end.min(start + chunk - 1)))
}

fn builder(status: StatusCode, origin: Option<&str>) -> tauri::http::response::Builder {
  let mut builder = Response::builder()
    .status(status)
    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
    .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    .header(header::CACHE_CONTROL, "private, max-age=600")
    .header(header::ACCEPT_RANGES, "bytes");
  let allowed = origin.filter(|origin| ORIGINS.contains(origin) || (cfg!(debug_assertions) && *origin == DEV_ORIGIN));
  if let Some(origin) = allowed {
    builder = builder
      .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
      .header(header::VARY, "Origin")
      .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
      .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
      .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Content-Range, Content-Length, Content-Type, Accept-Ranges");
  }
  builder
}

fn failed(status: StatusCode, origin: Option<&str>, why: &str) -> Response<Vec<u8>> {
  builder(status, origin)
    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
    .body(why.as_bytes().to_vec())
    .unwrap_or_default()
}

/// Bytes of a file to send: all of it, or a range of a `size`-byte one.
struct Payload {
  body: Vec<u8>,
  /// `(start, end, size)` of a range.
  range: Option<(u64, u64, u64)>,
}

fn respond(bytes: Payload, mime: &str, origin: Option<&str>, head: bool) -> Response<Vec<u8>> {
  let status = if bytes.range.is_some() { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
  let mut builder = builder(status, origin).header(header::CONTENT_TYPE, mime);
  if let Some((start, end, size)) = bytes.range {
    builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
  }
  builder.body(if head { Vec::new() } else { bytes.body }).unwrap_or_default()
}

/// Read `wanted` of the file at `path` (or all of it, when it's no bigger
/// than `whole`).
fn read_file(path: &Path, wanted: Option<Wanted>, whole: u64) -> Result<Payload, (StatusCode, String)> {
  let missing = |e: std::io::Error| (StatusCode::NOT_FOUND, e.to_string());
  let mut file = std::fs::File::open(path).map_err(missing)?;
  let size = file.metadata().map_err(missing)?.len();
  match wanted {
    Some(wanted) => {
      let (start, end) =
        span(wanted, size, FILE_CHUNK).ok_or((StatusCode::RANGE_NOT_SATISFIABLE, "Outside the file.".to_string()))?;
      let mut body = vec![0u8; (end - start + 1) as usize];
      file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut body)).map_err(missing)?;
      Ok(Payload { body, range: Some((start, end, size)) })
    }
    None if size > whole => Err((StatusCode::PAYLOAD_TOO_LARGE, "The file is too big to send whole.".into())),
    None => {
      let mut body = Vec::with_capacity(size as usize);
      file.read_to_end(&mut body).map_err(missing)?;
      Ok(Payload { body, range: None })
    }
  }
}

/// The kept copy of a web file whose site doesn't serve parts of it.
fn web_copy(url: &str, kind: MediaKind) -> PathBuf {
  let hash = hex::encode(&Sha256::digest(url.as_bytes())[..12]);
  let ext = type_of(url.split(['?', '#']).next().unwrap_or(url))
    .filter(|(found, _)| *found == kind)
    .and_then(|_| url.split(['?', '#']).next()?.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()))
    .unwrap_or_else(|| kind.name().to_string());
  media_dir().join(format!("web-{hash}.{ext}"))
}

/// A range of a web file, or all of it, fetched for the renderer.
async fn web(url: &str, kind: MediaKind, wanted: Option<Wanted>) -> Result<(Payload, String), (StatusCode, String)> {
  let bad = |status: StatusCode| move |why: String| (status, why);
  let parsed = web_url(url).map_err(bad(StatusCode::FORBIDDEN))?;
  let name = parsed.path().to_string();
  let mime = mime_for(kind, &name).to_string();
  let copy = web_copy(url, kind);
  if copy.is_file() {
    let whole = whole_limit(kind);
    let path = copy.clone();
    let bytes = tokio::task::spawn_blocking(move || read_file(&path, wanted, whole))
      .await
      .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    return Ok((bytes, mime));
  }
  // Audio and video are always fetched a piece at a time.
  let streamed = wanted.or(matches!(kind, MediaKind::Audio | MediaKind::Video).then_some(Wanted::From(0, None)));
  let range = streamed.map(|wanted| match wanted {
    Wanted::From(start, end) => {
      let last = start + WEB_CHUNK - 1;
      format!("bytes={start}-{}", end.map_or(last, |end| end.min(last)))
    }
    Wanted::Last(count) => format!("bytes=-{}", count.min(WEB_CHUNK)),
  });
  let response = fetch(parsed, range.as_deref()).await.map_err(bad(StatusCode::BAD_GATEWAY))?;
  let status = response.status();
  let content_type =
    response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
  if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
    return Err((StatusCode::RANGE_NOT_SATISFIABLE, "Outside the file.".into()));
  }
  if !status.is_success() {
    return Err((StatusCode::BAD_GATEWAY, format!("The site answered HTTP {}.", status.as_u16())));
  }
  if !fits(kind, &content_type, &name) {
    return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, format!("The site sent {content_type:?}, not {}.", kind.name())));
  }
  if status == reqwest::StatusCode::PARTIAL_CONTENT {
    let total = response
      .headers()
      .get(reqwest::header::CONTENT_RANGE)
      .and_then(|v| v.to_str().ok())
      .and_then(|v| v.strip_prefix("bytes "))
      .and_then(|v| {
        let (range, size) = v.split_once('/')?;
        let (start, end) = range.split_once('-')?;
        Some((start.parse::<u64>().ok()?, end.parse::<u64>().ok()?, size.parse::<u64>().ok()?))
      })
      .ok_or((StatusCode::BAD_GATEWAY, "The site sent a part of the file without saying which.".into()))?;
    let body = body_of(response, WEB_CHUNK + 1).await.map_err(bad(StatusCode::BAD_GATEWAY))?;
    return Ok((Payload { body, range: Some(total) }, mime));
  }
  // The whole file: as asked, or because the site doesn't serve parts.
  let most = if streamed.is_some() { WEB_WHOLE } else { whole_limit(kind) };
  let body = body_of(response, most).await.map_err(bad(StatusCode::PAYLOAD_TOO_LARGE))?;
  let Some(wanted) = streamed else {
    return Ok((Payload { body, range: None }, mime));
  };
  let _ = std::fs::create_dir_all(media_dir()).and_then(|()| std::fs::write(&copy, &body));
  let size = body.len() as u64;
  let (start, end) =
    span(wanted, size, FILE_CHUNK).ok_or((StatusCode::RANGE_NOT_SATISFIABLE, "Outside the file.".to_string()))?;
  Ok((Payload { body: body[start as usize..=end as usize].to_vec(), range: Some((start, end, size)) }, mime))
}

/// What a media request gets.
async fn answer(target: Option<Target>, wanted: Option<Wanted>) -> Result<(Payload, String), (StatusCode, String)> {
  let gone = |why: &str| (StatusCode::NOT_FOUND, why.to_string());
  match target.ok_or_else(|| gone("Fabricator didn't make this link."))? {
    Target::File { p, f } => {
      let project = store::find_project(&p).ok_or_else(|| gone("The project is gone."))?;
      let dir = PathBuf::from(&project.path);
      let file = tokio::task::spawn_blocking(move || project_file(&dir, &f))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|why| (StatusCode::NOT_FOUND, why))?;
      let whole = whole_limit(file.kind);
      let mime = file.mime.to_string();
      let bytes = tokio::task::spawn_blocking(move || read_file(&file.abs, wanted, whole))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
      Ok((bytes, mime))
    }
    Target::Cached { c } => {
      let path = kept_path(&c).ok_or_else(|| gone("Not a file Ask keeps."))?;
      let kind = type_of(&c).map(|(kind, _)| kind).unwrap_or(MediaKind::Document);
      let mime = type_of(&c).map(|(_, mime)| mime).unwrap_or("application/octet-stream").to_string();
      let whole = whole_limit(kind);
      let bytes = tokio::task::spawn_blocking(move || read_file(&path, wanted, whole))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
      Ok((bytes, mime))
    }
    Target::Web { u, k } => web(&u, k, wanted).await,
    Target::Upload { u } => {
      let (path, mime, kind) = super::uploads::stored(&u).ok_or_else(|| gone("The file isn't attached anymore."))?;
      let whole = whole_limit(kind);
      let bytes = tokio::task::spawn_blocking(move || read_file(&path, wanted, whole))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
      Ok((bytes, mime))
    }
  }
}

/// Serve a request for `askmedia`: only to the main window, while Ask your
/// apps is on, and only what Fabricator signed.
pub fn serve<R: tauri::Runtime>(
  ctx: tauri::UriSchemeContext<'_, R>,
  request: Request<Vec<u8>>,
  responder: tauri::UriSchemeResponder,
) {
  let allowed = ctx.webview_label() == "main" && store::ask_apps_enabled();
  let origin = request.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()).map(String::from);
  let method = request.method().clone();
  let token = request.uri().path().trim_start_matches('/').to_string();
  let wanted = wanted_of(request.headers().get(header::RANGE).and_then(|v| v.to_str().ok()));
  tauri::async_runtime::spawn(async move {
    let origin = origin.as_deref();
    let response = if !allowed {
      failed(StatusCode::FORBIDDEN, origin, "Ask your apps is off.")
    } else if method == Method::OPTIONS {
      builder(StatusCode::NO_CONTENT, origin).body(Vec::new()).unwrap_or_default()
    } else if method != Method::GET && method != Method::HEAD {
      failed(StatusCode::METHOD_NOT_ALLOWED, origin, "Only GET.")
    } else {
      match answer(verify_with(key(), &token), wanted).await {
        Ok((bytes, mime)) => respond(bytes, &mime, origin, method == Method::HEAD),
        Err((status, why)) => failed(status, origin, &why),
      }
    };
    responder.respond(response);
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  const KEY: [u8; 32] = [7; 32];

  fn temp_project() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fab-ask-media-{}", uuid::Uuid::new_v4()));
    for (path, bytes) in [
      ("public/cover-art/derived/neon-nights-256.webp", &b"RIFF....WEBP"[..]),
      ("public/music/neon nights.mp3", b"ID3"),
      ("src/assets/logo.svg", b"<svg/>"),
      ("docs/Q3 report.pdf", b"%PDF-1.7"),
      ("rayfin/seed/notes.json", b"{}"),
      (".env", b"SECRET=1"),
      (".rayfin-local/data/photo.png", b"png"),
      ("node_modules/pkg/icon.png", b"png"),
      ("package.json", b"{}"),
      ("tsconfig.app.json", b"{}"),
      ("src/App.tsx", b"export {}"),
    ] {
      let file = dir.join(path);
      std::fs::create_dir_all(file.parent().unwrap()).unwrap();
      std::fs::write(file, bytes).unwrap();
    }
    dir
  }

  #[test]
  fn only_what_fabricator_signed_loads() {
    let target = Target::File { p: "p1".into(), f: "public/logo.png".into() };
    let token = sign_with(&KEY, &target);
    assert_eq!(verify_with(&KEY, &token), Some(target));
    assert_eq!(verify_with(&[8; 32], &token), None, "another key");
    let (body, mac) = token.split_once('.').unwrap();
    let forged = B64.encode(br#"{"t":"f","p":"p1","f":"../secrets.png"}"#);
    assert_eq!(verify_with(&KEY, &format!("{forged}.{mac}")), None);
    assert_eq!(verify_with(&KEY, body), None);
    assert_eq!(verify_with(&KEY, "nonsense"), None);
    let web = Target::Web { u: "https://example.com/a.mp3".into(), k: MediaKind::Audio };
    assert_eq!(verify_with(&KEY, &sign_with(&KEY, &web)), Some(web));
  }

  #[test]
  fn the_key_is_kept_for_saved_conversations() {
    let dir = std::env::temp_dir().join(format!("fab-ask-key-{}", uuid::Uuid::new_v4()));
    let first = kept_key(&dir).unwrap();
    assert_eq!(kept_key(&dir).unwrap(), first);
    assert_ne!(first, [0; 32]);
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn a_project_file_is_one_of_the_apps_own() {
    let dir = temp_project();
    let cover = project_file(&dir, "/cover-art/derived/neon-nights-256.webp").unwrap();
    assert_eq!((cover.path.as_str(), cover.kind, cover.mime), ("public/cover-art/derived/neon-nights-256.webp", MediaKind::Image, "image/webp"));
    assert_eq!(project_file(&dir, "/music/neon%20nights.mp3").unwrap().kind, MediaKind::Audio);
    assert_eq!(project_file(&dir, "docs\\Q3 report.pdf").unwrap().kind, MediaKind::Pdf);
    assert_eq!(project_file(&dir, "./src/assets/logo.svg?v=2").unwrap().path, "src/assets/logo.svg");
    for (path, why) in [
      (".env", "isn't a kind"),
      (".rayfin-local/data/photo.png", "private"),
      ("node_modules/pkg/icon.png", "aren't the app's own"),
      ("public/../../outside.png", "go up"),
      ("C:/Windows/win.png", "inside the app's project"),
      ("src/App.tsx", "isn't a kind"),
      ("public/missing.png", "no file"),
    ] {
      let refused = project_file(&dir, path).unwrap_err();
      assert!(refused.contains(why), "{path}: {refused}");
    }
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn files_are_found_by_their_words_and_kind() {
    let dir = temp_project();
    let all = find_files(&dir, "");
    let paths: Vec<&str> = all.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
      paths,
      ["docs/Q3 report.pdf", "public/cover-art/derived/neon-nights-256.webp", "public/music/neon nights.mp3", "rayfin/seed/notes.json", "src/assets/logo.svg"]
    );
    assert_eq!(all.total, 5);
    assert!(all.kinds.contains(&(MediaKind::Image, 2)));
    let song = find_files(&dir, "neon nights song");
    assert_eq!(song.files[0].path, "public/music/neon nights.mp3");
    assert_eq!(song.files[0].url.as_deref(), Some("/music/neon nights.mp3"));
    let art = find_files(&dir, "cover art");
    assert_eq!(art.files[0].url.as_deref(), Some("/cover-art/derived/neon-nights-256.webp"));
    assert_eq!(find_files(&dir, "invoice").matched, 0);
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn only_public_https_sites_are_fetched() {
    for good in ["https://rayfinbeatsfiles.blob.core.windows.net/music/neon.mp3", "https://example.com:443/a.png"] {
      assert!(web_url(good).is_ok(), "{good}");
    }
    for bad in [
      "http://example.com/a.png",
      "https://127.0.0.1/a.png",
      "https://[::1]/a.png",
      "https://0x7f000001/a.png",
      "https://localhost/a.png",
      "https://printer.local/a.png",
      "https://intranet/a.png",
      "https://user:pw@example.com/a.png",
      "https://example.com:8443/a.png",
      "file:///C:/a.png",
    ] {
      assert!(web_url(bad).is_err(), "{bad}");
    }
    for ip in ["10.1.2.3", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"] {
      assert!(!public(ip.parse().unwrap()), "{ip}");
    }
    for ip in ["20.60.0.1", "2603:1030::1"] {
      assert!(public(ip.parse().unwrap()), "{ip}");
    }
  }

  #[test]
  fn ranges_are_served_a_piece_at_a_time() {
    assert_eq!(wanted_of(Some("bytes=0-")), Some(Wanted::From(0, None)));
    assert_eq!(wanted_of(Some("bytes=10-19, 30-40")), Some(Wanted::From(10, Some(19))));
    assert_eq!(wanted_of(Some("bytes=-500")), Some(Wanted::Last(500)));
    assert_eq!(wanted_of(Some("bytes=9-3")), None);
    assert_eq!(wanted_of(Some("items=0-1")), None);
    assert_eq!(span(Wanted::From(0, None), 10 * MB, FILE_CHUNK), Some((0, FILE_CHUNK - 1)));
    assert_eq!(span(Wanted::From(5, Some(9)), 100, FILE_CHUNK), Some((5, 9)));
    assert_eq!(span(Wanted::Last(10), 100, FILE_CHUNK), Some((90, 99)));
    assert_eq!(span(Wanted::From(100, None), 100, FILE_CHUNK), None);
    let dir = temp_project();
    let file = dir.join("docs/Q3 report.pdf");
    let part = read_file(&file, Some(Wanted::From(1, Some(3))), MB).ok().unwrap();
    assert_eq!((part.body.as_slice(), part.range), (&b"PDF"[..], Some((1, 3, 8))));
    assert_eq!(read_file(&file, None, 4).err().unwrap().0, StatusCode::PAYLOAD_TOO_LARGE);
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn a_web_file_is_what_its_kind_says() {
    assert!(fits(MediaKind::Audio, "audio/mpeg", "/music/a.mp3"));
    assert!(fits(MediaKind::Audio, "application/octet-stream", "/music/a.mp3"));
    assert!(!fits(MediaKind::Audio, "application/octet-stream", "/music/a.exe"));
    assert!(!fits(MediaKind::Image, "text/html; charset=utf-8", "/a.png"));
    assert!(fits(MediaKind::Text, "application/json", "/data"));
  }

  #[test]
  fn kept_files_are_named_as_ask_names_them() {
    assert!(kept_path("3f9a-Contract_v2.pdf").is_some());
    for bad in ["../x.pdf", "a/b.pdf", "x", ".pdf", "a.p/df", "a b.pdf"] {
      assert!(kept_path(bad).is_none(), "{bad}");
    }
  }
}
