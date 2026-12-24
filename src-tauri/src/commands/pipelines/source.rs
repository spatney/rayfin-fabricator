//! A reviewed snapshot belongs to the run. Every script and app build starts from a fresh
//! copy, including on retry. No changes to branches, the user's index or working directory.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::commands::export;
use crate::commands::util::linked;
use crate::services::{exec::RunOptions, git, team::naming, version_history};
use crate::types::StudioProject;

use super::files::{self, Files};
use super::model::{branch, Inputs, Plan, Provider, Source, Step};
use super::problem;

pub async fn git_text(root: &Path, args: &[&str]) -> Result<String, String> {
  let res = git::run(args, RunOptions { cwd: Some(root.into()), ..RunOptions::timeout(45_000) }).await;
  if !res.ok || res.stdout.contains('\u{fffd}') {
    return Err(problem("git"));
  }
  Ok(res.stdout.trim_end_matches(['\n', '\r']).to_string())
}

pub async fn location(project: &StudioProject) -> Result<Source, String> {
  let root = Path::new(&project.path);
  let (revision, head, prefix, status, origin) = tokio::join!(
    git_text(root, &["rev-parse", "--verify", "HEAD"]),
    git_text(root, &["rev-parse", "--abbrev-ref", "HEAD"]),
    git_text(root, &["rev-parse", "--show-prefix"]),
    git_text(root, &["status", "--porcelain", "--untracked-files=all", "--", "."]),
    git_text(root, &["remote", "get-url", "origin"])
  );
  let github_account = crate::commands::team::project_account(&project.id).or_else(|| project.github_account.clone());
  let repo = origin.ok().and_then(|url| {
    let host = github_account
      .as_deref()
      .and_then(crate::services::team::gh::split_account)
      .map(|(_, host)| host)
      .unwrap_or_else(|| "github.com".into());
    let path = url.strip_prefix(&format!("https://{host}/")).or_else(|| url.strip_prefix(&format!("git@{host}:")))?;
    if !path.is_ascii() {
      return None;
    }
    naming::parse_repo(path)
  });
  Ok(Source {
    revision: revision?,
    digest: String::new(),
    branch: head?,
    folder: prefix?.trim_end_matches('/').into(),
    repo,
    github_account,
    dirty: !status?.is_empty(),
  })
}

pub fn scripts(root: &Path) -> Result<Inputs, String> {
  let Some(bytes) = files::read(&root.join("package.json"), 4 << 20)? else { return Ok(Inputs::new()) };
  let value: Value = serde_json::from_slice(&bytes).map_err(|_| problem("package"))?;
  Ok(
    value["scripts"]
      .as_object()
      .into_iter()
      .flatten()
      .filter_map(|(key, cmd)| cmd.as_str().map(|text| (key.clone(), text.to_string())))
      .collect(),
  )
}

/// Only names from the current commit, including when the app is a subfolder.
pub(super) async fn workflow_files(root: &Path) -> Result<Vec<String>, String> {
  let names =
    git_text(root, &["ls-tree", "-r", "--name-only", "--full-tree", "HEAD", "--", ".github/workflows/"]).await?;
  Ok(
    names
      .lines()
      .filter_map(|path| path.strip_prefix(".github/workflows/"))
      .filter(|file| super::model::workflow_file(file))
      .map(String::from)
      .collect(),
  )
}

fn instruction_files(root: &Path, plan: &Plan) -> Result<Inputs, String> {
  let all = scripts(root)?;
  let mut requested = BTreeMap::new();
  for step in &plan.steps {
    if let Step::Script { script, .. } = step {
      let value = all.get(script).filter(|cmd| !cmd.trim().is_empty()).ok_or_else(|| problem("scriptMissing"))?;
      requested.insert(script.clone(), value.clone());
    }
  }
  Ok(requested)
}

fn include(rel: &str) -> bool {
  let lower = rel.to_ascii_lowercase();
  !export::never(&lower)
    && !export::may_hold_secret(&lower)
    && !lower.split('/').any(|p| matches!(p, ".git" | ".env" | ".rayfin-local" | "node_modules"))
}

/// npm's settings say where packages come from. One with a sign-in in it stays out of copies.
fn signs_in(rel: &str, path: &Path) -> bool {
  rel.rsplit('/').next() == Some(".npmrc") && version_history::holds_registry_token(path)
}

fn checked_file(root: &Path, rel: &str) -> Result<Option<PathBuf>, String> {
  let mut path = root.to_path_buf();
  if rel.contains(['\\', ':']) {
    return Err(problem("source"));
  }
  for segment in rel.split('/') {
    if matches!(segment, "" | "." | "..") {
      return Err(problem("source"));
    }
    path.push(segment);
    match fs::symlink_metadata(&path) {
      Ok(meta) if !linked(&meta) => {}
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
      _ => return Err(problem("source")),
    }
  }
  if !path.is_file() {
    return Err(problem("source"));
  }
  Ok(Some(path))
}

fn capture(root: &Path, names: BTreeSet<String>, dest: Option<&Path>) -> Result<String, String> {
  let mut hash = Sha256::new();
  let mut buffer = [0u8; 16 * 1024];
  for rel in names {
    if !include(&rel) {
      continue;
    }
    let Some(source) = checked_file(root, &rel)?.filter(|path| !signs_in(&rel, path)) else { continue };
    let file = match dest {
      Some(dir) => {
        let path = dir.join(&rel);
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::copy(&source, &path).map_err(|e| e.to_string())?;
        path
      }
      None => source,
    };
    let mut file = fs::File::open(file).map_err(|e| e.to_string())?;
    hash.update(rel.as_bytes());
    hash.update([0]);
    let mut content = Sha256::new();
    loop {
      let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
      if n == 0 {
        break;
      }
      content.update(&buffer[..n]);
    }
    hash.update(content.finalize());
  }
  Ok(hex::encode(hash.finalize()))
}

fn contents(root: &Path, dir: &Path, names: &mut BTreeSet<String>) -> Result<(), String> {
  for entry in fs::read_dir(dir).map_err(|_| problem("snapshot"))? {
    let path = entry.map_err(|e| e.to_string())?.path();
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if linked(&meta) {
      return Err(problem("snapshot"));
    }
    if meta.is_dir() {
      contents(root, &path, names)?;
    } else {
      let rel = path.strip_prefix(root).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
      names.insert(rel);
    }
  }
  Ok(())
}

/// Copy the reviewed source in `snapshot` to `dir`. Fails unless all of it is there, as reviewed.
pub fn copy(snapshot: &Path, digest: &str, dir: &Path) -> Result<(), String> {
  let mut names = BTreeSet::new();
  contents(snapshot, snapshot, &mut names)?;
  fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  if capture(snapshot, names, Some(dir))? != digest {
    return Err(problem("snapshot"));
  }
  Ok(())
}

#[cfg(test)]
pub fn digest(dir: &Path) -> Result<String, String> {
  let mut names = BTreeSet::new();
  contents(dir, dir, &mut names)?;
  capture(dir, names, None)
}

pub async fn inspect(
  project: &StudioProject,
  files: &Files,
  plan: &Plan,
  dest: Option<PathBuf>,
) -> Result<(Source, Inputs), String> {
  let mut source = location(project).await?;
  if plan.has_remote_steps() {
    if source.dirty || source.branch == "HEAD" || !branch(&source.branch) {
      return Err(problem("push"));
    }
    if source.repo.is_none()
      && plan.steps.iter().any(|s| matches!(s, Step::Review { .. } | Step::Workflow { provider: Provider::Github, .. }))
    {
      return Err(problem("github"));
    }
    if plan.steps.iter().any(|s| matches!(s, Step::Review {base, ..} if *base == source.branch)) {
      return Err(problem("branch"));
    }
  }
  if !plan.has_local_steps() {
    return Ok((source, Inputs::new()));
  }
  let root = files.root.clone();
  let raw = git_text(&root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]).await?;
  let names = raw.split_terminator('\0').map(String::from).collect();
  let plan = plan.clone();
  let (digest, commands) = tokio::task::spawn_blocking(move || {
    let hash = capture(&root, names, dest.as_deref())?;
    let commands = instruction_files(dest.as_deref().unwrap_or(&root), &plan)?;
    Ok::<_, String>((hash, commands))
  })
  .await
  .map_err(|e| e.to_string())??;
  source.digest = digest;
  Ok((source, commands))
}

#[cfg(test)]
mod tests {
  use super::super::tests::Fixture;
  use super::*;

  #[test]
  fn build_copies_are_independent_and_never_include_local_state() {
    let temp = Fixture::new();
    let dir = &temp.0.root;
    let snapshot = dir.join("snapshot");
    let names = ["app.ts", ".env.local", "rayfin/.env", "rayfin/.deployments.json", ".rayfin-local/data"];
    fs::create_dir(dir.join(".rayfin-local")).unwrap();
    for name in names {
      fs::write(dir.join(name), "before").unwrap();
    }
    let digest = capture(dir, names.into_iter().map(String::from).collect(), Some(&snapshot)).unwrap();
    fs::write(dir.join("app.ts"), "later").unwrap();
    let first = dir.join("first");
    copy(&snapshot, &digest, &first).unwrap();
    for name in &names[1..] {
      assert!(!first.join(name).exists());
    }
    fs::write(first.join("app.ts"), "generated").unwrap();
    let next = dir.join("next");
    copy(&snapshot, &digest, &next).unwrap();
    assert_eq!(fs::read_to_string(next.join("app.ts")).unwrap(), "before");
    fs::write(snapshot.join("app.ts"), "changed").unwrap();
    assert!(copy(&snapshot, &digest, &dir.join("last")).is_err());
  }

  #[test]
  fn copies_install_from_the_apps_registry_but_never_carry_its_sign_in() {
    let temp = Fixture::new();
    let dir = &temp.0.root;
    let names = || [".npmrc", "packages/api/.npmrc"].map(String::from).into_iter().collect();
    fs::create_dir_all(dir.join("packages/api")).unwrap();
    fs::write(dir.join(".npmrc"), "legacy-peer-deps=true\n@contoso:registry=https://npm.contoso.test/\n").unwrap();
    fs::write(dir.join("packages/api/.npmrc"), "//npm.contoso.test/:_authToken=not-a-real-one\n").unwrap();
    let copied = dir.join("copy");
    capture(dir, names(), Some(&copied)).unwrap();
    assert!(copied.join(".npmrc").exists());
    assert!(!copied.join("packages/api/.npmrc").exists());
  }
}
