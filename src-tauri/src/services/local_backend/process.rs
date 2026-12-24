//! OS process helpers for rayfin-local processes, and the project terminal's
//! shells: no console window, tree kills, signals, liveness, and which
//! executable a process runs.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Hide the console window on Windows. Elsewhere rayfin-local leads its own
/// process group, so [`kill_tree`] can end it together with its children.
pub fn configure(cmd: &mut tokio::process::Command) {
  #[cfg(windows)]
  {
    cmd.creation_flags(CREATE_NO_WINDOW);
  }
  #[cfg(unix)]
  {
    cmd.process_group(0);
  }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "macos")]
const KILL: &str = "/bin/kill";
#[cfg(all(unix, not(target_os = "macos")))]
const KILL: &str = "kill";

/// Kill `pid` and the processes it started (Vite, the function host).
pub fn kill_tree(pid: u32) {
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    let _ = Command::new("taskkill")
      .args(["/PID", &pid.to_string(), "/T", "/F"])
      .creation_flags(CREATE_NO_WINDOW)
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status();
  }
  #[cfg(unix)]
  {
    // The group first (see `configure`), then the process itself in case it isn't a group leader.
    let _ = signal("-KILL", &format!("-{pid}"));
    let _ = signal("-KILL", &pid.to_string());
  }
}

/// Kill a command that was stopped or took too long, with what it started, such
/// as the npm behind `npm.cmd` or the helper git waits on for a sign-in. The
/// browser a sign-in opened stays: there may be more in it by now.
pub fn kill_command(pid: u32) {
  #[cfg(windows)]
  {
    let spare = windows_processes::browser();
    let mut family: Vec<Started> = windows_processes::started(pid).map(|at| (pid, at)).into_iter().collect();
    let mut ended = 0;
    // One can start another while it's being killed, so look again once they've ended.
    loop {
      add_children(&mut family, &windows_processes::list(), windows_processes::started, spare.as_deref());
      let found: Vec<u32> = family[ended..].iter().map(|(pid, _)| *pid).collect();
      if found.is_empty() {
        break;
      }
      found.iter().for_each(|pid| windows_processes::kill(*pid));
      wait_for_exit(&found, Duration::from_secs(2));
      ended = family.len();
    }
  }
  #[cfg(unix)]
  kill_tree(pid);
}

/// What a command starts, to end what's left of it once the command is done. By
/// then that can be the child of something that's gone, so who started it doesn't
/// say: it stays in the command's process group, or on Windows in its job.
pub struct Family(#[cfg(windows)] Option<std::os::windows::io::OwnedHandle>, #[cfg(unix)] Option<u32>);

impl Family {
  /// For a command [`configure`] prepared, which just started.
  pub fn of(child: &tokio::process::Child) -> Self {
    #[cfg(windows)]
    {
      let job = windows_processes::job(child.raw_handle());
      if job.is_none() {
        log::warn!("What a command leaves running won't end with it");
      }
      Self(job)
    }
    #[cfg(unix)]
    {
      Self(child.id())
    }
  }

  /// Kill what still runs, except the browser (see [`kill_command`]).
  pub fn end(self) {
    #[cfg(windows)]
    if let Some(job) = &self.0 {
      let spare = windows_processes::browser();
      let spared = |pid: u32| {
        let image = image_path(pid);
        let name = image.as_ref().and_then(|path| path.file_name()).and_then(|name| name.to_str());
        name.is_some_and(|name| spare.as_ref().is_some_and(|spare| name.eq_ignore_ascii_case(spare)))
      };
      // One can start another while it's being killed.
      for _ in 0..20 {
        let left: Vec<u32> = windows_processes::in_job(job).into_iter().filter(|pid| !spared(*pid)).collect();
        if left.is_empty() {
          break;
        }
        left.iter().for_each(|pid| windows_processes::kill(*pid));
        wait_for_exit(&left, Duration::from_secs(2));
      }
    }
    #[cfg(unix)]
    if let Some(group) = self.0 {
      let _ = signal("-KILL", &format!("-{group}"));
    }
  }
}

/// A running process: its id, its parent's, and its executable's file name.
#[cfg(any(windows, test))]
type Listed = (u32, u32, String);

/// A process's id, and when it started.
#[cfg(any(windows, test))]
type Started = (u32, u64);

/// Adds what the processes in `family` started, even those that ended since, but
/// not `spare` (an executable) or what that started. Windows keeps a parent's id
/// after it exits and gives it to a new process, so a process counts only when it
/// `started` after its parent.
#[cfg(any(windows, test))]
fn add_children(family: &mut Vec<Started>, listed: &[Listed], started: impl Fn(u32) -> Option<u64>, spare: Option<&str>) {
  let mut next = 0;
  while let Some(&(parent, since)) = family.get(next) {
    next += 1;
    for (pid, of, name) in listed {
      let spared = spare.is_some_and(|spare| name.eq_ignore_ascii_case(spare));
      if *of != parent || spared || family.iter().any(|(known, _)| known == pid) {
        continue;
      }
      if let Some(at) = started(*pid).filter(|at| *at >= since) {
        family.push((*pid, at));
      }
    }
  }
}

#[cfg(windows)]
mod windows_processes {
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

  use windows::core::{w, PCWSTR, PWSTR};
  use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
  use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
  };
  use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, QueryInformationJobObject,
  };
  use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_ACCESS_RIGHTS, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
  };
  use windows::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE};

  fn text(wide: &[u16]) -> String {
    String::from_utf16_lossy(&wide[..wide.iter().position(|c| *c == 0).unwrap_or(wide.len())])
  }

  fn with<T>(pid: u32, access: PROCESS_ACCESS_RIGHTS, act: impl FnOnce(HANDLE) -> Option<T>) -> Option<T> {
    let process = unsafe { OpenProcess(access, false, pid) }.ok()?;
    let result = act(process);
    let _ = unsafe { CloseHandle(process) };
    result
  }

  pub fn list() -> Vec<super::Listed> {
    let mut listed = Vec::new();
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
      return listed;
    };
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
    while more {
      listed.push((entry.th32ProcessID, entry.th32ParentProcessID, text(&entry.szExeFile)));
      more = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
    }
    let _ = unsafe { CloseHandle(snapshot) };
    listed
  }

  /// When process `pid` started, in 100-nanosecond steps.
  pub fn started(pid: u32) -> Option<u64> {
    with(pid, PROCESS_QUERY_LIMITED_INFORMATION, |process| {
      let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
      unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
      Some(u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
    })
  }

  pub fn kill(pid: u32) {
    with(pid, PROCESS_TERMINATE, |process| unsafe { TerminateProcess(process, 1) }.ok());
  }

  /// A job with `process` in it, and what that starts from now on.
  pub fn job(process: Option<RawHandle>) -> Option<OwnedHandle> {
    let process = HANDLE(process?);
    let job = unsafe { OwnedHandle::from_raw_handle(CreateJobObjectW(None, PCWSTR::null()).ok()?.0) };
    unsafe { AssignProcessToJobObject(HANDLE(job.as_raw_handle()), process) }.ok()?;
    Some(job)
  }

  /// The processes that run in `job`, or the first 500 of them.
  pub fn in_job(job: &OwnedHandle) -> Vec<u32> {
    #[repr(C)]
    struct Found {
      running: u32,
      listed: u32,
      ids: [usize; 500],
    }
    let mut found = Found { running: 0, listed: 0, ids: [0; 500] };
    let size = std::mem::size_of::<Found>() as u32;
    // It fails when there are more than fit, but lists those that do.
    let _ = unsafe {
      QueryInformationJobObject(Some(HANDLE(job.as_raw_handle())), JobObjectBasicProcessIdList, (&raw mut found).cast(), size, None)
    };
    found.ids.iter().take(found.listed as usize).map(|id| *id as u32).collect()
  }

  /// The executable of the browser that links open in, such as `msedge.exe`.
  pub fn browser() -> Option<String> {
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    let found = unsafe {
      AssocQueryStringW(ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE, w!("https"), PCWSTR::null(), Some(PWSTR(path.as_mut_ptr())), &mut length)
    };
    found.ok().ok()?;
    text(&path).rsplit('\\').next().filter(|name| !name.is_empty()).map(str::to_string)
  }
}

/// Send `signal` (`-HUP`, `-KILL`) to `target`: a pid, or `-<pgid>` for a process group.
#[cfg(unix)]
pub fn signal(signal: &str, target: &str) -> bool {
  Command::new(KILL)
    .args([signal, "--", target])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .status()
    .is_ok_and(|status| status.success())
}

/// Whether process `pid` is still running.
pub fn is_alive(pid: u32) -> bool {
  #[cfg(windows)]
  {
    use windows::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    let Ok(process) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
      return false;
    };
    let alive = unsafe { WaitForSingleObject(process, 0) } == WAIT_TIMEOUT;
    let _ = unsafe { CloseHandle(process) };
    alive
  }
  #[cfg(unix)]
  {
    signal("-0", &pid.to_string())
  }
}

/// Wait up to `limit` for every process in `pids` to end; returns those still running.
pub fn wait_for_exit(pids: &[u32], limit: Duration) -> Vec<u32> {
  let deadline = Instant::now() + limit;
  loop {
    let alive: Vec<u32> = pids.iter().copied().filter(|pid| is_alive(*pid)).collect();
    if alive.is_empty() || Instant::now() >= deadline {
      return alive;
    }
    std::thread::sleep(Duration::from_millis(50));
  }
}

/// The executable process `pid` runs, when the OS says.
pub fn image_path(pid: u32) -> Option<PathBuf> {
  #[cfg(windows)]
  {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
      OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut image = vec![0u16; 32_768];
    let mut length = image.len() as u32;
    let found = unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(image.as_mut_ptr()), &mut length) }.is_ok();
    let _ = unsafe { CloseHandle(process) };
    found.then(|| PathBuf::from(String::from_utf16_lossy(&image[..length as usize])))
  }
  #[cfg(unix)]
  {
    let ps = if cfg!(target_os = "macos") { "/bin/ps" } else { "ps" };
    let out = Command::new(ps).args(["-o", "comm=", "-p", &pid.to_string()]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!path.is_empty()).then(|| PathBuf::from(path))
  }
}

/// Whether `path` is a rayfin-local executable (`rayfin-local[.exe]`, or the
/// sidecar's `rayfin-local-<target>[.exe]`).
pub fn is_rayfin_local(path: &Path) -> bool {
  let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::to_ascii_lowercase) else {
    return false;
  };
  let executable = path.extension().is_none_or(|ext| ext.eq_ignore_ascii_case("exe"));
  executable && (stem == "rayfin-local" || stem.starts_with("rayfin-local-"))
}

/// Stop a rayfin-local Fabricator didn't start: politely where the OS allows
/// (it stops gracefully on SIGTERM), then by force.
pub fn terminate(pid: u32, grace: Duration) -> Result<(), String> {
  #[cfg(unix)]
  {
    if signal("-TERM", &pid.to_string()) && wait_for_exit(&[pid], grace).is_empty() {
      return Ok(());
    }
  }
  #[cfg(windows)]
  let _ = grace;
  kill_tree(pid);
  if wait_for_exit(&[pid], Duration::from_secs(5)).is_empty() {
    Ok(())
  } else {
    Err(t!("services.localBackend.stopFailed", pid = pid))
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn recognizes_rayfin_local_executables() {
    let mut executables = vec!["/Applications/Fab.app/Contents/MacOS/rayfin-local", "x/RAYFIN-LOCAL-x86_64-pc-windows-msvc.EXE"];
    if cfg!(windows) {
      // Only Windows reads `\` as a separator; elsewhere this whole string is one file name.
      executables.push("C:\\Program Files\\Rayfin Fabricator\\rayfin-local.exe");
    }
    for path in executables {
      assert!(is_rayfin_local(Path::new(path)), "{path}");
    }
    for path in ["C:\\Windows\\node.exe", "rayfin-localhost.exe", "rayfin-local.js", "/usr/bin/rayfin", ""] {
      assert!(!is_rayfin_local(Path::new(path)), "{path}");
    }
  }

  #[test]
  fn a_stopped_command_ends_with_what_it_started_but_not_the_browser() {
    let listed: Vec<Listed> = [
      (10, 1, "cmd.exe"),
      (11, 10, "node.exe"),
      (12, 11, "git-credential-manager.exe"),
      (13, 12, "MSEdge.exe"),
      (14, 13, "msedge.exe"),
      // Its parent's id was another process's before.
      (15, 10, "code.exe"),
      (20, 1, "node.exe"),
    ]
    .map(|(pid, parent, name)| (pid, parent, name.to_string()))
    .to_vec();
    let started = |pid: u32| Some(if pid == 15 { 5 } else { u64::from(pid) });
    let found = |mut family: Vec<Started>, listed: &[Listed], spare: Option<&str>| {
      add_children(&mut family, listed, started, spare);
      family.into_iter().map(|(pid, _)| pid).collect::<Vec<_>>()
    };
    assert_eq!(found(vec![(10, 10)], &listed, Some("msedge.exe")), [10, 11, 12]);
    assert_eq!(found(vec![(10, 10)], &listed, None), [10, 11, 12, 13, 14]);
    // One it started while it was being killed.
    let later = [(16, 11, "node.exe".to_string()), (20, 1, "node.exe".to_string())];
    assert_eq!(found(vec![(10, 10), (11, 11)], &later, None), [10, 11, 16]);
  }

  #[cfg(windows)]
  #[test]
  fn a_killed_command_leaves_nothing_it_was_just_starting() {
    // It starts them faster than they can be listed and killed once, as `npm.cmd` starts its first.
    let starts = "for /L %i in (1,1,200) do @start /b ping -n 60 127.0.0.1 >nul";
    let mut command = Command::new("cmd").args(["/C", starts]).stdout(Stdio::null()).spawn().unwrap();
    let pid = command.id();
    let since = windows_processes::started(pid);
    // Not those of an earlier process that had the same id.
    let children = || {
      let listed = windows_processes::list();
      listed.iter().filter(|(child, parent, _)| *parent == pid && windows_processes::started(*child) >= since).count()
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    while children() < 3 {
      assert!(Instant::now() < deadline, "it started nothing");
      std::thread::sleep(Duration::from_millis(5));
    }
    kill_command(pid);
    command.wait().unwrap();
    assert_eq!(children(), 0);
  }

  #[test]
  fn sees_a_process_live_and_die() {
    assert!(is_alive(std::process::id()));
    assert!(image_path(std::process::id()).is_some());
    let mut child = if cfg!(windows) {
      Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap()
    } else {
      Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap()
    };
    let pid = child.id();
    child.wait().unwrap();
    drop(child);
    assert!(wait_for_exit(&[pid], Duration::from_secs(2)).is_empty());
  }
}
