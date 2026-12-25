// Remove with the last installations that predate the channel-independent layout.
use super::{maintenance, paths, regular_if_present, repair};
use anyhow::{ensure, Context, Result};
use std::{collections::BTreeMap, path::Path};

fn legacy(root: &Path) -> bool {
    root.file_name().is_some_and(|name| name == "preview")
}

pub(super) fn lock_name(root: &Path) -> &'static str {
    if legacy(root) {
        "preview.install.lock"
    } else {
        "managed.install.lock"
    }
}

pub(super) fn write_receipt(dir: &Path, receipt: &serde_json::Value, current: bool) -> Result<()> {
    let name = if current {
        "release.json"
    } else {
        "preview.json"
    };
    std::fs::write(dir.join(name), receipt.to_string())?;
    Ok(())
}

pub(super) fn target_launcher(dir: &Path, name: &str) -> Result<String> {
    if cfg!(unix) && receipt_name(dir)? == "preview.json" {
        let absolute = paths::shell_path(&dunce::canonicalize(dir)?);
        return Ok(paths::template(name, &absolute, false).replacen(
            "# qbase-managed",
            "# qbase-preview",
            1,
        ));
    }
    Ok(paths::template(
        name,
        &format!("$HOME/.local/share/qbase/managed/{name}"),
        cfg!(windows),
    ))
}

pub(crate) fn receipt_name(dir: &Path) -> Result<&'static str> {
    if !regular_if_present(&dir.join("release.json"))?
        && regular_if_present(&dir.join("preview.json"))?
    {
        return Ok("preview.json");
    }
    Ok("release.json")
}

pub(super) fn check_duplicate(
    dir: &Path,
    receipt: &serde_json::Value,
    allowed: &mut BTreeMap<String, Option<String>>,
) -> Result<()> {
    let old = dir.join("preview.json");
    if regular_if_present(&old)? && regular_if_present(&dir.join("release.json"))? {
        ensure!(paths::plain(&old, false)?.len() <= 1024 * 1024);
        ensure!(serde_json::from_slice::<serde_json::Value>(&std::fs::read(old)?)? == *receipt);
        allowed.insert("preview.json".into(), None);
    }
    Ok(())
}

pub(crate) fn matches_unix(root: &Path, name: &str, text: &str) -> bool {
    if cfg!(windows) {
        return false;
    }
    let absolute = paths::template(name, &paths::shell_path(&root.join(name)), false);
    if text == absolute.replacen("# qbase-managed", "# qbase-preview", 1) {
        return true;
    }
    let base = if legacy(root) { "preview" } else { "managed" };
    let home = paths::template(
        name,
        &format!("$HOME/.local/share/qbase/{base}/{name}"),
        false,
    );
    text == home || (legacy(root) && text == home.replace("# qbase-managed", "# qbase-preview"))
}

#[cfg(unix)]
pub(super) fn is_forwarder(root: &Path, text: &str) -> bool {
    let (template, prefix) = if legacy(root) {
        ("#!/bin/sh\n# qbase-preview-forwarder\nexec \"$HOME/.local/share/qbase/preview/bin/qbase\" \"$@\"\n", "$HOME/.local/share/qbase/preview")
    } else {
        (repair::FORWARDER, "$HOME/.local/share/qbase/managed")
    };
    text == template || text == template.replace(prefix, &paths::shell_path(root))
}

pub(super) fn retire_before_fresh_install(
    managed: &Path,
    stop: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    let Some(old) = retirement_target(managed)? else {
        return Ok(());
    };
    retire(&old, &maintenance::external(&old)?, &paths::data()?, stop)
        .inspect(|_| crate::diagnostics::log("INFO", "install", "legacy_retired"))
}

fn retirement_target(managed: &Path) -> Result<Option<std::path::PathBuf>> {
    let old = managed.with_file_name("preview");
    if !old.is_symlink() && !old.try_exists()? {
        return Ok(None);
    }
    if managed.try_exists()? {
        paths::plain(managed, true)?;
        let bin = managed.join("bin");
        if bin.is_symlink() || bin.try_exists()? {
            paths::plain(&bin, true)?;
        }
        if regular_if_present(&maintenance::internal(managed))? {
            paths::launcher_at(managed)?;
            return Ok(None);
        }
        // Do not retire a working installation into a conflicting repair.
        repair::inspect(managed, &maintenance::internal(managed), None)?;
        let marker = managed.join("v2-migrated.json");
        if regular_if_present(&marker)? {
            super::validate_migration_marker(&marker)?;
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

fn retire(
    old: &Path,
    entry: &Path,
    data: &Path,
    stop: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    maintenance::remove(old, entry, data, || {
        let root = dunce::canonicalize(old)?;
        let internal = maintenance::internal(&root);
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::bootstrap::{lock, nonce, publish};
    use serde_json::json;
    use std::fs;

    #[test]
    fn retirement_checks_ownership_and_both_locks_before_shutdown() -> Result<()> {
        let home = dunce::canonicalize(std::env::temp_dir())?.join(nonce()?);
        let old = home.join("preview");
        let managed = home.join("managed");
        let release = old.join("release.old");
        let external = home.join("qbase");
        let internal = maintenance::internal(&old);
        assert!(retirement_target(&managed)?.is_none());
        fs::create_dir_all(&release)?;
        assert_eq!(retirement_target(&managed)?.as_ref(), Some(&old));
        fs::create_dir(&managed)?;
        assert_eq!(retirement_target(&managed)?.as_ref(), Some(&old));
        fs::create_dir(managed.join("bin"))?;
        assert_eq!(retirement_target(&managed)?.as_ref(), Some(&old));
        fs::remove_dir(managed.join("bin"))?;
        fs::remove_dir(&managed)?;
        fs::create_dir(old.join("bin"))?;
        let platform = crate::bootstrap::platform(std::env::consts::OS, std::env::consts::ARCH)?;
        let mut receipt = json!({"version":"1", "schema_version":1, "channel":"preview"});
        for part in ["git", "node", "cli"] {
            receipt[format!("{platform}-{part}")] = json!("a".repeat(64));
        }
        fs::write(release.join("preview.json"), receipt.to_string())?;
        publish(
            &internal,
            &paths::template(
                "release.old",
                "$HOME/.local/share/qbase/preview/release.old",
                false,
            )
            .replace("# qbase-managed", "# qbase-preview"),
        )?;
        publish(&external, "#!/bin/sh\n# qbase-preview-forwarder\nexec \"$HOME/.local/share/qbase/preview/bin/qbase\" \"$@\"\n")?;
        let kept = [
            "preferences.json",
            "runtime/registry.yaml",
            "backups/file",
            "vault/note.md",
            "skills/SKILL.md",
        ]
        .map(|p| home.join(p));
        for path in &kept {
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, "keep")?;
        }
        assert!(
            crate::bootstrap::verify_then_retire(&managed, || anyhow::bail!("invalid UI")).is_err()
        );
        assert!(!home.join("preview.install.lock").exists());
        assert!(internal.exists() && external.exists() && release.join("preview.json").exists());
        fs::create_dir(&managed)?;
        let marker = managed.join("v2-migrated.json");
        let unchanged = || {
            assert!(
                retire_before_fresh_install(&managed, |_| panic!("unexpected shutdown")).is_err()
            );
            assert!(!home.join("preview.install.lock").exists());
            assert!(internal.exists() && external.exists());
            assert_eq!(
                fs::read_to_string(release.join("preview.json")).unwrap(),
                receipt.to_string()
            );
        };
        fs::write(&marker, "malformed")?;
        unchanged();
        fs::remove_file(&marker)?;
        std::os::unix::fs::symlink(release.join("preview.json"), &marker)?;
        unchanged();
        fs::remove_file(&marker)?;
        fs::write(
            &marker,
            r#"{"schema_version":1,"release":"release.missing","release_plan_id":"old"}"#,
        )?;
        fs::set_permissions(&marker, std::os::unix::fs::PermissionsExt::from_mode(0o444))?;
        assert!(crate::bootstrap::validate_migration_marker(&marker).is_err());
        unchanged();
        fs::remove_file(marker)?;
        fs::remove_dir(&managed)?;
        let forwarder = fs::read(&external)?;
        fs::write(&external, "#!/bin/sh\nexit 1\n")?;
        assert!(maintenance::entry(&old, &external).is_err());
        fs::write(&external, forwarder)?;
        let unknown = release.join("notes.txt");
        fs::write(&unknown, "private")?;
        let refuse = || retire(&old, &external, &home, |_| panic!("unexpected shutdown"));
        assert!(refuse().is_err());
        assert_eq!(fs::read_to_string(&unknown)?, "private");
        fs::remove_file(unknown)?;
        let guard = lock(&old)?;
        assert!(home.join("preview.install.lock").exists());
        assert!(refuse().is_err());
        drop(guard);
        let db = rusqlite::Connection::open(old.join("update.lock.sqlite"))?;
        db.execute_batch("BEGIN IMMEDIATE")?;
        assert!(refuse().is_err());
        drop(db);
        assert!(external.exists() && internal.exists());
        retire(&old, &external, &home, |root| {
            assert!(lock(root).is_err());
            assert!(db_busy(root)?);
            Ok(())
        })?;
        assert!(!old.exists() && !external.exists());
        fs::create_dir(&managed)?;
        assert!(lock(&managed).is_ok() && home.join("managed.install.lock").exists());
        for path in kept {
            assert_eq!(fs::read_to_string(path)?, "keep");
        }
        fs::remove_dir_all(home)?;
        Ok(())
    }

    #[test]
    fn launcher_and_receipt_follow_target_capabilities() -> Result<()> {
        let root = dunce::canonicalize(std::env::temp_dir())?.join(nonce()?);
        for current in [true, false] {
            let name = if current {
                "release.new"
            } else {
                "release.old"
            };
            let dir = root.join(name);
            fs::create_dir_all(&dir)?;
            write_receipt(&dir, &json!({}), current)?;
            assert_eq!(dir.join("release.json").exists(), current);
            assert_eq!(dir.join("preview.json").exists(), !current);
            let text = target_launcher(&dir, name)?;
            assert_eq!(text.contains("# qbase-managed"), current);
            assert!(paths::matches_launcher(&root, name, &text));
        }
        fs::remove_dir_all(root)?;
        Ok(())
    }

    fn db_busy(root: &Path) -> Result<bool> {
        let db = rusqlite::Connection::open(root.join("update.lock.sqlite"))?;
        db.busy_timeout(std::time::Duration::ZERO)?;
        Ok(db.execute_batch("BEGIN IMMEDIATE").is_err())
    }
}
