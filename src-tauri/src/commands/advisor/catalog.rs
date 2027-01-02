//! The shared Advisor rule catalog (`src/shared/advisor/rules.json`), compiled
//! into the backend so the deep-review prompt and tool validation always match
//! the rules the renderer displays.

use once_cell::sync::Lazy;
use serde::Deserialize;

const RULES_JSON: &str = include_str!("../../../../src/shared/advisor/rules.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
  pub catalog_version: String,
  pub rayfin_baseline: String,
  pub categories: Vec<CategoryDef>,
  pub rules: Vec<RuleDef>,
}

#[derive(Deserialize)]
pub struct CategoryDef {
  pub id: String,
  pub title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleDef {
  pub id: String,
  pub category: String,
  pub engine: String,
  pub severity: String,
  #[serde(default)]
  pub applies_when: Vec<String>,
  /// The Rayfin releases the rule applies to, such as `>=2.0.0-0`; absent for every release.
  #[serde(default)]
  pub rayfin: Option<String>,
  pub title: String,
  pub summary: String,
  pub why: String,
  pub fix: String,
  #[serde(default)]
  pub check: Option<String>,
  pub docs: Vec<DocLink>,
}

#[derive(Deserialize)]
pub struct DocLink {
  pub title: String,
  pub url: String,
}

pub static CATALOG: Lazy<Catalog> =
  Lazy::new(|| serde_json::from_str(RULES_JSON).expect("src/shared/advisor/rules.json must be valid"));

pub fn rule(id: &str) -> Option<&'static RuleDef> {
  CATALOG.rules.iter().find(|r| r.id == id)
}

pub fn category_title(id: &str) -> &'static str {
  CATALOG.categories.iter().find(|c| c.id == id).map(|c| c.title.as_str()).unwrap_or("Other")
}

impl RuleDef {
  pub fn is_ai(&self) -> bool {
    self.engine == "ai"
  }

  /// A rule applies when it has no conditions or any of them holds, and the
  /// app's Rayfin release (`rayfin`; unknown counts as the rules' baseline) is
  /// in its range.
  pub fn applies(&self, conditions: &[String], rayfin: Option<&str>) -> bool {
    let on_condition =
      self.applies_when.is_empty() || self.applies_when.iter().any(|c| conditions.iter().any(|h| h == c));
    let release = rayfin.filter(|v| !v.trim().is_empty()).unwrap_or(&CATALOG.rayfin_baseline);
    on_condition && self.rayfin.as_deref().is_none_or(|range| in_range(range, release))
  }
}

/// A version's core numbers (`2.1.0` of `2.1.0-alpha.3`).
fn version_core(text: &str) -> Option<(u64, u64, u64)> {
  let start = text.find(|c: char| c.is_ascii_digit())?;
  let mut parts = text[start..].split(|c: char| !c.is_ascii_digit());
  Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// Whether `version` is in `range`: comparators such as `>=2.0.0-0 <2.1.0`, all
/// of which must hold. Versions compare by their core, so a release's
/// prereleases count as that release (as the renderer's `inRayfinRange` does).
pub fn in_range(range: &str, version: &str) -> bool {
  let Some(v) = version_core(version) else { return true };
  range.split_whitespace().all(|token| {
    let (op, bound) = ["<=", ">=", "<", ">", "="]
      .iter()
      .find_map(|op| token.strip_prefix(op).map(|rest| (*op, rest)))
      .unwrap_or(("=", token));
    let Some(bound) = version_core(bound) else { return true };
    match op {
      ">=" => v >= bound,
      ">" => v > bound,
      "<" => v < bound,
      "<=" => v <= bound,
      _ => v == bound,
    }
  })
}

/// The deep-review rules that apply to a project with these conditions and
/// Rayfin release, in catalog (category) order.
pub fn ai_rules_for(conditions: &[String], rayfin: Option<&str>) -> Vec<&'static RuleDef> {
  CATALOG.rules.iter().filter(|r| r.is_ai() && r.applies(conditions, rayfin)).collect()
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::collections::HashSet;

  #[test]
  fn catalog_parses_with_unique_well_formed_rules() {
    let cat = &*CATALOG;
    assert!(!cat.catalog_version.is_empty());
    assert!(!cat.rayfin_baseline.is_empty());
    let categories: HashSet<&str> = cat.categories.iter().map(|c| c.id.as_str()).collect();
    let mut ids = HashSet::new();
    for r in &cat.rules {
      assert!(ids.insert(r.id.as_str()), "duplicate rule id {}", r.id);
      assert!(categories.contains(r.category.as_str()), "{} has unknown category", r.id);
      assert!(r.id.starts_with(&format!("{}/", r.category)), "{} should be prefixed by its category", r.id);
      assert!(matches!(r.engine.as_str(), "quick" | "ai"), "{} has unknown engine", r.id);
      assert!(matches!(r.severity.as_str(), "high" | "medium" | "low" | "note"), "{} has unknown severity", r.id);
      assert!(!r.title.is_empty() && !r.summary.is_empty() && !r.why.is_empty() && !r.fix.is_empty());
      assert!(!r.docs.is_empty(), "{} needs a doc link", r.id);
      assert_eq!(r.is_ai(), r.check.as_deref().is_some_and(|c| !c.trim().is_empty()), "{}: only ai rules carry check text", r.id);
    }
  }

  #[test]
  fn ai_rules_are_filtered_by_conditions() {
    let none = ai_rules_for(&[], None);
    assert!(none.iter().all(|r| r.applies_when.is_empty()));
    assert!(none.iter().any(|r| r.id == "platform/latest-guidance"));
    let data = ai_rules_for(&["data".to_string()], None);
    assert!(data.iter().any(|r| r.id == "queries/unpaginated-list"));
    assert!(!none.iter().any(|r| r.id == "queries/unpaginated-list"));
    assert!(data.len() > none.len());
  }

  #[test]
  fn rayfin_ranges_compare_by_version_core() {
    assert!(in_range(">=2.0.0-0", "2.0.0") && in_range(">=2.0.0-0", "2.1.0-alpha.2324"));
    assert!(!in_range(">=2.0.0-0", "1.36.2"));
    assert!(in_range("<2.0.0", "1.36.2") && !in_range("<2.0.0", "2.0.0-beta.1"));
    assert!(in_range(">=2.0.0-0 <2.1.0", "2.0.1") && !in_range(">=2.0.0-0 <2.1.0", "2.1.0"));
    assert!(in_range(">=2.1.0-0", "not a version"), "an unreadable version doesn't exclude a rule");
  }

  #[test]
  fn ai_rules_are_filtered_by_the_apps_rayfin_release() {
    let ranged: Vec<&RuleDef> = CATALOG.rules.iter().filter(|r| r.is_ai() && r.rayfin.is_some()).collect();
    assert!(!ranged.is_empty(), "the catalog has deep-review rules for some releases only");
    let all = ["data".to_string(), "connectors".to_string(), "functions".to_string()];
    for rule in ranged {
      let range = rule.rayfin.as_deref().unwrap();
      for release in ["1.36.2", "2.0.0", "2.1.0", "2.2.0"] {
        let listed = ai_rules_for(&all, Some(release)).iter().any(|r| r.id == rule.id);
        assert_eq!(listed, in_range(range, release), "{} on {release}", rule.id);
      }
      let unknown = ai_rules_for(&all, None).iter().any(|r| r.id == rule.id);
      assert_eq!(unknown, in_range(range, &CATALOG.rayfin_baseline), "{}: unknown counts as the baseline", rule.id);
    }
  }

  #[test]
  fn rule_ranges_are_comparators() {
    for rule in CATALOG.rules.iter().filter(|r| r.rayfin.is_some()) {
      let range = rule.rayfin.as_deref().unwrap();
      for token in range.split_whitespace() {
        let bound = token.trim_start_matches(['<', '>', '=']);
        assert!(version_core(bound).is_some() && bound != token, "{}: bad range {range:?}", rule.id);
      }
    }
  }
}
