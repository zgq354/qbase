// Remove with the last installations that predate the channel-independent layout.
use super::{plain, regular_if_present, shared_template, shell_path, template};
use anyhow::{ensure, Result};
use std::{collections::BTreeMap, path::Path};

fn legacy(root: &Path) -> bool {
    root.file_name().is_some_and(|name| name == "preview")
}

pub(crate) fn lock_name(root: &Path) -> &'static str {
    if legacy(root) {
        "preview.install.lock"
    } else {
        "managed.install.lock"
    }
}

pub(crate) fn write_receipt(dir: &Path, receipt: &serde_json::Value, current: bool) -> Result<()> {
    let name = if current {
        "release.json"
    } else {
        "preview.json"
    };
    std::fs::write(dir.join(name), receipt.to_string())?;
    Ok(())
}

pub(crate) fn target_launcher(dir: &Path, name: &str, node_sha: Option<&str>) -> Result<String> {
    if let Some(sha) = node_sha.filter(|_| receipt_name(dir).ok() == Some("release.json")) {
        ensure!(super::is_valid_sha256(sha));
        return Ok(shared_template(
            name,
            "$HOME/.local/share/qbase/managed",
            sha,
            cfg!(windows),
        ));
    }
    if cfg!(unix) && receipt_name(dir)? == "preview.json" {
        let absolute = shell_path(&dunce::canonicalize(dir)?);
        return Ok(template(name, &absolute, false).replacen(
            "# qbase-managed",
            "# qbase-preview",
            1,
        ));
    }
    Ok(template(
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

pub(crate) fn check_duplicate(
    dir: &Path,
    receipt: &serde_json::Value,
    allowed: &mut BTreeMap<String, Option<String>>,
) -> Result<()> {
    let old = dir.join("preview.json");
    if regular_if_present(&old)? && regular_if_present(&dir.join("release.json"))? {
        ensure!(plain(&old, false)?.len() <= 1024 * 1024);
        ensure!(serde_json::from_slice::<serde_json::Value>(&std::fs::read(old)?)? == *receipt);
        allowed.insert("preview.json".into(), None);
    }
    Ok(())
}

pub(crate) fn matches_unix(root: &Path, name: &str, text: &str) -> bool {
    if cfg!(windows) {
        return false;
    }
    let absolute = template(name, &shell_path(&root.join(name)), false);
    if text == absolute.replacen("# qbase-managed", "# qbase-preview", 1) {
        return true;
    }
    let base = if legacy(root) { "preview" } else { "managed" };
    let home = template(
        name,
        &format!("$HOME/.local/share/qbase/{base}/{name}"),
        false,
    );
    text == home || (legacy(root) && text == home.replace("# qbase-managed", "# qbase-preview"))
}

#[cfg(unix)]
pub(crate) fn is_forwarder(root: &Path, text: &str, forwarder: &str) -> bool {
    let (template, prefix) = if legacy(root) {
        ("#!/bin/sh\n# qbase-preview-forwarder\nexec \"$HOME/.local/share/qbase/preview/bin/qbase\" \"$@\"\n", "$HOME/.local/share/qbase/preview")
    } else {
        (forwarder, "$HOME/.local/share/qbase/managed")
    };
    text == template || text == template.replace(prefix, &shell_path(root))
}

pub(crate) fn previous_root(managed: &Path) -> std::path::PathBuf {
    if cfg!(windows)
        && managed
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("managed"))
        && managed
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("qbase"))
        && managed
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("Programs"))
    {
        return managed
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .expect("matched Windows managed layout")
            .join("qbase")
            .join("preview");
    }
    managed.with_file_name("preview")
}

#[cfg(test)]
mod previous_root_tests {
    use super::previous_root;
    use std::path::Path;

    #[test]
    fn previous_root_supports_isolated_test_layout() {
        assert_eq!(previous_root(Path::new("/tmp/test/managed")), Path::new("/tmp/test/preview"));
    }

    #[cfg(windows)]
    #[test]
    fn previous_root_maps_programs_install_to_data_parent() {
        assert_eq!(
            previous_root(Path::new(r"C:\Users\Alice\AppData\Local\Programs\qbase\managed")),
            Path::new(r"C:\Users\Alice\AppData\Local\qbase\preview")
        );
        assert_eq!(
            previous_root(Path::new(r"C:\Users\Alice\AppData\Local\pRoGrAmS\QbAsE\MaNaGeD")),
            Path::new(r"C:\Users\Alice\AppData\Local\qbase\preview")
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::bootstrap::{maintenance, verify_then_retire};
    use crate::platform::{nonce, paths};
    use maintenance::{lock, publish, retire, retire_before_fresh_install, retirement_target};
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
        assert!(verify_then_retire(&managed, || anyhow::bail!("invalid UI")).is_err());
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
        assert!(maintenance::validate_migration_marker(&marker).is_err());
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
            let text = target_launcher(&dir, name, None)?;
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
