//! Collect training data (an experiment): Build chat turns are recorded as they
//! finish, from their Copilot session's own events, so they can be exported as
//! a dataset that fine-tunes a smaller model, such as Gemma 4, on the work of
//! stronger ones.
//!
//! - [`convert`] reads a session's events: where each turn starts, what of it
//!   to keep, and how a recorded turn becomes chat messages.
//! - [`store`] keeps the recorded turns under `<dataDir>/training-data/`.
//! - [`capture`] records a turn when it finishes (see `commands::chat`).
//! - [`backfill`] records the turns of chats from before the experiment was
//!   on, from the Copilot CLI's saved sessions.
//! - [`export`] writes a dataset (`train.jsonl`, `eval.jsonl`, metadata and a
//!   README from [`readme`] on fine-tuning Gemma 4 with it).
//!
//! Nothing here sends anything anywhere: recordings stay on this computer
//! until the user exports them, to a folder they pick.

pub mod backfill;
pub mod capture;
pub mod convert;
pub mod export;
pub mod readme;
pub mod store;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use crate::services::byok::catalog::{self, Endpoint};
use crate::types::{TrainingModelStats, TrainingSummary};

/// Whether a model runs on a server the user runs themselves (Ollama, an
/// OpenAI-compatible server): the kind of model the data is meant to improve,
/// so an export doesn't offer it as a teacher at first.
pub fn is_local_model(model: &str) -> bool {
  model
    .split_once('/')
    .and_then(|(provider, _)| catalog::find(provider))
    .is_some_and(|spec| matches!(spec.endpoint, Endpoint::Local | Endpoint::Custom))
}

/// What the store holds, for the Training data dialog.
pub fn summary(store: &store::Store) -> TrainingSummary {
  let mut models: BTreeMap<String, TrainingModelStats> = BTreeMap::new();
  let mut turns = 0;
  let mut context_turns = 0;
  let mut last: Option<&str> = None;
  for meta in store.metas() {
    if last.is_none_or(|at| meta.recorded_at.as_str() > at) {
      last = Some(&meta.recorded_at);
    }
    if meta.context_only {
      context_turns += 1;
      continue;
    }
    turns += 1;
    for model in &meta.models {
      let stats = models.entry(model.clone()).or_insert_with(|| TrainingModelStats {
        model: model.clone(),
        local: is_local_model(model),
        ..Default::default()
      });
      stats.turns += 1;
      stats.finished += u32::from(meta.outcome == "ok");
      stats.good += u32::from(meta.rating.as_deref() == Some("good"));
      stats.bad += u32::from(meta.rating.as_deref() == Some("bad"));
      stats.tokens += meta.tokens;
    }
  }
  let mut models: Vec<TrainingModelStats> = models.into_values().collect();
  models.sort_by(|a, b| b.turns.cmp(&a.turns).then_with(|| a.model.cmp(&b.model)));
  TrainingSummary {
    turns,
    context_turns,
    models,
    bytes: store.bytes(),
    folder: store.dir().to_string_lossy().to_string(),
    last_recorded_at: last.map(str::to_string),
  }
}
