use super::{lock, paths, regular_if_present, repair};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub fn internal(root: &Path) -> PathBuf {
    root.join(if cfg!(windows) {
        "bin/qbase.cmd"
    } else {
        "bin/qbase"
    })
}

fn external(root: &Path) -> Result<PathBuf> {
    if cfg!(windows) {
        return Ok(internal(root));
    }
    Ok(std::env::home_dir()
        .context("home")?
        .join(".local/bin/qbase"))
}

#[cfg(unix)]
fn entry(root: &Path, path: &Path) -> Result<Option<String>> {
    let bin = path.parent().context("bin")?;
    if bin.try_exists()? || bin.is_symlink() {
        paths::plain(bin, true)?;
    }
    if !regular_if_present(path)? {
        return Ok(None);
    }
    let text = paths::read_launcher(path)?;
    if text != repair::FORWARDER
        && text
            != repair::FORWARDER
                .replace("$HOME/.local/share/qbase/preview", &paths::shell_path(root))
    {
        repair::direct_release(root, &text)?;
    }
    Ok(Some(text))
}

#[cfg(unix)]
fn cli(root: &Path, path: &Path, set: Option<bool>) -> Result<(bool, bool)> {
    let old = entry(root, path)?;
    let bin = path.parent().context("bin")?;
    if let Some(enabled) = set {
        if enabled {
            fs::create_dir_all(bin)?;
            paths::plain(bin, true)?;
            if old.as_deref() != Some(repair::FORWARDER) {
                let backup = bin.join(format!(".qbase-{}", super::nonce()?));
                super::replace_launcher(path, repair::FORWARDER, &backup, old.as_deref())?;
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
    use std::{os::windows::process::CommandExt, process::Command};
    paths::plain(&root.join("bin"), true)?;
    repair::direct_release(root, &paths::read_launcher(path)?)?;
    // Keep the internal command for daemon startup. Only edit the user's exact PATH component.
    let powershell = PathBuf::from(std::env::var_os("SystemRoot").context("Windows")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let script = r#"
        $ErrorActionPreference='Stop'
        $p=[Environment]::GetEnvironmentVariable('Path','User')
        $bin=$env:QBASE_BIN
        $has=($p -split ';') -contains $bin
        if ($env:QBASE_MODE -eq 'on' -and !$has) {
            $next=if ($p) { "$p;$bin" } else { $bin }
            [Environment]::SetEnvironmentVariable('Path',$next,'User')
        } elseif ($env:QBASE_MODE -eq 'off' -and $has) {
            [Environment]::SetEnvironmentVariable('Path',(($p -split ';' | Where-Object { $_ -ne $bin }) -join ';'),'User')
        }
        [int](([Environment]::GetEnvironmentVariable('Path','User') -split ';') -contains $bin)
        "#;
    let output = Command::new(powershell)
        .creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("QBASE_BIN", root.join("bin"))
        .env(
            "QBASE_MODE",
            match set {
                Some(true) => "on",
                Some(false) => "off",
                None => "read",
            },
        )
        .output()?;
    ensure!(output.status.success());
    let enabled = match std::str::from_utf8(&output.stdout)?.trim() {
        "1" => true,
        "0" => false,
        _ => anyhow::bail!("PATH"),
    };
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

pub fn status(set: Option<bool>) -> Result<Value> {
    let root = paths::preview();
    let path = external(&root)?;
    let current = status_at(&root, &path, None)?;
    if set.is_none() || current["state"] == "conflict" {
        return Ok(current);
    }
    guarded(&root, || {
        #[cfg(unix)]
        if paths::launcher()?.launcher_path == path {
            let text = paths::read_launcher(&path)?;
            repair::direct_release(&dunce::canonicalize(&root)?, &text)?;
            fs::create_dir_all(root.join("bin"))?;
            paths::plain(&root.join("bin"), true)?;
            super::publish(&internal(&root), &text)?;
        }
        ensure!(paths::launcher()?.launcher_path == internal(&dunce::canonicalize(&root)?));
        status_at(&dunce::canonicalize(&root)?, &path, set)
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
    let mut db = rusqlite::Connection::open(db_path)?;
    db.busy_timeout(Duration::ZERO)?;
    let _tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let gui = root.join("gui-update-state.json");
    regular_if_present(&gui)?;
    ensure!(!crate::keepalive::state_file_in_progress(&gui));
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
    let root = paths::preview();
    let path = external(&root)?;
    remove(&root, &path, &paths::data()?, || {
        ensure!(paths::launcher()?.launcher_path == internal(&dunce::canonicalize(&root)?));
        stop()
    })
}

pub(super) fn remove(
    root: &Path,
    path: &Path,
    data: &Path,
    stop: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let _install = lock(root)?;
    locked(root, path, || {
        let canonical = dunce::canonicalize(root)?;
        ensure!(!data.starts_with(&canonical), "data inside installation");
        stop()?;
        #[cfg(unix)]
        if entry(&canonical, path).is_ok() {
            cli(&canonical, path, Some(false))?;
        }
        #[cfg(windows)]
        cli(root, path, Some(false))?;
        // Windows SQLite handles do not share delete access. Retire the
        // payload under both locks, then unlink the closed lock under install.lock.
        #[cfg(windows)]
        for item in fs::read_dir(root)? {
            let item = item?;
            if item.file_name() == "update.lock.sqlite" {
                continue;
            }
            if item.file_type()?.is_dir() {
                fs::remove_dir_all(item.path())?;
            } else {
                fs::remove_file(item.path())?;
            }
        }
        #[cfg(unix)]
        fs::remove_dir_all(root)?;
        Ok(())
    })?;
    #[cfg(windows)]
    {
        fs::remove_file(root.join("update.lock.sqlite"))?;
        fs::remove_dir(root)?;
    }
    Ok(())
}
