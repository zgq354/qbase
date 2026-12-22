use crate::paths;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    process::Command,
    sync::Mutex,
    time::Duration,
};

pub fn trusted(label: &str, url: &str) -> bool {
    label == "install"
        && matches!(
            url,
            "tauri://localhost/install.html" | "http://tauri.localhost/install.html"
        )
}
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
    let f = options.open(dir.join("preview.install.lock"))?;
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
pub fn nonce() -> Result<String> {
    let mut buf = [0; 32];
    getrandom::fill(&mut buf).map_err(|_| anyhow::anyhow!("random unavailable"))?;
    Ok(format!("{:x}", Sha256::digest(buf)))
}
fn platform() -> &'static str {
    if cfg!(windows) {
        "win32-x64"
    } else if cfg!(target_os = "macos") {
        "darwin-arm64"
    } else {
        "linux-x64"
    }
}
fn fetch(path: &str, seconds: u64) -> Result<impl Read> {
    let response = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(seconds))
        .build()
        .get(&format!("https://dl-qbase.zgq.me/{path}"))
        .call()?;
    ensure!(response.status() == 200);
    Ok(response.into_reader())
}
fn manifest(channel: &str) -> Result<Value> {
    ensure!(matches!(channel, "preview" | "canary" | "stable"));
    let mut data = vec![];
    fetch(&format!("channels/v2/{channel}.json"), 10)?
        .take(1048577)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= 1048576);
    let v: Value = serde_json::from_slice(&data)?;
    ensure!(v["schema_version"] == 2 && v["channel"] == channel);
    Ok(v)
}
static HINT: Mutex<Option<Value>> = Mutex::new(None);
pub fn hint() -> Value {
    HINT.lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| json!({"state":"unavailable"}))
}
fn compare_versions(remote: &str, current: &str) -> &'static str {
    let (Ok(v), Ok(cur)) = (semver::Version::parse(remote), semver::Version::parse(current)) else {
        return "unavailable";
    };
    if !v.build.is_empty() {
        return "unavailable";
    }
    if v > cur {
        "available"
    } else {
        "up_to_date"
    }
}

pub fn evaluate_gui_hint(
    manifest: &Value,
    channel: &str,
    platform: &str,
    current_version: &str,
) -> Value {
    let Some(plat) = manifest
        .get("components")
        .and_then(|c| c.get("platforms"))
        .and_then(|p| p.get(platform))
        .and_then(|p| p.as_object())
    else {
        return json!({"state": "unavailable"});
    };
    match plat.get("gui") {
        None | Some(Value::Null) => json!({
            "state": "not_published_on_channel",
            "channel": channel,
        }),
        Some(gui) => {
            let Some(remote) = gui.get("gui_version").and_then(|v| v.as_str()) else {
                return json!({"state": "unavailable"});
            };
            let state = compare_versions(remote, current_version);
            if state == "unavailable" {
                json!({"state": "unavailable"})
            } else {
                json!({"state": state, "channel": channel})
            }
        }
    }
}

pub fn refresh() {
    std::thread::spawn(|| {
        let mut retry = 60;
        loop {
            let result = paths::launcher()
                .and_then(|file| manifest(&file.channel).map(|v| (file.channel, v)));
            let delay = match result {
                Ok((channel, v)) => {
                    let hint = evaluate_gui_hint(
                        &v,
                        &channel,
                        platform(),
                        env!("CARGO_PKG_VERSION"),
                    );
                    *HINT.lock().unwrap() = Some(hint);
                    retry = 60;
                    21600
                }
                Err(_) => {
                    *HINT.lock().unwrap() = None;
                    let wait = retry;
                    retry = (retry * 2).min(21600);
                    wait
                }
            };
            std::thread::sleep(Duration::from_secs(delay));
        }
    });
}
fn download(part: &str, r: &Value, dir: &Path) -> Result<File> {
    let hash = r["sha256"].as_str().context("hash")?;
    ensure!(
        hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    );
    let format = if cfg!(windows) && part != "ui" {
        "zip"
    } else {
        "tar.gz"
    };
    let path = format!("blobs/{part}/{}/{hash}.{format}", &hash[..2]);
    let size = r["size"].as_u64().context("size")?;
    ensure!(size > 0 && size <= 96 * 1024 * 1024 && r["path"] == path && r["format"] == format);
    let file = dir.join(part);
    let mut out = File::create_new(&file)?;
    let mut reader = fetch(&path, 180)?.take(size + 1);
    let mut sha = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
        out.write_all(&buf[..n])?;
    }
    ensure!(out.metadata()?.len() == size && format!("{:x}", sha.finalize()) == hash);
    Ok(File::open(file)?)
}
fn unpack(part: &str, file: File, dir: &Path) -> Result<()> {
    let ui = part == "ui";
    let mut left = match part {
        "git" => 128,
        "node" => 192,
        _ => 32,
    } * 1024
        * 1024u64;
    let mut seen = std::collections::HashSet::new();
    let limit = left + 4194304;
    let mut save =
        |raw: &str, size: u64, folder: bool, link: bool, reader: &mut dyn Read| -> Result<()> {
            let name = raw.trim_end_matches('/');
            ensure!(name.split('/').all(|s| !s.is_empty()
                && !s.ends_with('.')
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-+".contains(&c))));
            ensure!(
                seen.insert(name.to_ascii_lowercase()) && seen.len() <= if ui { 256 } else { 4096 }
            );
            ensure!(match part {
                "node" => matches!(name, "bin/node" | "node.exe" | "node.LICENSE" | "bin"),
                "git" => name == "git" || name.starts_with("git/"),
                "cli" => matches!(name, "cli.mjs" | "LICENSE" | "yaml.LICENSE"),
                _ =>
                    matches!(name, "index.html" | "ui-manifest.json" | "assets")
                        || (name.starts_with("assets/")
                            && name.matches('/').count() == 1
                            && (name.ends_with(".js") || name.ends_with(".css"))),
            });
            ensure!(size <= left);
            left -= size;
            let path = dir.join(name);
            fs::create_dir_all(path.parent().unwrap())?;
            if link {
                ensure!(matches!(
                    name,
                    "git/bin/git-upload-pack" | "git/bin/git-receive-pack"
                ));
                #[cfg(unix)]
                std::os::unix::fs::symlink("git", path)?;
                #[cfg(windows)]
                anyhow::bail!("unexpected link");
            } else if folder {
                fs::create_dir_all(path)?
            } else {
                let mut output = File::create_new(path)?;
                ensure!(io::copy(&mut reader.take(size + 1), &mut output)? == size);
                #[cfg(unix)]
                if matches!(name, "bin/node" | "git/bin/git") {
                    use std::os::unix::fs::PermissionsExt;
                    output.set_permissions(fs::Permissions::from_mode(0o755))?;
                }
            }
            Ok(())
        };
    if cfg!(windows) && !ui {
        let mut zip = zip::ZipArchive::new(file)?;
        for i in 0..zip.len() {
            let mut item = zip.by_index(i)?;
            ensure!(!item.is_symlink());
            save(
                &item.name().to_string(),
                item.size(),
                item.is_dir(),
                false,
                &mut item,
            )?;
        }
    } else {
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file).take(limit));
        for item in tar.entries()?.raw(true) {
            let mut item = item?;
            let t = item.header().entry_type();
            ensure!(
                t.is_dir()
                    || t.is_file()
                    || (t.is_symlink() && item.link_name()?.as_deref() == Some(Path::new("git")))
            );
            let name = item.path()?.to_str().context("name")?.to_owned();
            save(&name, item.size(), t.is_dir(), t.is_symlink(), &mut item)?;
        }
    }
    Ok(())
}
fn publish(path: &Path, text: &str) -> Result<()> {
    let tmp = path.with_extension(nonce()?);
    let mut f = File::create_new(&tmp)?;
    f.write_all(text.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    f.sync_all()?;
    drop(f);
    fs::hard_link(&tmp, path)?;
    fs::remove_file(tmp)?;
    Ok(())
}
pub fn install(channel: &str, enable_cli: bool) -> Result<()> {
    let root = paths::preview();
    let m = manifest(channel)?;
    let id = nonce()?;
    let temp = root.parent().unwrap().join(format!("download.{id}"));
    fs::create_dir_all(&temp)?;
    let result = (|| -> Result<()> {
        let platform = platform();
        let mut preview = json!({"schema_version":1,"version":m["version"],"channel":channel});
        let ui = &m["components"]["ui"];
        let mut receipt = json!({"schema_version":2,"version":m["version"],"channel":channel,"release_plan_id":m["release_plan_id"],
 "ui_version":ui["ui_version"],"ui_archive_sha256":ui["sha256"],"ui_manifest_sha256":ui["ui_manifest_sha256"]});
        for key in ["version", "release_plan_id", "ui_version"] {
            ensure!(receipt[key].as_str().is_some_and(|s| !s.is_empty()))
        }
        let stage = temp.join("stage");
        fs::create_dir(&stage)?;
        for part in ["node", "git", "cli"] {
            let r = &m["components"]["platforms"][platform][part];
            unpack(part, download(part, r, &temp)?, &stage)?;
            preview[format!("{platform}-{part}")] = r["sha256"].clone();
            receipt[part] = r["sha256"].clone();
        }
        unpack("ui", download("ui", ui, &temp)?, &stage.join("ui"))?;
        ensure!(
            format!(
                "{:x}",
                Sha256::digest(fs::read(stage.join("ui/ui-manifest.json"))?)
            ) == ui["ui_manifest_sha256"]
        );
        let _lock = lock(&root)?;
        ensure!(!root.is_symlink());
        fs::create_dir_all(&root)?;
        ensure!(fs::read_dir(&root)?
            .all(|e| e
                .is_ok_and(|e| e.file_name() == "cache" || e.file_name() == "update.lock.sqlite")));
        let mut db = rusqlite::Connection::open(root.join("update.lock.sqlite"))?;
        let _tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let external = std::env::home_dir().unwrap().join(".local/bin/qbase");
        if enable_cli && !cfg!(windows) {
            ensure!(!external.try_exists()? && !external.is_symlink());
            fs::create_dir_all(external.parent().unwrap())?;
        }
        let name = format!("release.{id}");
        let dir = root.join(&name);
        fs::write(stage.join("preview.json"), preview.to_string())?;
        fs::write(stage.join("release-v2.json"), receipt.to_string())?;
        fs::write(stage.join("install.json"),json!({"schema_version":1,"install_kind":"managed","channel":channel,"install_root":root}).to_string())?;
        fs::rename(stage, &dir)?;
        let probe = Command::new(dir.join(if cfg!(windows) {
            "node.exe"
        } else {
            "bin/node"
        }))
        .arg(dir.join("cli.mjs"))
        .arg("--verify-ui")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .output()?;
        let check: Value = serde_json::from_slice(&probe.stdout)?;
        ensure!(
            probe.status.success()
                && check["ui_mode"] == "full"
                && check["ui_version"] == ui["ui_version"]
        );
        fs::create_dir(root.join("bin"))?;
        fs::write(
            root.join("v2-migrated.json"),
            json!({"schema_version":1,"release_plan_id":m["release_plan_id"],"release":name})
                .to_string(),
        )?;
        let target = root.join(if cfg!(windows) {
            "bin/qbase.cmd"
        } else {
            "bin/qbase"
        });
        publish(
            &target,
            &paths::template(
                &name,
                &format!("$HOME/.local/share/qbase/preview/{name}"),
                cfg!(windows),
            ),
        )?;
        if enable_cli {
            #[cfg(unix)] publish(&external,"#!/bin/sh\n# qbase-preview-forwarder\nexec \"$HOME/.local/share/qbase/preview/bin/qbase\" \"$@\"\n")?;
            #[cfg(windows)]
            ensure!(Command::new("powershell.exe").args(["-NoProfile","-Command","$ErrorActionPreference='Stop';$p=[Environment]::GetEnvironmentVariable('Path','User');if (($p -split ';') -notcontains $env:QBASE_BIN){[Environment]::SetEnvironmentVariable('Path',($p+';'+$env:QBASE_BIN),'User')}"]).env("QBASE_BIN",root.join("bin")).status()?.success());
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(temp);
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolation() {
        assert!(trusted("install", "tauri://localhost/install.html"));
        for url in [
            "http://127.0.0.1/install.html",
            "tauri://localhost/wait.html",
            "tauri://localhost/install.html?x",
        ] {
            assert!(!trusted("install", url));
        }
        assert!(!trusted("view-1", "tauri://localhost/install.html"));
        assert_eq!(compare_versions("1.0.0-beta.1", "0.1.0"), "available");
        assert_eq!(compare_versions("0.0.1", "0.1.0"), "up_to_date");
        assert_eq!(compare_versions("1.2", "0.1.0"), "unavailable");
    }

    #[test]
    fn gui_hint_distinguishes_all_four_states() {
        let available = json!({
            "schema_version": 2,
            "channel": "canary",
            "components": {
                "platforms": {
                    "darwin-arm64": {
                        "gui": { "gui_version": "0.2.0" }
                    }
                }
            }
        });
        assert_eq!(
            evaluate_gui_hint(&available, "canary", "darwin-arm64", "0.1.0"),
            json!({"state": "available", "channel": "canary"})
        );
        assert_eq!(
            evaluate_gui_hint(&available, "canary", "darwin-arm64", "0.2.0"),
            json!({"state": "up_to_date", "channel": "canary"})
        );

        // Missing gui key on valid v2 manifest -> not_published_on_channel
        let missing_gui = json!({
            "schema_version": 2,
            "channel": "preview",
            "components": {
                "platforms": {
                    "darwin-arm64": {
                        "cli": { "sha256": "a".repeat(64) }
                    }
                }
            }
        });
        assert_eq!(
            evaluate_gui_hint(&missing_gui, "preview", "darwin-arm64", "0.1.0"),
            json!({"state": "not_published_on_channel", "channel": "preview"})
        );

        // Explicit gui: null -> not_published_on_channel
        let null_gui = json!({
            "schema_version": 2,
            "channel": "preview",
            "components": {
                "platforms": {
                    "darwin-arm64": {
                        "gui": null
                    }
                }
            }
        });
        assert_eq!(
            evaluate_gui_hint(&null_gui, "preview", "darwin-arm64", "0.1.0"),
            json!({"state": "not_published_on_channel", "channel": "preview"})
        );

        // Unparseable version or build metadata -> unavailable
        let bad_version = json!({
            "schema_version": 2,
            "channel": "canary",
            "components": {
                "platforms": {
                    "darwin-arm64": {
                        "gui": { "gui_version": "not-a-semver" }
                    }
                }
            }
        });
        assert_eq!(
            evaluate_gui_hint(&bad_version, "canary", "darwin-arm64", "0.1.0"),
            json!({"state": "unavailable"})
        );

        let build_meta = json!({
            "schema_version": 2,
            "channel": "canary",
            "components": {
                "platforms": {
                    "darwin-arm64": {
                        "gui": { "gui_version": "0.2.0+build.1" }
                    }
                }
            }
        });
        assert_eq!(
            evaluate_gui_hint(&build_meta, "canary", "darwin-arm64", "0.1.0"),
            json!({"state": "unavailable"})
        );

        // Missing platform -> unavailable
        assert_eq!(
            evaluate_gui_hint(&missing_gui, "preview", "win32-x64", "0.1.0"),
            json!({"state": "unavailable"})
        );
    }
}

#[test]
#[ignore = "cross-installer test with temporary home"]
fn installer_probe() {
    let _lock = lock(&paths::preview()).unwrap();
}
