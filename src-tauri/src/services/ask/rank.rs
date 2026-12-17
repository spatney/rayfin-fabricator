//! Which apps a question is about, by the words they share: the question's
//! against each app's name, summary, keywords, entities, fields, functions and
//! connectors, the more telling ones counting for more. Good enough to
//! shortlist apps for the agent, which reads them to decide.

use std::collections::HashSet;

/// Words that say nothing about which app a question is for.
const STOPWORDS: &[&str] = &[
  "a", "about", "all", "an", "and", "any", "are", "as", "at", "be", "by", "can", "could", "did", "do", "does", "each",
  "find", "for", "from", "get", "give", "had", "has", "have", "how", "i", "in", "is", "it", "its", "last", "list", "many",
  "me", "much", "my", "of", "on", "or", "our", "per", "show", "tell", "that", "the", "their", "there", "these", "this",
  "those", "to", "us", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will", "with", "would",
  "you", "your",
];

/// What an app is matched on.
#[derive(Default)]
pub struct Doc<'a> {
  pub name: &'a str,
  pub summary: Option<&'a str>,
  pub keywords: Vec<&'a str>,
  pub questions: Vec<&'a str>,
  pub entities: Vec<&'a str>,
  pub fields: Vec<&'a str>,
  pub functions: Vec<&'a str>,
  pub connectors: Vec<&'a str>,
}

/// A word's plural and singular read alike: `orders`, `order`; `categories`, `category`.
fn stem(word: &str) -> String {
  if word.len() > 4 && word.ends_with("ies") {
    format!("{}y", &word[..word.len() - 3])
  } else if word.len() > 4 && ["ses", "xes", "ches", "shes"].iter().any(|end| word.ends_with(end)) {
    word[..word.len() - 2].to_string()
  } else if word.len() > 3 && word.ends_with('s') && !word.ends_with("ss") {
    word[..word.len() - 1].to_string()
  } else {
    word.to_string()
  }
}

/// The words in `text` that can tell apps apart: split at anything that isn't
/// a letter or digit and at camelCase humps, lowercased, without stopwords.
pub fn terms(text: &str) -> Vec<String> {
  let mut words = Vec::new();
  let mut word = String::new();
  let mut previous_lower = false;
  for c in text.chars() {
    if c.is_alphanumeric() {
      if c.is_uppercase() && previous_lower && !word.is_empty() {
        words.push(std::mem::take(&mut word));
      }
      previous_lower = c.is_lowercase() || c.is_ascii_digit();
      word.extend(c.to_lowercase());
    } else {
      previous_lower = false;
      if !word.is_empty() {
        words.push(std::mem::take(&mut word));
      }
    }
  }
  if !word.is_empty() {
    words.push(word);
  }
  let mut seen = HashSet::new();
  words
    .into_iter()
    .filter(|w| w.chars().count() >= 2 && !STOPWORDS.contains(&w.as_str()))
    .map(|w| stem(&w))
    .filter(|w| seen.insert(w.clone()))
    .collect()
}

/// Whether a question's word matches a word of the app: the same, or, for
/// longer words, one starting the other (`invoice`, `invoicing`).
fn matches(query: &str, word: &str) -> bool {
  query == word || (query.len() >= 4 && word.len() >= 4 && (word.starts_with(query) || query.starts_with(word)))
}

/// How well `doc` fits the question's `query` words; 0 when no word matches.
pub fn score(query: &[String], doc: &Doc<'_>) -> f64 {
  let field = |texts: &[&str], weight: f64| -> (Vec<String>, f64) {
    (texts.iter().flat_map(|t| terms(t)).collect(), weight)
  };
  let fields = [
    field(&[doc.name], 3.0),
    field(&doc.entities, 2.5),
    field(&doc.keywords, 2.0),
    field(&doc.functions, 1.5),
    field(doc.summary.as_slice(), 1.5),
    field(&doc.connectors, 1.0),
    field(&doc.fields, 1.0),
    field(&doc.questions, 1.0),
  ];
  query
    .iter()
    .map(|q| {
      fields
        .iter()
        .filter(|(words, _)| words.iter().any(|w| matches(q, w)))
        .map(|(_, weight)| *weight)
        .fold(0.0, f64::max)
    })
    .sum()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn terms_split_words_and_humps_and_drop_what_says_nothing() {
    assert_eq!(terms("How many OrderItems did we ship last month?"), ["order", "item", "ship", "month"]);
    assert_eq!(terms("customer_id, Categories & invoices"), ["customer", "id", "category", "invoice"]);
    assert_eq!(terms("Ventes par région"), ["vente", "par", "région"]);
  }

  #[test]
  fn the_app_about_the_question_ranks_first() {
    let sales = Doc {
      name: "Sales Tracker",
      summary: Some("Tracks deals and revenue by region."),
      entities: vec!["Deal", "Region"],
      fields: vec!["amount", "closedAt"],
      ..Default::default()
    };
    let recipes = Doc { name: "Recipe Box", entities: vec!["Recipe", "Ingredient"], ..Default::default() };
    let query = terms("What was our revenue per region in deals closed this quarter?");
    assert!(score(&query, &sales) > score(&query, &recipes));
    assert_eq!(score(&query, &recipes), 0.0);
    assert!(score(&terms("ingredients for pancakes"), &recipes) > 0.0);
  }
}
