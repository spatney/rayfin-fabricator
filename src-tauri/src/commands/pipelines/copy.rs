//! The folder a run's scripts and publishes work in. Each starts from the reviewed source again.
//! Installing its packages takes longer than most of them, so those stay for the run's next step,
//! as long as they're exactly as npm left them.

use std::collections::HashMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use uuid::Uuid;

use crate::commands::util::linked;

use super::source;

/// The size and time of every file and link in the copy's `node_modules` folders.
type Packages = HashMap<PathBuf, (u64, Option<SystemTime>)>;

pub struct WorkingCopy {
  pub dir: PathBuf,
  /// Held while the copy is in use, so another Fabricator window doesn't clean it up.
  lock: Option<File>,
  packages: Option<Packages>,
}

fn lock(cache: &Path, name: &str) -> io::Result<File> {
  let file =
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(cache.join(format!("{name}.lock")))?;
  file.try_lock()?;
  Ok(file)
}

impl WorkingCopy {
  /// Its name is short because npm installs deep trees in it, and always new: deleting the last one
  /// can take longer than it takes to select Retry.
  pub fn new(cache: &Path) -> Result<Self, String> {
    let name = &Uuid::new_v4().simple().to_string()[..8];
    fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let lock = lock(cache, name).map_err(|e| e.to_string())?;
    Ok(Self { dir: cache.join(name), lock: Some(lock), packages: None })
  }

  /// Put the reviewed source back, without what the last step made or changed.
  pub async fn renew(&mut self, reviewed: &Path, digest: &str) -> Result<(), String> {
    let (dir, reviewed, digest) = (self.dir.clone(), reviewed.to_owned(), digest.to_owned());
    let packages = self.packages.take();
    self.packages = tokio::task::spawn_blocking(move || {
      let packages = packages.filter(|installed| as_installed(&dir, installed).unwrap_or(false));
      let cleared = if packages.is_some() { clear(&dir) } else { remove(&dir) };
      cleared.map_err(|e| e.to_string())?;
      source::copy(&reviewed, &digest, &dir)?;
      Ok::<_, String>(packages)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(())
  }

  pub fn has_packages(&self) -> bool {
    self.packages.is_some()
  }

  /// npm installed the packages: the next step has them too.
  pub async fn installed(&mut self) {
    let dir = self.dir.clone();
    let found = tokio::task::spawn_blocking(move || {
      let mut found = Packages::new();
      each_file(&dir, &dir, false, &mut |path, meta| {
        found.insert(path, stamp(meta));
        Ok(())
      })?;
      Ok::<_, io::Error>(found)
    });
    match found.await {
      Ok(Ok(packages)) => self.packages = Some(packages),
      failed => log::warn!("Each step of this run installs its own packages: {failed:?}"),
    }
  }

  /// Delete the copy called `name`, unless a Fabricator window works in it.
  pub fn discard(cache: &Path, name: &str) {
    let ours = name.len() == 8 && name.bytes().all(|b| b.is_ascii_hexdigit());
    if !ours {
      return;
    }
    if let Ok(lock) = lock(cache, name) {
      let _ = remove(&cache.join(name));
      drop(lock);
      let _ = fs::remove_file(cache.join(format!("{name}.lock")));
    }
  }
}

impl Drop for WorkingCopy {
  /// Tens of thousands of files: nobody waits for them to go.
  fn drop(&mut self) {
    let (dir, lock) = (std::mem::take(&mut self.dir), self.lock.take());
    std::thread::spawn(move || {
      // A process that just ended can take a moment to let go of them.
      let gone = [0, 250, 1000, 3000].into_iter().any(|wait| {
        std::thread::sleep(Duration::from_millis(wait));
        remove(&dir).is_ok()
      });
      if !gone {
        log::warn!("Couldn't delete {}. The next start tries again.", dir.display());
      }
      drop(lock);
      let _ = fs::remove_file(dir.with_extension("lock"));
    });
  }
}

fn stamp(meta: &Metadata) -> (u64, Option<SystemTime>) {
  (meta.len(), meta.modified().ok())
}

/// Every file and link in the `node_modules` folders of `dir`, by its path in `root`.
fn each_file(
  root: &Path,
  dir: &Path,
  packages: bool,
  found: &mut impl FnMut(PathBuf, &Metadata) -> io::Result<()>,
) -> io::Result<()> {
  for entry in fs::read_dir(dir)? {
    let entry = entry?;
    let meta = entry.metadata()?;
    if meta.is_dir() && !linked(&meta) {
      each_file(root, &entry.path(), packages || entry.file_name() == "node_modules", found)?;
    } else if packages {
      found(entry.path().strip_prefix(root).map_err(io::Error::other)?.to_path_buf(), &meta)?;
    }
  }
  Ok(())
}

/// Whether the packages are still what npm installed. What was added since, such as a build's
/// cache, is deleted.
fn as_installed(dir: &Path, installed: &Packages) -> io::Result<bool> {
  let mut same = 0;
  each_file(dir, dir, false, &mut |path, meta| {
    match installed.get(&path) {
      Some(was) if *was == stamp(meta) => same += 1,
      Some(_) => {}
      None => remove_file(&dir.join(path))?,
    }
    Ok(())
  })?;
  Ok(same == installed.len())
}

/// Delete everything in `dir` but its `node_modules` folders.
fn clear(dir: &Path) -> io::Result<()> {
  for entry in fs::read_dir(dir)? {
    let entry = entry?;
    let meta = entry.metadata()?;
    if !meta.is_dir() || linked(&meta) {
      remove_file(&entry.path())?;
    } else if entry.file_name() != "node_modules" {
      clear(&entry.path())?;
      // A workspace with packages of its own keeps its folder.
      let _ = fs::remove_dir(entry.path());
    }
  }
  Ok(())
}

/// Delete a file or a link. Windows deletes a link to a folder like a folder.
fn remove_file(path: &Path) -> io::Result<()> {
  fs::remove_file(path).or_else(|e| fs::remove_dir(path).map_err(|_| e))
}

fn remove(dir: &Path) -> io::Result<()> {
  match fs::remove_dir_all(dir) {
    Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
    _ => Ok(()),
  }
}

#[cfg(test)]
mod tests {
  use super::super::tests::Fixture;
  use super::*;

  fn write(dir: &Path, name: &str, text: &str) {
    let path = dir.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
  }

  /// A run's copy with the reviewed source, once npm installed its packages.
  async fn installed(temp: &Fixture) -> (WorkingCopy, PathBuf, String) {
    let files = &temp.0;
    let reviewed = files.root.join("reviewed");
    write(&reviewed, "src/app.ts", "reviewed");
    write(&reviewed, "packages/api/index.ts", "reviewed");
    let digest = source::digest(&reviewed).unwrap();
    let mut copy = WorkingCopy::new(&files.cache).unwrap();
    copy.renew(&reviewed, &digest).await.unwrap();
    write(&copy.dir, "node_modules/vite/index.js", "vite");
    write(&copy.dir, "packages/api/node_modules/zod/index.js", "zod");
    copy.installed().await;
    (copy, reviewed, digest)
  }

  #[tokio::test]
  async fn a_step_gets_the_reviewed_source_and_the_packages_as_installed() {
    let temp = Fixture::new();
    let (mut copy, reviewed, digest) = installed(&temp).await;
    write(&copy.dir, "src/app.ts", "changed by a script");
    write(&copy.dir, "dist/app.js", "built for another destination");
    write(&copy.dir, "node_modules/.vite/deps.js", "a cache");
    write(&copy.dir, "packages/api/node_modules/.tmp/build.tsbuildinfo", "a cache");
    copy.renew(&reviewed, &digest).await.unwrap();
    assert!(copy.has_packages());
    let read = |name: &str| fs::read_to_string(copy.dir.join(name)).ok();
    assert_eq!(read("src/app.ts").as_deref(), Some("reviewed"));
    assert_eq!(read("packages/api/index.ts").as_deref(), Some("reviewed"));
    assert_eq!(read("node_modules/vite/index.js").as_deref(), Some("vite"));
    assert_eq!(read("packages/api/node_modules/zod/index.js").as_deref(), Some("zod"));
    for left in ["dist/app.js", "node_modules/.vite/deps.js", "packages/api/node_modules/.tmp/build.tsbuildinfo"] {
      assert_eq!(read(left), None, "{left}");
    }
  }

  #[tokio::test]
  async fn packages_a_step_changed_or_removed_are_installed_again() {
    for change in ["changed", "removed"] {
      let temp = Fixture::new();
      let (mut copy, reviewed, digest) = installed(&temp).await;
      let package = copy.dir.join("node_modules/vite/index.js");
      if change == "changed" { fs::write(&package, "patched") } else { fs::remove_file(&package) }.unwrap();
      copy.renew(&reviewed, &digest).await.unwrap();
      assert!(!copy.has_packages(), "{change}");
      assert!(!copy.dir.join("node_modules").exists(), "{change}");
      assert_eq!(fs::read_to_string(copy.dir.join("src/app.ts")).unwrap(), "reviewed");
    }
  }

  #[tokio::test]
  async fn only_copies_nobody_works_in_are_cleaned_up() {
    let temp = Fixture::new();
    let cache = temp.0.cache.clone();
    let (copy, ..) = installed(&temp).await;
    write(&cache, "ffffffff/node_modules/left.js", "Fabricator closed part way");
    write(&cache, "draft/keep.txt", "not a copy");
    let name = copy.dir.file_name().unwrap().to_str().unwrap();
    for name in [name, "ffffffff", "draft"] {
      WorkingCopy::discard(&cache, name);
    }
    assert!(copy.dir.exists() && cache.join("draft/keep.txt").exists());
    assert!(!cache.join("ffffffff").exists());
    let dir = copy.dir.clone();
    drop(copy);
    for _ in 0..100 {
      if !dir.exists() && !dir.with_extension("lock").exists() {
        return;
      }
      tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the run's own copy is still there");
  }
}
