//! Fabricator — Tauri application entry point.
//!
//! Declares the Rust module tree (ported from the former Electron main process),
//! wires up plugins + managed state, and registers every `#[tauri::command]`
//! that backs the renderer's `window.api` surface (see `src/shared/ipc.ts`).

// First, so every module can use its `t!`.
#[macro_use]
mod i18n;
mod commands;
mod error;
mod services;
mod state;
mod types;
#[cfg(test)]
mod vendor_guard;

use tauri::Manager;

use state::AppState;

use services::apps::Opened;
use services::preview::PreviewState;
use services::updater::UpdaterState;
use services::dev_server::DevServers;

/// What the system asked Fabricator to open before it was ready: macOS can
/// hand over a launch's files before `setup` runs.
static EARLY_OPENED: std::sync::Mutex<Option<Vec<Opened>>> = std::sync::Mutex::new(Some(Vec::new()));

/// Hold `opened` until `setup` takes it; `false` once it has, to open it now.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn hold_early(opened: &[Opened]) -> bool {
  match EARLY_OPENED.lock().unwrap().as_mut() {
    Some(held) => {
      held.extend(opened.iter().cloned());
      true
    }
    None => false,
  }
}

/// Open what Fabricator was asked to open: projects in its own window, which
/// imports them, and apps in theirs. With nothing to open, a later launch
/// (`asked`) brings Fabricator's own window forward.
fn open_requested(app: &tauri::AppHandle, opened: Vec<Opened>, asked: bool) {
  let mut projects = Vec::new();
  let mut apps = false;
  for item in opened {
    match item {
      Opened::Project(path) => projects.push(path),
      other => {
        apps = true;
        services::apps::open(app, other);
      }
    }
  }
  let any_project = !projects.is_empty();
  commands::export::queue_opened(app, projects);
  if any_project || (asked && !apps) {
    commands::misc::bring_forward(app);
  }
}

/// The arguments of a Fabricator window started for a plain launch while one
/// runs (Windows): they skip the single-instance handoff, so the launch isn't
/// handed back to the running one.
#[cfg(any(all(windows, not(debug_assertions)), test))]
const ANOTHER_WINDOW_ARGS: [&str; 1] = ["--fabricator-independent-instance"];

/// Whether `args`, a whole command line (the program first), started a window
/// that way.
#[cfg(any(all(windows, not(debug_assertions)), test))]
fn is_another_window(args: &[std::ffi::OsString]) -> bool {
  args.len() == 1 + ANOTHER_WINDOW_ARGS.len() && args[1..].iter().zip(ANOTHER_WINDOW_ARGS).all(|(arg, ours)| arg == ours)
}

/// What the running Fabricator does with a later launch the single-instance
/// plugin hands it (Windows).
#[cfg(any(all(windows, not(debug_assertions)), test))]
#[derive(Debug, PartialEq, Eq)]
enum LaterLaunch {
  /// Open these files and apps here.
  Open(Vec<Opened>),
  /// Show Fabricator's own window, which isn't open: it only runs apps.
  ShowWindow,
  /// Start another Fabricator window, a process of its own.
  AnotherWindow,
  /// Nothing: a window started for a plain launch never comes here.
  Ignore,
}

/// `args` is the later launch's whole command line (the program first), and
/// `window_open` whether this Fabricator's own window is.
#[cfg(any(all(windows, not(debug_assertions)), test))]
fn later_launch(args: &[std::ffi::OsString], cwd: Option<&std::path::Path>, window_open: bool) -> LaterLaunch {
  if is_another_window(args) {
    return LaterLaunch::Ignore;
  }
  let opened = services::apps::opened_in(args.iter().skip(1).cloned(), cwd);
  if !opened.is_empty() {
    LaterLaunch::Open(opened)
  } else if window_open {
    LaterLaunch::AnotherWindow
  } else {
    LaterLaunch::ShowWindow
  }
}

/// The environment Fabricator was launched with, before it changed its own:
/// another window starts with it, as if it had been launched the same way.
#[cfg(all(windows, not(debug_assertions)))]
static LAUNCH_ENV: std::sync::OnceLock<Vec<(std::ffi::OsString, std::ffi::OsString)>> = std::sync::OnceLock::new();

/// Start another Fabricator window for a plain launch from `cwd`, and let it
/// come to the front, as the launch let this one.
#[cfg(all(windows, not(debug_assertions)))]
fn open_another_window(app: &tauri::AppHandle, cwd: &std::path::Path) {
  use std::process::{Command, Stdio};
  let started = std::env::current_exe().and_then(|exe| {
    let mut command = Command::new(exe);
    command.args(ANOTHER_WINDOW_ARGS).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(env) = LAUNCH_ENV.get() {
      command.env_clear().envs(env.iter().cloned());
    }
    command.spawn()
  });
  match started {
    // The launch let this process bring a window forward; it passes that on.
    Ok(child) => unsafe {
      let _ = windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(child.id());
    },
    Err(error) => {
      use tauri_plugin_dialog::DialogExt;
      log::error!("could not open another Fabricator window: {error}");
      app
        .dialog()
        .message(t!("services.launch.anotherWindowFailed", error = error))
        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
        .show(|_| {});
    }
  }
}

/// Read the bundled telemetry connection string (App Insights) if present.
/// Mirrors the Electron build, which injects `resources/telemetry.json` at
/// package time. Absent in dev → telemetry is a no-op.
fn telemetry_connection_string(app: &tauri::App) -> Option<String> {
  let dir = app.path().resource_dir().ok()?;
  let candidates = [
    dir.join("telemetry.json"),
    dir.join("resources").join("telemetry.json"),
  ];
  for path in candidates {
    if let Ok(raw) = std::fs::read_to_string(&path) {
      if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
        if let Some(cs) = json.get("connectionString").and_then(|v| v.as_str()) {
          if !cs.trim().is_empty() {
            return Some(cs.to_string());
          }
        }
      }
    }
  }
  None
}

/// Env var the Rayfin CLI reads to permit a plaintext token cache when the OS
/// credential store is unavailable.
const RAYFIN_ENCRYPTION_FALLBACK_ENV: &str = "RAYFIN_ENCRYPTION_FALLBACK_ENABLED";

/// Decide what to set [`RAYFIN_ENCRYPTION_FALLBACK_ENV`] to, given whatever the
/// process already inherited: default it to `"true"` when unset, but never
/// clobber a value the user set deliberately (either direction). Kept pure so
/// the policy is unit-tested without mutating global process state.
fn rayfin_encryption_fallback_value(existing: Option<&str>) -> Option<&'static str> {
  match existing {
    Some(_) => None,
    None => Some("true"),
  }
}

/// Let the Rayfin CLI fall back to a plaintext token cache when the OS keychain
/// (DPAPI on Windows, Keychain on macOS, libsecret on Linux) is unavailable.
///
/// By default the CLI *aborts* when it can't reach the credential store —
/// `createCachePlugin` throws "OS keychain is not available and plaintext token
/// storage is not enabled". On locked-down machines where the native binding
/// can't load, that made `rayfin login` — and every silent token read used to
/// list Fabric workspaces or deploy — fail, so the Sign-in button looked like it
/// did nothing (issue #17). The CLI still prefers encrypted storage whenever the
/// keychain works (it only reaches the plaintext branch after the native path
/// throws), so opting in here is a no-op in the common case and only degrades to
/// plaintext when there is genuinely no credential store to use. Setting it in
/// this process propagates to every spawned CLI/auth-helper child.
fn enable_rayfin_encryption_fallback() {
  let existing = std::env::var(RAYFIN_ENCRYPTION_FALLBACK_ENV).ok();
  if let Some(value) = rayfin_encryption_fallback_value(existing.as_deref()) {
    std::env::set_var(RAYFIN_ENCRYPTION_FALLBACK_ENV, value);
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[cfg(all(windows, not(debug_assertions)))]
  let _ = LAUNCH_ENV.set(std::env::vars_os().collect());
  services::crashlog::install_panic_hook();

  // GUI launchers can inherit a stale Windows PATH or a minimal macOS PATH
  // that omits installed CLIs. Repair it before spawning any child processes.
  services::env_path::repair();

  // Allow the Rayfin CLI to use a plaintext token cache when the OS keychain is
  // unavailable, so Fabric sign-in works on machines without a usable credential
  // store (issue #17). Must run before anything spawns the CLI or its helpers.
  enable_rayfin_encryption_fallback();

  // Label the Rayfin CLI's telemetry of every command Fabricator runs as
  // Fabricator's (`RAYFIN_TELEMETRY_ENV`). Also before anything spawns the CLI.
  services::rayfin_telemetry::init();

  // Point the Rayfin CLI at the Fabric account chosen in Accounts (each extra
  // account has its own config folder). Also before anything spawns the CLI.
  services::fabric_accounts::init();

  // Count this process among the Fabricator windows, which an update waits for.
  services::other_windows::register();

  // Quiet npm installs (no audit or funding passes) with normal registry
  // metadata freshness checks; scaffolding additionally revalidates metadata for
  // the latest CLI. Set before any child spawns so deploy-time installs and agent
  // installs inherit it.
  services::npm_env::configure_env();

  let builder = tauri::Builder::default();
  // One Fabricator takes what's opened on Windows: opening a .fabricator or
  // .rayfin file, or an installed app's shortcut, starts the app again with it,
  // and that launch hands it to the running Fabricator and exits. A plain
  // launch is handed over too, and the running Fabricator starts another window
  // for it, which skips this so it isn't handed back. Release builds only, so a
  // development build still runs beside the installed app.
  #[cfg(all(windows, not(debug_assertions)))]
  let builder = if is_another_window(&std::env::args_os().collect::<Vec<_>>()) {
    builder
  } else {
    builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
      let args: Vec<std::ffi::OsString> = args.into_iter().map(Into::into).collect();
      let cwd = std::path::Path::new(&cwd);
      match later_launch(&args, Some(cwd), app.get_webview_window("main").is_some()) {
        LaterLaunch::Open(opened) => open_requested(app, opened, true),
        LaterLaunch::ShowWindow => open_requested(app, Vec::new(), true),
        LaterLaunch::AnotherWindow => open_another_window(app, cwd),
        LaterLaunch::Ignore => log::warn!("a launch of another Fabricator window was handed to this one"),
      }
    }))
  };

  builder
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .manage(AppState::default())
    .manage(PreviewState::default())
    .manage(UpdaterState::default())
    .manage(DevServers::default())
    .manage(services::local_backend::LocalBackends::default())
    .manage(services::apps::Apps::default())
    .manage(services::terminal::Terminals::default())
    // The stills the preview leaves in its place under an HTML overlay.
    .register_uri_scheme_protocol(services::preview::STILL_SCHEME, services::preview::serve_still)
    // What Ask your apps' answers show: their pictures, audio, video and documents.
    .register_asynchronous_uri_scheme_protocol(services::ask::media::SCHEME, services::ask::media::serve)
    // The renderer's terminals live on its page: a page that loads again (a
    // reload) has none, so the shells it had end.
    .on_page_load(|webview, payload| {
      if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
        if let Some(terminals) = webview.try_state::<services::terminal::Terminals>() {
          let terminals = terminals.inner().clone();
          std::thread::spawn(move || terminals.kill_all(None));
        }
      }
    })
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      // The core's text in the language Settings asks for, before it shows any.
      i18n::set_preference(services::store::get_settings().language.as_deref());
      let version = app.package_info().version.to_string();
      services::telemetry::init(telemetry_connection_string(app), version);

      // What Fabricator was started to open: Windows passes files and
      // `--app <key>` as arguments, and macOS may have handed files over
      // already. Started only to run apps, Fabricator's own window never opens.
      let cwd = std::env::current_dir().ok();
      let mut opened = services::apps::opened_in(std::env::args_os().skip(1), cwd.as_deref());
      opened.extend(EARLY_OPENED.lock().unwrap().take().unwrap_or_default());
      let apps_only = !opened.is_empty() && opened.iter().all(|o| !matches!(o, Opened::Project(_)));
      if !apps_only {
        commands::misc::open_main_window(app.handle())?;
      }
      open_requested(app.handle(), opened, false);

      // Watch for main-thread freezes (Parallels/VM hangs) and record them. The
      // monitor actively probes the main thread, so an idle (event-starved) loop
      // is never mistaken for a hang.
      services::watchdog::start(app.handle().clone());

      // Journal the local backends' problems that their supervisor only reports
      // in its status, so Help can see them (see commands::help::local_journal).
      commands::help::watch_local_backends(app.handle());

      // Start running local backends again when the Azure CLI's account
      // changes, so the app signs in, and reaches data, as the new account.
      services::local_backend::watch_azure_account(app.handle());

      // Start the Kaizen runs that are due (an experiment; idle while it's off).
      commands::kaizen::watch(app.handle());

      // Housekeeping nothing needs during startup runs off the main thread, so
      // the window and the first commands aren't kept waiting on the disk:
      //   - materialize Fabricator's product-scoped agent skills/instructions
      //     under app-data, which chat sessions inject (never into the repo);
      //   - trim old chat-session diagnostics, so the logs directory stays
      //     bounded (once per launch, so per-turn capture adds no pruning I/O);
      //   - remove retired app-data storage nothing reads anymore: the Design
      //     Studio experiment's drafts, receipts and imported assets, and the
      //     per-user npm cache earlier releases seeded from a cache bundled with
      //     the app (a no-op once they're gone);
      //   - delete the packages set aside for new projects that are out of
      //     use, and what setting them aside left behind when Fabricator
      //     stopped part way (last: a spare is tens of thousands of files);
      //   - delete what installing, updating or removing an installed app left
      //     when Fabricator stopped part way, the folders security checks of
      //     project and app files unpacked them into, and the copies publish
      //     pipelines worked in.
      std::thread::spawn(|| {
        services::agent_skills::ensure_materialized();
        services::diagnostics::prune();
        for (dir, what) in [
          (services::paths::retired_design_studio_dir(), "Design Studio data"),
          (services::paths::retired_npm_cache_dir(), "npm cache"),
        ] {
          if dir.is_dir() {
            if let Err(e) = std::fs::remove_dir_all(&dir) {
              log::warn!("failed to remove retired {what} at {}: {e}", dir.display());
            }
          }
        }
        services::new_project_cache::clean_up();
        services::exec::clean_up();
        services::apps::clean_up();
        commands::security::clean_up();
        commands::pipelines::clean_up();
      });

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      // misc
      commands::misc::ping,
      commands::misc::get_versions,
      commands::misc::open_external,
      commands::misc::open_logs,
      commands::misc::open_in_editor,
      commands::misc::window_reveal,
      commands::misc::relaunch,
      // diagnostics
      commands::diagnostics::diagnostics_export,
      commands::diagnostics::diagnostics_record,
      // updates
      commands::updates::update_check,
      commands::updates::update_download,
      commands::updates::update_install,
      commands::updates::update_waits_for,
      // settings
      commands::settings::settings_get,
      commands::settings::settings_set,
      commands::settings::settings_system_language,
      // your own API keys
      commands::byok::byok_status,
      commands::byok::byok_set_key,
      commands::byok::byok_connect,
      commands::byok::byok_refresh,
      commands::byok::byok_remove_key,
      commands::byok::byok_set_models,
      // MCP servers (experiment)
      commands::mcp::mcp_list,
      commands::mcp::mcp_save,
      commands::mcp::mcp_remove,
      commands::mcp::mcp_check,
      // tools made with Copilot (experiment)
      commands::tool_maker::tool_maker_make,
      commands::tool_maker::tool_maker_change,
      commands::tool_maker::tool_maker_cancel,
      commands::tool_maker::tool_maker_code,
      commands::tool_maker::tool_maker_undo,
      commands::tool_maker::tool_maker_reveal,
      commands::tool_maker::tool_maker_specs,
      commands::tool_maker::tool_maker_try,
      commands::tool_maker::tool_maker_export,
      commands::tool_maker::tool_maker_pick_import,
      commands::tool_maker::tool_maker_import,
      // training data (experiment)
      commands::training::training_summary,
      commands::training::training_ratings,
      commands::training::training_rate,
      commands::training::training_backfill,
      commands::training::training_backfill_cancel,
      commands::training::training_export,
      commands::training::training_delete_all,
      commands::training::training_open_folder,
      // doctor
      commands::doctor::doctor_check,
      commands::doctor::doctor_install,
      commands::doctor::doctor_install_all,
      // auth
      commands::auth::auth_status,
      commands::auth::auth_check,
      commands::auth::auth_login_copilot,
      commands::auth::auth_login_rayfin,
      commands::auth::auth_refresh_rayfin,
      commands::auth::auth_login_az,
      commands::auth::auth_logout_copilot,
      commands::auth::auth_logout_rayfin,
      commands::auth::auth_logout_az,
      // accounts (several Fabric and Azure CLI accounts)
      commands::accounts::fabric_accounts,
      commands::accounts::fabric_add_account,
      commands::accounts::fabric_use_account,
      commands::accounts::fabric_sign_out_account,
      commands::accounts::azure_accounts,
      commands::accounts::azure_use_account,
      commands::accounts::azure_sign_out_account,
      // GitHub accounts, repository providers and app selection
      commands::github::github_status,
      commands::github::github_login,
      commands::github::github_accounts,
      commands::github::github_add_account,
      commands::github::github_switch_account,
      commands::github::github_sign_out_account,
      commands::github::github_list_repos,
      commands::azure_repos::azure_list_repos,
      commands::repositories::repositories_clone,
      commands::repositories::repositories_clone_cancel,
      commands::repositories::projects_select_apps,
      commands::github_repo::github_owners,
      commands::github_repo::github_check_repo,
      commands::github_repo::github_create_repo,
      // team workspaces (experimental)
      commands::team::team_env_status,
      commands::team::team_github_signin,
      commands::team::team_owners,
      commands::team::team_repos,
      commands::team::team_capacities,
      commands::team::team_create,
      commands::team::team_resume_setup,
      commands::team::team_abandon_plan,
      commands::team::team_abandon_setup,
      commands::team::team_cancel,
      commands::team::team_join_options,
      commands::team::team_accept_invitation,
      commands::team::team_join,
      commands::team::team_detail,
      commands::team::team_leave,
      commands::team::team_delete,
      commands::team::team_open_project,
      commands::team::team_create_project,
      commands::team::team_move_project,
      commands::team::team_remove_project,
      commands::team::team_sync,
      commands::team::team_status,
      commands::team::team_update,
      commands::team::team_discard,
      commands::team::team_run_log,
      commands::team::team_publish,
      commands::team::team_review_requests,
      commands::team::team_approve,
      commands::team::team_members,
      commands::team::team_invite,
      commands::team::team_grant_fabric_access,
      commands::team::team_fabric_access,
      commands::team::team_revoke_fabric_access,
      commands::team::team_remove_member,
      commands::team::team_set_require_review,
      commands::team::team_health,
      commands::team::team_repair,
      commands::team::team_set_account,
      commands::team::team_runner,
      commands::team::team_set_runner,
      commands::team::team_map,
      commands::team::team_activity,
      commands::team::team_diff,
      commands::team::team_resources,
      commands::team::team_diagnose,
      // fabric
      commands::fabric::fabric_workspaces,
      commands::fabric::fabric_capacities,
      commands::fabric::fabric_create_workspace,
      commands::fabric::fabric_delete_apps,
      commands::fabric::fabric_semantic_model_schema,
      commands::fabric::fabric_project_semantic_models,
      commands::fabric::fabric_share_app,
      commands::fabric::fabric_directory_search,
      commands::fabric::fabric_list_workspace_models,
      commands::fabric::fabric_list_workspace_data,
      commands::fabric::fabric_check_deploy_target,
      commands::foundry::foundry_resources,
      commands::foundry::foundry_deployments,
      commands::foundry::foundry_access,
      commands::foundry::foundry_grant,
      commands::foundry::foundry_try,
      commands::foundry::foundry_use_key,
      commands::foundry::foundry_publish_key,
      // app gallery
      commands::gallery::gallery_list,
      commands::gallery::gallery_status,
      commands::gallery::gallery_describe,
      // ask your apps (experimental)
      commands::ask::ask_index_list,
      commands::ask::ask_index_put,
      commands::ask::ask_ask,
      commands::ask::ask_cancel,
      commands::ask::ask_approve,
      commands::ask::ask_history_load,
      commands::ask::ask_history_save,
      commands::ask::ask_history_clear,
      commands::ask::ask_media_open,
      commands::ask::ask_files_pick,
      commands::ask::ask_files_add,
      commands::ask::ask_files_add_bytes,
      commands::ask::ask_files_prepare,
      commands::ask::ask_files_remove,
      // projects
      commands::projects::projects_state,
      commands::projects::projects_check_name,
      commands::projects::projects_community_templates,
      commands::projects::projects_rayfin_lines,
      commands::projects::projects_pick_folder,
      commands::projects::projects_check_location,
      commands::projects::projects_create_location,
      commands::projects::projects_pick_workspace_root,
      commands::projects::projects_set_workspace_root,
      commands::projects::projects_create,
      commands::projects::projects_open,
      commands::projects::projects_prepare_dependencies,
      commands::projects::projects_set_active,
      commands::projects::projects_set_pinned,
      commands::projects::projects_reveal,
      commands::projects::projects_thumbnail_save,
      commands::projects::projects_thumbnails,
      commands::projects::projects_rename,
      commands::projects::projects_relocate,
      commands::projects::projects_set_workspace,
      commands::projects::projects_set_preview_mode,
      commands::projects::projects_remove,
      commands::export::projects_export_preview,
      commands::export::projects_export,
      commands::export::projects_export_app,
      commands::export::projects_export_stop,
      commands::export::projects_export_reveal,
      commands::export::projects_import_pick,
      commands::export::projects_import_inspect,
      commands::export::projects_import,
      commands::security::security_check,
      commands::security::security_check_cancel,
      commands::export::projects_opened_exports,
      // apps installed from .rayfin files
      commands::apps::apps_window,
      commands::apps::apps_install,
      commands::apps::apps_run,
      commands::apps::apps_logs,
      commands::apps::apps_close,
      commands::apps::apps_list,
      commands::apps::apps_open,
      commands::apps::apps_remove,
      commands::projects::projects_git_status,
      commands::projects::projects_git_commit,
      commands::commit_message::projects_git_message,
      commands::projects::projects_git_before_turn,
      commands::projects::projects_git_save_turn,
      commands::projects::projects_git_stopped_turn,
      commands::projects::projects_git_undo_turn,
      commands::projects::projects_git_head,
      commands::projects::projects_git_blueprint,
      commands::projects::projects_git_log,
      commands::projects::projects_git_changes,
      commands::projects::projects_git_file_diff,
      commands::projects::projects_git_compare_changes,
      commands::projects::projects_git_compare_file_diff,
      commands::projects::projects_git_file_log,
      commands::projects::projects_git_revert,
      commands::projects::projects_git_remote_status,
      commands::projects::projects_git_divergence,
      commands::projects::projects_git_pull,
      commands::projects::projects_git_push,
      commands::projects::projects_git_branches,
      commands::projects::projects_git_switch,
      commands::projects::projects_git_merge_latest,
      commands::projects::projects_git_finish_merge,
      commands::projects::projects_git_abort_merge,
      commands::projects::projects_files_tree,
      commands::projects::projects_files_read,
      commands::projects::projects_files_list_dir,
      // rayfin versions
      commands::rayfin_version::rayfin_versions,
      commands::rayfin_version::rayfin_latest,
      // skills
      commands::skills::skills_list,
      commands::skills::skills_set,
      commands::skills::skills_source,
      // custom-skill library
      commands::custom_skills::custom_skills_list,
      commands::custom_skills::custom_skills_source,
      commands::custom_skills::custom_skills_save,
      commands::custom_skills::custom_skills_pick_folder_preview,
      commands::custom_skills::custom_skills_pick_file_preview,
      commands::custom_skills::custom_skills_add_from_path,
      commands::custom_skills::custom_skills_promote,
      commands::custom_skills::custom_skills_remove,
      // function secrets
      commands::secrets::secrets_list,
      commands::secrets::secrets_set,
      commands::secrets::secrets_delete,
      commands::secrets::secrets_declare,
      // advisor
      commands::advisor::advisor_collect,
      commands::advisor::advisor_run,
      commands::advisor::advisor_cancel,
      commands::advisor::advisor_load,
      commands::advisor::advisor_save_state,
      commands::advisor::advisor_explain,
      commands::advisor::advisor_explain_cancel,
      commands::advisor::advisor_verify,
      commands::advisor::advisor_verify_cancel,
      // kaizen (experimental)
      commands::kaizen::kaizen_load,
      commands::kaizen::kaizen_save,
      commands::kaizen::kaizen_run,
      commands::kaizen::kaizen_cancel,
      commands::kaizen::kaizen_mark,
      commands::kaizen::kaizen_seen,
      // help assistant
      commands::help::help_ask,
      commands::help::help_cancel,
      commands::help::help_grounding,
      commands::help::help_history_clear,
      commands::help::help_history_load,
      commands::help::help_history_save,
      commands::help::help_pick_paths,
      commands::help::help_prepare,
      // chat
      commands::chat::chat_send,
      commands::chat::chat_steer,
      commands::chat::chat_cancel,
      commands::chat::chat_reset,
      commands::chat::chat_resolve_plan,
      commands::chat::chat_resolve_question,
      commands::chat::chat_resolve_supporting_review,
      commands::chat::chat_supporting_allowed,
      commands::chat::chat_allow_supporting,
      commands::chat::chat_export_plan,
      commands::chat::chat_pick_paths,
      commands::chat::chat_inspect_paths,
      commands::chat::chat_history,
      commands::chat::chat_save_history,
      commands::chat::chat_set_options,
      commands::chat::chat_set_plugin,
      commands::chat::chat_models,
      commands::chat::chat_auto_tiers,
      commands::chat::chat_usage,
      commands::chat::chat_quota,
      // supporting items
      commands::supporting_items::supporting_items_list,
      commands::supporting_items::supporting_items_workspaces,
      commands::supporting_items::supporting_items_capacities,
      commands::supporting_items::supporting_items_create_workspace,
      commands::supporting_items::supporting_items_schema,
      commands::supporting_items::supporting_items_fabric,
      commands::supporting_items::supporting_items_delete,
      commands::supporting_items::supporting_items_delete_all,
      // suggestions
      commands::suggest::chat_suggest,
      commands::suggest::chat_suggest_cancel,
      // screenshot
      commands::screenshot::screenshot_save,
      commands::screenshot::screenshot_read,
      commands::screenshot::screenshot_cleanup,
      // deploy
      commands::deploy::deploy_run,
      commands::deploy::deploy_status,
      commands::deploy::deploy_has_changes,
      commands::deploy::deploy_pending,
      commands::deploy::deploy_list,
      commands::deploy::deploy_switch,
      commands::deploy::deploy_remove,
      commands::deploy::deploy_set_name,
      commands::deploy::deploy_reconcile,
      commands::pipelines::pipeline_index,
      commands::pipelines::pipeline_unfinished,
      commands::pipelines::pipeline_activity,
      commands::pipelines::pipeline_look,
      commands::pipelines::pipeline_changed,
      commands::pipelines::pipeline_catalog,
      commands::pipelines::pipeline_workspaces,
      commands::pipelines::pipeline_workspace_apps,
      commands::pipelines::pipeline_select,
      commands::pipelines::pipeline_start_over,
      commands::pipelines::draft::pipeline_draft,
      commands::pipelines::draft::pipeline_cancel_draft,
      commands::pipelines::pipeline_save,
      commands::pipelines::pipeline_remove,
      commands::pipelines::pipeline_review,
      commands::pipelines::pipeline_start,
      commands::pipelines::pipeline_action,

            services::dev_server::dev_start,
            services::dev_server::dev_stop,
            services::dev_server::dev_supported_cmd,
            services::dev_server::dev_port_plan,
            services::dev_server::dev_free_port,
            services::dev_server::dev_register_port,
      // preview
      services::preview::preview_show_url,
      services::preview::preview_preload,
      services::preview::preview_navigate,
      services::preview::preview_set_bounds,
      services::preview::preview_hide,
      services::preview::preview_suppress,
      services::preview::preview_reload,
      services::preview::preview_back,
      services::preview::preview_forward,
      services::preview::preview_capture,
      services::preview::preview_still,
      services::preview::preview_pick_set,
      services::preview::preview_pick_poll,
      services::preview::preview_pick_command,
      services::preview::preview_release_focus,
      // the app gallery's quick look
      services::quicklook::quicklook_show,
      services::quicklook::quicklook_set_bounds,
      services::quicklook::quicklook_close,
      commands::pick::pick_locate,
      // local backend (rayfin-local)
      commands::local::local_start,
      commands::local::local_stop,
      commands::local::local_restart,
      commands::local::local_status,
      commands::local::local_logs,
      commands::local::local_reload,
      commands::local::local_reset_data,
      commands::local::local_users,
      commands::local::local_add_user,
      commands::local::local_delete_user,
      commands::local::local_identity,
      commands::local::local_set_identity,
      commands::local::local_entities,
      commands::local::local_rows,
      commands::local::local_clear_rows,
      commands::local::local_storage,
      commands::local::local_files,
      commands::local::local_file,
      commands::local::local_save_file,
      commands::local::local_delete_file,
      commands::local::local_clear_files,
      commands::local::local_seed,
      commands::local::local_load_seed,
      commands::local::local_save_seed,
      commands::local::local_secrets,
      commands::local::local_set_secret,
      commands::local::local_delete_secret,
      commands::local::local_stop_external,
      commands::local::local_install_packages,
      commands::local::local_reinstall_packages,
      commands::local::local_report_fallback,
      // Preview as: clear the local preview's site data and reload it
      services::preview::preview_reset_site_data,
      // the project terminal
      commands::terminal::terminal_shells,
      commands::terminal::terminal_spawn,
      commands::terminal::terminal_write,
      commands::terminal::terminal_resize,
      commands::terminal::terminal_pause,
      commands::terminal::terminal_kill,
      commands::terminal::terminal_kill_all,
    ])
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|app, event| {
      services::watchdog::beat();
      // macOS hands Fabricator the files opened with it as events, at launch
      // (possibly before `setup`) and while it runs.
      #[cfg(target_os = "macos")]
      {
        if let tauri::RunEvent::Opened { urls } = &event {
          let files = urls.iter().filter_map(|url| url.to_file_path().ok());
          let opened = services::apps::opened_in(files, None);
          if !hold_early(&opened) {
            open_requested(app, opened, false);
          }
        }
        // The Dock icon was clicked: show Fabricator's own window when it's
        // closed, or when nothing of Fabricator's shows.
        if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
          if !has_visible_windows || app.get_window("main").is_none() {
            commands::misc::bring_forward(app);
          }
        }
      }
      // Kill any live Vite dev servers when the app exits so they never orphan.
      if let tauri::RunEvent::Exit = event {
        services::dev_server::kill_all(app);
        services::local_backend::kill_all(app);
        services::apps::kill_all(app);
        commands::pipelines::leave_all();
        if let Some(terminals) = app.try_state::<services::terminal::Terminals>() {
          terminals.kill_all(None);
        }
      }
    });
}

#[cfg(test)]
mod tests {
  use super::*;

  /// A command line as Windows gives Fabricator one: the program, then `args`.
  fn command_line(args: &[&str]) -> Vec<std::ffi::OsString> {
    std::iter::once(r"C:\Program Files\Rayfin Fabricator\Rayfin Fabricator.exe")
      .chain(args.iter().copied())
      .map(Into::into)
      .collect()
  }

  #[test]
  fn a_plain_later_launch_opens_another_window_or_fabricators_own() {
    assert_eq!(later_launch(&command_line(&[]), None, true), LaterLaunch::AnotherWindow);
    assert_eq!(later_launch(&command_line(&["--unknown"]), None, true), LaterLaunch::AnotherWindow);
    // Running only installed apps, Fabricator shows its own window instead.
    assert_eq!(later_launch(&command_line(&[]), None, false), LaterLaunch::ShowWindow);
  }

  #[test]
  fn another_window_is_never_handed_back() {
    // The window started for a plain launch skips the handoff...
    let started = command_line(&ANOTHER_WINDOW_ARGS);
    assert!(is_another_window(&started));
    // ...and were it handed over anyway, nothing starts again.
    assert_eq!(later_launch(&started, None, true), LaterLaunch::Ignore);
    assert!(!is_another_window(&command_line(&[])));
    let with_more: Vec<&str> = ANOTHER_WINDOW_ARGS.iter().copied().chain(["--app", "notes-1a2b3c4d"]).collect();
    assert!(!is_another_window(&command_line(&with_more)));
  }

  #[test]
  fn an_installed_apps_shortcut_still_goes_to_the_running_fabricator() {
    assert_eq!(
      later_launch(&command_line(&["--app", "notes-1a2b3c4d"]), None, true),
      LaterLaunch::Open(vec![Opened::App("notes-1a2b3c4d".into())])
    );
  }
  #[test]
  fn defaults_rayfin_encryption_fallback_on_when_unset() {
    // Regression for #17: with no inherited value the CLI would abort on
    // keychain-less machines, so we must default the fallback on.
    assert_eq!(rayfin_encryption_fallback_value(None), Some("true"));
  }

  #[test]
  fn respects_an_explicit_rayfin_encryption_fallback_override() {
    // A value the user set deliberately (either direction) is left untouched.
    assert_eq!(rayfin_encryption_fallback_value(Some("true")), None);
    assert_eq!(rayfin_encryption_fallback_value(Some("false")), None);
    assert_eq!(rayfin_encryption_fallback_value(Some("")), None);
  }
}
