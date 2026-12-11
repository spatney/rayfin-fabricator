//! Training data commands (the Collect training data experiment): what's
//! recorded, rating a chat's turns, adding earlier chats, exporting a dataset,
//! and deleting the recordings.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

use crate::services::agent_skills::Guidance;
use crate::services::agent_tools;
use crate::services::supporting_items::InChat;
use crate::services::training::{self, backfill, export, store::Store};
use crate::services::{emit, paths, store};
use crate::state::AppState;
use crate::types::{
  TrainingBackfillProgress, TrainingBackfillResult, TrainingExportOptions, TrainingExportProgress, TrainingExportResult,
  TrainingSummary,
};

static BACKFILL_RUNNING: AtomicBool = AtomicBool::new(false);
static BACKFILL_CANCEL: AtomicBool = AtomicBool::new(false);
static EXPORT_RUNNING: AtomicBool = AtomicBool::new(false);

/// How long listing the tools one model is offered may take before an export
/// goes on without them: the runtime can be busy with a chat.
const LIST_TOOLS_WAIT: Duration = Duration::from_secs(20);

/// Clears its flag when dropped, so a failed or cancelled run can't leave it set.
struct Running(&'static AtomicBool);

impl Drop for Running {
  fn drop(&mut self) {
    self.0.store(false, Ordering::SeqCst);
  }
}

#[tauri::command(async)]
pub fn training_summary() -> TrainingSummary {
  training::store::with(|s| training::summary(s))
}

/// The project's recorded chat turns: each turn id with its rating (`good`,
/// `bad`, or `""` for none).
#[tauri::command(async)]
pub fn training_ratings(project_id: String) -> HashMap<String, String> {
  training::store::with(|s| s.ratings(&project_id))
}

/// Rate a recorded chat turn `good` or `bad`, or clear its rating. False when
/// the turn wasn't recorded.
#[tauri::command(async)]
pub fn training_rate(project_id: String, turn_id: String, rating: Option<String>) -> Result<bool, String> {
  training::store::with(|s| s.rate(&project_id, &turn_id, rating.as_deref()))
    .map_err(|e| t!("services.training.saveFailed", error = e))
}

/// Add the turns of the projects' earlier chats, from the Copilot CLI's saved
/// sessions, telling the renderer how it's going (`training:progress`).
#[tauri::command]
pub async fn training_backfill(app: AppHandle) -> Result<TrainingBackfillResult, String> {
  if BACKFILL_RUNNING.swap(true, Ordering::SeqCst) {
    return Err(t!("services.training.busy"));
  }
  BACKFILL_CANCEL.store(false, Ordering::SeqCst);
  let projects: Vec<backfill::Project> = store::get_state()
    .projects
    .into_iter()
    .map(|p| backfill::Project { id: p.id, name: p.name, path: p.path, session_id: p.copilot_session_id })
    .collect();
  let done = tokio::task::spawn_blocking(move || {
    let mut progress = |p: TrainingBackfillProgress| {
      let _ = app.emit(emit::TRAINING_PROGRESS, p);
    };
    let with_store = |f: &mut dyn FnMut(&mut Store)| training::store::with(|s| f(s));
    backfill::backfill(&backfill::sessions_dir(), &projects, &with_store, &BACKFILL_CANCEL, &mut progress)
  })
  .await;
  BACKFILL_RUNNING.store(false, Ordering::SeqCst);
  done.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn training_backfill_cancel() {
  BACKFILL_CANCEL.store(true, Ordering::SeqCst);
}

/// Write a dataset as `options` describe it, and reveal its folder, telling the
/// renderer how it's going (`training:export-progress`). Models no recorded turn
/// has a tool set for get the runtime's built-in tools for them, with
/// Fabricator's own, as a Build chat offers them. One export at a time.
#[tauri::command]
pub async fn training_export(
  app: AppHandle,
  state: State<'_, AppState>,
  options: TrainingExportOptions,
) -> Result<TrainingExportResult, String> {
  if EXPORT_RUNNING.swap(true, Ordering::SeqCst) {
    return Err(t!("services.training.exportBusy"));
  }
  let _running = Running(&EXPORT_RUNNING);
  let version = app.package_info().version.to_string();
  // Read from a snapshot, so recording, rating and the dialog don't wait for the export.
  let snapshot = training::store::with(|s| s.snapshot());
  let needed = export::models_needing_tools(&snapshot, &options);
  let mut synthesized: Vec<(String, Value)> = Vec::new();
  if !needed.is_empty() {
    let own: Vec<Value> = agent_tools::fabricator_tools(app.clone(), String::new(), Guidance::Local, true, InChat::Off)
      .into_iter()
      .map(|t| json!({ "name": t.name, "description": t.description, "input_schema": t.parameters }))
      .collect();
    let copilot = &state.copilot;
    let listed = futures::future::join_all(
      needed.iter().map(|model| async move { (model, tokio::time::timeout(LIST_TOOLS_WAIT, copilot.builtin_tools(model)).await) }),
    )
    .await;
    for (model, listed) in listed {
      match listed {
        Ok(Ok(mut tools)) => {
          tools.extend(own.iter().cloned());
          synthesized.push((model.clone(), Value::Array(tools)));
        }
        Ok(Err(e)) => log::warn!("training data: couldn't list the tools {model} is offered: {e}"),
        Err(_) => log::warn!("training data: listing the tools {model} is offered took too long"),
      }
    }
  }
  let emitter = app.clone();
  let result = tokio::task::spawn_blocking(move || {
    let mut progress = |p: TrainingExportProgress| {
      let _ = emitter.emit(emit::TRAINING_EXPORT_PROGRESS, p);
    };
    export::export(&snapshot, &options, &version, &synthesized, &mut progress)
  })
  .await
  .map_err(|e| e.to_string())??;
  let _ = app.opener().open_path(result.folder.clone(), None::<&str>);
  Ok(result)
}

#[tauri::command(async)]
pub fn training_delete_all() -> Result<(), String> {
  training::store::with(|s| s.delete_all()).map_err(|e| t!("services.training.saveFailed", error = e))
}

#[tauri::command]
pub fn training_open_folder(app: AppHandle) -> Result<(), String> {
  let dir = paths::training_dir();
  std::fs::create_dir_all(&dir).map_err(|e| t!("services.training.openFailed", error = e))?;
  app
    .opener()
    .open_path(dir.to_string_lossy().to_string(), None::<&str>)
    .map_err(|e| t!("services.training.openFailed", error = e))
}
