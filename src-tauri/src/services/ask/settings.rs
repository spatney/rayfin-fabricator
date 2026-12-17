//! What an app's settings say about how it runs: its database, and whether it
//! keeps files. Read from `rayfin/rayfin.yml` for each question, so it's never
//! older than the file, for the catalog and the schema. The agent reads the
//! rest of the file, and the app's `package.json` files, with the code tools
//! ([`super::code`]).

use std::path::Path;

use serde_yaml::Value;

/// Rayfin's settings file, as the CLI looks for it.
pub const FILES: [&str; 2] = ["rayfin/rayfin.yml", "rayfin/rayfin.yaml"];
/// The dialect Rayfin's data service runs on when rayfin.yml names none.
const DEFAULT_DIALECT: &str = "mssql";
/// The largest settings file read.
const MAX_BYTES: u64 = 256 * 1024;
/// Rayfin's services, the way round they're listed.
const SERVICES: [&str; 6] = ["data", "functions", "storage", "connectors", "auth", "staticHosting"];

/// The database of an app's data service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Database {
  /// `services.data.dialect`, such as `mssql` or `postgresql`.
  pub dialect: String,
  /// rayfin.yml names no dialect: it's Rayfin's own, `mssql`.
  pub default: bool,
}

impl Database {
  /// The database engine the dialect is for.
  pub fn engine(&self) -> &str {
    match self.dialect.as_str() {
      "postgresql" | "postgres" | "pg" => "PostgreSQL",
      "mssql" | "sqlserver" | "sql-server" => "SQL Server",
      other => other,
    }
  }

  /// In a few words, for the catalog: `PostgreSQL`, or `SQL Server (mssql, Rayfin's default)`.
  pub fn short(&self) -> String {
    match (self.engine() == self.dialect, self.default) {
      (true, _) => self.dialect.clone(),
      (false, true) => format!("{} ({}, Rayfin's default)", self.engine(), self.dialect),
      (false, false) if self.engine() == "PostgreSQL" => "PostgreSQL".into(),
      (false, false) => format!("{} ({})", self.engine(), self.dialect),
    }
  }

  /// Where it comes from, for the schema.
  pub fn describe(&self) -> String {
    if self.default {
      format!("{} (dialect {}: Rayfin's default, as rayfin.yml names none)", self.engine(), self.dialect)
    } else {
      format!("{} (services.data.dialect: {})", self.engine(), self.dialect)
    }
  }
}

/// What an app's settings say about how it runs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
  /// The settings file, when the app has one: `rayfin/rayfin.yml`.
  pub file: Option<&'static str>,
  /// The services rayfin.yml turns on: Rayfin's own first, in their order.
  pub services: Vec<String>,
  /// The data service's database, when the service is on.
  pub database: Option<Database>,
}

impl Settings {
  /// It has a storage service, to keep files in.
  pub fn keeps_files(&self) -> bool {
    self.services.iter().any(|service| service == "storage")
  }

  /// One line for the catalog, such as `Database: PostgreSQL. Keeps files (storage).`
  pub fn line(&self) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(database) = &self.database {
      parts.push(format!("Database: {}.", database.short()));
    }
    if self.keeps_files() {
      parts.push("Keeps files (storage).".to_string());
    }
    (!parts.is_empty()).then(|| parts.join(" "))
  }

  /// Words a question about it may use: its database's names, and storage.
  pub fn keywords(&self) -> Vec<&'static str> {
    let mut words = Vec::new();
    match self.database.as_ref().map(Database::engine) {
      Some("PostgreSQL") => words.extend(["PostgreSQL", "Postgres", "pg"]),
      Some("SQL Server") => words.extend(["SQL Server", "mssql"]),
      _ => {}
    }
    if self.keeps_files() {
      words.extend(["storage", "files"]);
    }
    words
  }
}

/// `enabled: true`, as Rayfin's CLI reads it.
fn on(value: Option<&Value>) -> bool {
  match value {
    Some(Value::Bool(on)) => *on,
    Some(Value::String(text)) => text == "true",
    _ => false,
  }
}

/// What the settings file `file`'s `text` says.
pub fn parse(file: &'static str, text: &str) -> Settings {
  let mut settings = Settings { file: Some(file), ..Default::default() };
  let Ok(doc) = serde_yaml::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(text)) else { return settings };
  let Some(services) = doc.get("services").and_then(Value::as_mapping) else { return settings };
  let mut named: Vec<String> = services
    .iter()
    .filter(|(_, service)| on(service.get("enabled")))
    .filter_map(|(name, _)| name.as_str().map(String::from))
    .collect();
  named.sort_by_key(|name| SERVICES.iter().position(|known| known == name).unwrap_or(SERVICES.len()));
  settings.services = named;
  if settings.services.iter().any(|service| service == "data") {
    let given = services
      .get("data")
      .and_then(|data| data.get("dialect"))
      .and_then(Value::as_str)
      .map(|dialect| dialect.trim().to_ascii_lowercase())
      .filter(|dialect| !dialect.is_empty());
    settings.database = Some(match given {
      Some(dialect) => Database { dialect, default: false },
      None => Database { dialect: DEFAULT_DIALECT.into(), default: true },
    });
  }
  settings
}

/// What the settings of the project in `dir` say; nothing when it has none.
pub fn read(dir: &Path) -> Settings {
  for file in FILES {
    let path = dir.join(file);
    // Not through a symbolic link or junction, as the code tools read files.
    let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
    if !meta.file_type().is_file() || meta.len() > MAX_BYTES {
      continue;
    }
    if let Ok(text) = std::fs::read_to_string(&path) {
      return parse(file, &text);
    }
  }
  Settings::default()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_database_is_the_data_services_dialect_or_rayfins_own() {
    let postgres = parse(
      FILES[0],
      "id: pglife\nservices:\n  auth:\n    enabled: true\n  data:\n    enabled: true\n    path: packages/data\n    dialect: postgresql\n  storage:\n    enabled: false\n",
    );
    assert_eq!(postgres.database, Some(Database { dialect: "postgresql".into(), default: false }));
    assert_eq!(postgres.services, ["data", "auth"]);
    assert_eq!(postgres.line().as_deref(), Some("Database: PostgreSQL."));
    assert_eq!(postgres.database.as_ref().unwrap().describe(), "PostgreSQL (services.data.dialect: postgresql)");
    assert!(postgres.keywords().contains(&"pg"));

    let unnamed = parse(FILES[0], "services:\n  storage:\n    enabled: \"true\"\n  data:\n    enabled: true\n");
    assert_eq!(unnamed.database, Some(Database { dialect: "mssql".into(), default: true }));
    assert_eq!(unnamed.line().as_deref(), Some("Database: SQL Server (mssql, Rayfin's default). Keeps files (storage)."));
    assert!(unnamed.database.as_ref().unwrap().describe().contains("Rayfin's default"));

    let quoted = parse(FILES[1], "services:\n  data:\n    enabled: true\n    dialect: \"MSSQL\"\n");
    assert_eq!(quoted.line().as_deref(), Some("Database: SQL Server (mssql)."));
    assert_eq!(quoted.file, Some("rayfin/rayfin.yaml"));
  }

  #[test]
  fn an_app_without_data_has_no_database() {
    let off = parse(FILES[0], "services:\n  data:\n    enabled: false\n    dialect: postgresql\n  staticHosting:\n    enabled: true\n");
    assert_eq!((off.database.clone(), off.services.clone()), (None, vec!["staticHosting".to_string()]));
    assert_eq!(off.line(), None);
    assert_eq!(parse(FILES[0], "not: [yaml").services, Vec::<String>::new());
    assert_eq!(read(&std::env::temp_dir().join("fab-ask-no-such-project")), Settings::default());
  }
}
