use super::repair;
use crate::platform::{legacy_preview, nonce, paths, regular_if_present};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use std::{
    fs::{File, OpenOptions},
    io::Write,
};

pub fn lock(root: &Path) -> Result<File> {
    let dir = root.parent().context("parent")?;
    fs::create_dir_all(dir)?;
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let f = options.open(dir.join(legacy_preview::lock_name(root)))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        ensure!(
            unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
            "installation busy"
        );
    }
    Ok(f)
}
pub(crate) fn publish(path: &Path, text: &str) -> Result<()> {
    let tmp = path.with_extension(nonce()?);
    let f = File::create_new(&tmp)?;
    let result = (|mut f: File| -> Result<()> {
        f.write_all(text.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(fs::Permissions::from_mode(0o755))?;
        }
        f.sync_all()?;
        Ok(())
    })(f)
    .and_then(|_| fs::hard_link(&tmp, path).map_err(Into::into));
    let _ = fs::remove_file(tmp);
    result
}
// Keep the original inode for rollback. New files use no-clobber publication.
pub(super) fn replace_owned(
    path: &Path,
    text: &str,
    backup: &Path,
    validate: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    if !regular_if_present(path)? {
        return publish(path, text);
    }
    validate(path)?;
    fs::hard_link(path, backup)?;
    let next = backup.with_extension("next");
    publish(&next, text)?;
    fs::rename(next, path)?;
    Ok(())
}

pub(super) fn replace_launcher(
    path: &Path,
    text: &str,
    backup: &Path,
    previous: Option<&str>,
) -> Result<()> {
    if let Some(expected) = previous {
        replace_owned(path, text, backup, |current| {
            ensure!(paths::read_launcher(current)? == expected);
            Ok(())
        })
    } else {
        publish(path, text)
    }
}

pub(crate) fn validate_migration_marker(path: &Path) -> Result<()> {
    let metadata = paths::plain(path, false)?;
    ensure!(metadata.len() < 16384 && !metadata.permissions().readonly());
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    let v: Value = serde_json::from_reader(file)?;
    ensure!(
        v["schema_version"] == 1
            && v["release_plan_id"]
                .as_str()
                .is_some_and(|id| !id.trim().is_empty())
            && v["release"].as_str().is_some_and(paths::release)
    );
    Ok(())
}

pub(crate) fn retire_before_fresh_install(
    managed: &Path,
    stop: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    let Some(old) = retirement_target(managed)? else {
        return Ok(());
    };
    retire(&old, &external(&old)?, &paths::data()?, stop)
        .inspect(|_| crate::platform::diagnostics::log("INFO", "install", "legacy_retired"))
}

pub(crate) fn retirement_target(managed: &Path) -> Result<Option<std::path::PathBuf>> {
    let old = legacy_preview::previous_root(managed);
    if !old.is_symlink() && !old.try_exists()? {
        return Ok(None);
    }
    if managed.try_exists()? {
        paths::plain(managed, true)?;
        let bin = managed.join("bin");
        if bin.is_symlink() || bin.try_exists()? {
            paths::plain(&bin, true)?;
        }
        if regular_if_present(&internal(managed))? {
            paths::launcher_at(managed)?;
            return Ok(None);
        }
        // Do not retire a working installation into a conflicting repair.
        repair::inspect(managed, &internal(managed), None)?;
        let marker = managed.join("v2-migrated.json");
        if regular_if_present(&marker)? {
            validate_migration_marker(&marker)?;
        }
        // Check every residual entry, including the marker's referenced release and UI.
        super::uninstall::Plan::scan(managed)?;
        #[cfg(unix)]
        for dir in [managed, bin.as_path()] {
            if dir.try_exists()? {
                ensure!(!paths::plain(dir, true)?.permissions().readonly());
            }
        }
    }
    Ok(Some(old))
}

pub(crate) fn retire(
    old: &Path,
    entry: &Path,
    data: &Path,
    stop: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    remove(old, entry, data, || {
        let root = dunce::canonicalize(old)?;
        let internal = internal(&root);
        let launcher = if regular_if_present(&internal)? {
            &internal
        } else {
            entry
        };
        let name = repair::direct_release(&root, &paths::read_launcher(launcher)?)?;
        paths::plain(&root.join(name), true)?;
        stop(&root)
    })
    .context("无法安全清理旧安装，请检查陌生文件、收据和本地服务状态后重试")
}

pub use super::uninstall::internal;
pub(super) fn external(root: &Path) -> Result<PathBuf> {
    if cfg!(windows) {
        return Ok(internal(root));
    }
    Ok(std::env::home_dir()
        .context("home")?
        .join(".local/bin/qbase"))
}

#[cfg(unix)]
pub(crate) use super::repair::entry;

#[cfg(unix)]
fn cli(root: &Path, path: &Path, set: Option<bool>) -> Result<(bool, bool)> {
    let old = entry(root, path)?;
    let bin = path.parent().context("bin")?;
    if let Some(enabled) = set {
        if enabled {
            fs::create_dir_all(bin)?;
            paths::plain(bin, true)?;
            if old.as_deref() != Some(repair::FORWARDER) {
                let backup = bin.join(format!(".qbase-{}", nonce()?));
                replace_launcher(path, repair::FORWARDER, &backup, old.as_deref())?;
                if old.is_some() {
                    fs::remove_file(backup)?;
                }
            }
        } else if old.is_some() {
            ensure!(entry(root, path)? == old);
            fs::remove_file(path)?;
        }
    }
    let in_path =
        std::env::var_os("PATH").is_some_and(|v| std::env::split_paths(&v).any(|p| p == bin));
    Ok((set.unwrap_or(old.is_some()), in_path))
}

#[cfg(windows)]
fn cli(root: &Path, path: &Path, set: Option<bool>) -> Result<(bool, bool)> {
    paths::plain(&root.join("bin"), true)?;
    repair::direct_release(root, &paths::read_launcher(path)?)?;
    let enabled = super::user_path::edit(&root.join("bin"), set)?;
    Ok((enabled, enabled))
}

pub(super) fn status_at(root: &Path, path: &Path, set: Option<bool>) -> Result<Value> {
    let Ok(current) = cli(root, path, None) else {
        return Ok(
            json!({"supported":true,"state":"conflict","path":path,"reason":"无法确认命令行入口归属"}),
        );
    };
    let (enabled, in_path) = if set.is_some() {
        cli(root, path, set)?
    } else {
        current
    };
    Ok(
        json!({"supported":true,"state":if enabled {"enabled"} else {"disabled"},"path":path,"in_path":in_path}),
    )
}

pub fn status(ensure: bool, authorize: impl FnOnce() -> Result<()>) -> Result<Value> {
    let root = paths::managed();
    let path = external(&root)?;
    let current = status_at(&root, &path, None)?;
    if !ensure || current["state"] == "conflict" {
        return Ok(current);
    }
    guarded(&root, || {
        authorize()?;
        #[cfg(unix)]
        if paths::launcher()?.launcher_path == path {
            let text = paths::read_launcher(&path)?;
            repair::direct_release(&dunce::canonicalize(&root)?, &text)?;
            fs::create_dir_all(root.join("bin"))?;
            paths::plain(&root.join("bin"), true)?;
            publish(&internal(&root), &text)?;
        }
        ensure!(paths::launcher()?.launcher_path == internal(&dunce::canonicalize(&root)?));
        status_at(&dunce::canonicalize(&root)?, &path, Some(true))
    })
}

pub fn guarded<T>(root: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let _install = lock(root)?;
    locked(root, &external(root)?, work)
}

fn locked<T>(root: &Path, external_path: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    paths::plain(root, true)?;
    let db_path = root.join("update.lock.sqlite");
    regular_if_present(&db_path)?;
    for suffix in ["-journal", "-wal", "-shm"] {
        regular_if_present(&root.join(format!("update.lock.sqlite{suffix}")))?;
    }
    let mut db = rusqlite::Connection::open(db_path)?;
    db.busy_timeout(Duration::ZERO)?;
    let _tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let tables: i64 = _tx.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))?;
    ensure!(tables == 0, "unexpected lock database schema");
    let gui = root.join("gui-update-state.json");
    regular_if_present(&gui)?;
    ensure!(!crate::daemon::keepalive::state_file_in_progress(&gui));
    #[cfg(unix)]
    let cli = entry(&dunce::canonicalize(root)?, external_path)
        .is_ok()
        .then_some((external_path, false));
    #[cfg(windows)]
    let cli = {
        ensure!(external_path == internal(root));
        None
    };
    repair::inspect(root, &internal(root), cli)?;
    work()
}

pub fn uninstall(stop: impl FnOnce() -> Result<()>) -> Result<()> {
    let root = paths::managed();
    let path = external(&root)?;
    remove(&root, &path, &paths::data()?, || {
        ensure!(paths::launcher()?.launcher_path == internal(&dunce::canonicalize(&root)?));
        stop()
    })
}

pub(crate) fn remove(
    root: &Path,
    path: &Path,
    data: &Path,
    stop: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let _install = lock(root)?;
    paths::plain(root, true)?;
    // Only SQLite itself may create and retire sidecars during this
    // transaction. Never let opening the lock overwrite pre-existing files.
    for suffix in ["-journal", "-wal", "-shm"] {
        ensure!(!regular_if_present(
            &root.join(format!("update.lock.sqlite{suffix}"))
        )?);
    }
    locked(root, path, || {
        let canonical = dunce::canonicalize(root)?;
        ensure!(!data.starts_with(&canonical), "data inside installation");
        let plan = super::uninstall::Plan::scan(root)?;
        stop()?;
        ensure!(
            plan == super::uninstall::Plan::scan(root)?,
            "installation changed"
        );
        #[cfg(unix)]
        if entry(&canonical, path).is_ok() {
            cli(&canonical, path, Some(false))?;
        }
        #[cfg(windows)]
        cli(root, path, Some(false))?;
        plan.remove(root)
    })?;
    // SQLite may retire its own sidecars on close. Only unlink the lock
    // itself under the outer install lock. A nonempty root is never removed.
    let db = root.join("update.lock.sqlite");
    paths::plain(&db, false)?;
    fs::remove_file(db)?;
    fs::remove_dir(root)?;
    Ok(())
}
