//! Ask your apps (experimental; `ExperimentFlags::ask_apps`): ask a question,
//! and an agent finds the apps on this computer that can answer it and reads
//! their data as the user, changing it only when the user asks and approves.
//!
//! - [`index`] keeps what Fabricator knows about each project: the facts the
//!   renderer reads from its files ([`facts`]: entities, functions,
//!   connectors), and a summary Copilot writes from them ([`summary`]),
//!   written again only when the facts change.
//! - [`source`] reads an app's data. A published app is read in Fabric, as the
//!   user: a Node helper exchanges the app's Fabric account token for a Rayfin
//!   session (Rayfin's direct Entra exchange, which the app turns on with
//!   `externalEntraExchange`) and calls one route, keeping every token to
//!   itself ([`deployment`] says where the app is). An app that was never
//!   published, or that doesn't accept the exchange, is read on its local
//!   backend, as the developer ([`backends`] says which backends Ask may start
//!   and stop to do that).
//! - The agent ([`tools`], [`prompt`], `commands::ask`) reads with GraphQL
//!   queries alone ([`gate::read_only`]). It changes an app's data only with
//!   one mutation at a time ([`gate::one_change`]), and runs a function or any
//!   other connector operation, only once the user approves that very call
//!   ([`approvals`]). It also reads the apps' own code and settings
//!   ([`code`], [`settings`]), which show how each app reads and calculates
//!   what it shows, and what it runs on.
//! - The user can attach files to a question ([`uploads`]): the agent reads
//!   their text ([`extract`]) and sees their pictures, and puts one into an
//!   app's storage ([`storage`]) once the user approves that very upload.

pub mod approvals;
pub mod backends;
pub mod chart;
pub mod code;
pub mod deployment;
pub mod extract;
pub mod facts;
pub mod gate;
pub mod index;
pub mod media;
pub(crate) mod prompt;
pub mod rank;
pub mod settings;
pub mod source;
pub mod storage;
pub mod summary;
pub(crate) mod tools;
mod types;
pub mod uploads;

pub use types::*;

use tauri::{AppHandle, Emitter};

/// Tauri event with the whole index ([`AskIndexStatus`]) whenever it changes.
pub const ASK_INDEX: &str = "ask:index";
/// Tauri event with each [`AskEventEnvelope`] of an answer as it streams.
pub const ASK_EVENT: &str = "ask:event";

/// Tell the renderer what the index holds now.
pub fn emit_index(app: &AppHandle) {
  let _ = app.emit(ASK_INDEX, index::status(&summary::pending()));
}

/// Deliver one event of the answer to question `ask_id`.
pub fn emit_event(app: &AppHandle, ask_id: &str, event: AskEvent) {
  let _ = app.emit(ASK_EVENT, AskEventEnvelope { ask_id: ask_id.to_string(), event });
}
