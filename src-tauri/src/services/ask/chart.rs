//! Charts Ask draws in an answer from the data it read: the agent names the
//! rows and which of their fields go where, and [`chart`] checks them and
//! turns them into what the renderer draws (`src/renderer/src/components/ask/AskChart.tsx`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::facts::clip;

/// The most points a chart draws, by kind.
const MAX_CATEGORIES: usize = 100;
const MAX_SLICES: usize = 24;
const MAX_POINTS: usize = 1_000;
const MAX_SCATTER: usize = 2_000;
const MAX_SERIES: usize = 8;
const LABEL_CHARS: usize = 80;
const TITLE_CHARS: usize = 120;
/// The most a chart takes in a saved conversation.
const MAX_JSON: usize = 200_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChartKind {
  Bar,
  Line,
  Area,
  Pie,
  Scatter,
}

/// How values read.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ValueFormat {
  Number,
  /// Percentages, such as 42.5 for 42.5 %.
  Percent,
  Currency,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Series {
  pub name: String,
  /// One per point; `None` where the row had no value.
  pub values: Vec<Option<f64>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chart {
  pub kind: ChartKind,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub x_label: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub y_label: Option<String>,
  /// Each point's x: a category's name, or a number on a scatter chart.
  pub x: Vec<Value>,
  pub series: Vec<Series>,
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub stacked: bool,
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub horizontal: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub format: Option<ValueFormat>,
  /// The ISO 4217 code of a currency format, such as USD.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub currency: Option<String>,
}

/// What the agent asks for.
#[derive(Deserialize, Default, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct ChartRequest {
  pub title: String,
  #[serde(rename = "type", alias = "kind")]
  pub kind: String,
  pub x: String,
  /// A field, or a list of them.
  pub y: Value,
  pub rows: Value,
  pub x_label: Option<String>,
  pub y_label: Option<String>,
  pub stacked: Option<bool>,
  pub horizontal: Option<bool>,
  pub format: Option<String>,
  pub currency: Option<String>,
}

fn kind_of(text: &str) -> Result<ChartKind, String> {
  Ok(match text.trim().to_ascii_lowercase().as_str() {
    "bar" | "bars" | "column" | "columns" | "histogram" => ChartKind::Bar,
    "line" | "lines" => ChartKind::Line,
    "area" => ChartKind::Area,
    "pie" | "donut" | "doughnut" => ChartKind::Pie,
    "scatter" | "points" => ChartKind::Scatter,
    other => return Err(format!("There's no {other:?} chart: use bar, line, area, pie or scatter.")),
  })
}

/// A field's value as a number: numbers, and text that is one (`"1,200.5"`,
/// `"42%"`, `"$3"`). `Ok(None)` when it has none.
fn number(value: Option<&Value>) -> Result<Option<f64>, ()> {
  match value {
    None | Some(Value::Null) => Ok(None),
    Some(Value::Number(n)) => n.as_f64().filter(|n| n.is_finite()).map(Some).ok_or(()),
    Some(Value::Bool(_)) => Err(()),
    Some(Value::String(s)) => {
      let trimmed = s.trim().trim_end_matches('%').trim_start_matches(['$', '€', '£', '¥']).replace([',', ' '], "");
      if trimmed.is_empty() {
        return Ok(None);
      }
      trimmed.parse::<f64>().ok().filter(|n| n.is_finite()).map(Some).ok_or(())
    }
    Some(_) => Err(()),
  }
}

fn label(value: Option<&Value>) -> String {
  match value {
    None | Some(Value::Null) => "(blank)".into(),
    Some(Value::String(s)) => clip(s, LABEL_CHARS),
    Some(other) => clip(&other.to_string(), LABEL_CHARS),
  }
}

fn fields(y: &Value) -> Vec<String> {
  match y {
    Value::String(s) => vec![s.trim().to_string()],
    Value::Array(items) => items.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).collect(),
    _ => Vec::new(),
  }
  .into_iter()
  .filter(|s| !s.is_empty())
  .collect()
}

/// Check what the agent asked for and make it a chart, or say what's wrong.
pub fn chart(request: ChartRequest) -> Result<(String, Chart), String> {
  let title = clip(request.title.trim(), TITLE_CHARS);
  if title.is_empty() {
    return Err("Give the chart a title.".into());
  }
  let kind = kind_of(&request.kind)?;
  let rows: Vec<Map<String, Value>> = match request.rows {
    Value::Array(rows) => rows.into_iter().filter_map(|row| row.as_object().cloned()).collect(),
    _ => return Err("`rows` has to be a list of objects, such as the items a query returned.".into()),
  };
  if rows.is_empty() {
    return Err("There are no rows to draw.".into());
  }
  let most = match kind {
    ChartKind::Bar => MAX_CATEGORIES,
    ChartKind::Pie => MAX_SLICES,
    ChartKind::Line | ChartKind::Area => MAX_POINTS,
    ChartKind::Scatter => MAX_SCATTER,
  };
  if rows.len() > most {
    return Err(format!(
      "That's {} rows; a {kind:?} chart draws {most} at most. Aggregate first, or keep the top ones.",
      rows.len()
    ));
  }
  let x = request.x.trim().to_string();
  if x.is_empty() || !rows.iter().any(|row| row.contains_key(&x)) {
    return Err(format!("No row has the field {x:?} for the x axis."));
  }
  let y = fields(&request.y);
  if y.is_empty() {
    return Err("Name the field (or fields) with the numbers in `y`.".into());
  }
  if y.len() > MAX_SERIES {
    return Err(format!("A chart draws {MAX_SERIES} series at most."));
  }
  if kind == ChartKind::Pie && y.len() > 1 {
    return Err("A pie chart draws one field: give `y` one.".into());
  }

  let xs: Vec<Value> = if kind == ChartKind::Scatter {
    rows
      .iter()
      .enumerate()
      .map(|(i, row)| match number(row.get(&x)) {
        Ok(Some(n)) => Ok(serde_json::json!(n)),
        _ => Err(format!("A scatter chart needs a number in {x:?}, and row {} has none.", i + 1)),
      })
      .collect::<Result<_, _>>()?
  } else {
    rows.iter().map(|row| Value::String(label(row.get(&x)))).collect()
  };

  let mut series = Vec::with_capacity(y.len());
  for field in &y {
    if !rows.iter().any(|row| row.contains_key(field)) {
      return Err(format!("No row has the field {field:?}."));
    }
    let values = rows
      .iter()
      .enumerate()
      .map(|(i, row)| number(row.get(field)).map_err(|()| format!("{field:?} isn't a number in row {}.", i + 1)))
      .collect::<Result<Vec<_>, _>>()?;
    if values.iter().all(Option::is_none) {
      return Err(format!("{field:?} has no numbers to draw."));
    }
    if kind == ChartKind::Pie && values.iter().flatten().any(|v| *v < 0.0) {
      return Err("A pie chart can't draw negative numbers: use a bar chart.".into());
    }
    series.push(Series { name: clip(field, LABEL_CHARS), values });
  }

  let format = match request.format.as_deref().map(|f| f.trim().to_ascii_lowercase()) {
    None => None,
    Some(f) if f.is_empty() || f == "number" => Some(ValueFormat::Number).filter(|_| !f.is_empty()),
    Some(f) if f == "percent" || f == "%" => Some(ValueFormat::Percent),
    Some(f) if f == "currency" || f == "money" => Some(ValueFormat::Currency),
    Some(f) => return Err(format!("There's no {f:?} format: use number, percent or currency.")),
  };
  let currency = request
    .currency
    .map(|c| c.trim().to_ascii_uppercase())
    .filter(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()));
  let format = match (format, &currency) {
    (None, Some(_)) => Some(ValueFormat::Currency),
    (format, _) => format,
  };
  let text = |value: Option<String>| value.map(|v| clip(v.trim(), LABEL_CHARS)).filter(|v| !v.is_empty());
  let chart = Chart {
    kind,
    x_label: text(request.x_label),
    y_label: text(request.y_label),
    x: xs,
    series,
    stacked: request.stacked.unwrap_or(false) && y.len() > 1 && matches!(kind, ChartKind::Bar | ChartKind::Area),
    horizontal: request.horizontal.unwrap_or(false) && kind == ChartKind::Bar,
    currency: currency.filter(|_| format == Some(ValueFormat::Currency)),
    format,
  };
  if serde_json::to_string(&chart).map(|s| s.len()).unwrap_or(usize::MAX) > MAX_JSON {
    return Err("That chart is too big to keep: draw fewer points, or shorter labels.".into());
  }
  Ok((title, chart))
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn ask(value: Value) -> Result<(String, Chart), String> {
    chart(serde_json::from_value(value).unwrap())
  }

  #[test]
  fn rows_become_categories_and_series() {
    let (title, chart) = ask(json!({
      "title": "Open deals by stage", "type": "column", "x": "stage", "y": ["value", "count"],
      "rows": [
        { "stage": "Proposal", "value": 120000, "count": "4" },
        { "stage": "Negotiation", "value": "1,250,000.5", "count": 7 },
        { "stage": null, "value": null, "count": 1 }
      ],
      "stacked": true, "currency": "usd"
    }))
    .unwrap();
    assert_eq!(title, "Open deals by stage");
    assert_eq!(chart.kind, ChartKind::Bar);
    assert_eq!(chart.x, [json!("Proposal"), json!("Negotiation"), json!("(blank)")]);
    assert_eq!(chart.series[0].values, [Some(120000.0), Some(1250000.5), None]);
    assert_eq!(chart.series[1].values, [Some(4.0), Some(7.0), Some(1.0)]);
    assert!(chart.stacked);
    assert_eq!((chart.format, chart.currency.as_deref()), (Some(ValueFormat::Currency), Some("USD")));
  }

  #[test]
  fn a_chart_says_what_is_wrong_with_it() {
    let rows = json!([{ "month": "Jan", "total": 3 }, { "month": "Feb", "total": "n/a" }]);
    let err = |value: Value| ask(value).unwrap_err();
    assert!(err(json!({ "title": "", "type": "bar", "x": "month", "y": "total", "rows": rows })).contains("title"));
    assert!(err(json!({ "title": "T", "type": "radar", "x": "month", "y": "total", "rows": rows })).contains("radar"));
    assert!(err(json!({ "title": "T", "type": "bar", "x": "week", "y": "total", "rows": rows })).contains("week"));
    assert!(err(json!({ "title": "T", "type": "bar", "x": "month", "y": "total", "rows": rows })).contains("row 2"));
    assert!(err(json!({ "title": "T", "type": "pie", "x": "month", "y": ["a", "b"], "rows": rows })).contains("one field"));
    let many: Vec<Value> = (0..30).map(|i| json!({ "k": i.to_string(), "v": i })).collect();
    assert!(err(json!({ "title": "T", "type": "pie", "x": "k", "y": "v", "rows": many })).contains("24 at most"));
    assert!(err(json!({ "title": "T", "type": "pie", "x": "k", "y": "v", "rows": [{ "k": "a", "v": -1 }] })).contains("negative"));
    assert!(err(json!({ "title": "T", "type": "scatter", "x": "k", "y": "v", "rows": [{ "k": "a", "v": 1 }] })).contains("scatter"));
  }

  #[test]
  fn stacking_and_turning_apply_only_where_they_mean_something() {
    let rows = json!([{ "d": "2026-01-01", "v": 1 }, { "d": "2026-02-01", "v": "2%" }]);
    let (_, line) = ask(json!({ "title": "T", "type": "line", "x": "d", "y": "v", "rows": rows, "stacked": true, "horizontal": true, "format": "percent" })).unwrap();
    assert!(!line.stacked && !line.horizontal);
    assert_eq!(line.series[0].values, [Some(1.0), Some(2.0)]);
    assert_eq!(line.format, Some(ValueFormat::Percent));
    let (_, scatter) = ask(json!({ "title": "T", "type": "scatter", "x": "a", "y": "b", "rows": [{ "a": "1.5", "b": 2 }] })).unwrap();
    assert_eq!(scatter.x, [json!(1.5)]);
  }
}
