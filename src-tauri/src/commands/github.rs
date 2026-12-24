//! GitHub account and repository browsing for From repo. Only browsing and
//! private access require `gh`; Git itself downloads the requested repository.
//!
//! `gh auth login --web` can't be driven headlessly (it needs a real TTY), so
//! [`github_login`] launches the user's terminal running it and the renderer
//! polls [`github_status`] until sign-in is detected.

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Deserialize;

use super::repositories::sanitize_repo_name;
use crate::services::exec::{self, RunOptions};
use crate::services::team::gh;
use crate::types::{
  CloneRepo, CloneReposResult, GithubAccount, GithubAccountsResult, GithubStatus, ProcResult,
};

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
    env_remove: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_DEBUG", "GH_REPO"]
      .into_iter().map(String::from).collect(),
    timeout_ms: Some(timeout_ms),
    ..Default::default()
  }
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

/// Confirm the exact identity in the picker, not whichever account is active
/// in the user's terminal. The probe never requests repository metadata.
#[tauri::command]
pub async fn github_status(account: Option<String>) -> GithubStatus {
  let res = gh::as_account(account.clone(), gh::gh(AUTH_PROBE_ARGS, 20_000)).await;
  if let Some(account) = &account {
    if !gh::split_account(account).is_some_and(|(login, _)| login.eq_ignore_ascii_case(res.stdout.trim())) {
      return GithubStatus { gh_installed: !res.not_found, ..Default::default() };
    }
  }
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
/// the terminal uses.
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
  gh::forget_tokens();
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
/// active account on its host. Cloned apps and team workspaces keep the
/// account they remember.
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
  gh::forget_tokens();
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
  if super::repositories::needs_sso(&res.stderr) {
    return t!("commands.clone.sso");
  }
  if res.exit_code == Some(4) || AUTH_FAILURE_RE.is_match(&res.stderr) {
    return t!("commands.github.authExpired", operation = operation);
  }
  let detail = res.stderr.trim();
  if detail.is_empty() {
    t!("commands.github.exitCode", operation = operation, code = res.exit_code.map(|code| code.to_string()).unwrap_or_else(|| t!("commands.shared.unknown")))
  } else {
    format!("{operation}: {}", crate::services::diagnostics::redact_secrets(detail))
  }
}

#[derive(Deserialize)]
struct RawRepo {
  full_name: String,
  name: String,
  description: Option<String>,
  visibility: Option<String>,
  updated_at: Option<String>,
  html_url: Option<String>,
  #[serde(default)]
  private: bool,
  #[serde(default)]
  fork: bool,
  language: Option<String>,
}

fn parse_repos_json(stdout: &str) -> Result<Vec<CloneRepo>, String> {
  let raw: Vec<RawRepo> = serde_json::from_str(stdout.trim())
    .map_err(|e| t!("commands.github.cantReadRepoList", error = e))?;
  Ok(
    raw
      .into_iter()
      .map(|r| CloneRepo {
        name_with_owner: r.full_name,
        name: r.name,
        description: r.description.filter(|d| !d.trim().is_empty()),
        visibility: r.visibility,
        updated_at: r.updated_at,
        url: r.html_url,
        is_private: r.private,
        is_fork: r.fork,
        primary_language: r.language,
      })
      .collect(),
  )
}

/// `/user/repos` includes organization and collaborator access, unlike
/// `gh repo list <login>`. Fetch a page at a time, never a fork's parent.
#[tauri::command]
pub async fn github_list_repos(account: String, page: u32) -> CloneReposResult {
  if gh::split_account(&account).is_none() || page == 0 {
    return CloneReposResult { ok: false, error: Some(t!("commands.clone.githubSignIn")), repos: vec![], has_more: false };
  }
  let path = format!("user/repos?sort=updated&direction=desc&per_page=100&page={page}");
  let args = ["api", "--hostname", gh::DEFAULT_HOST, &path];
  let res = gh::as_account(Some(account), gh::gh(&args, 30_000)).await;
  if res.not_found {
    return CloneReposResult {
      ok: false,
      error: Some(t!("commands.github.ghMissingBrowse")),
      repos: vec![],
      has_more: false,
    };
  }
  if !res.ok {
    return CloneReposResult {
      ok: false,
      error: Some(if super::repositories::needs_sso(&res.stderr) {
        t!("commands.clone.sso")
      } else if res.exit_code == Some(4) || AUTH_FAILURE_RE.is_match(&res.stderr) {
        t!("commands.clone.githubSignIn")
      } else {
        t!("commands.github.cantListRepos")
      }),
      repos: vec![],
      has_more: false,
    };
  }
  match parse_repos_json(&res.stdout) {
    Ok(repos) => CloneReposResult {
      ok: true,
      error: None,
      has_more: repos.len() == 100,
      repos,
    },
    Err(e) => CloneReposResult {
      ok: false,
      error: Some(e),
      repos: vec![],
      has_more: false,
    },
  }
}

/* --------------------------------- clone ---------------------------------- */

/// Check the authority before producing an HTTPS URL. An explicit host never
/// inherits the account for another host, even when both logins are identical.
static GH_URL_RE: Lazy<Regex> = Lazy::new(|| {
  Regex::new(concat!(
    r"(?i)^(?:(?:https://)?([a-z0-9.-]+)(?::443)?/|git@([a-z0-9.-]+):|ssh://git@([a-z0-9.-]+)(?::22)?/)?",
    r"([a-z0-9][a-z0-9_-]{0,254})/([a-z0-9_.-]{1,100}?)(?:\.git)?/?(?:[#?].*)?$"
  )).unwrap()
});

pub(super) fn clone_target(input: &str, account: Option<&str>) -> Result<(String, String), String> {
  let invalid = || t!("commands.github.enterRepository");
  let account_host = match account {
    Some(id) => gh::split_account(id).ok_or_else(|| t!("commands.clone.githubSignIn"))?.1,
    None => gh::DEFAULT_HOST.to_string(),
  };
  let input = input.trim();
  let caps = GH_URL_RE.captures(input).ok_or_else(invalid)?;
  let host = (1..=3).find_map(|i| caps.get(i)).map(|m| m.as_str().to_ascii_lowercase())
    .unwrap_or_else(|| account_host.clone());
  if !gh::is_host(&host) || !caps[4].is_ascii() || !caps[5].is_ascii() {
    return Err(invalid());
  }
  if host != account_host {
    return Err(t!("commands.clone.hostMismatch", host = host));
  }
  let name = sanitize_repo_name(&caps[5]).ok_or_else(invalid)?;
  Ok((format!("https://{host}/{}/{name}.git", &caps[4]), name))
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
      stopped: false,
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
      stopped: false,
    };
    assert!(command_error("List failed", &res).contains("Sign in to github.com again"));
    res.stderr = "HTTP 403: Resource not accessible by integration".into();
    assert!(!command_error("List failed", &res).contains("Sign in"));
    res.stderr.clear();
    res.exit_code = Some(4);
    assert!(command_error("Clone failed", &res).contains("Sign in"));
  }

  #[test]
  fn parse_repos_json_keeps_forks_visibility_and_empty_description() {
    let json = r#"[
      {"full_name":"octocat/app","name":"app","description":"An app","visibility":"public",
       "updated_at":"2024-01-02T03:04:05Z","html_url":"https://github.com/octocat/app",
       "private":false,"fork":false,"language":"Rust"},
      {"full_name":"org/empty","name":"empty","description":"","visibility":"private",
       "updated_at":"2024-02-02T00:00:00Z","html_url":"https://github.com/org/empty",
       "private":true,"fork":true,"language":null}
    ]"#;
    let repos = parse_repos_json(json).expect("parse");
    assert_eq!(repos.len(), 2);
    assert_eq!(repos[0].name_with_owner, "octocat/app");
    assert_eq!(repos[0].primary_language.as_deref(), Some("Rust"));
    assert_eq!(repos[0].description.as_deref(), Some("An app"));
    assert!(!repos[0].is_private);
    assert_eq!(repos[1].url.as_deref(), Some("https://github.com/org/empty"));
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
    let clone_target_name = |input| clone_target(input, None).ok().map(|(_, name)| name);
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
      assert!(clone_target(input, None).is_err(), "{input}");
    }
    assert_eq!(
      clone_target("git@github.com:octocat/app.git", None),
      Ok(("https://github.com/octocat/app.git".into(), "app".into()))
    );
  }

  #[test]
  fn a_hosted_account_stays_on_its_host_for_links_and_shorthand() {
    let account = Some("octo_c@contoso.ghe.com");
    for input in ["org/Report", "https://Contoso.ghe.com/org/Report.git", "git@contoso.ghe.com:org/Report",
      "ssh://git@contoso.ghe.com:22/org/Report.git", "contoso.ghe.com/org/Report/"] {
      assert_eq!(clone_target(input, account).unwrap().0, "https://contoso.ghe.com/org/Report.git");
    }
    for input in ["https://github.com/org/Report", "https://other.ghe.com/org/Report",
      "https://contoso.ghe.com.evil.com/org/Report", "https://u@contoso.ghe.com/org/Report"] {
      assert!(clone_target(input, account).is_err());
    }
    assert!(clone_target("https://contoso.ghe.com/org/Report", None).is_err());
    assert!(clone_target("https://contoso.ghe.com/org/Report", Some("octo_c")).is_err());
  }
}
