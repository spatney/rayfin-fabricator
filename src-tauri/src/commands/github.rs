//! GitHub integration for "Open existing… → Clone from GitHub". Everything is
//! driven through the optional `gh` CLI (GitHub CLI), resolved on `PATH` by the
//! shared [`exec`] runner. When `gh` is missing the doctor offers to install it
//! (see `commands::doctor`); until then these commands report `gh_installed:false`
//! / a friendly error rather than failing hard.
//!
//! `gh auth login --web` can't be driven headlessly (it needs a real TTY), so
//! [`github_login`] launches the user's terminal running it and the renderer
//! polls [`github_status`] until sign-in is detected.

use std::path::Path;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Deserialize;
use tauri::AppHandle;

use crate::commands::util::is_rayfin_project;
use crate::services::emit::proc_streamer;
use crate::services::exec::{self, OnData, RunOptions, Stream};
use crate::services::store;
use crate::services::team::gh;
use crate::types::{
  GithubAccount, GithubAccountsResult, GithubRepo, GithubReposResult, GithubStatus, ProcResult, ProjectActionResult,
};

/// Streaming channel for `gh repo clone` output (matches `IpcChannels.githubClone` consumer).
const CLONE_CHANNEL: &str = "clone:project";

/// The `--json` fields we request from `gh repo list` (kept in sync with [`RawRepo`]).
const REPO_LIST_FIELDS: &str =
  "nameWithOwner,name,description,visibility,updatedAt,url,isPrivate,isFork,primaryLanguage";

const AUTH_PROBE_ARGS: &[&str] =
  &["api", "--hostname", "github.com", "user", "--jq", ".login // empty"];

pub(crate) fn gh_options(timeout_ms: u64) -> RunOptions {
  gh_options_for(gh::DEFAULT_HOST, timeout_ms)
}

/// [`gh_options`] for a command aimed at `host` (github.com or a `<name>.ghe.com`
/// enterprise host).
pub(crate) fn gh_options_for(host: &str, timeout_ms: u64) -> RunOptions {
  RunOptions {
    env: vec![
      ("GH_HOST".into(), host.into()),
      ("GH_PROMPT_DISABLED".into(), "1".into()),
      ("GIT_TERMINAL_PROMPT".into(), "0".into()),
      ("GCM_INTERACTIVE".into(), "Never".into()),
    ],
    // Desktop launches can inherit automation tokens from their parent process.
    // gh gives these variables precedence over the credential store, so a stale
    // token would make browser login succeed in Terminal while every app probe
    // kept testing the old token forever.
    env_remove: vec!["GH_TOKEN".into(), "GITHUB_TOKEN".into()],
    timeout_ms: Some(timeout_ms),
    ..Default::default()
  }
}

fn err(msg: impl Into<String>) -> ProjectActionResult {
  ProjectActionResult {
    ok: false,
    error: Some(msg.into()),
    project: None,
  }
}

fn say(on: &OnData, msg: &str) {
  on(Stream::Stdout, msg);
}

/* --------------------------------- status --------------------------------- */

static AUTH_USER_RE: Lazy<Regex> =
  Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$").unwrap());

fn status_from_result(res: &exec::RunResult) -> GithubStatus {
  let login = res.stdout.trim();
  let signed_in = res.ok && !res.not_found && AUTH_USER_RE.is_match(login);
  GithubStatus {
    gh_installed: !res.not_found,
    signed_in,
    user: signed_in.then(|| login.to_string()),
  }
}

/// Verify the active github.com credential with a read-only API request.
/// `gh auth status` can describe a different host or an inactive account.
#[tauri::command]
pub async fn github_status() -> GithubStatus {
  let res = exec::run("gh", AUTH_PROBE_ARGS, gh_options(20_000)).await;
  status_from_result(&res)
}

/* -------------------------------- accounts -------------------------------- */

/// Every account the GitHub CLI is signed in to, on github.com and on GitHub
/// Enterprise (`<name>.ghe.com`) hosts: github.com's first, each host's active
/// account first.
#[tauri::command]
pub async fn github_accounts() -> GithubAccountsResult {
  match gh::all_accounts().await {
    Ok(list) => GithubAccountsResult {
      gh_installed: true,
      accounts: list
        .into_iter()
        .map(|a| GithubAccount {
          id: gh::account_ref(&a.login, &a.host),
          login: a.login,
          host: a.host,
          active: a.active,
          signed_in: a.signed_in,
        })
        .collect(),
      error: None,
    },
    Err(e) => GithubAccountsResult {
      gh_installed: !e.missing_cli,
      accounts: Vec::new(),
      error: (!e.missing_cli).then(|| e.describe(&t!("commands.github.cantListAccounts"))),
    },
  }
}

/// The terminal command that signs in to another account on `host` (already
/// checked with [`gh::is_host`]). `gh auth login` makes the new account active
/// on its host, so that host's previous one is switched back afterwards — even
/// when sign-in is cancelled — and adding an account never changes which one
/// the terminal and Clone from GitHub use.
fn add_account_command(host: &str, active: Option<&str>, windows: bool) -> String {
  // On Windows the terminal starts without GH_TOKEN and GITHUB_TOKEN (see
  // `launch_in_terminal`); elsewhere the shell unsets them.
  let (clear, always) = if windows { ("", " & ") } else { ("unset GH_TOKEN GITHUB_TOKEN; ", "; ") };
  let mut cmd = format!("{clear}gh auth login --web --git-protocol https --hostname {host}");
  if let Some(login) = active {
    cmd.push_str(always);
    cmd.push_str(&format!("gh auth switch --hostname {host} --user {login}"));
  }
  cmd
}

/// Open a terminal to sign in to another GitHub account, on github.com or, with
/// `host`, a GitHub Enterprise (`<name>.ghe.com`) host; the renderer polls
/// [`github_accounts`] to see it arrive.
#[tauri::command]
pub async fn github_add_account(host: Option<String>) -> ProcResult {
  if which::which("gh").is_err() {
    return ProcResult {
      ok: false,
      exit_code: None,
      error: Some(t!("commands.github.ghMissingSetup")),
    };
  }
  let host = match host.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
    None => gh::DEFAULT_HOST.to_string(),
    Some(input) => match gh::normalize_host(input) {
      Some(host) => host,
      None => {
        return ProcResult { ok: false, exit_code: None, error: Some(t!("commands.github.notGithubHost", host = input)) }
      }
    },
  };
  let active = gh::accounts_on(&host)
    .await
    .ok()
    .and_then(|list| list.into_iter().find(|a| a.active))
    .map(|a| a.login)
    .filter(|login| gh::is_login(login));
  crate::commands::team::forget_viewer();
  let cmd = add_account_command(&host, active.as_deref(), cfg!(target_os = "windows"));
  let ok = launch_in_terminal(&cmd);
  ProcResult {
    ok,
    exit_code: None,
    error: (!ok).then(|| t!("commands.github.cantOpenTerminal", command = cmd)),
  }
}

/// The login and host of an account reference (`login` or `login@host`).
fn checked_login(account: &str) -> Result<(String, String), ProcResult> {
  gh::split_account(account).ok_or_else(|| ProcResult {
    ok: false,
    exit_code: None,
    error: Some(t!("commands.github.notAccountName", login = account.trim())),
  })
}

/// Make `login` (`login@host` for a GitHub Enterprise account) the GitHub CLI's
/// active account on its host (what Clone from GitHub and the terminal use on
/// github.com). Team workspaces keep the account they remember.
#[tauri::command]
pub async fn github_switch_account(login: String) -> ProcResult {
  let (login, host) = match checked_login(&login) {
    Ok(account) => account,
    Err(failure) => return failure,
  };
  let login = login.as_str();
  let res = exec::run(
    "gh",
    &["auth", "switch", "--hostname", &host, "--user", login],
    gh_options_for(&host, 20_000),
  )
  .await;
  crate::commands::team::forget_viewer();
  ProcResult {
    ok: res.ok,
    exit_code: res.exit_code,
    error: (!res.ok).then(|| command_error(&t!("commands.github.cantSwitch", login = login), &res)),
  }
}

/// Remove `login`'s (`login@host`'s) sign-in from the GitHub CLI on this computer.
#[tauri::command]
pub async fn github_sign_out_account(login: String) -> ProcResult {
  let (login, host) = match checked_login(&login) {
    Ok(account) => account,
    Err(failure) => return failure,
  };
  let login = login.as_str();
  let res = exec::run(
    "gh",
    &["auth", "logout", "--hostname", &host, "--user", login],
    gh_options_for(&host, 30_000),
  )
  .await;
  crate::commands::team::forget_viewer();
  gh::forget_tokens();
  ProcResult {
    ok: res.ok,
    exit_code: res.exit_code,
    error: (!res.ok).then(|| command_error(&t!("commands.github.cantSignOut", login = login), &res)),
  }
}

/* ---------------------------------- login --------------------------------- */

/// The `gh auth login` invocation used in the launched terminal — the web/device
/// flow, with the git protocol pinned so gh doesn't prompt for it. On Windows
/// the terminal starts without GH_TOKEN and GITHUB_TOKEN (see `launch_in_terminal`).
#[cfg(target_os = "windows")]
const LOGIN_CMD: &str = "gh auth login --web --git-protocol https --hostname github.com";

#[cfg(not(target_os = "windows"))]
const LOGIN_CMD: &str =
  "env -u GH_TOKEN -u GITHUB_TOKEN gh auth login --web --git-protocol https --hostname github.com";

/// Launch the user's terminal running `gh auth login --web` (browser + one-time
/// code). Returns `ok:false` when `gh` isn't installed or the terminal couldn't
/// be spawned; the renderer then polls [`github_status`] to detect completion.
#[tauri::command]
pub fn github_login() -> ProcResult {
  if which::which("gh").is_err() {
    return ProcResult {
      ok: false,
      exit_code: None,
      error: Some(t!("commands.github.ghMissingPath")),
    };
  }
  let ok = launch_login_terminal();
  ProcResult {
    ok,
    exit_code: None,
    error: (!ok).then(|| t!("commands.github.cantOpenLoginTerminal")),
  }
}

fn launch_login_terminal() -> bool {
  launch_in_terminal(LOGIN_CMD)
}

/// Open a visible terminal running `cmd` (a `cmd.exe` command line on Windows,
/// a shell command elsewhere), for interactive CLI sign-ins.
#[cfg(target_os = "windows")]
pub(crate) fn launch_in_terminal(cmd: &str) -> bool {
  crate::services::rayfin_telemetry::for_user_program(&mut windows_terminal(cmd)).spawn().is_ok()
}

/// `start "" cmd /K <cmd>` opens a fresh console window that stays open (so the
/// user can read the one-time code and any errors). No CREATE_NO_WINDOW here —
/// we want the window to be visible. What the user runs in it isn't Fabricator's.
#[cfg(target_os = "windows")]
fn windows_terminal(cmd: &str) -> std::process::Command {
  let mut terminal = std::process::Command::new("cmd");
  terminal.args(["/C", "start", "", "cmd", "/K", cmd]);
  // A token in either stops `gh auth login` ("The value of the GH_TOKEN
  // environment variable is being used for authentication"). cmd.exe can't be
  // told to unset them: Rust quotes `cmd` as C programs read it, and cmd.exe
  // takes `set \"GH_TOKEN=\"` literally. So the terminal starts without them.
  terminal.env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN");
  terminal
}

#[cfg(target_os = "macos")]
pub(crate) fn launch_in_terminal(cmd: &str) -> bool {
  let script = format!("tell application \"Terminal\" to do script \"{cmd}\"");
  std::process::Command::new("osascript")
    .args([
      "-e",
      &script,
      "-e",
      "tell application \"Terminal\" to activate",
    ])
    .spawn()
    .is_ok()
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub(crate) fn launch_in_terminal(cmd: &str) -> bool {
  // Best-effort on Linux (not a shipped target): try a common terminal emulator.
  let mut terminal = std::process::Command::new("x-terminal-emulator");
  terminal.args(["-e", "sh", "-c", &format!("{cmd}; exec sh")]);
  crate::services::rayfin_telemetry::for_user_program(&mut terminal).spawn().is_ok()
}

/* --------------------------------- list ----------------------------------- */

static AUTH_FAILURE_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)\bHTTP[ /:]*(?:401)\b|\bbad credentials\b|\brequires authentication\b|\bauthentication (?:failed|required)\b|\bgh auth login\b|\binvalid (?:oauth |authentication )?token\b").unwrap()
});

fn command_error(operation: &str, res: &exec::RunResult) -> String {
  if res.exit_code == Some(4) || AUTH_FAILURE_RE.is_match(&res.stderr) {
    return t!("commands.github.authExpired", operation = operation);
  }
  let detail = res.stderr.trim();
  if detail.is_empty() {
    t!("commands.github.exitCode", operation = operation, code = res.exit_code.map(|code| code.to_string()).unwrap_or_else(|| t!("commands.shared.unknown")))
  } else {
    format!("{operation}: {detail}")
  }
}

#[derive(Deserialize)]
struct RawLang {
  name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRepo {
  name_with_owner: String,
  name: String,
  #[serde(default)]
  description: Option<String>,
  #[serde(default)]
  visibility: Option<String>,
  #[serde(default)]
  updated_at: Option<String>,
  #[serde(default)]
  url: Option<String>,
  #[serde(default)]
  is_private: bool,
  #[serde(default)]
  is_fork: bool,
  #[serde(default)]
  primary_language: Option<RawLang>,
}

/// Parse `gh repo list --json …` output into [`GithubRepo`]s. `description` is
/// normalized so empty strings become `None`, and `primaryLanguage` (a nullable
/// `{name}` object) is flattened to its name.
fn parse_repos_json(stdout: &str) -> Result<Vec<GithubRepo>, String> {
  let raw: Vec<RawRepo> = serde_json::from_str(stdout.trim())
    .map_err(|e| t!("commands.github.cantReadRepoList", error = e))?;
  Ok(
    raw
      .into_iter()
      .map(|r| GithubRepo {
        name_with_owner: r.name_with_owner,
        name: r.name,
        description: r.description.filter(|d| !d.trim().is_empty()),
        visibility: r.visibility,
        updated_at: r.updated_at,
        url: r.url,
        is_private: r.is_private,
        is_fork: r.is_fork,
        primary_language: r.primary_language.and_then(|l| l.name),
      })
      .collect(),
  )
}

/// List the signed-in user's repositories (most-recent first, capped at 200).
#[tauri::command]
pub async fn github_list_repos() -> GithubReposResult {
  let res = exec::run(
    "gh",
    &["repo", "list", "--json", REPO_LIST_FIELDS, "--limit", "200"],
    gh_options(30_000),
  )
  .await;
  if res.not_found {
    return GithubReposResult {
      ok: false,
      error: Some(t!("commands.github.ghMissingBrowse")),
      repos: vec![],
    };
  }
  if !res.ok {
    return GithubReposResult {
      ok: false,
      error: Some(command_error(&t!("commands.github.cantListRepos"), &res)),
      repos: vec![],
    };
  }
  match parse_repos_json(&res.stdout) {
    Ok(repos) => GithubReposResult {
      ok: true,
      error: None,
      repos,
    },
    Err(e) => GithubReposResult {
      ok: false,
      error: Some(e),
      repos: vec![],
    },
  }
}

/* --------------------------------- clone ---------------------------------- */

/// Accept only github.com repositories, never credentials or arbitrary hosts.
static GH_URL_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(r"(?i)^(?:https://github\.com(?::443)?/|git@github\.com:|ssh://git@github\.com/)?([a-z0-9][a-z0-9_-]{0,254})/([a-z0-9_.-]{1,100}?)(?:\.git)?/?(?:[#?].*)?$").unwrap()
});

/// Reject anything that isn't a safe single path segment (no separators / dot dirs).
fn sanitize_repo_name(name: &str) -> Option<String> {
  let n = name.trim();
  if n.is_empty() || n == "." || n == ".." || n.eq_ignore_ascii_case(".git") || n.ends_with('.') || n.contains('/') || n.contains('\\') {
    return None;
  }
  let stem = n.split('.').next()?.to_ascii_uppercase();
  if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || (stem.len() == 4
      && (stem.starts_with("COM") || stem.starts_with("LPT"))
      && matches!(stem.as_bytes()[3], b'1'..=b'9'))
  {
    return None;
  }
  Some(n.to_string())
}

/// Normalize URL/SSH/shorthand inputs to HTTPS so clone uses the same gh
/// credential as the status and repository-list probes, not a separate SSH key.
fn clone_target(input: &str) -> Option<(String, String)> {
  let caps = GH_URL_RE.captures(input.trim())?;
  let owner = caps.get(1)?.as_str();
  let name = sanitize_repo_name(caps.get(2)?.as_str())?;
  Some((format!("https://github.com/{owner}/{name}.git"), name))
}

/// Clone a repository (`owner/name` or a GitHub URL) into the workspace root,
/// install its dependencies (`npm install`, also in the functions folder when it
/// has its own), then register + open it. Enforces the
/// Rayfin-project requirement: a clone that isn't a Rayfin project is removed and
/// reported as an error. A dependency-install failure keeps the clone on disk (so
/// the user can finish it manually) and is reported. Streams output on the
/// `clone:project` channel.
#[tauri::command]
pub async fn github_clone(app: AppHandle, input: String) -> ProjectActionResult {
  let on = proc_streamer(&app, CLONE_CHANNEL);

  let Some((repository, target_name)) = clone_target(&input) else {
    return err(t!("commands.github.enterRepository"));
  };

  let root = store::get_state().workspace_root;
  if !Path::new(&root).exists() {
    if let Err(e) = std::fs::create_dir_all(&root) {
      return err(t!("commands.github.cantCreateWorkspaceFolder", error = e));
    }
  }
  let dir = Path::new(&root).join(&target_name);
  if dir.exists() {
    return err(t!("commands.github.folderExists", name = target_name));
  }
  let dir_str = dir.to_string_lossy().to_string();

  say(&on, &format!("Cloning {repository} …\n"));
  let res = exec::run(
    "gh",
    &["repo", "clone", &repository, &dir_str],
    RunOptions {
      cwd: Some(Path::new(&root).to_path_buf()),
      on_data: Some(on.clone()),
      ..gh_options(300_000)
    },
  )
  .await;

  if res.not_found {
    return err(t!("commands.github.ghMissingClone"));
  }
  if !res.ok {
    // Remove any partial checkout so a retry starts clean (dir didn't exist before).
    let _ = std::fs::remove_dir_all(&dir);
    return err(command_error(&t!("commands.github.cloneFailed"), &res));
  }

  say(&on, "\nVerifying Rayfin project…\n");
  if !is_rayfin_project(&dir_str) {
    // Not a Rayfin app — discard the fresh clone and report it.
    let _ = std::fs::remove_dir_all(&dir);
    return err(t!("commands.github.notRayfin"));
  }

  // A fresh clone has no node_modules; install deps now so preview/deploy work.
  say(&on, "\nInstalling dependencies (npm install)…\n");
  let install = exec::npm_install(
    &["install"],
    RunOptions {
      cwd: Some(dir.clone()),
      on_data: Some(on.clone()),
      timeout_ms: Some(600_000),
      ..Default::default()
    },
  )
  .await;
  if install.not_found {
    // Keep the clone: this is a missing prerequisite (Node/npm), not a bad repo.
    return err(t!("commands.github.npmMissing", path = dir_str));
  }
  if !install.ok {
    // Keep the clone: the checkout is valid and re-cloning is wasteful (a dep
    // failure is often a transient registry/policy issue). Point the user at
    // finishing the install manually, then opening the folder.
    return err(match exec::npm_error_summary(&install) {
      Some(cause) => t!("commands.github.installFailed", path = dir_str, cause = cause.trim_end_matches('.')),
      None => {
        let code = install.exit_code.map(|c| c.to_string()).unwrap_or_else(|| t!("commands.shared.unknown"));
        t!("commands.github.installExited", path = dir_str, code = code)
      }
    });
  }
  // The functions folder may have its own packages that the root install skips.
  // Opening the app tries again, so a failure here doesn't stop it.
  if let Err(e) = crate::commands::projects_impl::ensure_functions_dependencies(&dir, Some(on.clone())).await {
    say(&on, &format!("\n⚠️ {e}\n{}\n", t!("commands.shared.retryOnOpen")));
  }

  say(&on, "\n✅ Cloned and dependencies installed. Opening…\n");
  crate::commands::projects_impl::open_project(dir_str).await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn status_requires_a_verified_api_identity() {
    let mut res = exec::RunResult {
      ok: true,
      exit_code: Some(0),
      stdout: "octocat\n".into(),
      stderr: String::new(),
      not_found: false,
    };
    assert!(status_from_result(&res).signed_in);
    assert_eq!(status_from_result(&res).user.as_deref(), Some("octocat"));
    res.stdout = "octocat_managed\n".into();
    assert!(status_from_result(&res).signed_in);
    assert_eq!(status_from_result(&res).user.as_deref(), Some("octocat_managed"));
    for text in ["", "Logged in to github.example account octocat", "octo cat", "-octocat"] {
      res.stdout = text.into();
      assert!(!status_from_result(&res).signed_in);
    }
    res.stdout = "octocat".into();
    res.ok = false;
    assert!(!status_from_result(&res).signed_in);
    assert!(status_from_result(&res).user.is_none());
    res.not_found = true;
    assert!(!status_from_result(&res).gh_installed);
  }

  #[test]
  fn adding_an_account_keeps_the_default_account_active() {
    assert_eq!(
      add_account_command("contoso.ghe.com", Some("octo_c"), false),
      "unset GH_TOKEN GITHUB_TOKEN; gh auth login --web --git-protocol https --hostname contoso.ghe.com; gh auth switch --hostname contoso.ghe.com --user octo_c"
    );
    assert_eq!(
      add_account_command("github.com", Some("octo"), true),
      "gh auth login --web --git-protocol https --hostname github.com & gh auth switch --hostname github.com --user octo"
    );
    assert_eq!(
      add_account_command("github.com", Some("octo"), false),
      "unset GH_TOKEN GITHUB_TOKEN; gh auth login --web --git-protocol https --hostname github.com; gh auth switch --hostname github.com --user octo"
    );
    // The first account has nothing to switch back to.
    assert_eq!(
      add_account_command("github.com", None, false),
      "unset GH_TOKEN GITHUB_TOKEN; gh auth login --web --git-protocol https --hostname github.com"
    );
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn the_windows_sign_in_terminal_starts_without_github_tokens() {
    // The command line can't clear them, and `gh auth login` won't sign in while
    // either is set.
    let terminal = windows_terminal(LOGIN_CMD);
    let removed: Vec<_> = terminal.get_envs().filter(|(_, value)| value.is_none()).map(|(key, _)| key).collect();
    assert!(removed.contains(&std::ffi::OsStr::new("GH_TOKEN")), "{removed:?}");
    assert!(removed.contains(&std::ffi::OsStr::new("GITHUB_TOKEN")), "{removed:?}");
  }

  #[test]
  fn account_commands_reject_names_that_are_not_logins() {
    for bad in ["", "  ", "octo; rm -rf", "-octo", "octo cat", "octo&calc", "octo@evil.com", "octo@contoso.ghe.com; calc"] {
      let failure = checked_login(bad).unwrap_err();
      assert!(!failure.ok, "{bad:?}");
    }
    assert_eq!(checked_login(" octo_contoso ").ok(), Some(("octo_contoso".into(), "github.com".into())));
    assert_eq!(checked_login("octo@contoso.ghe.com").ok(), Some(("octo".into(), "contoso.ghe.com".into())));
  }

  #[test]
  fn gh_operations_pin_host_and_disable_interactive_prompts() {
    assert!(AUTH_PROBE_ARGS.windows(2).any(|args| args == ["--hostname", "github.com"]));
    let options = gh_options(1000);
    assert!(options.env.contains(&("GH_HOST".into(), "github.com".into())));
    assert!(options.env.contains(&("GH_PROMPT_DISABLED".into(), "1".into())));
    assert!(options.env.contains(&("GIT_TERMINAL_PROMPT".into(), "0".into())));
    assert!(options.env_remove.contains(&"GH_TOKEN".into()));
    assert!(options.env_remove.contains(&"GITHUB_TOKEN".into()));
  }

  #[test]
  fn expired_credentials_are_not_permission_errors() {
    let mut res = exec::RunResult {
      ok: false,
      exit_code: Some(1),
      stdout: String::new(),
      stderr: "HTTP 401: Bad credentials".into(),
      not_found: false,
    };
    assert!(command_error("List failed", &res).contains("Sign in to github.com again"));
    res.stderr = "HTTP 403: Resource not accessible by integration".into();
    assert!(!command_error("List failed", &res).contains("Sign in"));
    res.stderr.clear();
    res.exit_code = Some(4);
    assert!(command_error("Clone failed", &res).contains("Sign in"));
  }

  #[test]
  fn parse_repos_json_flattens_language_and_empty_description() {
    let json = r#"[
      {"nameWithOwner":"octocat/app","name":"app","description":"An app","visibility":"PUBLIC",
       "updatedAt":"2024-01-02T03:04:05Z","url":"https://github.com/octocat/app",
       "isPrivate":false,"isFork":false,"primaryLanguage":{"name":"Rust"}},
      {"nameWithOwner":"octocat/empty","name":"empty","description":"","visibility":"PRIVATE",
       "updatedAt":"2024-02-02T00:00:00Z","url":"https://github.com/octocat/empty",
       "isPrivate":true,"isFork":true,"primaryLanguage":null}
    ]"#;
    let repos = parse_repos_json(json).expect("parse");
    assert_eq!(repos.len(), 2);
    assert_eq!(repos[0].name_with_owner, "octocat/app");
    assert_eq!(repos[0].primary_language.as_deref(), Some("Rust"));
    assert_eq!(repos[0].description.as_deref(), Some("An app"));
    assert!(!repos[0].is_private);
    // Empty description → None; null primaryLanguage → None; flags preserved.
    assert_eq!(repos[1].description, None);
    assert_eq!(repos[1].primary_language, None);
    assert!(repos[1].is_private);
    assert!(repos[1].is_fork);
  }

  #[test]
  fn parse_repos_json_rejects_garbage() {
    assert!(parse_repos_json("not json").is_err());
  }

  #[test]
  fn clone_target_name_derives_folder_from_various_forms() {
    let clone_target_name = |input| clone_target(input).map(|(_, name)| name);
    assert_eq!(clone_target_name("octocat/Hello-World"), Some("Hello-World".into()));
    assert_eq!(
      clone_target_name("https://github.com/octocat/Hello-World"),
      Some("Hello-World".into())
    );
    assert_eq!(
      clone_target_name("https://github.com/octocat/Hello-World.git"),
      Some("Hello-World".into())
    );
    assert_eq!(
      clone_target_name("git@github.com:octocat/Hello-World.git"),
      Some("Hello-World".into())
    );
    assert_eq!(
      clone_target_name("https://github.com/octocat/Hello-World/"),
      Some("Hello-World".into())
    );
    assert_eq!(
      clone_target_name("https://github.com/chamil_microsoft/Azure-Data-FY27-Priorities"),
      Some("Azure-Data-FY27-Priorities".into())
    );
    // Not cloneable / unsafe inputs.
    assert_eq!(clone_target_name("just-a-name"), None);
    assert_eq!(clone_target_name(""), None);
    assert_eq!(clone_target_name("   "), None);
    assert_eq!(clone_target_name("owner/"), None);
  }

  #[test]
  fn clone_rejects_other_hosts_credentials_and_unsafe_destinations() {
    for input in [
      "https://github.com.evil.invalid/owner/repo",
      "https://other.invalid/github.com/owner/repo",
      "https://user:synthetic@github.com/owner/repo",
      "http://github.com/owner/repo",
      "--config/option",
      "owner/../repo",
      "owner/.git",
      "owner/CON",
      "owner/NUL.txt",
      "owner/repo.",
      "owner/repo:stream",
    ] {
      assert!(clone_target(input).is_none(), "{input}");
    }
    assert_eq!(
      clone_target("git@github.com:octocat/app.git"),
      Some(("https://github.com/octocat/app.git".into(), "app".into()))
    );
  }
}
