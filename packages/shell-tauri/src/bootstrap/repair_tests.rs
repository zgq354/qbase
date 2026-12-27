use super::maintenance::publish;
use super::*;
use std::path::PathBuf;

struct Installation {
    home: PathBuf,
    root: PathBuf,
    internal: PathBuf,
    external: PathBuf,
    state: PathBuf,
}

impl Drop for Installation {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

impl Installation {
    fn new() -> Result<Self> {
        let home = dunce::canonicalize(std::env::temp_dir())?.join(nonce()?);
        let root = home
            .join(".local")
            .join("share")
            .join("qbase")
            .join("managed");
        fs::create_dir_all(root.join("bin"))?;
        fs::create_dir_all(home.join(".local/bin"))?;
        let root = dunce::canonicalize(root)?;
        let internal = root
            .join("bin")
            .join(if cfg!(windows) { "qbase.cmd" } else { "qbase" });
        let external = home.join(".local/bin/qbase");
        let state = root.join("update-state.json");
        let fixture = Self {
            home,
            root,
            internal,
            external,
            state,
        };
        fixture.install("release.active", false, || Ok(()))?;
        Ok(fixture)
    }

    fn legacy() -> Result<Self> {
        let fixture = Self::new()?;
        fs::remove_file(fixture.root.join("v2-migrated.json"))?;
        Ok(fixture)
    }

    fn install(&self, name: &str, enable: bool, finish: impl FnOnce() -> Result<()>) -> Result<()> {
        let stage = self.home.join(nonce()?).join("stage");
        fs::create_dir_all(&stage)?;
        let mut v1_receipt = json!({"schema_version":1,"version":"1.0.0","channel":"preview"});
        if let Ok(target) = platform(std::env::consts::OS, std::env::consts::ARCH) {
            for part in ["node", "git", "cli"] {
                v1_receipt[format!("{target}-{part}")] = json!("a".repeat(64));
            }
        }
        fs::write(stage.join("release.json"), v1_receipt.to_string())?;
        let _guard = lock(&self.root)?;
        let mut db = rusqlite::Connection::open(self.root.join("update.lock.sqlite"))?;
        let _tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        commit_release(
            &self.root,
            &stage,
            name,
            &json!(name),
            None,
            cfg!(unix).then_some((self.external.as_path(), enable)),
            |_| Ok(()),
            finish,
        )
    }

    fn transaction(&self, committed: bool) -> Result<Value> {
        let active = self.root.join("release.active");
        let other = self.root.join("release.other");
        let (from, to) = if committed {
            (other, active)
        } else {
            (active, other)
        };
        Ok(json!({
            "schema_version":1, "transaction_id":"test", "from_version":"1", "to_version":"2",
            "state":if committed {"committed"} else {"rolled_back"},
            "from_release":from, "to_release":to, "launcher_path":self.internal,
            "started_at":"2026-01-01T00:00:00.000Z", "finished_at":"2026-01-01T00:00:01Z",
            "daemon_was_running":true, "old_daemon_restored":!committed,
            "previous_launcher":paths::template(from.file_name().unwrap().to_str().unwrap(), &paths::shell_path(&from), cfg!(windows))
        }))
    }
}

#[test]
fn terminal_state_is_retired_and_restored_on_late_failure() -> Result<()> {
    for committed in [true, false] {
        let f = Installation::new()?;
        let bytes = serde_json::to_vec_pretty(&f.transaction(committed)?)?;
        fs::write(&f.state, &bytes)?;
        let marker = f.root.join("v2-migrated.json");
        let old_marker = fs::read(&marker)?;
        let old_launcher = fs::read(&f.internal)?;
        let err = f
            .install("release.new", true, || {
                assert!(!f.state.exists());
                assert_ne!(fs::read(&f.internal)?, old_launcher);
                anyhow::bail!("late failure")
            })
            .unwrap_err();
        assert_eq!(err.to_string(), "late failure");
        assert_eq!(fs::read(&f.state)?, bytes);
        assert_eq!(fs::read(&marker)?, old_marker);
        assert_eq!(fs::read(&f.internal)?, old_launcher);
        assert!(!f.external.exists());
        f.install("release.new", true, || Ok(()))?;
        assert!(!f.state.exists());
        assert!(f.root.join("release.active").exists());
    }
    Ok(())
}

#[test]
fn shared_runtime_uninstall_scans_only_whitelisted_hashed_directories() -> Result<()> {
    let fixture = Installation::new()?;
    let root = fixture.home.join("runtime-only-root");
    fs::create_dir(&root)?;
    let hash = "a".repeat(64);
    let node = root.join("runtime").join(format!("node.{hash}"));
    let executable = if cfg!(windows) { node.join("node.exe") } else { node.join("bin/node") };
    fs::create_dir_all(executable.parent().context("node parent")?)?;
    fs::write(&executable, b"node")?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755))?;
    }
    fs::write(node.join("node.LICENSE"), b"license")?;
    assert!(uninstall::verify_runtime_part(&node, "node").is_ok());
    assert!(uninstall::Plan::scan(&root).is_ok());
    fs::write(node.join("unexpected.bin"), b"unknown")?;
    assert!(uninstall::verify_runtime_part(&node, "node").is_err());
    assert!(uninstall::Plan::scan(&root).is_err());
    fs::remove_file(node.join("unexpected.bin"))?;
    fs::create_dir(root.join("runtime/.tmp-node.invalid"))?;
    assert!(uninstall::Plan::scan(&root).is_err());
    fs::remove_dir(root.join("runtime/.tmp-node.invalid"))?;
    fs::write(root.join("runtime/unknown"), b"unknown")?;
    assert!(uninstall::Plan::scan(&root).is_err());
    fs::remove_file(root.join("runtime/unknown"))?;
    #[cfg(unix)] {
        std::os::unix::fs::symlink("missing", root.join("runtime/link"))?;
        assert!(uninstall::Plan::scan(&root).is_err());
    }
    Ok(())
}

#[test]
fn invalid_or_unreconciled_state_never_publishes() -> Result<()> {
    for missing in [false, true] {
        check_invalid_state(missing)?;
    }
    Ok(())
}

fn check_invalid_state(missing: bool) -> Result<()> {
    let f = Installation::new()?;
    if missing {
        fs::remove_file(&f.internal)?;
    }
    let original = fs::read(&f.internal).ok();
    let reject = |bytes: &[u8]| -> Result<()> {
        fs::write(&f.state, bytes)?;
        assert!(f.install("release.new", false, || Ok(())).is_err());
        assert_eq!(fs::read(&f.state)?, bytes);
        assert_eq!(fs::read(&f.internal).ok(), original);
        assert!(!f.root.join("release.new").exists());
        Ok(())
    };
    reject(b"{")?;
    let mut absent = f.transaction(true)?;
    absent["to_release"] = json!(f.root.join("release.absent"));
    reject(&serde_json::to_vec(&absent)?)?;
    #[cfg(unix)]
    {
        let link = f.root.join("release.link");
        std::os::unix::fs::symlink(&f.home, &link)?;
        absent["to_release"] = json!(link);
        reject(&serde_json::to_vec(&absent)?)?;
    }
    for (committed, field) in [(true, "to_release"), (false, "from_release")] {
        let mut tx = f.transaction(committed)?;
        tx[field] = json!(f.root.join("release.ACTIVE"));
        tx["daemon_was_running"] = json!(false);
        tx.as_object_mut().unwrap().remove("previous_launcher");
        reject(tx.to_string().as_bytes())?;
    }
    for field in ["started_at", "finished_at"] {
        for bad in [
            "2026-01-01X00:00:00Z",
            "2016-12-31T23:59:60Z",
            "2026-02-29T00:00:00Z",
            "2026-01-01T00:00:00.z",
            "2026-01-01T00:00:00+24:00",
            "2026-01-01T00:00:00",
        ] {
            let mut tx = f.transaction(true)?;
            tx[field] = json!(bad);
            reject(&serde_json::to_vec_pretty(&tx)?)?;
        }
    }
    for field in ["previous_launcher", "old_daemon_restored"] {
        let mut tx = f.transaction(false)?;
        tx.as_object_mut().unwrap().remove(field);
        reject(&serde_json::to_vec(&tx)?)?;
    }
    for patch in [
        json!({"old_daemon_restored":false}),
        json!({"previous_launcher":"foreign"}),
        json!({"state":"swapping"}),
        json!({"state":"verifying"}),
        json!({"state":"unknown"}),
        json!({"state":"recovery_required"}),
        json!({"state":"committed"}),
        json!({"started_at":"bad"}),
        json!({"schema_version":2}),
        json!({"child_pid":-1}),
        json!({"daemon_was_running":0}),
        json!({"launcher_path":f.state}),
        json!({"to_release":f.home.join("release.other")}),
    ] {
        let mut tx = f.transaction(false)?;
        tx.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        reject(&serde_json::to_vec(&tx)?)?;
    }
    let mut tx = f.transaction(true)?;
    tx.as_object_mut().unwrap().remove("finished_at");
    reject(&serde_json::to_vec(&tx)?)?;
    let mut tx = f.transaction(false)?;
    tx["started_at"] = json!("2024-02-29T23:59:59.123456+08:00");
    tx["daemon_was_running"] = json!(false);
    tx.as_object_mut().unwrap().remove("previous_launcher");
    tx.as_object_mut().unwrap().remove("old_daemon_restored");
    fs::write(&f.state, tx.to_string())?;
    f.install("release.new", false, || Ok(()))
}

#[test]
fn missing_internal_launcher_is_rebuilt_after_terminal_update() -> Result<()> {
    for committed in [true, false] {
        for forwarder in [false, true] {
            if forwarder && !cfg!(unix) {
                continue;
            }
            let f = Installation::new()?;
            let saved = serde_json::to_vec_pretty(&f.transaction(committed)?)?;
            fs::write(&f.state, &saved)?;
            if forwarder {
                publish(&f.external, repair::FORWARDER)?;
            }
            fs::remove_file(&f.internal)?;
            let err = f
                .install("release.new", false, || {
                    assert!(!f.state.exists() && f.internal.is_file());
                    anyhow::bail!("late failure")
                })
                .unwrap_err();
            assert_eq!(err.to_string(), "late failure");
            assert_eq!(fs::read(&f.state)?, saved);
            assert!(!f.internal.exists());
            f.install("release.new", false, || Ok(()))?;
            assert!(!f.state.exists());
            assert!(paths::matches_launcher(
                &f.root,
                "release.new",
                &paths::read_launcher(&f.internal)?
            ));
            if forwarder {
                assert_eq!(paths::read_launcher(&f.external)?, repair::FORWARDER);
            } else {
                assert!(!f.external.exists());
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_transaction_paths_handle_mixed_separators_case_and_verbatim_prefixes() -> Result<()> {
    for verbatim in [false, true] {
        let f = Installation::new()?;
        let mut tx = f.transaction(true)?;
        for key in ["launcher_path", "from_release", "to_release"] {
            let raw = tx[key].as_str().unwrap();
            let raw = raw.trim_start_matches(r"\\?\");
            let variant = if verbatim {
                format!(r"\\?\{raw}")
            } else {
                raw.replace('\\', "/").replacen("managed", "MANAGED", 1)
            };
            tx[key] = json!(variant);
        }
        fs::write(&f.state, tx.to_string())?;
        f.install("release.new", false, || Ok(()))?;
        assert!(!f.state.exists());
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn repair_identifies_short_shared_windows_launcher_without_payload() -> Result<()> {
    let f = Installation::new()?;
    let hash = "a".repeat(64);
    let launcher = crate::platform::shared_template("release.shared", "", &hash, true);
    assert_eq!(
        launcher,
        "@\"%~dp0..\\release.shared\\run.cmd\" %*\r\n"
    );
    assert_eq!(repair::direct_release(&f.root, &launcher)?, "release.shared");
    Ok(())
}

#[cfg(unix)]
#[test]
fn migrates_direct_entries_and_preserves_both_forwarder_formats() -> Result<()> {
    for enable in [true, false] {
        let f = Installation::new()?;
        fs::rename(&f.internal, &f.external)?;
        if enable {
            let absolute = paths::shell_path(&f.root.join("release.active"));
            fs::write(
                &f.external,
                paths::template("release.active", &absolute, false),
            )?;
        }
        let original = fs::read(&f.external)?;
        let mut tx = f.transaction(true)?;
        tx["launcher_path"] = json!(f.external);
        fs::write(&f.state, tx.to_string())?;
        let err = f
            .install("release.new", enable, || {
                assert_eq!(paths::read_launcher(&f.external)?, repair::FORWARDER);
                anyhow::bail!("late failure")
            })
            .unwrap_err();
        assert_eq!(err.to_string(), "late failure");
        assert_eq!(fs::read(&f.external)?, original);
        assert!(!f.internal.exists());
        assert_eq!(fs::read_to_string(&f.state)?, tx.to_string());
        f.install("release.new", enable, || Ok(()))?;
        assert_eq!(paths::read_launcher(&f.external)?, repair::FORWARDER);
        f.install("release.next", enable, || Ok(()))?;
        let absolute = repair::FORWARDER.replace("$HOME", &paths::shell_path(&f.home));
        fs::write(&f.external, &absolute)?;
        f.install("release.last", enable, || Ok(()))?;
        assert_eq!(paths::read_launcher(&f.external)?, absolute);
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn rejects_unsafe_internal_but_leaves_external_conflicts_untouched() -> Result<()> {
    use std::os::unix::fs::{symlink, PermissionsExt};
    for external in [true, false] {
        let f = Installation::new()?;
        let path = if external { &f.external } else { &f.internal };
        if external {
            publish(path, repair::FORWARDER)?;
        }
        let original = fs::read(path)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o775))?;
        assert_eq!(
            f.install(&format!("release.{}", nonce()?), false, || Ok(()))
                .is_ok(),
            external
        );
        assert_eq!(fs::read(path)?, original);
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
        fs::write(path, "foreign")?;
        assert_eq!(
            f.install(&format!("release.{}", nonce()?), true, || Ok(()))
                .is_ok(),
            external
        );
        assert_eq!(fs::read_to_string(path)?, "foreign");
        fs::remove_file(path)?;
        symlink(&f.state, path)?;
        assert_eq!(
            f.install(&format!("release.{}", nonce()?), true, || Ok(()))
                .is_ok(),
            external
        );
        assert!(path.is_symlink());
    }
    Ok(())
}

// Run after pnpm build. Exercise the actual runtime up to its first network step.
#[test]
#[ignore = "requires built runtime-node and Node 24"]
fn runtime_accepts_repaired_release() -> Result<()> {
    for committed in [true, false] {
        let f = Installation::new()?;
        let saved = f.transaction(committed)?.to_string();
        fs::write(&f.state, &saved)?;
        let check = |release: &str, stale: bool| -> Result<()> {
            let status = Command::new("node")
                .args(["--input-type=module", "-e", r#"
                    import assert from "node:assert/strict";
                    import { runSelfUpdate } from "../runtime-node/dist/distribution/distribution.js";
                    const [installDir, launcherPath, stale] = process.argv.slice(1);
                    const host = { acquireStartupGate: async () => ({ close() {} }) };
                    const onStep = () => { throw Error("passed recovery"); };
                    await assert.rejects(runSelfUpdate(host, { installDir, launcherPath, onStep }),
                      stale === "true" ? /Invalid update-state/ : /passed recovery/);
                "#])
                .arg(f.root.join(release)).arg(&f.internal).arg(stale.to_string())
                .env("HOME", &f.home).env("USERPROFILE", &f.home).status()?;
            ensure!(status.success());
            Ok(())
        };
        check("release.active", false)?;
        if committed {
            fs::remove_file(&f.internal)?;
        }
        f.install("release.new", false, || Ok(()))?;
        check("release.new", false)?;
        fs::write(&f.state, saved)?;
        check("release.new", true)?;
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn settings_switch_preserves_conflicts_and_migrates_owned_launchers() -> Result<()> {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let f = Installation::new()?;
    let status = |set| maintenance::status_at(&f.root, &f.external, set);
    assert_eq!(status(None)?["state"], "disabled");
    assert_eq!(status(Some(true))?["state"], "enabled");
    assert_eq!(fs::read_to_string(&f.external)?, repair::FORWARDER);
    assert_eq!(status(Some(false))?["state"], "disabled");
    fs::copy(&f.internal, &f.external)?;
    assert_eq!(status(Some(true))?["state"], "enabled");
    assert_eq!(fs::read_to_string(&f.external)?, repair::FORWARDER);
    fs::set_permissions(&f.external, fs::Permissions::from_mode(0o700))?;
    assert_eq!(status(Some(false))?["state"], "conflict");
    fs::remove_file(&f.external)?;
    symlink(&f.internal, &f.external)?;
    for set in [None, Some(true), Some(false)] {
        assert_eq!(status(set)?["state"], "conflict");
        assert!(f.external.is_symlink());
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn settings_uninstall_requires_both_locks_and_terminal_evidence() -> Result<()> {
    let f = Installation::legacy()?;
    let rejected = || {
        assert!(
            maintenance::remove(&f.root, &f.external, &f.home, || panic!("unexpected stop"))
                .is_err()
        );
        assert!(f.internal.exists());
    };
    let install = lock(&f.root)?;
    rejected();
    drop(install);
    let db = rusqlite::Connection::open(f.root.join("update.lock.sqlite"))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    rejected();
    drop(db);
    fs::write(&f.state, "{")?;
    rejected();
    let mut tx = f.transaction(false)?;
    tx["old_daemon_restored"] = json!(false);
    fs::write(&f.state, tx.to_string())?;
    rejected();
    tx["state"] = json!("switching");
    fs::write(&f.state, tx.to_string())?;
    rejected();
    fs::write(&f.state, f.transaction(true)?.to_string())?;
    assert!(maintenance::remove(&f.root, &f.external, &f.root, || panic!("data overlap")).is_err());
    assert!(
        maintenance::remove(&f.root, &f.external, &f.home, || anyhow::bail!("foreign")).is_err()
    );
    assert!(f.internal.exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn settings_uninstall_only_removes_managed_files() -> Result<()> {
    for owned in [true, false] {
        let f = Installation::legacy()?;
        let assets = [
            "vault/note.md",
            "vault/.git/HEAD",
            "backups/archive",
            "preferences.json",
            "runtime/registry.yaml",
            "skills/qbase/SKILL.md",
        ];
        for file in assets {
            let path = f.home.join(file);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, "keep")?;
        }
        publish(
            &f.external,
            if owned { repair::FORWARDER } else { "external" },
        )?;
        fs::write(&f.state, f.transaction(true)?.to_string())?;
        maintenance::remove(&f.root, &f.external, &f.home, || Ok(()))?;
        assert!(!f.root.exists());
        assert_eq!(f.external.exists(), !owned);
        if !owned {
            assert_eq!(fs::read_to_string(&f.external)?, "external");
        }
        for file in assets {
            assert_eq!(fs::read_to_string(f.home.join(file))?, "keep");
        }
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn uninstall_rejects_unknown_content_before_touching_the_installation() -> Result<()> {
    for name in [
        "notes/.qbase/config.yaml",
        "backups/archive",
        "preferences.json",
        ".git/HEAD",
        "skills/qbase/SKILL.md",
        "personal.txt",
        "bin/other",
        "cache/archive.zip",
        "release.mine/cli.mjs",
        "release.active/node.exe",
        "release.active/.git/config",
        "release.active/git/bin/passwords",
        "release.active/notes.md",
        "release.active/ui/assets/mine.js",
        "update.lock.sqlite-wal",
        "update.lock.sqlite-shm",
    ] {
        let f = Installation::legacy()?;
        let file = f.root.join(name);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(&file, b"user data")?;
        publish(&f.external, repair::FORWARDER)?;
        let launcher = fs::read(&f.internal)?;
        assert!(
            maintenance::remove(&f.root, &f.external, &f.home, || panic!(
                "stopped for {name}"
            ))
            .is_err()
        );
        assert_eq!(fs::read(&file)?, b"user data");
        assert_eq!(fs::read(&f.internal)?, launcher);
        assert_eq!(fs::read_to_string(&f.external)?, repair::FORWARDER);
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn uninstall_rechecks_links_and_content_after_shutdown() -> Result<()> {
    let f = Installation::legacy()?;
    let outside = f.home.join("outside");
    fs::create_dir(&outside)?;
    fs::write(outside.join("note.md"), "keep")?;
    let link = f.root.join("cache");
    std::os::unix::fs::symlink(&outside, &link)?;
    assert!(maintenance::remove(&f.root, &f.external, &f.home, || panic!("linked cache")).is_err());
    assert!(link.is_symlink());
    fs::remove_file(link)?;
    assert!(maintenance::remove(&f.root, &f.external, &f.home, || {
        fs::write(f.root.join("late.md"), "keep")?;
        Ok(())
    })
    .is_err());
    assert!(f.internal.exists());
    assert_eq!(fs::read_to_string(f.root.join("late.md"))?, "keep");
    assert_eq!(fs::read_to_string(outside.join("note.md"))?, "keep");
    Ok(())
}

#[test]
fn uninstall_inventory_rejects_nested_vault_and_unlisted_cache_bytes() -> Result<()> {
    let f = Installation::legacy()?;
    let vault = f.root.join("release.active/vault");
    let config = include_bytes!("../../../../examples/minimal-vault/.qbase/config.yaml");
    let note = include_bytes!("../../../../examples/minimal-vault/daily/2026/12/2026-12-13.md");
    fs::create_dir_all(vault.join(".qbase"))?;
    fs::create_dir_all(vault.join("daily"))?;
    fs::write(vault.join(".qbase/config.yaml"), config)?;
    fs::write(vault.join("daily/note.md"), note)?;
    assert!(uninstall::Plan::scan(&f.root).is_err());
    assert_eq!(fs::read(vault.join(".qbase/config.yaml"))?, config);
    assert_eq!(fs::read(vault.join("daily/note.md"))?, note);
    fs::rename(vault, f.home.join("vault"))?;
    let cache = f.root.join("cache");
    fs::create_dir(&cache)?;
    let hash = format!("{:x}", Sha256::digest(b"archive"));
    let file = cache.join(format!("{hash}.tar.gz"));
    fs::write(&file, b"archive")?;
    uninstall::Plan::scan(&f.root)?;
    fs::write(&file, b"my backup")?;
    assert!(uninstall::Plan::scan(&f.root).is_err());
    assert_eq!(fs::read(&file)?, b"my backup");
    Ok(())
}

#[cfg(unix)]
#[test]
fn forged_release_never_authorizes_shutdown_or_deletion() -> Result<()> {
    let f = Installation::legacy()?;
    let dir = f.root.join("release.personal");
    fs::create_dir(&dir)?;
    fs::write(
        dir.join("release.json"),
        r#"{"schema_version":1,"version":"personal"}"#,
    )?;
    for name in ["LICENSE", "cli.mjs"] {
        fs::write(dir.join(name), "personal")?;
    }
    assert!(
        maintenance::remove(&f.root, &f.external, &f.home, || panic!(
            "untrusted release"
        ))
        .is_err()
    );
    for name in ["LICENSE", "cli.mjs"] {
        assert_eq!(fs::read_to_string(dir.join(name))?, "personal");
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn migrated_release_cannot_fall_back_to_legacy_receipt_before_shutdown() -> Result<()> {
    let f = Installation::new()?;
    let marker = f.root.join("v2-migrated.json");
    let before = fs::read(&marker)?;
    let v1_path = f.root.join("release.active/release.json");
    let receipt = fs::read(&v1_path)?;
    assert!(
        maintenance::remove(&f.root, &f.external, &f.home, || panic!("unexpected stop")).is_err()
    );
    assert_eq!(fs::read(marker)?, before);
    assert_eq!(fs::read(v1_path)?, receipt);
    assert!(f.internal.exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn ui_requires_matching_receipt_and_complete_file_set() -> Result<()> {
    let f = Installation::new()?;
    let dir = f.root.join("release.active");
    let ui = dir.join("ui");
    fs::create_dir(&ui)?;
    let hash = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let manifest = json!({"schema_version":1,"entry":"index.html","ui_version":"1",
        "files":[{"path":"index.html","sha256":hash(b"valid")}] })
    .to_string();
    fs::write(ui.join("ui-manifest.json"), &manifest)?;
    let reject = || {
        assert!(
            maintenance::remove(&f.root, &f.external, &f.home, || panic!("invalid ui")).is_err()
        )
    };
    reject();
    let part = "a".repeat(64);
    let receipt = json!({"schema_version":2,"release_plan_id":"release.active","version":"1.0.0","channel":"preview",
        "node":part,"git":part,"cli":part,"ui_version":"1","ui_archive_sha256":part,"ui_manifest_sha256":hash(manifest.as_bytes())});
    fs::write(dir.join("release-v2.json"), receipt.to_string())?;
    reject();
    fs::write(ui.join("index.html"), "personal")?;
    reject();
    assert_eq!(fs::read_to_string(ui.join("index.html"))?, "personal");
    fs::write(ui.join("index.html"), "valid")?;
    fs::write(ui.join("ui-manifest.json"), format!("{manifest} "))?;
    reject();
    fs::write(ui.join("ui-manifest.json"), manifest)?;
    let marker = f.root.join("v2-migrated.json");
    let original = fs::read(&marker)?;
    fs::write(
        &marker,
        json!({"schema_version":1,"release":"release.active","release_plan_id":"different"})
            .to_string(),
    )?;
    reject();
    fs::write(marker, original)?;
    maintenance::remove(&f.root, &f.external, &f.home, || Ok(()))
}
