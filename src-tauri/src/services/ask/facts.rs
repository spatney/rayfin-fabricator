//! What Fabricator reads from a project's files for Ask: its entities as the
//! data API names them, its functions, its connectors, and a little of its
//! README. The renderer reads them with the parsers the Blueprint uses, and
//! [`AppFacts::checked`] limits and checks them here, since they become part of
//! prompts and of the routes Ask calls.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_ENTITIES: usize = 120;
const MAX_FIELDS: usize = 80;
const MAX_FUNCTIONS: usize = 80;
const MAX_CONNECTORS: usize = 30;
const MAX_OPERATIONS: usize = 20;
const MAX_VALUES: usize = 40;
const MAX_SERVICES: usize = 10;
const NAME_CHARS: usize = 128;
const VALUE_CHARS: usize = 80;
const ACCESS_CHARS: usize = 120;
const SIGNATURE_CHARS: usize = 400;
const KIND_CHARS: usize = 64;
pub const README_CHARS: usize = 2000;

/// Connector types whose tables an app reads through the connector's own GraphQL.
const SQL_CONNECTORS: &[&str] = &["fabric-sqldatabase", "fabric-warehouse", "fabric-sqlanalytics"];
/// The connector type queried with DAX (`executeQuery`).
pub const SEMANTIC_MODEL: &str = "fabric-semanticmodel";
/// The one connector operation Ask runs without asking: a semantic model's query.
pub const READ_OPERATION: &str = "executeQuery";

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppFacts {
  pub entities: Vec<Entity>,
  pub functions: Vec<Function>,
  pub connectors: Vec<Connector>,
  /// The `rayfin.yml` services that are on.
  pub services: Vec<String>,
  /// `rayfin.yml` turns on `services.auth.fabric.externalEntraExchange`.
  pub entra_exchange: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub readme: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Entity {
  pub name: String,
  /// Its list query in the data API, such as `orders`.
  pub root: String,
  pub fields: Vec<Field>,
  /// Who can read its rows, in a few words.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub access: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Field {
  pub name: String,
  #[serde(rename = "type")]
  pub kind: String,
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub optional: bool,
  /// A `@set(...)` field's values.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub values: Vec<String>,
  /// A relation's entity.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub to: Option<String>,
  /// The relation holds many.
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  pub many: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Function {
  pub name: String,
  /// The handler's parameters and return type, as written.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub signature: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Connector {
  pub name: String,
  #[serde(rename = "type")]
  pub kind: String,
  pub operations: Vec<String>,
  /// A SQL connector's entities, read through its own GraphQL.
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub entities: Vec<Entity>,
}

impl Connector {
  /// A semantic model, queried with DAX.
  pub fn is_semantic_model(&self) -> bool {
    self.kind.eq_ignore_ascii_case(SEMANTIC_MODEL)
  }

  /// A SQL source, read through the connector's GraphQL.
  pub fn has_graphql(&self) -> bool {
    SQL_CONNECTORS.iter().any(|kind| self.kind.eq_ignore_ascii_case(kind))
  }
}

/// A GraphQL name (`^[_A-Za-z][_0-9A-Za-z]*$`), not one of GraphQL's own (`__…`).
pub fn is_graphql_name(name: &str) -> bool {
  let mut chars = name.chars();
  chars.next().is_some_and(|c| c == '_' || c.is_ascii_alphabetic())
    && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
    && !name.starts_with("__")
    && name.len() <= NAME_CHARS
}

/// A name that can go into a route (`/functions/<name>/invoke`).
pub fn is_route_name(name: &str) -> bool {
  !name.is_empty() && name.len() <= NAME_CHARS && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `text`, cut to `chars` characters, one line.
pub fn clip(text: &str, chars: usize) -> String {
  let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
  let mut out: String = line.chars().take(chars).collect();
  if out.chars().count() < line.chars().count() {
    out.push('…');
  }
  out
}

fn checked_entities(entities: Vec<Entity>) -> Vec<Entity> {
  let mut seen = std::collections::HashSet::new();
  entities
    .into_iter()
    .filter(|e| is_graphql_name(&e.name) && is_graphql_name(&e.root) && seen.insert(e.root.clone()))
    .take(MAX_ENTITIES)
    .map(|e| Entity {
      fields: e
        .fields
        .into_iter()
        .filter(|f| is_graphql_name(&f.name))
        .take(MAX_FIELDS)
        .map(|f| Field {
          kind: clip(&f.kind, KIND_CHARS),
          values: f.values.iter().take(MAX_VALUES).map(|v| clip(v, VALUE_CHARS)).collect(),
          to: f.to.filter(|t| is_graphql_name(t)),
          ..f
        })
        .collect(),
      access: e.access.map(|a| clip(&a, ACCESS_CHARS)).filter(|a| !a.is_empty()),
      ..e
    })
    .collect()
}

impl AppFacts {
  /// The facts as the renderer sent them, limited, with every name that
  /// couldn't be a GraphQL name or a route dropped.
  pub fn checked(self) -> AppFacts {
    AppFacts {
      entities: checked_entities(self.entities),
      functions: self
        .functions
        .into_iter()
        .filter(|f| is_route_name(&f.name))
        .take(MAX_FUNCTIONS)
        .map(|f| Function { signature: f.signature.map(|s| clip(&s, SIGNATURE_CHARS)).filter(|s| !s.is_empty()), ..f })
        .collect(),
      connectors: self
        .connectors
        .into_iter()
        .filter(|c| is_route_name(&c.name))
        .take(MAX_CONNECTORS)
        .map(|c| Connector {
          kind: clip(&c.kind, KIND_CHARS),
          operations: c.operations.into_iter().filter(|o| is_route_name(o)).take(MAX_OPERATIONS).collect(),
          entities: checked_entities(c.entities),
          ..c
        })
        .collect(),
      services: self.services.iter().filter(|s| is_route_name(s)).take(MAX_SERVICES).cloned().collect(),
      entra_exchange: self.entra_exchange,
      readme: self
        .readme
        .map(|r| r.trim().chars().take(README_CHARS).collect::<String>())
        .filter(|r| !r.is_empty()),
    }
  }

  /// Nothing Ask could read: no entities, functions or connectors.
  pub fn is_empty(&self) -> bool {
    self.entities.is_empty() && self.functions.is_empty() && self.connectors.is_empty()
  }

  /// What a summary is written from, so it's written again only when this changes.
  pub fn hash(&self, name: &str, requests: &[String]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    hasher.update([0]);
    hasher.update(serde_json::to_string(self).unwrap_or_default().as_bytes());
    for request in requests {
      hasher.update([0]);
      hasher.update(request.as_bytes());
    }
    hex::encode(&hasher.finalize()[..16])
  }

  /// The connector named `name`, matched as Rayfin does: exactly, else ignoring case.
  pub fn connector(&self, name: &str) -> Option<&Connector> {
    self
      .connectors
      .iter()
      .find(|c| c.name == name)
      .or_else(|| self.connectors.iter().find(|c| c.name.eq_ignore_ascii_case(name)))
  }

  /// The function named `name` (function names are case-sensitive).
  pub fn function(&self, name: &str) -> Option<&Function> {
    self.functions.iter().find(|f| f.name == name)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn entity(name: &str, root: &str) -> Entity {
    Entity { name: name.into(), root: root.into(), ..Default::default() }
  }

  #[test]
  fn checking_drops_names_that_could_change_a_query_or_a_route() {
    let facts = AppFacts {
      entities: vec![
        Entity {
          fields: vec![
            Field { name: "amount".into(), kind: "decimal".into(), ..Default::default() },
            Field { name: "bad name".into(), kind: "text".into(), ..Default::default() },
            Field { name: "owner".into(), kind: "relation".into(), to: Some("User { x }".into()), ..Default::default() },
          ],
          ..entity("Order", "orders")
        },
        entity("Evil", "orders { id } mutation"),
        entity("__Schema", "__schema"),
        entity("Order2", "orders"),
      ],
      functions: vec![
        Function { name: "getReport".into(), signature: Some("(month: string)".into()) },
        Function { name: "../admin".into(), signature: None },
      ],
      connectors: vec![Connector { name: "sales model".into(), kind: SEMANTIC_MODEL.into(), ..Default::default() }],
      services: vec!["data".into(), "<script>".into()],
      ..Default::default()
    }
    .checked();
    assert_eq!(facts.entities.len(), 1, "invalid roots, GraphQL's own names and duplicate roots are dropped");
    let fields = &facts.entities[0].fields;
    assert_eq!(fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["amount", "owner"]);
    assert_eq!(fields[1].to, None);
    assert_eq!(facts.functions.len(), 1);
    assert!(facts.connectors.is_empty());
    assert_eq!(facts.services, ["data"]);
  }

  #[test]
  fn the_hash_follows_what_a_summary_is_written_from() {
    let facts = AppFacts { entities: vec![entity("Order", "orders")], ..Default::default() };
    let same = facts.hash("Sales", &["Track orders".into()]);
    assert_eq!(same, facts.hash("Sales", &["Track orders".into()]));
    assert_ne!(same, facts.hash("Sales 2", &["Track orders".into()]));
    assert_ne!(same, facts.hash("Sales", &[]));
    let more = AppFacts { entities: vec![entity("Order", "orders"), entity("Item", "items")], ..Default::default() };
    assert_ne!(same, more.hash("Sales", &["Track orders".into()]));
  }

  #[test]
  fn connectors_are_found_as_rayfin_finds_them() {
    let facts = AppFacts {
      connectors: vec![
        Connector { name: "Sales".into(), kind: SEMANTIC_MODEL.into(), ..Default::default() },
        Connector { name: "warehouse".into(), kind: "fabric-warehouse".into(), ..Default::default() },
      ],
      ..Default::default()
    };
    assert!(facts.connector("sales").is_some_and(Connector::is_semantic_model));
    assert!(facts.connector("WAREHOUSE").is_some_and(Connector::has_graphql));
    assert!(facts.connector("other").is_none());
  }
}
