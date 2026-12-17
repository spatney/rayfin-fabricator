//! An app's code, for the Ask agent. The code shows how the app itself reads
//! and calculates what it shows: its queries, filters and groupings, and its
//! DAX, with a semantic model's tables and measures. That tells the agent
//! where an answer is, and how the app means it.
//!
//! Only the app's own code is read: the source folders of its frontend, data
//! model, functions and storage folders ([`ProjectLayout`],
//! [`super::storage::source_roots`]), of its connectors, and of its npm
//! workspace's other packages. With it, its settings: `rayfin/rayfin.yml`
//! (the services it runs, its database, sign-in and hosting) and its
//! packages' `package.json` (the libraries it uses). Never dependencies or
//! build output, folders and files whose names start with a dot (`.env`, or
//! `.rayfin-local` with the local backend's keys and data), tests, or anything
//! else. A path the agent asks for is looked up among the files [`files`]
//! lists, so it can't reach anything else, and what's read goes through
//! [`diagnostics::redact_secrets`] before the agent sees it.

use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;

use super::facts::AppFacts;
use crate::commands::util::looks_binary;
use crate::services::diagnostics;
use crate::services::project_layout::{self, is_under, ProjectLayout};

/// Extensions of the files read: code, and queries kept in files of their own.
const CODE_EXTS: &[&str] =
  &["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "vue", "svelte", "graphql", "gql", "sql", "dax"];
/// Folders with no code of the app's own, or only its tests.
const SKIP_DIRS: &[&str] =
  &["node_modules", "dist", "build", "out", "coverage", "target", "__tests__", "__mocks__", "test", "tests", "e2e"];
const MAX_FILES: usize = 2_000;
const MAX_DEPTH: usize = 12;
/// The largest file read.
const MAX_FILE_BYTES: u64 = 512 * 1024;
/// The most a search or the map reads in all.
const MAX_SCAN_BYTES: usize = 16 * 1024 * 1024;
/// Words a search looks for.
const MAX_TERMS: usize = 8;
/// Files a search returns, and lines of each.
const RESULT_FILES: usize = 8;
const RESULT_LINES: usize = 6;
/// Characters of a line a search shows.
const LINE_CHARS: usize = 220;
/// Lines a read returns unless asked for fewer, and at most.
pub const READ_LINES: usize = 250;
const MAX_READ_LINES: usize = 400;
/// Characters a read returns at most, and of each of its lines.
const READ_CHARS: usize = 24_000;
const READ_LINE_CHARS: usize = 1_000;

/// One of an app's code files.
#[derive(Clone, Debug, PartialEq)]
pub struct CodeFile {
  /// Project-relative, with `/` separators.
  pub path: String,
  pub size: u64,
}

/// `dir/rel` when it's a folder reached through no symbolic link or junction.
fn real_dir(dir: &Path, rel: &str) -> Option<PathBuf> {
  let mut path = dir.to_path_buf();
  for part in rel.split('/').filter(|part| !part.is_empty()) {
    path.push(part);
    if !std::fs::symlink_metadata(&path).ok()?.file_type().is_dir() {
      return None;
    }
  }
  Some(path)
}

/// The folders of the npm workspace's packages, such as `packages/shared`.
fn workspace_packages(dir: &Path) -> Vec<String> {
  let Some(Ok(entries)) = real_dir(dir, "packages").map(std::fs::read_dir) else { return Vec::new() };
  let mut names: Vec<String> = entries
    .flatten()
    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
    .map(|entry| entry.file_name().to_string_lossy().into_owned())
    .filter(|name| !name.starts_with('.'))
    .collect();
  names.sort();
  names.into_iter().map(|name| format!("packages/{name}")).collect()
}

/// The project-relative folders of the project in `dir` that hold the app's
/// own code, each once and none inside another.
pub fn roots(dir: &Path) -> Vec<String> {
  let layout = ProjectLayout::read(dir);
  let mut wanted =
    vec![layout.frontend_src(), layout.data_dir.clone(), layout.functions_root.clone(), "rayfin/connectors".into(), "src".into()];
  // Its storage folders' classes ([`super::storage`]).
  wanted.extend(super::storage::source_roots(dir));
  // An npm workspace's other packages, such as a shared one.
  wanted.extend(workspace_packages(dir).into_iter().map(|package| format!("{package}/src")));
  let mut roots: Vec<String> = Vec::new();
  for root in wanted {
    if !root.is_empty() && !roots.contains(&root) && real_dir(dir, &root).is_some() {
      roots.push(root);
    }
  }
  let all = roots.clone();
  roots.retain(|root| !all.iter().any(|other| other != root && is_under(root, other)));
  roots
}

/// `rel` in `dir`, when it's a file reached through no symbolic link or junction.
fn file_at(dir: &Path, rel: &str) -> Option<CodeFile> {
  let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
  let path = real_dir(dir, parent)?.join(name);
  let meta = std::fs::symlink_metadata(path).ok()?;
  meta.file_type().is_file().then(|| CodeFile { path: rel.to_string(), size: meta.len() })
}

/// The app's settings files: `rayfin/rayfin.yml`, and the `package.json` of
/// the project and of each of its packages.
pub fn settings(dir: &Path) -> Vec<CodeFile> {
  let layout = ProjectLayout::read(dir);
  let mut packages = vec![String::new(), layout.frontend_root.clone(), layout.functions_root.clone()];
  // A data package's model is in its `src`.
  packages.extend(layout.data_dir.strip_suffix("/src").map(String::from));
  packages.extend(super::storage::storage_package(dir));
  packages.extend(workspace_packages(dir));
  let mut wanted: Vec<String> = super::settings::FILES.iter().map(|file| file.to_string()).collect();
  for package in packages {
    let file = project_layout::join(&package, "package.json");
    if !wanted.contains(&file) {
      wanted.push(file);
    }
  }
  wanted.iter().filter_map(|rel| file_at(dir, rel)).collect()
}

/// Whether a file named `name` is code the agent reads: not a declaration
/// file, test or story.
fn is_code(name: &str) -> bool {
  let lower = name.to_ascii_lowercase();
  let Some((stem, ext)) = lower.rsplit_once('.') else { return false };
  CODE_EXTS.contains(&ext) && ![".d", ".test", ".spec", ".stories"].iter().any(|suffix| stem.ends_with(suffix))
}

fn walk(abs: &Path, rel: &str, depth: usize, out: &mut Vec<CodeFile>) {
  if depth > MAX_DEPTH {
    return;
  }
  let Ok(entries) = std::fs::read_dir(abs) else { return };
  let mut entries: Vec<_> = entries.flatten().collect();
  entries.sort_by_key(|entry| entry.file_name());
  for entry in entries {
    if out.len() >= MAX_FILES {
      return;
    }
    let name = entry.file_name().to_string_lossy().into_owned();
    // Neither of these follows a symbolic link or junction.
    let Ok(kind) = entry.file_type() else { continue };
    if name.starts_with('.') {
      continue;
    }
    let path = format!("{rel}/{name}");
    if kind.is_dir() {
      if !SKIP_DIRS.contains(&name.to_ascii_lowercase().as_str()) {
        walk(&entry.path(), &path, depth + 1, out);
      }
    } else if kind.is_file() && is_code(&name) {
      out.push(CodeFile { path, size: entry.metadata().map(|meta| meta.len()).unwrap_or(0) });
    }
  }
}

/// The app's code files, by path.
fn code_files(dir: &Path) -> Vec<CodeFile> {
  let mut out = Vec::new();
  for root in roots(dir) {
    if let Some(abs) = real_dir(dir, &root) {
      walk(&abs, &root, 0, &mut out);
    }
  }
  out.sort_by(|a, b| a.path.cmp(&b.path));
  out.dedup_by(|a, b| a.path == b.path);
  out
}

/// The app's code and settings files, by path: all the agent searches and reads.
pub fn files(dir: &Path) -> Vec<CodeFile> {
  let mut out = code_files(dir);
  out.extend(settings(dir));
  out.sort_by(|a, b| a.path.cmp(&b.path));
  out.dedup_by(|a, b| a.path == b.path);
  out
}

/// A listed code file's text, unless it's too big or isn't text.
pub(crate) fn text_of(dir: &Path, file: &CodeFile) -> Option<String> {
  if file.size > MAX_FILE_BYTES {
    return None;
  }
  let mut path = dir.to_path_buf();
  path.extend(file.path.split('/'));
  let bytes = std::fs::read(path).ok()?;
  ((bytes.len() as u64) <= MAX_FILE_BYTES && !looks_binary(&bytes)).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// `text` cut to `chars` characters.
fn shorten(text: &str, chars: usize) -> String {
  let mut out: String = text.chars().take(chars).collect();
  if out.len() < text.len() {
    out.push('…');
  }
  out
}

/* --------------------------------- search --------------------------------- */

/// What a search found in one file.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
  pub path: String,
  /// How many of the search's words the file has.
  pub words: usize,
  /// Its lines with any of them.
  pub hits: usize,
  /// The lines with the most of them, in order: their numbers and text.
  pub lines: Vec<(usize, String)>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Search {
  /// What was looked for.
  pub terms: Vec<String>,
  /// The files searched, and those with any of the words.
  pub searched: usize,
  pub matched: usize,
  /// The files with the most of the words, best first.
  pub found: Vec<Found>,
}

/// The words of a search, in lower case: each phrase in double quotes whole,
/// and each other word, without the punctuation that ends a sentence.
pub fn terms(query: &str) -> Vec<String> {
  let query = query.replace(['“', '”'], "\"");
  let mut out: Vec<String> = Vec::new();
  let mut add = |term: &str| {
    let term = term.trim().trim_matches(|c: char| matches!(c, '?' | '!' | ',' | ';' | ':' | '`' | '\'')).to_lowercase();
    if term.chars().count() >= 2 && !out.contains(&term) && out.len() < MAX_TERMS {
      out.push(term);
    }
  };
  for (i, part) in query.split('"').enumerate() {
    if i % 2 == 1 {
      add(part);
    } else {
      part.split_whitespace().for_each(&mut add);
    }
  }
  out
}

fn find_in(path: &str, text: &str, terms: &[String]) -> Option<Found> {
  let mut seen = vec![false; terms.len()];
  let mut lines: Vec<(usize, usize, &str)> = Vec::new();
  for (i, line) in text.lines().enumerate() {
    let lower = line.to_lowercase();
    let mut count = 0;
    for (t, term) in terms.iter().enumerate() {
      if lower.contains(term.as_str()) {
        seen[t] = true;
        count += 1;
      }
    }
    if count > 0 {
      lines.push((count, i + 1, line));
    }
  }
  let words = seen.iter().filter(|seen| **seen).count();
  if words == 0 {
    return None;
  }
  let hits = lines.len();
  lines.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
  lines.truncate(RESULT_LINES);
  lines.sort_by_key(|line| line.1);
  let lines = lines
    .into_iter()
    .map(|(_, number, line)| (number, diagnostics::redact_secrets(&shorten(line.trim(), LINE_CHARS))))
    .collect();
  Some(Found { path: path.to_string(), words, hits, lines })
}

/// Look for `query`'s words in the app's code: the files with the most of
/// them first, then those with the most lines that have any.
pub fn search(dir: &Path, query: &str) -> Search {
  let terms = terms(query);
  if terms.is_empty() {
    return Search::default();
  }
  let mut found = Vec::new();
  let mut searched = 0;
  let mut budget = MAX_SCAN_BYTES;
  for file in files(dir) {
    if file.size as usize > budget {
      continue;
    }
    let Some(text) = text_of(dir, &file) else { continue };
    budget = budget.saturating_sub(text.len());
    searched += 1;
    found.extend(find_in(&file.path, &text, &terms));
  }
  let matched = found.len();
  found.sort_by(|a, b| b.words.cmp(&a.words).then(b.hits.cmp(&a.hits)).then(a.path.cmp(&b.path)));
  found.truncate(RESULT_FILES);
  Search { terms, searched, matched, found }
}

/* ---------------------------------- read ---------------------------------- */

/// Numbered lines of a code file.
#[derive(Clone, Debug, PartialEq)]
pub struct Excerpt {
  pub path: String,
  /// The file's lines, and the first and last shown.
  pub total: usize,
  pub from: usize,
  pub to: usize,
  pub text: String,
}

/// The listed file `wanted` names: its path, or the end of one only one file has.
fn pick<'a>(files: &'a [CodeFile], wanted: &str) -> Result<&'a CodeFile, String> {
  if let Some(file) = files.iter().find(|file| file.path.eq_ignore_ascii_case(wanted)) {
    return Ok(file);
  }
  let tail = format!("/{}", wanted.to_ascii_lowercase());
  let ends: Vec<&CodeFile> =
    files.iter().filter(|file| format!("/{}", file.path.to_ascii_lowercase()).ends_with(&tail)).collect();
  match ends.as_slice() {
    [one] => Ok(one),
    [] => Err(format!(
      "{wanted} isn't one of the app's code or settings files: its pages, components, services, queries, data model \
       and functions, rayfin/rayfin.yml, and its package.json files. Use a path from the search or the schema's code \
       map."
    )),
    many => Err(format!(
      "Several code files end with {wanted}: {}. Give the whole path.",
      many.iter().take(10).map(|file| file.path.as_str()).collect::<Vec<_>>().join(", ")
    )),
  }
}

/// Lines `from` (counted from 1) on of the code file `path` names: `lines` of
/// them at most, and no more than [`READ_CHARS`] characters.
pub fn read(dir: &Path, path: &str, from: usize, lines: usize) -> Result<Excerpt, String> {
  let wanted = path.trim().trim_matches(|c: char| matches!(c, '`' | '"' | '\'')).replace('\\', "/");
  let wanted = wanted.trim_start_matches("./").trim_start_matches('/');
  if wanted.is_empty() {
    return Err("Give the path of a code file.".into());
  }
  let files = files(dir);
  let file = pick(&files, wanted)?;
  if file.size > MAX_FILE_BYTES {
    return Err(format!("{} is too big to read ({} KB).", file.path, file.size / 1024));
  }
  let text = text_of(dir, file).ok_or_else(|| format!("{} can't be read as text.", file.path))?;
  let all: Vec<&str> = text.lines().collect();
  let total = all.len();
  let from = from.max(1);
  if total > 0 && from > total {
    return Err(format!("{} has {total} lines.", file.path));
  }
  let mut out = String::new();
  let mut to = from.saturating_sub(1);
  for (i, line) in all.iter().enumerate().skip(from - 1).take(lines.clamp(1, MAX_READ_LINES)) {
    let numbered = format!("{:>5}| {}\n", i + 1, shorten(line, READ_LINE_CHARS));
    if to >= from && out.len() + numbered.len() > READ_CHARS {
      break;
    }
    out.push_str(&numbered);
    to = i + 1;
  }
  Ok(Excerpt { path: file.path.clone(), total, from, to, text: diagnostics::redact_secrets(&out) })
}

/* ----------------------------------- map ----------------------------------- */

/// What one code file reads or runs, by the names the app's facts give.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Uses {
  pub file: String,
  /// The entities it reads with Rayfin's client, `DAX` when it has DAX
  /// queries, and the connectors it names.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub reads: Vec<String>,
  /// The functions it calls.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub calls: Vec<String>,
  /// Whether it totals data (`groupBy`, `aggregate`): where the app calculates.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub totals: bool,
}

impl Uses {
  fn weight(&self) -> usize {
    let dax = self.reads.iter().any(|read| read == DAX);
    self.reads.len() + self.calls.len() + 2 * usize::from(self.totals) + 2 * usize::from(dax)
  }
}

/// The app's code files, and those that read or run something, the ones that
/// read or calculate the most first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CodeMap {
  pub files: usize,
  pub uses: Vec<Uses>,
}

/// How [`Uses::reads`] says a file has DAX queries.
pub const DAX: &str = "DAX";

/// `prefix` followed by one of `names` (a property of Rayfin's client), as
/// a pattern that captures the name.
fn names_after(prefix: &str, names: &[&str]) -> Option<Regex> {
  if names.is_empty() {
    return None;
  }
  let mut names: Vec<String> = names.iter().map(|name| regex::escape(name)).collect();
  names.sort_by_key(|name| std::cmp::Reverse(name.len()));
  Regex::new(&format!(r"\b{prefix}\s*\??\.\s*({})\b", names.join("|"))).ok()
}

struct Patterns {
  entities: Option<Regex>,
  functions: Option<Regex>,
  connectors: Option<Regex>,
  /// A connector's name in quotes, as code that picks a connection by name has it.
  connector_names: Vec<String>,
  dax: Regex,
  totals: Regex,
}

impl Patterns {
  fn new(facts: &AppFacts) -> Patterns {
    let entities: Vec<&str> = facts
      .entities
      .iter()
      .chain(facts.connectors.iter().flat_map(|connector| connector.entities.iter()))
      .map(|entity| entity.name.as_str())
      .collect();
    let functions: Vec<&str> = facts.functions.iter().map(|function| function.name.as_str()).collect();
    let connectors: Vec<&str> = facts.connectors.iter().map(|connector| connector.name.as_str()).collect();
    Patterns {
      entities: names_after("data", &entities),
      functions: names_after("functions", &functions),
      connectors: names_after("connectors", &connectors),
      connector_names: connectors.iter().map(|name| name.to_string()).collect(),
      dax: Regex::new(r"\bEVALUATE\b").expect("valid pattern"),
      totals: Regex::new(r"\.\s*(?:groupBy|aggregate)\s*\(").expect("valid pattern"),
    }
  }

  fn uses(&self, path: &str, text: &str) -> Option<Uses> {
    let mut uses = Uses { file: path.to_string(), ..Default::default() };
    let add = |list: &mut Vec<String>, name: &str| {
      if !list.iter().any(|known| known == name) {
        list.push(name.to_string());
      }
    };
    for capture in self.entities.iter().flat_map(|pattern| pattern.captures_iter(text)) {
      add(&mut uses.reads, &capture[1]);
    }
    if self.dax.is_match(text) {
      add(&mut uses.reads, DAX);
    }
    for capture in self.connectors.iter().flat_map(|pattern| pattern.captures_iter(text)) {
      add(&mut uses.reads, &capture[1]);
    }
    for name in &self.connector_names {
      if ["'", "\"", "`"].iter().any(|quote| text.contains(&format!("{quote}{name}{quote}"))) {
        add(&mut uses.reads, name);
      }
    }
    for capture in self.functions.iter().flat_map(|pattern| pattern.captures_iter(text)) {
      add(&mut uses.calls, &capture[1]);
    }
    uses.totals = !uses.reads.is_empty() && self.totals.is_match(text);
    (!uses.reads.is_empty() || !uses.calls.is_empty()).then_some(uses)
  }
}

/// Which of the app's code files read its entities or connectors, have DAX
/// queries, total data, or call its functions, by the names in `facts`.
pub fn map(dir: &Path, facts: &AppFacts) -> CodeMap {
  let files = code_files(dir);
  let patterns = Patterns::new(facts);
  let mut uses = Vec::new();
  let mut budget = MAX_SCAN_BYTES;
  for file in &files {
    if file.size as usize > budget {
      continue;
    }
    let Some(text) = text_of(dir, file) else { continue };
    budget = budget.saturating_sub(text.len());
    uses.extend(patterns.uses(&file.path, &text));
  }
  uses.sort_by(|a, b| b.weight().cmp(&a.weight()).then(a.file.cmp(&b.file)));
  CodeMap { files: files.len(), uses }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::services::ask::facts::{Connector, Entity, Function, SEMANTIC_MODEL};

  /// A project with `files`, removed when dropped.
  struct Project(PathBuf);

  impl Project {
    fn with(files: &[(&str, &str)]) -> Project {
      let dir = std::env::temp_dir().join(format!("fab-ask-code-{}", uuid::Uuid::new_v4()));
      for (rel, body) in files {
        let path = dir.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
      }
      Project(dir)
    }
  }

  impl Drop for Project {
    fn drop(&mut self) {
      let _ = std::fs::remove_dir_all(&self.0);
    }
  }

  const WORKSPACE_YML: &str = "services:\n  staticHosting:\n    path: packages/frontend\n  functions:\n    path: packages/functions\n";

  fn paths(dir: &Path) -> Vec<String> {
    files(dir).into_iter().map(|file| file.path).collect()
  }

  #[test]
  fn only_the_apps_own_code_is_listed() {
    let project = Project::with(&[
      ("rayfin/rayfin.yml", WORKSPACE_YML),
      ("rayfin/data/Deal.ts", "export class Deal {}"),
      ("rayfin/connectors/sales/schema.ts", "export type SalesSchema = {};"),
      ("rayfin/.deployments.json", "{}"),
      ("rayfin/seed/deals.json", "[]"),
      ("package.json", "{ \"workspaces\": [\"packages/*\"] }"),
      ("packages/frontend/package.json", "{ \"dependencies\": { \"react\": \"19\" } }"),
      ("packages/frontend/src/pages/Deals.tsx", "export default function Deals() {}"),
      ("packages/frontend/src/queries/kpi.dax", "EVALUATE Sales"),
      ("packages/frontend/src/pages/Deals.test.tsx", "test()"),
      ("packages/frontend/src/vite-env.d.ts", "declare const x: string;"),
      ("packages/frontend/src/styles.css", ".a {}"),
      ("packages/frontend/src/.private/key.ts", "export const key = 1;"),
      ("packages/frontend/src/__tests__/deals.ts", "test()"),
      ("packages/frontend/src/node_modules/lib/index.js", "module.exports = 1;"),
      ("packages/frontend/.env.local", "VITE_KEY=secret"),
      ("packages/frontend/vite.config.ts", "export default {};"),
      ("packages/functions/src/index.ts", "export function hello() {}"),
      ("packages/shared/src/format.ts", "export const money = 1;"),
      ("packages/shared/package.json", "{ \"name\": \"shared\" }"),
      ("node_modules/react/package.json", "{ \"name\": \"react\" }"),
      (".rayfin-local/state.ts", "export const data = 1;"),
      (".agents/skills/kit/client.ts", "export const kit = 1;"),
    ]);
    assert_eq!(
      paths(&project.0),
      [
        "package.json",
        "packages/frontend/package.json",
        "packages/frontend/src/pages/Deals.tsx",
        "packages/frontend/src/queries/kpi.dax",
        "packages/functions/src/index.ts",
        "packages/shared/package.json",
        "packages/shared/src/format.ts",
        "rayfin/connectors/sales/schema.ts",
        "rayfin/data/Deal.ts",
        "rayfin/rayfin.yml",
      ]
    );
    assert_eq!(map(&project.0, &AppFacts::default()).files, 6, "the map is of code alone");
  }

  #[test]
  fn the_settings_are_searched_and_read_like_code() {
    let project = Project::with(&[
      ("rayfin/rayfin.yml", "id: pglife\nservices:\n  data:\n    enabled: true\n    dialect: postgresql\n"),
      ("src/App.tsx", "export const App = () => null;\n"),
    ]);
    let search = super::search(&project.0, "postgresql");
    assert_eq!(search.found.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["rayfin/rayfin.yml"]);
    assert_eq!(search.found[0].lines, [(5, "dialect: postgresql".to_string())]);
    let excerpt = super::read(&project.0, "rayfin.yml", 1, 10).unwrap();
    assert_eq!((excerpt.path.as_str(), excerpt.total), ("rayfin/rayfin.yml", 5));
  }

  #[test]
  fn reads_reach_only_listed_files() {
    let body = (1..=40).map(|n| format!("const line{n} = {n};")).collect::<Vec<_>>().join("\n");
    let project = Project::with(&[
      ("src/services/analytics.ts", body.as_str()),
      ("src/pages/analytics.tsx", "export {};"),
      ("src/.env", "KEY=secret"),
      (".env", "KEY=secret"),
      ("vite.config.ts", "export default {};"),
    ]);
    let read = |path: &str, from: usize, lines: usize| super::read(&project.0, path, from, lines);

    let excerpt = read("src/services/analytics.ts", 3, 2).unwrap();
    assert_eq!((excerpt.from, excerpt.to, excerpt.total), (3, 4, 40));
    assert_eq!(excerpt.text, "    3| const line3 = 3;\n    4| const line4 = 4;\n");
    assert_eq!(read("services/analytics.ts", 1, 1).unwrap().path, "src/services/analytics.ts", "the end of a path");
    assert_eq!(read(".\\src\\services\\analytics.ts", 40, 5).unwrap().to, 40, "Windows separators");
    assert!(read("analytics", 1, 1).is_err());
    assert!(read("src/services/analytics.ts", 41, 1).is_err(), "past its end");
    for outside in [".env", "src/.env", "../.env", "vite.config.ts", "C:\\Windows\\win.ini", "/etc/passwd", ""] {
      assert!(read(outside, 1, 10).is_err(), "{outside}");
    }
  }

  #[test]
  fn searches_rank_files_by_the_words_they_have() {
    let project = Project::with(&[
      (
        "src/services/analytics.ts",
        "const apiKey = \"sk-abcdefghijklmnop123456\";\nexport function kpis() {\n  const winRate = won / (won + lost);\n  return { winRate };\n}\n",
      ),
      ("src/pages/Dashboard.tsx", "<Card title=\"Win rate\" />\n<Card title=\"Pipeline\" />\n"),
      ("src/pages/Team.tsx", "export const rate = 1;\n"),
    ]);
    let search = super::search(&project.0, "“win rate” Won");
    assert_eq!(search.terms, ["win rate", "won"]);
    assert_eq!((search.searched, search.matched), (3, 2));
    let found: Vec<(&str, usize)> = search.found.iter().map(|f| (f.path.as_str(), f.words)).collect();
    assert_eq!(found, [("src/pages/Dashboard.tsx", 1), ("src/services/analytics.ts", 1)]);
    assert_eq!(search.found[1].lines, [(3, "const winRate = won / (won + lost);".to_string())]);

    let secret = super::search(&project.0, "apiKey");
    assert!(!secret.found[0].lines[0].1.contains("abcdefghijklmnop"), "{:?}", secret.found[0].lines);
    assert!(super::search(&project.0, " ? ").found.is_empty());
  }

  #[test]
  fn the_map_says_what_each_file_reads_and_runs() {
    let project = Project::with(&[
      (
        "src/services/aggregates.ts",
        "const deals = getRayfinClient().data.Deal;\nconst rows = await deals.groupBy(['stage']).aggregate({ n: { count: 'value' } });\nconst reps = await client.data?.SalesRep.select(['id']).execute();\nconst tags = client.data.DealTag;\n",
      ),
      ("src/queries/kpi.ts", "export const SALES = 'sales';\nconst query = ['EVALUATE', 'ROW(\"Total\", [Total Sales])'].join('\\n');\n"),
      ("src/slides/hello.tsx", "await client.functions.serverHello.invoke({ name });\n"),
      ("src/pages/About.tsx", "export const about = 'Deal with it';\n"),
    ]);
    let entity = |name: &str| Entity { name: name.into(), ..Default::default() };
    let facts = AppFacts {
      entities: vec![entity("Deal"), entity("DealTag"), entity("SalesRep")],
      functions: vec![Function { name: "serverHello".into(), ..Default::default() }],
      connectors: vec![Connector { name: "sales".into(), kind: SEMANTIC_MODEL.into(), ..Default::default() }],
      ..Default::default()
    };
    let map = map(&project.0, &facts);
    assert_eq!(map.files, 4);
    let uses = |file: &str| map.uses.iter().find(|uses| uses.file == file).cloned();
    assert_eq!(uses("src/services/aggregates.ts").unwrap().reads, ["Deal", "SalesRep", "DealTag"]);
    assert!(uses("src/services/aggregates.ts").unwrap().totals);
    assert_eq!(uses("src/queries/kpi.ts").unwrap().reads, [DAX, "sales"]);
    assert_eq!(uses("src/slides/hello.tsx").unwrap().calls, ["serverHello"]);
    assert_eq!(uses("src/pages/About.tsx"), None, "a word isn't a read");
    assert_eq!(map.uses[0].file, "src/services/aggregates.ts", "where the app calculates comes first");
  }
}
