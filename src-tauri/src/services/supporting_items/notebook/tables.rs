//! Which tables a notebook's code reads, writes and deletes, and in which
//! lakehouse: what the user sees before approving it, and what Blueprint draws.
//! It goes by what the code says, so it leaves out a name that's made at run time
//! rather than show part of it, and words that only look like SQL.

use once_cell::sync::Lazy;
use percent_encoding::percent_decode_str;
use regex::Regex;

use super::python::{Brackets, Goes, Moment, Python, Span};
use super::{Cell, Marker};
use crate::services::supporting_items::is_guid;

/// The most tables a summary lists as read, written or deleted.
const MOST_TABLES: usize = 200;

/// The app's supporting lakehouses, by what a notebook's code can call them.
#[derive(Clone, Debug, Default)]
pub struct Lakehouses {
  /// By name, as their folders say.
  pub names: Vec<String>,
  /// The ids of the ones in Fabric, each with its name.
  pub ids: Vec<(String, String)>,
  /// The id and the name of the workspace they're in.
  pub workspace: Option<(String, String)>,
}

/// What a notebook's code does with tables.
#[derive(Debug, Default)]
pub struct Tables {
  /// The app's tables it reads and doesn't write: `orders` in the lakehouse it
  /// runs on, `Bronze.orders` in another.
  pub reads: Vec<String>,
  /// The tables it writes or changes, named the same way.
  pub writes: Vec<String>,
  /// The tables it deletes and doesn't write again.
  pub deletes: Vec<String>,
  /// It also writes tables, or deletes them, that aren't listed: their names are
  /// made at run time, or they're too many.
  pub writes_more: bool,
  pub deletes_more: bool,
  /// The lakehouses it reaches that aren't the app's, as `Bronze (Contoso Data)`
  /// or by id, and whether it only writes there.
  pub outside: Vec<(String, bool)>,
}

/// What the code of `cells` does with tables, in a notebook that runs on the
/// lakehouse `own`.
pub fn tables(cells: &[&Cell], own: &str, lakehouses: &Lakehouses) -> Tables {
  let mut code = Code { home: Home { own, lakehouses }, ..Default::default() };
  // What's set in one cell is used in another.
  let mut python = Python::new();
  let places: Vec<Option<Span>> = cells
    .iter()
    .map(|cell| {
      (cell.language != "sparksql").then(|| python.add(&cell.code.join("\n"), cell.kind == Marker::Parameters))
    })
    .collect();
  python.finish();
  let mut said: Vec<(Moment, Said)> = Vec::new();
  let mut last = 0;
  for (cell, place) in cells.iter().zip(places) {
    match place {
      Some(place) => {
        last = place.end - 1;
        said.extend(code.python(&python, &place));
      }
      None => {
        let lines = cell.code.iter().filter(|line| !line.trim().eq_ignore_ascii_case("%%sql"));
        said.push((vec![last], Said::Sql(lines.map(String::as_str).collect::<Vec<_>>().join("\n"))));
      }
    }
  }
  said.sort_by(|(one, _), (other, _)| one.cmp(other));
  for (_, said) in said {
    match said {
      Said::Table(does, named) => code.does(does, named),
      Said::View(name) => code.views.push(name),
      Said::Sql(text) => code.sql(&text),
    }
  }
  code.summary()
}

/// The name of the table `written` names, whichever lakehouse it's in.
pub fn table_name(written: &str) -> Option<String> {
  match Table::of(written, &Home::default()) {
    Named::Table(table) => Some(table.name),
    _ => None,
  }
}

/* ---------------------------------- places --------------------------------- */

/// The lakehouse a notebook runs on, among the app's.
#[derive(Clone, Copy)]
struct Home<'a> {
  own: &'a str,
  lakehouses: &'a Lakehouses,
}

static NONE: Lakehouses = Lakehouses { names: Vec::new(), ids: Vec::new(), workspace: None };

impl Default for Home<'_> {
  fn default() -> Self {
    Home { own: "", lakehouses: &NONE }
  }
}

impl Home<'_> {
  /// Where the lakehouse is that the code calls `lakehouse`, by name or id, in
  /// `workspace` when it says which.
  fn place(&self, lakehouse: &str, workspace: Option<&str>) -> Place {
    let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
    let Lakehouses { names, ids, workspace: home } = self.lakehouses;
    let here = workspace.is_none_or(|said| home.as_ref().is_some_and(|(id, name)| same(said, id) || same(said, name)));
    let by_id = ids.iter().find(|(id, _)| same(id, lakehouse)).map(|(_, name)| name);
    match by_id.or_else(|| names.iter().find(|name| here && same(name, lakehouse))) {
      Some(name) if same(name, self.own) => Place::Own,
      Some(name) => Place::App(name.clone()),
      None => Place::Outside { lakehouse: lakehouse.into(), workspace: workspace.map(str::to_string) },
    }
  }
}

/// Which lakehouse a table is in.
#[derive(Clone, Debug)]
enum Place {
  /// The one the notebook runs on.
  Own,
  /// Another of the app's, by name.
  App(String),
  /// One that isn't the app's, by name or id, and its workspace when the code says.
  Outside { lakehouse: String, workspace: Option<String> },
}

/// What a table's name is made of: any letters, digits and `_`, but not only digits.
const NAME: &str = r"\d*[^\W\d]\w*";

/// A table the code names.
#[derive(Clone, Debug)]
struct Table {
  name: String,
  place: Place,
}

/// What some code names where a table's name goes.
enum Named {
  Table(Table),
  /// A table whose name is made at run time, or part of it.
  Unknown,
  /// No table: a file's path, a view, or a word of SQL's own.
  Not,
}

impl Table {
  /// The table `written` names (`orders`, `Bronze.orders`,
  /// `` `Contoso Data`.Bronze.dbo.orders ``) or its path leads to
  /// (`` delta.`Tables/orders` ``). A `{` is where part of it is made at run time.
  fn of(written: &str, home: &Home) -> Named {
    static PART: Lazy<Regex> = Lazy::new(|| Regex::new(r"`([^`]+)`|([^`.]+)").unwrap());
    static WHOLE: Lazy<Regex> = Lazy::new(|| Regex::new(&format!("^{NAME}$")).unwrap());
    if written.contains("Tables/") {
      let path = written.trim().trim_end_matches('`');
      return Table::at(path.rsplit('`').next().unwrap_or(path), home);
    }
    if written.contains(['{', '$']) {
      return Named::Unknown;
    }
    let parts: Vec<&str> = PART
      .captures_iter(written)
      .filter_map(|caps| caps.get(1).or_else(|| caps.get(2)))
      .map(|part| part.as_str().trim())
      .filter(|part| !part.is_empty())
      .collect();
    let Some((name, place)) = parts.split_last().filter(|(name, _)| WHOLE.is_match(name)) else { return Named::Not };
    // Spark keeps the views that all notebooks see there.
    if place.last().is_some_and(|place| place.eq_ignore_ascii_case("global_temp")) {
      return Named::Not;
    }
    // `workspace.lakehouse.schema.table`. Spark's own catalog and the usual
    // schema don't say which lakehouse it is.
    let (workspace, place) = if parts.len() == 4 { (Some(parts[0]), &place[1..]) } else { (None, place) };
    let place = place
      .iter()
      .find(|part| !["spark_catalog", "default", "dbo"].iter().any(|usual| part.eq_ignore_ascii_case(usual)))
      .map_or(Place::Own, |lakehouse| home.place(lakehouse, workspace));
    Named::Table(Table { name: name.to_string(), place })
  }

  /// The table at a path: `Tables/orders` in the notebook's own lakehouse, or
  /// one in OneLake. Other storage has no lakehouse's tables.
  fn at(path: &str, home: &Home) -> Named {
    static PATH: Lazy<Regex> = Lazy::new(|| Regex::new(&format!(r"^(.*?)/?\bTables/(?:dbo/)?({NAME})")).unwrap());
    static ONELAKE: Lazy<Regex> = Lazy::new(|| {
      Regex::new(
        r"(?i)^(?:abfss?://([^@/]+)@[^/]*onelake[^/]*|https://[^/]*onelake[^/]*/([^/]+))/([^/]+?)(?:\.Lakehouse)?$",
      )
      .unwrap()
    });
    if path.contains('{') {
      return if path.contains("Tables/") { Named::Unknown } else { Named::Not };
    }
    let Some(caps) = PATH.captures(path) else { return Named::Not };
    let (root, name) = (&caps[1], caps[2].to_string());
    if matches!(root.trim_start_matches("file:").trim_matches('/'), "" | "." | "lakehouse/default") {
      return Named::Table(Table { name, place: Place::Own });
    }
    let Some(at) = ONELAKE.captures(root) else { return Named::Not };
    let said = |text: &str| percent_decode_str(text).decode_utf8_lossy().trim().to_string();
    let workspace = at.get(1).or_else(|| at.get(2)).map(|m| said(m.as_str()));
    Named::Table(Table { name, place: home.place(&said(&at[3]), workspace.as_deref()) })
  }

  fn same(&self, other: &Table) -> bool {
    let place = |table: &Table| match &table.place {
      Place::Own => String::new(),
      Place::App(name) => name.to_lowercase(),
      Place::Outside { lakehouse, workspace } => {
        format!("{} ({})", lakehouse, workspace.as_deref().unwrap_or_default()).to_lowercase()
      }
    };
    self.name.eq_ignore_ascii_case(&other.name) && place(self) == place(other)
  }
}

/* ----------------------------------- code ---------------------------------- */

/// A table's name as Spark SQL writes it: `orders`, `Bronze.orders`,
/// `` `Contoso Data`.Bronze.dbo.orders ``, or a path as `` delta.`Tables/orders` ``.
const TABLE: &str = r"((?:`[^`\n]+`|\w+)(?:\.(?:`[^`\n]+`|\w+))*)";

/// What code does with a table it names.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Does {
  Reads,
  Writes,
  Deletes,
}

/// Something the code does.
enum Said {
  Table(Does, Named),
  /// It makes a temporary view.
  View(String),
  Sql(String),
}

/// What code has done so far.
#[derive(Default)]
struct Code<'a> {
  home: Home<'a>,
  read: Vec<Table>,
  written: Vec<Table>,
  deleted: Vec<Table>,
  writes_more: bool,
  deletes_more: bool,
  /// The views it made, which it reads by name like tables.
  views: Vec<String>,
}

impl Code<'_> {
  /// What some of the notebook's Python does: a cell.
  fn python(&self, python: &Python, cell: &Span) -> Vec<(Moment, Said)> {
    static CALL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\.\s*)?\b(\w+)\s*\(").unwrap());
    let code = python.code();
    let mut said = Vec::new();
    for caps in CALL.captures_iter(&code[cell.clone()]) {
      let (call, whole) = (caps.get(2).unwrap(), caps.get(0).unwrap());
      let (at, open) = (cell.start + call.start(), cell.start + whole.end());
      // What a function of the notebook's own does, its code says.
      if !python.runs(at) || python.is_own(call.as_str(), at) {
        continue;
      }
      let when = python.runs_at(at);
      let method = caps.get(1).is_some();
      // What it does with the table it names, and whether it names it by its path.
      let (does, by_path) = match call.as_str() {
        "table" if method => (Does::Reads, false),
        "saveAsTable" | "insertInto" | "tableName" | "toTable" | "writeTo" | "to_lakehouse_table" if method => {
          (Does::Writes, false)
        }
        "save" | "start" | "location" | "write_deltalake" | "write_delta" | "to_delta" => (Does::Writes, true),
        "rm" | "rmtree" => (Does::Deletes, true),
        "DeltaTable" => (opened(python, at, open), false),
        "forName" | "forPath" if code[..at].trim_end().trim_end_matches('.').trim_end().ends_with("DeltaTable") => {
          (opened(python, at, open), false)
        }
        name if name == "load" || name.starts_with("read_") || name.starts_with("scan_") => (Does::Reads, true),
        name if name.ends_with("TempView") || name == "registerTempTable" => {
          let names = subject(python, open).map(|name| python.texts(&name)).unwrap_or_default();
          said.extend(names.into_iter().map(|name| (when.clone(), Said::View(name))));
          continue;
        }
        _ => continue,
      };
      // `DeltaTable.forName(spark, "orders")`.
      let second = python.arguments(open).into_iter().nth(1).filter(|_| call.as_str().starts_with("for"));
      let subject = second.map(|(_, at)| at).or_else(|| subject(python, open));
      for name in subject.map(|name| python.texts(&name)).unwrap_or_default() {
        // Where the path starts is made at run time, so it can be among the tables.
        let anywhere = by_path && does == Does::Writes && name.starts_with('{') && !name.contains("Files/");
        let named = match by_path {
          false => match Table::of(&name, &self.home) {
            // It writes some table, whatever this says, unless it's a file's path.
            Named::Not if does == Does::Writes && !name.contains('/') => Named::Unknown,
            named => named,
          },
          true if anywhere && saves_delta(python, call.as_str(), at) => Named::Unknown,
          true => Table::at(&name, &self.home),
        };
        said.push((when.clone(), Said::Table(does, named)));
      }
    }
    for (at, goes) in python.strings(cell) {
      if matches!(goes, Goes::Spark | Goes::Unknown) && python.runs(at) {
        // A statement that writes counts wherever it goes, unless the code says
        // that isn't Spark, or only quotes it.
        let counts = |text: &String| {
          goes == Goes::Spark || (writes_as_sql(text) && !python.quotes(at).iter().any(|text| writes_as_sql(text)))
        };
        let when = python.used_at(at);
        said.extend(python.text(at).into_iter().filter(counts).map(|text| (when.clone(), Said::Sql(text))));
      }
    }
    said
  }

  /// Some Spark SQL.
  fn sql(&mut self, text: &str) {
    static COMMENTS: Lazy<Regex> =
      Lazy::new(|| Regex::new(r#"(?s)('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|--[^\n]*|/\*.*?\*/"#).unwrap());
    static CHANGES: Lazy<Vec<(Does, Regex)>> = Lazy::new(|| {
      [
        (
          Does::Writes,
          r"CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|MATERIALIZED\s+(?:LAKE\s+)?VIEW)(?:\s+IF\s+NOT\s+EXISTS)?",
        ),
        (Does::Writes, r"REPLACE\s+TABLE"),
        (Does::Writes, r"INSERT\s+(?:INTO|OVERWRITE)(?:\s+TABLE)?"),
        (Does::Writes, r"(?:MERGE|COPY)\s+INTO"),
        (Does::Writes, r"DELETE\s+FROM"),
        (Does::Writes, r"(?:TRUNCATE|ALTER|RESTORE)\s+TABLE"),
        (Does::Deletes, r"DROP\s+TABLE(?:\s+IF\s+EXISTS)?"),
      ]
      .iter()
      // The table's name can be put after it later: `sql = "DROP TABLE "`, `sql += name`.
      .map(|(does, statement)| (*does, format!(r"(?i)\b{statement}(?:\s+(?:{TABLE}|[{{$])|\s*$)")))
      .chain([(
        Does::Writes,
        format!(
          r"(?i)\bUPDATE\s+(?:{TABLE}|[^\s{{$]*[{{$](?:[^{{}}]*\}}|\S)*)\s+(?:(?:AS\s+)?\w+\s+)?SET\b|^\s*UPDATE\s*$"
        ),
      )])
      .map(|(does, pattern)| (does, Regex::new(&pattern).unwrap()))
      .collect()
    });
    static VIEW: Lazy<Regex> = Lazy::new(|| {
      Regex::new(&format!(
        r"(?i)\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:GLOBAL\s+)?(?:TEMP(?:ORARY)?\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?{TABLE}"
      ))
      .unwrap()
    });
    static FROM: Lazy<Regex> =
      Lazy::new(|| Regex::new(&format!(r"(?i)\b(FROM|JOIN|USING|CLONE)\s+{TABLE}(\s*\(|/)?")).unwrap());
    // It says what's there, or what a statement would do.
    static ASKS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^\s*(?:SHOW|DESC|DESCRIBE|EXPLAIN)\b").unwrap());
    // `FROM orders o, customers c`.
    static ALSO: Lazy<Regex> =
      Lazy::new(|| Regex::new(&format!(r"(?i)^\s*(?:(?:AS\s+)?\w+\s*)?,\s*{TABLE}(\s*\()?")).unwrap());
    // Its texts and comments name no tables.
    let text = COMMENTS.replace_all(text, |caps: &regex::Captures| if caps.get(1).is_some() { "''" } else { " " });
    for statement in text.split(';') {
      for (does, pattern) in CHANGES.iter().filter(|_| !ASKS.is_match(statement)) {
        for caps in pattern.captures_iter(statement) {
          let named = caps.get(1).map_or(Named::Unknown, |name| self.named(statement, name.range()));
          self.does(*does, named);
        }
      }
      let brackets = Brackets::of(statement);
      let queries = own_queries(statement, &brackets);
      for caps in FROM.captures_iter(statement) {
        let from = caps[1].eq_ignore_ascii_case("from");
        // A function that makes rows, or a file's path.
        if caps.get(3).is_some() || (from && !reads_from(statement, &brackets, caps.get(0).unwrap().start())) {
          continue;
        }
        let mut next = caps.get(2).map(|name| name.range());
        while let Some(name) = next {
          let end = name.end;
          let called = statement[name.clone()].trim_matches('`');
          if !queries.iter().any(|(query, from)| *from <= name.start && query.eq_ignore_ascii_case(called)) {
            let named = self.named(statement, name);
            self.does(Does::Reads, named);
          }
          let also = ALSO.captures(&statement[end..]).filter(|also| from && also.get(2).is_none());
          next = also.and_then(|also| also.get(1)).map(|name| end + name.start()..end + name.end());
        }
      }
      // Only what comes after can read it: a view can have its table's name.
      self.views.extend(VIEW.captures_iter(statement).map(|caps| caps[1].trim_matches('`').to_string()));
    }
  }

  /// What `name` names in some SQL.
  fn named(&self, sql: &str, name: Span) -> Named {
    // What can stand where a table's name does: `IF NOT EXISTS`, `USING DELTA`….
    const WORDS: [&str; 12] =
      ["if", "table", "directory", "local", "set", "select", "values", "lateral", "unnest", "delta", "where", "as"];
    // What a name can start with that isn't a lakehouse: a file's format, or a catalog.
    const NOT_LAKEHOUSES: [&str; 8] = ["parquet", "csv", "json", "orc", "avro", "iceberg", "information_schema", "sys"];
    let is = |words: &[&str], text: &str| words.iter().any(|word| word.eq_ignore_ascii_case(text));
    let (text, rest) = (&sql[name.clone()], &sql[name.end..]);
    if is(&WORDS, text) || is(&NOT_LAKEHOUSES, text.split('.').next().unwrap_or_default()) {
      return Named::Not;
    }
    // It goes on with a part made at run time: `Bronze.{table}`, `sales_{year}`.
    if rest.starts_with(['.', '{', '$'])
      || (text.eq_ignore_ascii_case("identifier") && rest.trim_start().starts_with('('))
    {
      return Named::Unknown;
    }
    Table::of(text, &self.home)
  }

  fn does(&mut self, does: Does, named: Named) {
    match (does, named) {
      (Does::Reads, Named::Table(table)) => {
        // Unless it's a view it made.
        let own = matches!(table.place, Place::Own);
        if !own || !self.views.iter().any(|name| name.eq_ignore_ascii_case(&table.name)) {
          self.read.push(table);
        }
      }
      (Does::Writes, Named::Table(table)) => self.written.push(table),
      (Does::Deletes, Named::Table(table)) => self.deleted.push(table),
      (Does::Writes, Named::Unknown) => self.writes_more = true,
      (Does::Deletes, Named::Unknown) => self.deletes_more = true,
      _ => {}
    }
  }

  fn summary(self) -> Tables {
    let (writes_more, deletes_more) = (self.writes_more, self.deletes_more);
    let mut tables = Tables { writes_more, deletes_more, ..Default::default() };
    let unwritten = |table: &&Table| !self.written.iter().any(|other| other.same(table));
    let reads = self.read.iter().filter(unwritten).map(|table| (Does::Reads, table));
    let writes = self.written.iter().map(|table| (Does::Writes, table));
    let deletes = self.deleted.iter().filter(unwritten).map(|table| (Does::Deletes, table));
    for (does, table) in reads.chain(writes).chain(deletes) {
      let mut unlisted = false;
      let (listed, more) = match does {
        Does::Reads => (&mut tables.reads, &mut unlisted),
        Does::Writes => (&mut tables.writes, &mut tables.writes_more),
        Does::Deletes => (&mut tables.deletes, &mut tables.deletes_more),
      };
      let mut list = |name: String| {
        if listed.iter().any(|known| known.eq_ignore_ascii_case(&name)) {
          return;
        }
        if listed.len() < MOST_TABLES {
          listed.push(name);
        } else {
          *more = true;
        }
      };
      match &table.place {
        Place::Own => list(table.name.clone()),
        Place::App(lakehouse) => list(format!("{lakehouse}.{}", table.name)),
        Place::Outside { lakehouse, workspace } => {
          // That it reaches there doesn't say it changes something there; an id says nothing.
          if does != Does::Reads && !is_guid(lakehouse) {
            list(format!("{lakehouse}.{}", table.name));
          }
          let place = match workspace {
            Some(workspace) => format!("{lakehouse} ({workspace})"),
            None => lakehouse.clone(),
          };
          if !tables.outside.iter().any(|(known, _)| known.eq_ignore_ascii_case(&place)) {
            tables.outside.push((place, does != Does::Reads));
          }
        }
      }
    }
    tables
  }
}

/// The argument that says which table a call is for: its first, but its options.
fn subject(python: &Python, open: usize) -> Option<Span> {
  const OPTIONS: [&str; 6] = ["format", "mode", "partitionBy", "schema", "outputMode", "columns"];
  python.arguments(open).into_iter().find(|(name, _)| !OPTIONS.contains(name)).map(|(_, at)| at)
}

/// Whether a call that writes to a path made at run time writes a Delta table there.
fn saves_delta(python: &Python, call: &str, at: usize) -> bool {
  static FORMAT: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.\s*format\s*\(").unwrap());
  if call.contains("delta") {
    return true;
  }
  let start = python.statement(at).start;
  let format =
    FORMAT.find_iter(&python.code()[start..at]).last().and_then(|format| subject(python, start + format.end()));
  format.is_some_and(|format| python.texts(&format) == ["delta"])
}

/// What the code does with the Delta table it opens at `at`, by the call whose
/// bracket opens just before `open`.
fn opened(python: &Python, at: usize, open: usize) -> Does {
  static CHANGES: Lazy<Regex> = Lazy::new(|| {
    let table = r#"^(?:\["\d+"\])?[\s)]*(?:\.\s*alias\([^()]*\)[\s)]*)?"#;
    Regex::new(&format!(r"{table}\.\s*(?:merge|update|delete|restoreTo\w+)\s*\(")).unwrap()
  });
  // `DeltaTable(path).to_pandas()` is what's in the table, not the table.
  static AS_IT_IS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(?:\.\s*alias\([^()]*\)\s*)?(?:$|[,)\]}\n;])").unwrap());
  let code = python.code();
  let rest = &code[python.after(open)..];
  let changes = |used: Span| CHANGES.is_match(&code[used.end..]);
  let changed = CHANGES.is_match(rest)
    || (AS_IT_IS.is_match(rest) && python.followed(at, |rest| AS_IT_IS.is_match(rest)).into_iter().any(changes));
  if changed {
    Does::Writes
  } else {
    Does::Reads
  }
}

/// Whether some text is a whole statement that writes, by what follows the
/// table's name too: "Delete from staging done" isn't one.
fn writes_as_sql(text: &str) -> bool {
  static STATEMENT: Lazy<Regex> = Lazy::new(|| {
    let statements = [
      r"INSERT\s+(?:INTO|OVERWRITE)(?:\s+TABLE)?\s+\S+?\s*(?:\(|\b(?:SELECT|VALUES|WITH|TABLE|PARTITION|BY|FROM|REPLACE)\b)",
      r"(?:MERGE\s+INTO\s+\S+\s.*?\bUSING|COPY\s+INTO\s+\S+\s+(?:\(.*?\)\s*)?FROM)\b",
      r"(?:CREATE\s+(?:OR\s+REPLACE\s+)?|REPLACE\s+)TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+?\s*(?:\(|\b(?:USING|AS|LIKE|PARTITIONED|TBLPROPERTIES|COMMENT|LOCATION|CLUSTER|SHALLOW|DEEP|CLONE)\b)",
      r"CREATE\s+(?:OR\s+REPLACE\s+)?MATERIALIZED\s+(?:LAKE\s+)?VIEW\b.*?\bAS\b",
      r"DELETE\s+FROM\s+\S+?\s*(?:$|;|(?:(?:AS\s+)?\w+\s+)?WHERE\b)",
      r"(?:TRUNCATE\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+\S+?\s*(?:$|;|PARTITION\b|PURGE\b)",
      r"ALTER\s+TABLE\s+\S+\s+(?:ADD|ALTER|CHANGE|CLUSTER|DROP|RENAME|REPLACE|SET|UNSET)\b",
      r"RESTORE\s+TABLE\s+\S+\s+(?:TO\s+)?(?:VERSION|TIMESTAMP)\b",
      r"UPDATE\s+\S+\s+(?:(?:AS\s+)?\w+\s+)?SET\s+[^=;]+=",
      // The table's name comes later.
      r"(?:(?:INSERT|MERGE|COPY)\s+INTO|INSERT\s+OVERWRITE|DELETE\s+FROM)(?:\s+TABLE)?\s+$",
      r"(?:CREATE|CREATE\s+OR\s+REPLACE|REPLACE|TRUNCATE|ALTER|RESTORE|DROP)\s+TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?\s+$",
    ];
    Regex::new(&format!(r"(?is)^(?:\s|--[^\n]*\n|/\*.*?\*/)*(?:{})", statements.join("|"))).unwrap()
  });
  STATEMENT.is_match(text)
}

/// The names a statement gives queries of its own (`WITH paid AS (…)`), and
/// where each is known from: in its own query, the name is still a table's.
fn own_queries(sql: &str, brackets: &Brackets) -> Vec<(String, usize)> {
  static WITH: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(?:\bWITH(\s+RECURSIVE)?|,)\s*(`[^`\n]+`|\w+)\s*(?:\([^()]*\)\s*)?AS\s*\(").unwrap());
  let mut recursive = false;
  let queries = WITH.captures_iter(sql);
  queries
    .map(|caps| {
      recursive |= caps.get(1).is_some();
      let open = caps.get(0).unwrap().end() - 1;
      let from = if recursive { open } else { brackets.close(open).unwrap_or(open) };
      (caps[2].trim_matches('`').to_string(), from)
    })
    .collect()
}

/// Whether the `FROM` at `at` in some SQL names a table that's read: not in
/// `a IS DISTINCT FROM b`, `DELETE FROM a`, `SHOW TABLES FROM a`, or a call such
/// as `EXTRACT(year FROM day)`.
fn reads_from(sql: &str, brackets: &Brackets, at: usize) -> bool {
  let last_word = |text: &str| {
    text.trim_end().rsplit(|c: char| !c.is_alphanumeric() && c != '_').next().unwrap_or_default().to_lowercase()
  };
  if matches!(last_word(&sql[..at]).as_str(), "distinct" | "delete" | "tables" | "views" | "columns") {
    return false;
  }
  let call = brackets.around(at, 0).map(|around| last_word(&sql[..around.start])).unwrap_or_default();
  !matches!(call.as_str(), "extract" | "trim" | "substring" | "substr" | "overlay")
}

#[cfg(test)]
mod tests {
  use super::*;

  const WS: &str = "1f0c5a4e-0000-4000-8000-00000000000a";
  const SALES: &str = "2f0c5a4e-0000-4000-8000-00000000000b";
  const STAGE: &str = "3f0c5a4e-0000-4000-8000-00000000000c";
  const OTHER: &str = "4f0c5a4e-0000-4000-8000-00000000000d";

  /// What a notebook on Sales does with tables. The app also has Stage, and both
  /// are in the workspace Contoso Apps; `-- sql` starts a Spark SQL cell, and
  /// `# cell` a Python one.
  fn of(code: &str) -> Tables {
    let mut cells: Vec<Cell> = Vec::new();
    for line in code.lines() {
      let language = match line {
        "-- sql" => "sparksql",
        "# cell" => "python",
        _ => {
          if cells.is_empty() {
            cells.push(cell("python"));
          }
          cells.last_mut().unwrap().code.push(line.to_string());
          continue;
        }
      };
      cells.push(cell(language));
    }
    let lakehouses = Lakehouses {
      names: vec!["Sales".into(), "Stage".into()],
      ids: vec![(SALES.into(), "Sales".into()), (STAGE.into(), "Stage".into())],
      workspace: Some((WS.into(), "Contoso Apps".into())),
    };
    tables(&cells.iter().collect::<Vec<_>>(), "Sales", &lakehouses)
  }

  fn cell(language: &str) -> Cell {
    let code = if language == "sparksql" { vec!["%%sql".to_string()] } else { Vec::new() };
    Cell { kind: Marker::Cell, language: language.into(), line: 1, code, magic: language == "sparksql" }
  }

  /// Its reads, then its writes.
  fn uses(code: &str) -> (Vec<String>, Vec<String>) {
    let tables = of(code);
    (tables.reads, tables.writes)
  }

  #[test]
  fn python_and_sql_read_tables_the_notebook_doesnt_write_itself() {
    let (reads, writes) = uses(
      r#"import pyspark.sql.functions as F
# spark.table("commented_out")
orders = spark.read.table("orders")  # then join into the regions table
customers = spark.read.format("delta").load("Tables/customers")
summary = spark.sql("""
  WITH paid AS (SELECT * FROM payments -- FROM ignored
    WHERE EXTRACT(year FROM paid_on) = 2026),
  late (id) AS (SELECT id FROM paid)
  SELECT r.name FROM paid JOIN `regions` r ON paid.region = r.id
  LEFT JOIN late USING (id) CROSS JOIN explode(paid.items)
""")
summary.write.mode("overwrite").saveAsTable("summary")
spark.table("summary").count()
-- sql
CREATE TABLE IF NOT EXISTS by_month (month DATE, total DOUBLE) USING DELTA;
MERGE INTO by_month USING staged ON by_month.month = staged.month
WHEN MATCHED THEN UPDATE SET total = staged.total WHEN NOT MATCHED THEN INSERT *;
SELECT * FROM delta.`Tables/targets`; SELECT * FROM csv.`Files/raw.csv`; SELECT * FROM information_schema.tables"#,
    );
    assert_eq!(reads, ["orders", "customers", "payments", "regions", "staged", "targets"]);
    assert_eq!(writes, ["summary", "by_month"]);
  }

  #[test]
  fn words_that_only_look_like_sql_name_no_tables() {
    let (reads, writes) = uses(
      r#""""Delete from staging, then insert into the gold table."""
print("Delete from staging done")
logger.info(f"Merge into gold done in {seconds} s")  # update orders set by hand
raise ValueError("Truncate table archive first")
note = "Delete from staging done"
title = 'Create a chart from sales'
cursor.execute("INSERT INTO erp_log SELECT * FROM erp_orders")
erp = spark.read.format("jdbc").option("query", "SELECT * FROM erp_items").load()
spark.sql("""
  -- INSERT INTO orders_old is gone
  SELECT 'taken from memory' AS note, "joined from hand" /* from here */ FROM raw_weather t
""")
spark.sql("SELECT * FROM cities WHERE name = :name", args={"name": "FROM nowhere"})
-- sql
CREATE OR REPLACE TABLE weather_daily COMMENT 'Daily highs from NOAA -- and it joins nothing' AS
SELECT t.* FROM raw_weather t -- it's from us
LEFT JOIN stations s ON t.city IS DISTINCT FROM s.city JOIN LATERAL explode(t.readings);
SHOW TABLES FROM archive"#,
    );
    assert_eq!(reads, ["raw_weather", "cities", "stations"]);
    assert_eq!(writes, ["weather_daily"]);
  }

  #[test]
  fn a_name_made_at_run_time_is_left_out_whole() {
    let tables = of(
      r#"spark.sql(f"MERGE INTO Stage.{name} USING updates ON a = b")
spark.sql(f"SELECT * FROM Bronze.{name} JOIN {lake}.orders ON a = b")
spark.sql(f"CREATE TABLE IF NOT EXISTS {target} AS SELECT * FROM sales_{year}")
spark.sql(f"INSERT OVERWRITE TABLE {target} SELECT * FROM delta.`{root}/Tables/orders`")
spark.sql("SELECT * FROM orders_" + year + " JOIN regions USING (id)")
df.write.saveAsTable("gold_" + name)
df.write.saveAsTable(f"gold_{name}")
spark.read.table(f"{lake}.orders")
spark.read.load(f"{root}/Tables/orders")"#,
    );
    assert_eq!(tables.reads, ["updates", "regions"]);
    assert_eq!(tables.writes, Vec::<String>::new());
    assert!(tables.writes_more && !tables.deletes_more);
  }

  #[test]
  fn a_table_it_writes_but_cant_be_named_is_told_from_none() {
    for (code, more) in [
      ("df.write.saveAsTable(name)", true),
      ("df.write.insertInto(tables[0])", true),
      ("DeltaTable.forName(spark, name).delete()", true),
      ("spark.sql('INSERT INTO ' + name + ' SELECT 1')", true),
      ("spark.sql(f'UPDATE {name} SET a = 1')", true),
      ("spark.sql('UPDATE ' + names[0] + ' SET a = 1')", true),
      ("spark.sql(f'UPDATE {place}.{name} SET a = 1')", true),
      ("spark.sql(f'UPDATE sales_{year} s SET a = 1')", true),
      ("spark.sql(f'UPDATE {name_of(a, b)}_old SET a = 1')", true),
      ("spark.sql('UPDATE ' + name + '_old SET a = 1')", true),
      ("spark.sql(f'UPDATE {names[0]} SET a = 1')", true),
      ("spark.sql(f'DELETE FROM Stage.{name}')", true),
      ("later = f'TRUNCATE TABLE {name}'", true),
      ("sql = 'INSERT INTO '\nsql += name\nsql += ' SELECT 1'\nspark.sql(sql)", true),
      ("spark.sql(' '.join(['UPDATE', name, 'SET a = 1']))", true),
      ("sql = 'TRUNCATE TABLE '\nsql += name\nrun(sql)", true),
      ("run(' '.join(['INSERT INTO', name, 'SELECT 1']))", true),
      ("-- sql\nINSERT INTO ${name} SELECT 1", true),
      ("-- sql\nINSERT INTO IDENTIFIER(:name) SELECT 1", true),
      ("df.write.format('delta').mode('append').save(f'Tables/{name}')", true),
      ("df.write.format('delta').save(path)", true),
      ("write_deltalake(path, df)", true),
      // It reads, writes files, or writes elsewhere.
      ("spark.table(name).show()", false),
      ("DeltaTable.forName(spark, name).toDF()", false),
      ("DeltaTable.forPath(spark, 'Files/raw/orders').delete()", false),
      ("spark.sql(f'SELECT * FROM {name}')", false),
      ("label = 'Update '\nlabel += name\nshow(label)", false),
      ("spark.sql('SELECT max(day) AS update')", false),
      ("df.write.format('csv').save(path)", false),
      ("df.write.format('delta').save(f'Files/{name}')", false),
      ("df.write.format('delta').save(f'{root}/Files/raw/orders')", false),
      ("df.write.format('jdbc').option('dbtable', name).save()", false),
      ("model.save(path)", false),
      ("cursor.execute(f'INSERT INTO {name} SELECT 1')", false),
      ("print(f'INSERT INTO {name} SELECT 1')", false),
    ] {
      let tables = of(code);
      assert_eq!(tables.writes_more, more, "{code}");
      assert!(tables.writes.is_empty() && tables.deletes.is_empty() && !tables.deletes_more, "{code}");
    }
    for code in [
      "for t in spark.catalog.listTables():\n  spark.sql(f'DROP TABLE {t.name}')",
      "spark.sql('DROP TABLE IF EXISTS ' + name)",
      "notebookutils.fs.rm(f'Tables/{name}', True)",
      "-- sql\nDROP TABLE IF EXISTS ${name}",
    ] {
      let tables = of(code);
      assert!(tables.deletes_more && !tables.writes_more, "{code}");
      assert!(tables.writes.is_empty() && tables.deletes.is_empty(), "{code}");
    }
  }

  #[test]
  fn each_table_is_named_as_the_code_puts_it_together() {
    let tables = of(
      r#"LAYERS = {"Sales": ["raw", "clean"], "Stage": ["landing"]}
for lakehouse, names in LAYERS.items():
    for name in names:
        full_name = f"{lakehouse}.{name}"
        try:
            spark.read.table(full_name).count()
            spark.sql(f"DROP TABLE IF EXISTS {full_name}")
        except Exception:
            print(f"DROP TABLE {name}")
# cell
def save(df, layer, name):
    df.write.saveAsTable(f"{layer}_{name}")
save(orders, "silver", "orders")
save(totals, "gold", "summary")
# cell
TABLE_NAME = "cities"
df.write.saveAsTable(TABLE_NAME)
# cell
TABLE_NAME = "regions"
df.write.saveAsTable(TABLE_NAME)
# cell
def reset(name):
    spark.sql(f"DELETE FROM {name}")
    df.write.saveAsTable("never")
def write_delta(df, name):
    df.write.format("delta").save(f"Tables/{name.lower()}")
write_delta(events, "Events")
class Loader:
    def run(self):
        self.write_delta(targets, "targets")
    def write_delta(self, df, name):
        df.write.save("Tables/targets")
Loader().run()
def upsert(target, updates):
    target.alias("t").merge(updates, "t.id = s.id").execute()
upsert(DeltaTable.forName(spark, "customers"), updates)
rates = DeltaTable.forName(spark, "rates")
upsert(rates, updates)
source = DeltaTable.forName(spark, "returns")
source.toDF().show()
source = DeltaTable.forName(spark, "prices")
source.delete("old")"#,
    );
    assert_eq!(tables.deletes, ["raw", "clean", "Stage.landing"]);
    assert_eq!(
      tables.writes,
      ["silver_orders", "gold_summary", "cities", "regions", "events", "targets", "customers", "rates", "prices"]
    );
    assert_eq!(tables.reads, ["raw", "clean", "Stage.landing", "returns"]);
    assert!(!tables.writes_more && !tables.deletes_more);
  }

  #[test]
  fn a_table_can_have_any_letters_and_digits_in_its_name() {
    let tables = of(
      r#"df.write.saveAsTable("2020orders")
df.write.format("delta").save("Tables/2021orders")
spark.sql("INSERT INTO größen SELECT * FROM 売上 WHERE year = EXTRACT(year FROM 2020)")"#,
    );
    assert_eq!(tables.reads, ["売上"]);
    assert_eq!(tables.writes, ["2020orders", "2021orders", "größen"]);
    assert!(!tables.writes_more);
    // It writes one, whatever this is.
    assert!(of(r#"df.write.saveAsTable("daily orders")"#).writes_more);
  }

  #[test]
  fn it_says_so_when_there_are_more_tables_than_it_lists() {
    let writes = |n: usize| (0..n).map(|n| format!("df.write.saveAsTable('t{n}')\n")).collect::<String>();
    let tables = of(&writes(MOST_TABLES));
    assert_eq!((tables.writes.len(), tables.writes_more), (MOST_TABLES, false));
    let tables = of(&writes(MOST_TABLES + 1));
    assert_eq!((tables.writes.len(), tables.writes_more), (MOST_TABLES, true));
  }

  #[test]
  fn a_name_is_followed_to_where_the_code_sets_it() {
    let tables = of(
      r#"WORKSPACE = "Contoso Data"
ROOT = f"abfss://{WORKSPACE}@onelake.dfs.fabric.microsoft.com/Raw.Lakehouse/Tables"
TARGET = "orders"
# cell
for name, frame in [("city", cities), ("calendar", calendar)]:
    frame.write.mode("overwrite").saveAsTable(name)
raw = spark.read.load(f"{ROOT}/orders").join(spark.read.load(ROOT + "/regions"))
spark.sql(f"MERGE INTO {TARGET} t USING {SOURCE} s ON t.id = s.id WHEN MATCHED THEN UPDATE SET *")
spark.sql("DELETE FROM " + TARGET + "_old WHERE id IN (SELECT id FROM gone)")
# cell
SOURCE = "Stage.updates"
def save(df, name, mode="overwrite"):
    df.write.format("delta").mode(mode).saveAsTable(f"gold_{name}")
save(raw, "sales")
save(raw, name="returns")
notebookutils.notebook.exit(json.dumps({"tables": [{"name": t, "rows": spark.table(t).count()} for t in ["city", "extra"]]}))"#,
    );
    assert_eq!(tables.reads, ["Stage.updates", "gone", "extra"]);
    assert_eq!(tables.writes, ["city", "calendar", "orders", "orders_old", "gold_sales", "gold_returns"]);
    assert_eq!(tables.outside, [("Raw (Contoso Data)".to_string(), false)]);
    assert!(!tables.writes_more);
  }

  #[test]
  fn deleted_and_altered_tables_count_but_not_one_thats_written_again() {
    let tables = of(
      r#"spark.sql("DROP TABLE IF EXISTS staging")
notebookutils.fs.rm("Tables/scratch", True)
shutil.rmtree("/lakehouse/default/Tables/dbo/cache")
notebookutils.fs.rm("Files/raw", True)
later = "DROP TABLE Stage.archive"
spark.sql("DROP TABLE IF EXISTS summary")
df.write.saveAsTable("summary")
-- sql
ALTER TABLE customers ADD COLUMNS (tier STRING);
RESTORE TABLE prices TO VERSION AS OF 3;
CREATE OR REPLACE MATERIALIZED LAKE VIEW totals AS SELECT * FROM summary;
SHOW CREATE TABLE orders;
EXPLAIN DELETE FROM orders;
DROP VIEW old_totals"#,
    );
    assert_eq!(tables.deletes, ["staging", "scratch", "cache", "Stage.archive"]);
    assert_eq!(tables.writes, ["summary", "customers", "prices", "totals"]);
    assert_eq!(tables.reads, Vec::<String>::new());
    assert!(!tables.writes_more);
  }

  #[test]
  fn sql_for_another_database_isnt_the_apps() {
    let (reads, writes) = uses(
      r#"statement = """
  MERGE INTO dbo.orders AS t USING dbo.staging AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.a = s.a;
"""
print(statement)
cursor.execute(statement)
steps = ["TRUNCATE TABLE dbo.daily", "INSERT INTO dbo.daily SELECT * FROM dbo.hourly"]
for step in steps:
    conn.execute(text(step))
def run(sql, *values):
    cursor.executemany(sql, values)
run("DELETE FROM dbo.archive WHERE day < ?", day)
def query(sql):
    return spark.sql(sql)
query("SELECT * FROM orders")
def sql(text):
    cursor.execute(text)
sql("DELETE FROM dbo.returns")
spark.sql("SELECT * FROM regions")
def clean():
    sql = "DELETE FROM customers WHERE gone"
    spark.sql(sql)
def clean_erp():
    sql = "DELETE FROM dbo.customers WHERE gone"
    cursor.execute(sql)
clean()
clean_erp()
to_run_there = "TRUNCATE TABLE dbo.targets"
print(to_run_there)
later = "INSERT INTO kept SELECT 1""#,
    );
    assert_eq!(reads, ["orders", "regions"]);
    // Nothing says where the last one goes.
    assert_eq!(writes, ["customers", "kept"]);
    // Through a class of its own, and in what it says about it.
    let tables = of(
      r#"class Warehouse:
    def __init__(self, conn):
        self.db = conn
    def execute(self, sql, *values):
        self.db.execute(sql, values)
warehouse = Warehouse(conn)
warehouse.execute("DELETE FROM dbo.sales WHERE day = ?", day)
statement = "DELETE FROM dbo.targets WHERE day = 1"
try:
    cursor.execute(statement)
    requests.post(url, json={"text": f"Ran {statement}"})
except Exception as error:
    errors.append(f"{statement}: {error}")
again = "DELETE FROM prices WHERE day = 1"
print(again)
run_sql(f"{again} AND closed")
both = "DELETE FROM cities WHERE day = 1"
cursor.execute(both)
run_sql(f"{both}")"#,
    );
    assert_eq!(tables.writes, ["prices", "cities"]);
    assert!(!tables.writes_more);
  }

  #[test]
  fn statements_can_go_on_over_lines_and_name_several_tables() {
    let tables = of(
      r#"DeltaTable.forName(spark, "orders").alias("t")   .merge(updates.alias("s"), "t.id = s.id")   .whenMatchedUpdateAll().execute()
spark.sql("SELECT * FROM regions r, "   "cities AS c, stores WHERE r.id = c.id ORDER BY name, id")
-- sql
WITH prices AS (SELECT * FROM prices), late (id) AS (SELECT id FROM prices, returns)
SELECT * FROM late -- the ones since March
  l, `stage`.targets JOIN prices USING (id);
SELECT * FROM global_temp.shared, explode(items), after_it"#,
    );
    assert_eq!(tables.reads, ["regions", "cities", "stores", "prices", "returns", "Stage.targets"]);
    assert_eq!(tables.writes, ["orders"]);
    // A view that every notebook sees is in no lakehouse.
    assert!(tables.outside.is_empty(), "{:?}", tables.outside);
  }

  #[test]
  fn sql_kept_in_a_variable_or_run_by_the_notebooks_own_function_counts() {
    let (reads, writes) = uses(
      r#"query = (
  "SELECT * "
  "FROM orders"
)
df = spark.sql(query)
unused = "SELECT * FROM nothing"
statement: str = textwrap.dedent(f"""
  INSERT INTO daily
  SELECT * FROM hourly WHERE day = '{day}'
""")
spark.sql(statement.strip())
for step in ["DELETE FROM staging WHERE old", 'TRUNCATE TABLE scratch']:
  run(step)
run("UPDATE customers c SET c.name = trim(both ' ' FROM c.name)")"#,
    );
    assert_eq!(reads, ["orders", "hourly"]);
    assert_eq!(writes, ["daily", "staging", "scratch", "customers"]);
    // Each kind of statement that writes, kept to run later.
    for statement in [
      "INSERT INTO TABLE t (a, b) VALUES (1, 2)",
      "insert overwrite t select * from s",
      "MERGE INTO t AS x USING s ON x.id = s.id WHEN MATCHED THEN UPDATE SET *",
      "COPY INTO t FROM 'Files/raw'",
      "CREATE TABLE IF NOT EXISTS t(a INT)",
      "CREATE OR REPLACE TABLE t USING DELTA AS SELECT 1",
      "REPLACE TABLE t AS SELECT 1",
      "/* old ones */ DELETE FROM t",
      "-- old ones\\nDELETE FROM t x WHERE x.old",
      "TRUNCATE TABLE t;",
      "ALTER TABLE t ADD COLUMNS (b INT)",
      "RESTORE TABLE t TO VERSION AS OF 1",
      "CREATE MATERIALIZED LAKE VIEW IF NOT EXISTS t AS SELECT 1",
      "UPDATE t SET a = 1",
    ] {
      assert_eq!(uses(&format!("later = \"{statement}\"")).1, ["t"], "{statement}");
    }
  }

  #[test]
  fn paths_to_the_lakehouses_tables_count_in_pandas_and_streams() {
    let (reads, writes) = uses(
      r#"history = pd.read_parquet("/lakehouse/default/Tables/history")
events = spark.readStream.table("events")
events.writeStream.option("checkpointLocation", "Files/checkpoints/a").toTable("clean")
events.writeStream.option("checkpointLocation", "Files/checkpoints/b").start("Tables/raw")
write_deltalake("/lakehouse/default/Tables/small", history, mode="append")
history.to_csv("Files/history.csv")"#,
    );
    assert_eq!(reads, ["history", "events"]);
    assert_eq!(writes, ["clean", "raw", "small"]);
  }

  #[test]
  fn a_delta_table_opened_in_python_is_read_unless_the_code_changes_it() {
    let (reads, writes) = uses(
      r#"target = DeltaTable.forName(spark, "customers")
rates = DeltaTable.forName(spark, "fx_rates").toDF()
lookup = DeltaTable.forPath(spark, "Tables/lookup")
merged = left.merge(right, on="id")
DeltaTable.forName(spark, "returns").delete("cancelled = true")
history = DeltaTable("/lakehouse/default/Tables/history").to_pandas()
history = history.merge(rates, on="day")
# cell
(
  target.alias("t")
  .merge(spark.table("updates").alias("s"), "t.id = s.id")
  .whenMatchedUpdateAll()
  .execute()
)
lookup.toDF().show()"#,
    );
    assert_eq!(reads, ["fx_rates", "lookup", "history", "updates"]);
    assert_eq!(writes, ["customers", "returns"]);
  }

  #[test]
  fn a_view_isnt_a_table_but_the_table_it_was_made_from_is() {
    let (reads, writes) = uses(
      r#"spark.read.table("orders").createOrReplaceTempView("orders")
spark.sql("SELECT * FROM orders")
spark.table("recent").show()
recent.createOrReplaceTempView("recent")
spark.table("recent").show()
spark.sql("WITH paid AS (SELECT * FROM payments) SELECT * FROM paid")
-- sql
CREATE OR REPLACE TEMP VIEW late AS SELECT * FROM paid;
CREATE VIEW IF NOT EXISTS open AS SELECT * FROM paid;
SELECT * FROM late JOIN open USING (id)"#,
    );
    // The query's own `paid` isn't the table a later one reads.
    assert_eq!(reads, ["orders", "recent", "payments", "paid"]);
    assert_eq!(writes, Vec::<String>::new());
    // It goes by when the code reads it, not by where it says so.
    let (reads, writes) = uses(
      r#"MERGE = "MERGE INTO stations t USING changes s ON t.id = s.id WHEN MATCHED THEN UPDATE SET *"
def newest():
    return spark.table("changes").join(spark.sql("SELECT * FROM changes JOIN cities USING (id)"), "id")
class Stage:
    def fill(self):
        spark.sql("INSERT INTO stage SELECT * FROM changes")
def load(name):
    return spark.read.table(name)
CLOSE = "MERGE INTO stations USING closed ON a = b WHEN MATCHED THEN DELETE"
def close(rows):
    rows.createOrReplaceTempView("closed")
    spark.sql(CLOSE)
def latest():
    rows = spark.sql("SELECT * FROM prices")
    rows.createOrReplaceTempView("prices")
query = "SELECT * FROM returns"
# cell
df.createOrReplaceTempView("changes")
spark.sql(MERGE)
newest().show()
Stage().fill()
close(old)
latest()
load("sales").createOrReplaceTempView("sales")
spark.sql(query).createOrReplaceTempView("returns")
-- sql
SELECT * FROM sales JOIN returns USING (id)"#,
    );
    assert_eq!(reads, ["cities", "prices", "sales", "returns"]);
    assert_eq!(writes, ["stations", "stage"]);
  }

  #[test]
  fn the_apps_lakehouses_are_told_by_name_by_id_and_by_their_workspace() {
    let path = |workspace: &str, lakehouse: &str, table: &str| {
      format!("abfss://{workspace}@onelake.dfs.fabric.microsoft.com/{lakehouse}/Tables/{table}")
    };
    let tables = of(&format!(
      r#"a = spark.read.table("sales.dbo.orders")
b = spark.read.load("{own}")
c = spark.read.load("{app}")
d = spark.sql("SELECT * FROM stage.regions JOIN `Contoso Apps`.Stage.dbo.cities USING (id)")
e = spark.read.load("/lakehouse/default/Tables/dbo/returns")
f = spark.read.load("abfss://raw@contoso.dfs.core.windows.net/lake/Tables/events")
a.write.save("{written}")
b.write.saveAsTable("Stage.summary")"#,
      own = path("Contoso%20Apps", "Sales.Lakehouse", "customers"),
      app = path(WS, STAGE, "dbo/targets"),
      written = path(WS, SALES, "copy"),
    ));
    assert_eq!(tables.reads, ["orders", "customers", "Stage.targets", "Stage.regions", "Stage.cities", "returns"]);
    assert_eq!(tables.writes, ["copy", "Stage.summary"]);
    assert!(tables.outside.is_empty(), "{:?}", tables.outside);
  }

  #[test]
  fn a_lakehouse_that_isnt_the_apps_is_outside_it() {
    let tables = of(&format!(
      r#"a = spark.sql("SELECT * FROM Bronze.orders JOIN `Contoso Data`.Bronze.dbo.regions USING (id)")
b = spark.read.load("https://onelake.dfs.fabric.microsoft.com/Contoso%20Data/Sales.Lakehouse/Tables/targets")
a.write.saveAsTable("Gold.summary")
a.write.saveAsTable("Bronze.copy")
b.write.save("abfss://{WS}@onelake.dfs.fabric.microsoft.com/{OTHER}/Tables/copy")"#
    ));
    assert_eq!(tables.reads, Vec::<String>::new());
    assert_eq!(tables.writes, ["Gold.summary", "Bronze.copy"]);
    let outside: Vec<(&str, bool)> = tables.outside.iter().map(|(place, writes)| (place.as_str(), *writes)).collect();
    assert_eq!(
      outside,
      [
        ("Bronze", false),
        ("Bronze (Contoso Data)", false),
        ("Sales (Contoso Data)", false),
        ("Gold", true),
        (format!("{OTHER} ({WS})").as_str(), true),
      ]
    );
  }
}
