//! Notebook supporting items: a Fabric notebook, in PySpark and Spark SQL, that
//! transforms the app's data on one of its supporting lakehouses: it reads
//! that lakehouse's tables, or data outside the app with the user's sign-in,
//! Key Vault secrets or Fabric connections, and writes the tables a Direct
//! Lake model then reads.
//!
//! `supporting-items/<Name>.Notebook/` holds `.platform` (type `Notebook`) and
//! [`CONTENT`], the notebook in Fabric's Git source format: a `# Fabric
//! notebook source` line, the notebook's metadata as `# META` lines, then its
//! cells, each after a `# CELL`, `# PARAMETERS CELL` or `# MARKDOWN` marker and
//! followed by its own metadata. The notebook's metadata names the lakehouse
//! it runs on, one of the app's, by name
//! (`dependencies.lakehouse.default_lakehouse_name`): Fabricator fills in that
//! lakehouse's ids when it creates or updates the notebook ([`bind`]), and runs
//! the notebook there once the user approves.

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::Problem;

mod python;
mod tables;

pub use tables::Lakehouses;

/// The item type, as `.platform` and the folder's name say it.
pub const NOTEBOOK: &str = "Notebook";
/// The notebook, in Fabric's Git source format for a PySpark notebook.
pub const CONTENT: &str = "notebook-content.py";
/// A Spark SQL notebook's file, which Fabricator doesn't apply.
pub const SQL_CONTENT: &str = "notebook-content.sql";
/// The first line of [`CONTENT`].
const HEADER: &str = "# Fabric notebook source";
/// A PySpark notebook's kernel, which runs on Spark.
pub const KERNEL: &str = "synapse_pyspark";
/// The most sources, packages or parameters a summary lists.
const MAX_LISTED: usize = 30;

/// A notebook at a glance, for the review card and Blueprint.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
  /// The app's lakehouse it runs on, by name.
  pub lakehouse: String,
  /// Its code cells.
  pub cells: usize,
  /// How many of them are Spark SQL.
  pub sql_cells: usize,
  /// The variables of its parameters cell, which a run can set.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub parameters: Vec<String>,
  /// The tables of the app's lakehouses its code reads, as far as the code
  /// says, without the ones it writes itself: those of the lakehouse it runs on
  /// by name, another's as `Bronze.orders`.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub reads: Vec<String>,
  /// The tables its code writes or changes, as far as the code says, named the
  /// same way.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub writes: Vec<String>,
  /// It writes others too, whose names are made when it runs.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub writes_more: bool,
  /// The tables its code deletes and doesn't write again.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub deletes: Vec<String>,
  /// It deletes others too, whose names are made when it runs.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub deletes_more: bool,
  /// What it reads outside the app's lakehouses.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub sources: Vec<Source>,
  /// The packages it installs with `%pip install`.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub installs: Vec<String>,
}

/// Something outside the app a notebook reaches.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
  /// `secret` (a Key Vault secret), `connection` (a Fabric connection),
  /// `token` (the user's sign-in to an Azure service), `database`, `storage`,
  /// `lakehouse` (one that isn't the app's) or `web`.
  pub kind: String,
  /// The secret's name and vault, the connection's id or name, the token's
  /// audience, the host, or the lakehouse's name or id and its workspace. Empty
  /// when the code doesn't say.
  pub detail: String,
  /// Of a lakehouse: the code only writes there.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub written: bool,
}

/// A notebook's marker lines.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Marker {
  Metadata,
  Cell,
  Parameters,
  Markdown,
}

static MARKER: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"^# (METADATA|CELL|PARAMETERS CELL|MARKDOWN) \*{5,}\s*$").unwrap());

/// One of a notebook's cells.
#[derive(Clone, Debug, PartialEq)]
struct Cell {
  kind: Marker,
  /// `python`, `sparksql`, or another cell language.
  language: String,
  /// The 1-based line of its marker.
  line: usize,
  /// Its code, without the `# MAGIC ` a magic cell's lines start with.
  code: Vec<String>,
  /// Its lines started with `# MAGIC `.
  magic: bool,
}

impl Cell {
  fn is_code(&self) -> bool {
    self.kind != Marker::Markdown
  }

  /// Its code without comments: what it does.
  fn statements(&self) -> impl Iterator<Item = &str> {
    let comment = if self.language == "sparksql" { "--" } else { "#" };
    self.code.iter().map(|l| l.as_str()).filter(move |l| !l.trim_start().starts_with(comment))
  }
}

/// A notebook's file, read.
struct Parsed {
  /// Its lines, without line endings or a byte order mark.
  lines: Vec<String>,
  /// The notebook's metadata, and the indexes of its `# META` lines.
  meta: Option<(Value, std::ops::Range<usize>)>,
  cells: Vec<Cell>,
}

/// The JSON of a metadata block (`lines[start..end]`) and the indexes of its
/// `# META` lines; else the 1-based line that's wrong and what's wrong with it.
fn meta_json(lines: &[String], start: usize, end: usize) -> Result<(Value, std::ops::Range<usize>), (usize, String)> {
  let mut text = String::new();
  let mut range: Option<std::ops::Range<usize>> = None;
  for (i, line) in lines.iter().enumerate().take(end).skip(start) {
    if line.trim().is_empty() {
      continue;
    }
    let Some(rest) = line.strip_prefix("# META") else {
      return Err((i + 1, "a metadata line doesn't start with `# META`".into()));
    };
    text.push_str(rest.strip_prefix(' ').unwrap_or(rest));
    text.push('\n');
    range = Some(range.map_or(i..i + 1, |r| r.start..i + 1));
  }
  let Some(range) = range else {
    return Err((start.max(1), "the metadata is empty".into()));
  };
  match serde_json::from_str::<Value>(&text) {
    Ok(value) if value.is_object() => Ok((value, range)),
    Ok(_) => Err((range.start + 1, "the metadata isn't a JSON object".into())),
    Err(e) => Err((range.start + e.line().max(1), e.to_string())),
  }
}

/// The cell whose marker is `lines[at]` and whose lines are `lines[start..end]`.
fn cell_of(kind: Marker, lines: &[String], at: usize, start: usize, end: usize) -> Cell {
  let mut body: Vec<&str> = lines[start..end].iter().map(String::as_str).collect();
  while body.first().is_some_and(|l| l.trim().is_empty()) {
    body.remove(0);
  }
  while body.last().is_some_and(|l| l.trim().is_empty()) {
    body.pop();
  }
  let magic = kind != Marker::Markdown
    && !body.is_empty()
    && body.iter().filter(|l| !l.trim().is_empty()).all(|l| l.starts_with("# MAGIC"));
  let code: Vec<String> = if kind == Marker::Markdown {
    Vec::new()
  } else if magic {
    body
      .iter()
      .map(|l| {
        let rest = l.strip_prefix("# MAGIC").unwrap_or(l);
        rest.strip_prefix(' ').unwrap_or(rest).to_string()
      })
      .collect()
  } else {
    body.iter().map(|l| l.to_string()).collect()
  };
  let language = match code.first().map(|l| l.trim().to_lowercase()) {
    _ if kind == Marker::Markdown => "markdown",
    Some(first) if first == "%%sql" => "sparksql",
    Some(first) if first == "%%spark" => "scala",
    Some(first) if first == "%%sparkr" => "r",
    Some(first) if first == "%%csharp" => "csharp",
    _ => "python",
  };
  Cell { kind, language: language.into(), line: at + 1, code, magic }
}

/// Read a notebook's file: its metadata and cells. `None`, with what's wrong,
/// when it isn't in Fabric's Git source format.
fn parse(text: &str, problems: &mut Vec<Problem>) -> Option<Parsed> {
  let lines: Vec<String> =
    text.trim_start_matches('\u{feff}').split('\n').map(|l| l.trim_end_matches('\r').to_string()).collect();
  let Some(head) = lines.iter().position(|l| !l.trim().is_empty()) else {
    problems.push(Problem::new("notebook-header").in_file(CONTENT));
    return None;
  };
  if lines[head].trim() != HEADER {
    problems.push(Problem::new("notebook-header").in_file(CONTENT).at_line(head + 1));
    return None;
  }
  // Each marker, its index, and the lines from it to the next marker.
  let mut blocks: Vec<(Marker, usize, usize)> = Vec::new();
  for (i, line) in lines.iter().enumerate().skip(head + 1) {
    if let Some(caps) = MARKER.captures(line.trim_end()) {
      let marker = match &caps[1] {
        "METADATA" => Marker::Metadata,
        "CELL" => Marker::Cell,
        "PARAMETERS CELL" => Marker::Parameters,
        _ => Marker::Markdown,
      };
      blocks.push((marker, i, lines.len()));
      let n = blocks.len();
      if n > 1 {
        blocks[n - 2].2 = i;
      }
    } else if blocks.is_empty() && !line.trim().is_empty() {
      problems.push(Problem::new("notebook-outside").in_file(CONTENT).at_line(i + 1));
      return None;
    }
  }
  if blocks.first().is_none_or(|b| b.0 != Marker::Metadata) {
    problems.push(Problem::new("notebook-meta").in_file(CONTENT));
    return None;
  }
  let mut meta = None;
  let mut cells: Vec<Cell> = Vec::new();
  let mut after_cell = false;
  for (n, &(marker, at, end)) in blocks.iter().enumerate() {
    if marker != Marker::Metadata {
      cells.push(cell_of(marker, &lines, at, at + 1, end));
      after_cell = true;
      continue;
    }
    match meta_json(&lines, at + 1, end) {
      Ok((value, range)) if n == 0 => meta = Some((value, range)),
      Ok((value, _)) if after_cell => {
        if let (Some(cell), Some(language)) = (cells.last_mut(), value.get("language").and_then(Value::as_str)) {
          // A magic says what its cell is, whatever its metadata says.
          if !cell.magic || cell.language == "python" {
            cell.language = language.trim().to_lowercase();
          }
        }
      }
      Err((line, detail)) if n == 0 || after_cell => {
        problems.push(Problem::new("notebook-meta-json").in_file(CONTENT).at_line(line).with_detail(detail));
      }
      _ => {}
    }
    after_cell = false;
  }
  Some(Parsed { lines, meta, cells })
}

/// Read and check a notebook's file, `text`: it runs on one of `lakehouses`,
/// the app's supporting lakehouses, in PySpark and Spark SQL, without
/// credentials in its code. Its summary; what's wrong goes to `problems`.
pub fn read(text: &str, lakehouses: &Lakehouses, problems: &mut Vec<Problem>) -> Option<Summary> {
  let parsed = parse(text, problems)?;
  let mut summary = Summary::default();
  if let Some((meta, _)) = &parsed.meta {
    let kernel = meta.pointer("/kernel_info/name").and_then(Value::as_str).map(str::trim).unwrap_or_default();
    if kernel != KERNEL {
      let shown = if kernel.is_empty() { "none" } else { kernel };
      problems.push(Problem::new("notebook-kernel").in_file(CONTENT).with_detail(shown));
    }
    let named = meta
      .pointer("/dependencies/lakehouse/default_lakehouse_name")
      .and_then(Value::as_str)
      .map(str::trim)
      .filter(|n| !n.is_empty());
    match named {
      None => problems.push(Problem::new("notebook-no-lakehouse").in_file(CONTENT)),
      Some(name) => match lakehouses.names.iter().find(|l| l.eq_ignore_ascii_case(name)) {
        Some(lakehouse) => summary.lakehouse = lakehouse.clone(),
        None => problems.push(Problem::new("notebook-lakehouse").in_file(CONTENT).with_detail(name)),
      },
    }
  }
  let code: Vec<&Cell> = parsed.cells.iter().filter(|c| c.is_code()).collect();
  if code.is_empty() {
    problems.push(Problem::new("notebook-empty").in_file(CONTENT));
  }
  for cell in &code {
    match cell.language.as_str() {
      "python" => {}
      "sparksql" if cell.code.first().is_some_and(|l| l.trim().eq_ignore_ascii_case("%%sql")) => {}
      "sparksql" => problems.push(Problem::new("notebook-sql-magic").in_file(CONTENT).at_line(cell.line)),
      other => problems.push(Problem::new("notebook-language").in_file(CONTENT).at_line(cell.line).with_detail(other)),
    }
  }
  installs_first(&code, problems);
  let meta_lines = parsed.meta.as_ref().map(|(_, range)| range.clone()).unwrap_or(0..0);
  for (i, line) in parsed.lines.iter().enumerate() {
    if meta_lines.contains(&i) || line.starts_with("# META") {
      continue;
    }
    if let Some((what, _)) = SECRETS.iter().find(|(_, pattern)| pattern.is_match(line)) {
      problems.push(Problem::new("notebook-secret").in_file(CONTENT).at_line(i + 1).with_detail(*what));
    }
  }
  summary.cells = code.len();
  summary.sql_cells = code.iter().filter(|c| c.language == "sparksql").count();
  summary.parameters = parameters(&parsed.cells);
  summary.sources = sources(&code);
  let tables = tables::tables(&code, &summary.lakehouse, lakehouses);
  (summary.reads, summary.writes, summary.deletes) = (tables.reads, tables.writes, tables.deletes);
  (summary.writes_more, summary.deletes_more) = (tables.writes_more, tables.deletes_more);
  for (lakehouse, written) in tables.outside {
    add_source(&mut summary.sources, "lakehouse", &lakehouse, written);
  }
  summary.installs = installs(&code);
  Some(summary)
}

/// The variables a parameters cell sets.
fn parameters(cells: &[Cell]) -> Vec<String> {
  static ASSIGN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=[^=]").unwrap());
  let mut names: Vec<String> = Vec::new();
  for cell in cells.iter().filter(|c| c.kind == Marker::Parameters) {
    for line in cell.statements() {
      if let Some(caps) = ASSIGN.captures(line) {
        push_unique(&mut names, caps[1].to_string());
      }
    }
  }
  names
}

fn add_source(sources: &mut Vec<Source>, kind: &str, detail: &str, written: bool) {
  let detail = detail.trim();
  if sources.len() < MAX_LISTED && !sources.iter().any(|s| s.kind == kind && s.detail.eq_ignore_ascii_case(detail)) {
    sources.push(Source { kind: kind.into(), detail: detail.into(), written });
  }
}

fn push_unique(list: &mut Vec<String>, value: String) {
  if list.len() < MAX_LISTED && !list.iter().any(|v| v.eq_ignore_ascii_case(&value)) {
    list.push(value);
  }
}

/// The string literals in `text`.
fn literals(text: &str) -> Vec<String> {
  static LITERAL: Lazy<Regex> = Lazy::new(|| Regex::new(r#"[rRuUfF]?["']([^"']*)["']"#).unwrap());
  LITERAL.captures_iter(text).map(|c| c[1].trim().to_string()).collect()
}

/// A Key Vault's short name: `https://kv-sales.vault.azure.net/` is `kv-sales`.
fn vault_name(vault: &str) -> String {
  let host = vault.trim().trim_start_matches("https://").trim_start_matches("http://");
  host.split(['.', '/']).next().unwrap_or(host).to_string()
}

/// Fabric's own hosts, and the Key Vaults secrets come from: not sources a
/// user needs to know about beyond what's listed for them.
fn fabric_host(host: &str) -> bool {
  let host = host.to_lowercase();
  host.contains("onelake.")
    || host.ends_with("fabric.microsoft.com")
    || host.ends_with("powerbi.com")
    || host.ends_with("vault.azure.net")
    || host.ends_with("login.microsoftonline.com")
}

/// What a host is to a notebook: a database, storage, or another web address.
fn host_kind(host: &str) -> &'static str {
  let host = host.to_lowercase();
  if host.ends_with("snowflakecomputing.com")
    || host.ends_with("database.windows.net")
    || host.ends_with("documents.azure.com")
    || host.ends_with("kusto.windows.net")
    || host.ends_with("postgres.database.azure.com")
  {
    "database"
  } else if host.ends_with("core.windows.net") || host.ends_with("amazonaws.com") || host.ends_with("googleapis.com") {
    "storage"
  } else {
    "web"
  }
}

/// What the code reaches outside the app's lakehouses: secrets, connections,
/// the user's tokens, databases, storage and web addresses.
fn sources(cells: &[&Cell]) -> Vec<Source> {
  static SECRET: Lazy<Regex> = Lazy::new(|| Regex::new(r"getSecret\(([^)]*)\)").unwrap());
  static CREDENTIAL: Lazy<Regex> = Lazy::new(|| Regex::new(r#"getCredential\(\s*[rRuUfF]?["']([^"']+)["']"#).unwrap());
  static CONNECTIONS: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"connections\s*=\s*(\[[^\]]*\]|[rRuUfF]?["'][^"']+["'])"#).unwrap());
  static TOKEN: Lazy<Regex> = Lazy::new(|| Regex::new(r#"getToken\(\s*[rRuUfF]?["']([^"']+)["']"#).unwrap());
  static JDBC: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)jdbc:([a-z0-9]+):(?:thin:@)?(?://)?([A-Za-z0-9.-]+)").unwrap());
  static ABFSS: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\b(?:abfss?|wasbs?)://[^@\s"'/]+@([A-Za-z0-9.-]+)"#).unwrap());
  static S3: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\b(s3a?|gs)://([A-Za-z0-9.-]+)"#).unwrap());
  static URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\bhttps?://([A-Za-z0-9.-]+)").unwrap());
  let mut found: Vec<Source> = Vec::new();
  let mut add = |kind: &str, detail: String| add_source(&mut found, kind, &detail, false);
  for cell in cells {
    let text = cell.statements().collect::<Vec<_>>().join("\n");
    for caps in SECRET.captures_iter(&text) {
      let args = literals(&caps[1]);
      let detail = match args.as_slice() {
        [vault, name, ..] => format!("{name} ({})", vault_name(vault)),
        [name] => name.clone(),
        [] => String::new(),
      };
      add("secret", detail);
    }
    for caps in CREDENTIAL.captures_iter(&text) {
      add("connection", caps[1].to_string());
    }
    for caps in CONNECTIONS.captures_iter(&text) {
      for name in literals(&caps[1]) {
        add("connection", name);
      }
    }
    for caps in TOKEN.captures_iter(&text) {
      add("token", caps[1].to_string());
    }
    for caps in JDBC.captures_iter(&text) {
      add("database", format!("{} ({})", &caps[2], caps[1].to_lowercase()));
    }
    for caps in ABFSS.captures_iter(&text) {
      if !fabric_host(&caps[1]) {
        add("storage", caps[1].to_string());
      }
    }
    for caps in S3.captures_iter(&text) {
      add("storage", format!("{}://{}", caps[1].to_lowercase(), &caps[2]));
    }
    for caps in URL.captures_iter(&text) {
      let host = &caps[1];
      if !fabric_host(host) {
        add(host_kind(host), host.to_string());
      }
    }
  }
  found
}

/// A line that installs packages: the packages are its first group.
static PIP: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*[%!]pip\s+install\s+(.+)$").unwrap());

/// `%pip install` restarts Python, which forgets what ran before it, the
/// parameters a run sets too: installs go in cells of their own, before the
/// parameters cell and the rest of the code.
fn installs_first(cells: &[&Cell], problems: &mut Vec<Problem>) {
  let mut code_before = false;
  for cell in cells {
    let statements: Vec<&str> = cell.statements().filter(|l| !l.trim().is_empty()).collect();
    let pips = if cell.language == "python" { statements.iter().filter(|l| PIP.is_match(l)).count() } else { 0 };
    if pips > 0 && (code_before || pips < statements.len()) {
      problems.push(Problem::new("notebook-pip-first").in_file(CONTENT).at_line(cell.line));
    }
    code_before |= pips < statements.len();
  }
}

/// The packages the code installs with `%pip install`.
fn installs(cells: &[&Cell]) -> Vec<String> {
  let mut packages = Vec::new();
  for cell in cells.iter().filter(|c| c.language == "python") {
    for line in &cell.code {
      let Some(caps) = PIP.captures(line) else { continue };
      let mut words = caps[1].split_whitespace();
      while let Some(word) = words.next() {
        if matches!(word, "-r" | "--requirement" | "-c" | "--constraint" | "-i" | "--index-url" | "--extra-index-url") {
          words.next();
        } else if !word.starts_with('-') {
          push_unique(&mut packages, word.trim_matches(['"', '\'']).to_string());
        }
      }
    }
  }
  packages
}

/// What looks like a credential in a notebook's code, and how to name it:
/// credential-named variables, keys and arguments set to a string literal,
/// and passwords, keys and tokens written out. A secret read at run time
/// (`getSecret`, a connection) or put in an f-string from a variable passes.
static SECRETS: Lazy<Vec<(&'static str, Regex)>> = Lazy::new(|| {
  [
    ("a password", r#"(?i)\b(?:\w+_)?(?:password|passwd|pwd)["']?\s*[:=]\s*[rRbBuU]?["'][^"'{}\s]{3,}["']"#),
    (
      "a secret or key",
      r#"(?i)\b(?:\w+_)?(?:secret|api_?key|apikey|access_?key|account_?key|client_?secret|sas_?token|auth_?token|access_?token|token)["']?\s*[:=]\s*[rRbBuU]?["'][^"'{}\s]{8,}["']"#,
    ),
    ("a password", r#"(?i)[;"']\s*(?:password|pwd)\s*=\s*[^;{}"'\s]{3,}"#),
    ("a password", r#"(?i)[?&]password=[^&{}"'\s]{3,}"#),
    ("an account key", r"(?i)\baccountkey\s*=\s*[A-Za-z0-9+/=]{20,}"),
    ("a shared access signature", r"(?i)[?&;]sig=[A-Za-z0-9%+/=]{20,}"),
    ("a bearer token", r"(?i)\bbearer\s+[A-Za-z0-9\-_.~+/]{20,}"),
    ("a JSON web token", r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    ("a private key", r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----"),
    (
      "an access key",
      r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bsk-[A-Za-z0-9_-]{32,}\b",
    ),
  ]
  .into_iter()
  .map(|(what, pattern)| (what, Regex::new(pattern).unwrap()))
  .collect()
});

/// The notebook as Fabric gets it: its metadata's default lakehouse is the
/// app's lakehouse `name`, by its ids in Fabric, whatever ids the file had.
/// `None` when the file has no metadata to change, which a checked notebook has.
pub fn bind(text: &str, name: &str, lakehouse_id: &str, workspace_id: &str) -> Option<String> {
  let parsed = parse(text, &mut Vec::new())?;
  let (mut meta, range) = parsed.meta?;
  let object = meta.as_object_mut()?;
  let dependencies = object.entry("dependencies").or_insert_with(|| json!({}));
  if !dependencies.is_object() {
    *dependencies = json!({});
  }
  dependencies["lakehouse"] = json!({
    "default_lakehouse": lakehouse_id,
    "default_lakehouse_name": name,
    "default_lakehouse_workspace_id": workspace_id,
    "known_lakehouses": [{ "id": lakehouse_id }],
  });
  let pretty = serde_json::to_string_pretty(&meta).ok()?;
  let mut lines: Vec<String> = parsed.lines[..range.start].to_vec();
  lines.extend(pretty.lines().map(|line| format!("# META {line}")));
  lines.extend_from_slice(&parsed.lines[range.end..]);
  Some(lines.join("\n"))
}

/// A table a notebook's run left in a lakehouse.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WrittenTable {
  /// The notebook whose run left it: its folder in `supporting-items/`.
  pub notebook: String,
  /// When that run ended (RFC 3339).
  pub written_at: String,
  /// Its columns, as its Delta log says, when they could be read.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub columns: Vec<super::lakehouse::TableColumn>,
}

/// A table a run says it wrote, in its exit value.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Reported {
  pub name: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub rows: Option<u64>,
}

/// The tables a run's exit value says it wrote: a JSON object whose `tables`
/// lists each by name, or as `{"name", "rows"}`, as the supporting-notebooks
/// skill has notebooks end. None when it says nothing of the kind.
pub fn reported_tables(exit_value: &str) -> Vec<Reported> {
  let Ok(value) = serde_json::from_str::<Value>(exit_value.trim()) else {
    return Vec::new();
  };
  let list = value.get("tables").and_then(Value::as_array).cloned().unwrap_or_default();
  list
    .iter()
    .filter_map(|entry| {
      let name = entry.as_str().or_else(|| entry.get("name").and_then(Value::as_str))?;
      let rows = entry.get("rows").and_then(Value::as_u64);
      tables::table_name(name).map(|name| Reported { name, rows })
    })
    .take(MAX_LISTED)
    .collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  const LAKES: [&str; 2] = ["Sales", "Stage"];

  fn lakes() -> Lakehouses {
    Lakehouses { names: LAKES.iter().map(|l| l.to_string()).collect(), ..Default::default() }
  }

  fn notebook(meta: &str, cells: &str) -> String {
    let meta: String = meta.lines().map(|l| format!("# META {l}\n")).collect();
    format!("# Fabric notebook source\n\n# METADATA ********************\n\n{meta}\n{cells}")
  }

  const META: &str = r#"{
  "kernel_info": { "name": "synapse_pyspark" },
  "dependencies": { "lakehouse": { "default_lakehouse_name": "sales" } }
}"#;

  const CELLS: &str = "# CELL ********************

%pip install snowflake-connector-python==3.12.0 --quiet

# METADATA ********************

# META {
# META   \"language\": \"python\",
# META   \"language_group\": \"synapse_pyspark\"
# META }

# PARAMETERS CELL ********************

run_date = \"2026-01-01\"
min_amount: float = 0

# METADATA ********************

# META {
# META   \"language\": \"python\",
# META   \"language_group\": \"synapse_pyspark\"
# META }

# MARKDOWN ********************

# # Clean the orders

# CELL ********************

pw = notebookutils.credentials.getSecret(\"https://kv-sales.vault.azure.net/\", \"snowflake-password\")
cred = notebookutils.connections.getCredential('9d405da3-3d11-481a-9022-000000000000')
# Not this one: https://learn.microsoft.com/fabric
df = spark.read.format(\"jdbc\").option(\"url\", \"jdbc:sqlserver://sql01.contoso.com:1433;database=erp\").load()
df.write.mode(\"overwrite\").format(\"delta\").saveAsTable(\"orders_clean\")
rates = requests.get(\"https://api.exchangerate.host/latest\").json()

# METADATA ********************

# META {
# META   \"language\": \"python\",
# META   \"language_group\": \"synapse_pyspark\"
# META }

# CELL ********************

# MAGIC %%sql
# MAGIC -- MERGE INTO commented_out
# MAGIC CREATE OR REPLACE TABLE sales_by_month AS
# MAGIC SELECT date_trunc('month', order_date) AS month, sum(amount) AS revenue FROM orders_clean GROUP BY 1

# METADATA ********************

# META {
# META   \"language\": \"sparksql\",
# META   \"language_group\": \"synapse_pyspark\"
# META }
";

  fn read_ok(text: &str) -> Summary {
    let mut problems = Vec::new();
    let summary = read(text, &lakes(), &mut problems);
    assert!(problems.is_empty(), "{problems:?}");
    summary.unwrap()
  }

  fn codes_of(text: &str) -> Vec<String> {
    let mut problems = Vec::new();
    read(text, &lakes(), &mut problems);
    problems.into_iter().map(|p| p.code).collect()
  }

  #[test]
  fn a_notebook_says_where_it_runs_what_it_writes_and_what_it_reaches() {
    let summary = read_ok(&notebook(META, CELLS));
    assert_eq!(summary.lakehouse, "Sales", "named as the app's lakehouse is");
    assert_eq!((summary.cells, summary.sql_cells), (4, 1));
    assert_eq!(summary.parameters, ["run_date", "min_amount"]);
    assert_eq!(summary.writes, ["orders_clean", "sales_by_month"]);
    assert_eq!(summary.installs, ["snowflake-connector-python==3.12.0"]);
    let sources: Vec<(&str, &str)> = summary.sources.iter().map(|s| (s.kind.as_str(), s.detail.as_str())).collect();
    assert_eq!(
      sources,
      [
        ("secret", "snowflake-password (kv-sales)"),
        ("connection", "9d405da3-3d11-481a-9022-000000000000"),
        ("database", "sql01.contoso.com (sqlserver)"),
        ("web", "api.exchangerate.host"),
      ]
    );
  }

  #[test]
  fn a_notebook_says_which_tables_it_reads_and_the_lakehouses_it_reaches() {
    // What the sample writes and then reads again isn't data it gets from elsewhere.
    assert_eq!(read_ok(&notebook(META, CELLS)).reads, Vec::<String>::new());

    let cells = CELLS.replace(
      "df.write.mode",
      "regions = spark.read.table(\"Stage.regions\").join(spark.table(\"Bronze.cities\"))\n\
       regions.write.saveAsTable(\"Gold.regions\")\ndf.write.mode",
    );
    let summary = read_ok(&notebook(META, &cells));
    assert_eq!(summary.reads, ["Stage.regions"]);
    assert_eq!(summary.writes, ["Gold.regions", "orders_clean", "sales_by_month"]);
    let lakehouses: Vec<Value> =
      summary.sources.iter().filter(|s| s.kind == "lakehouse").map(|s| serde_json::to_value(s).unwrap()).collect();
    assert_eq!(
      lakehouses,
      [json!({ "kind": "lakehouse", "detail": "Bronze" }), json!({ "kind": "lakehouse", "detail": "Gold", "written": true })]
    );
  }

  #[test]
  fn a_notebook_that_isnt_in_fabrics_format_or_doesnt_run_on_the_apps_lakehouse_says_why() {
    assert_eq!(codes_of("import pandas\n"), ["notebook-header"]);
    assert_eq!(codes_of("# Fabric notebook source\n\nprint(1)\n"), ["notebook-outside"]);
    assert_eq!(codes_of("# Fabric notebook source\n\n# CELL ********************\n\nprint(1)\n"), ["notebook-meta"]);
    let bad_json = notebook("{ \"kernel_info\": ", "# CELL ********************\n\nprint(1)\n");
    assert_eq!(codes_of(&bad_json), ["notebook-meta-json"]);

    let python = META.replace("synapse_pyspark", "jupyter");
    assert_eq!(codes_of(&notebook(&python, CELLS)), ["notebook-kernel"]);
    let elsewhere = META.replace("\"sales\"", "\"Finance\"");
    assert_eq!(codes_of(&notebook(&elsewhere, CELLS)), ["notebook-lakehouse"]);
    let unnamed = r#"{ "kernel_info": { "name": "synapse_pyspark" }, "dependencies": {} }"#;
    assert_eq!(codes_of(&notebook(unnamed, CELLS)), ["notebook-no-lakehouse"]);
    assert_eq!(codes_of(&notebook(META, "# MARKDOWN ********************\n\n# Notes only\n")), ["notebook-empty"]);

    let scala = "# CELL ********************\n\n# MAGIC %%spark\n# MAGIC val x = 1\n";
    assert_eq!(codes_of(&notebook(META, scala)), ["notebook-language"]);
    let raw_sql = "# CELL ********************\n\nSELECT 1\n\n# METADATA ********************\n\n# META {\n# META   \"language\": \"sparksql\"\n# META }\n";
    assert_eq!(codes_of(&notebook(META, raw_sql)), ["notebook-sql-magic"]);
  }

  #[test]
  fn credentials_written_in_the_code_stop_it_but_secrets_read_at_run_time_dont() {
    let cell = |code: &str| notebook(META, &format!("# CELL ********************\n\n{code}\n"));
    for leaked in [
      "password = \"hunter22\"",
      "conf = {\"db_password\": 'hunter22'}",
      "conn = \"Server=sql01;Uid=app;Pwd=hunter22;\"",
      "api_key = \"0123456789abcdef\"",
      "url = \"jdbc:postgresql://pg01/db?user=app&password=hunter22\"",
      "headers = {\"Authorization\": \"Bearer abcdefghijklmnopqrstuvwxyz012345\"}",
    ] {
      assert_eq!(codes_of(&cell(leaked)), ["notebook-secret"], "{leaked}");
    }
    for fine in [
      "password = notebookutils.credentials.getSecret(vault, \"db-password\")",
      "secret_name = \"db-password\"",
      "token = notebookutils.credentials.getToken(\"storage\")",
      "conn = f\"Server=sql01;Uid={user};Pwd={pwd};\"",
      "con = snowflake.connector.connect(user=user, password=password, account=account)",
    ] {
      assert!(codes_of(&cell(fine)).is_empty(), "{fine}");
    }
    let mut problems = Vec::new();
    read(&cell("x = 1\npassword = \"hunter22\""), &lakes(), &mut problems);
    assert_eq!((problems[0].line, problems[0].detail.as_deref()), (Some(13), Some("a password")));
  }

  #[test]
  fn installs_come_first_in_cells_of_their_own_as_python_restarts_after_them() {
    let python = "# METADATA ********************\n\n# META {\n# META   \"language\": \"python\"\n# META }\n\n";
    let cell = |marker: &str, code: &str| format!("# {marker} ********************\n\n{code}\n\n{python}");
    let pip = cell("CELL", "%pip install tabulate==0.9.0\n%pip install pyyaml");
    let params = cell("PARAMETERS CELL", "min_amount = 0");
    let work = cell("CELL", "import tabulate\nprint(min_amount)");
    let notes = "# MARKDOWN ********************\n\n# # Installs\n\n";

    let first = notebook(META, &[notes, &pip, &cell("CELL", "!pip install rich"), &params, &work].concat());
    assert_eq!(read_ok(&first).installs, ["tabulate==0.9.0", "pyyaml", "rich"]);

    let mut problems = Vec::new();
    read(&notebook(META, &[params.as_str(), &pip, &work].concat()), &lakes(), &mut problems);
    let codes: Vec<(&str, Option<usize>)> = problems.iter().map(|p| (p.code.as_str(), p.line)).collect();
    assert_eq!(codes, [("notebook-pip-first", Some(20))], "after the parameters cell");
    let mixed = cell("CELL", "# Install first\n%pip install tabulate\nimport tabulate");
    assert_eq!(codes_of(&notebook(META, &[mixed.as_str(), &params].concat())), ["notebook-pip-first"], "with code");
  }

  #[test]
  fn binding_names_the_lakehouse_by_its_ids_and_leaves_the_cells_as_they_are() {
    let text = notebook(
      r#"{
  "kernel_info": { "name": "synapse_pyspark" },
  "dependencies": {
    "lakehouse": { "default_lakehouse": "stale-id", "default_lakehouse_name": "Sales" },
    "environment": { "environmentId": "env-1" }
  }
}"#,
      CELLS,
    )
    .replace('\n', "\r\n");
    let bound = bind(&text, "Sales", "lake-1", "ws-1").unwrap();
    assert!(bound.ends_with(CELLS) && !bound.contains('\r'), "{bound}");
    let mut problems = Vec::new();
    let summary = read(&bound, &lakes(), &mut problems).unwrap();
    assert!(problems.is_empty(), "{problems:?}");
    assert_eq!(summary.writes, ["orders_clean", "sales_by_month"]);
    let parsed = parse(&bound, &mut problems).unwrap();
    let (meta, _) = parsed.meta.unwrap();
    assert_eq!(meta["dependencies"]["lakehouse"]["default_lakehouse"], "lake-1");
    assert_eq!(meta["dependencies"]["lakehouse"]["default_lakehouse_workspace_id"], "ws-1");
    assert_eq!(meta["dependencies"]["lakehouse"]["known_lakehouses"][0]["id"], "lake-1");
    assert_eq!(meta["dependencies"]["environment"]["environmentId"], "env-1", "the rest stays");
  }

  #[test]
  fn a_runs_exit_value_names_the_tables_it_wrote() {
    let reported = reported_tables(r#"{"tables": [{"name": "sales_by_month", "rows": 24}, "orders_clean", {"name": "{t}"}]}"#);
    assert_eq!(
      reported,
      [Reported { name: "sales_by_month".into(), rows: Some(24) }, Reported { name: "orders_clean".into(), rows: None }]
    );
    assert!(reported_tables("done").is_empty() && reported_tables("{\"ok\": true}").is_empty());
  }
}
