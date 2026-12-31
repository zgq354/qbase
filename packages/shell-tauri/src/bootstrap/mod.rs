use crate::platform::{legacy_preview, nonce, regular_if_present};
use maintenance::{lock, replace_launcher, replace_owned, validate_migration_marker};
pub(crate) use uninstall::platform;
use uninstall::is_valid_sha256;
mod uninstall;
#[cfg(windows)]
mod user_path;
pub mod maintenance;
mod repair;
mod progress;
pub use progress::InstallProgress;
use progress::{Progress, Stage};
#[cfg(test)]
mod repair_tests;

use crate::platform::paths;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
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
    ensure!(matches!(channel, "beta" | "canary" | "stable"));
    let mut data = vec![];
    fetch(&format!("channels/v2/{channel}.json"), 10)?
        .take(1048577)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= 1048576);
    let v: Value = serde_json::from_slice(&data)?;
    ensure!(v["schema_version"] == 2 && v["channel"] == channel);
    Ok(v)
}
#[derive(Clone, Debug)]
struct CachedHint {
    channel: String,
    release_id: String,
    value: Value,
    fetched_at: std::time::Instant,
}

const HINT_TTL: Duration = Duration::from_secs(600);

fn is_hint_fresh(cached_channel: &str, cached_release_id: &str, age: Duration, channel: &str, release_id: &str) -> bool {
    cached_channel == channel && cached_release_id == release_id && age < HINT_TTL
}

static HINT: Mutex<Option<CachedHint>> = Mutex::new(None);

fn auto_check_updates_enabled() -> bool {
    paths::data_path()
        .ok()
        .map(|home| crate::platform::preferences::auto_check_updates(&home))
        .unwrap_or(true)
}

fn with_auto_check<T>(enabled: bool, disabled: T, action: impl FnOnce() -> T) -> T {
    if enabled {
        action()
    } else {
        *HINT.lock().unwrap() = None;
        disabled
    }
}

pub fn hint() -> Value {
    with_auto_check(auto_check_updates_enabled(), json!({"state": "unavailable"}), hint_enabled)
}

fn hint_enabled() -> Value {
    let Ok(file) = paths::launcher() else {
        return json!({"state": "unavailable"});
    };
    let guard = HINT.lock().unwrap();
    if let Some(cached) = guard.as_ref() {
        let same_identity = cached.channel == file.channel && cached.release_id == file.release_id;
        if is_hint_fresh(&cached.channel, &cached.release_id, cached.fetched_at.elapsed(), &file.channel, &file.release_id) {
            return cached.value.clone();
        }
        let previous = same_identity.then(|| cached.value.clone());
        drop(guard);
        trigger_refresh_once();
        return previous.unwrap_or_else(|| json!({"state": "unavailable"}));
    }
    drop(guard);
    trigger_refresh_once();
    json!({"state": "unavailable"})
}

fn is_valid_component_ref(module: &str, r: &Value, format: &str) -> bool {
    let Some(obj) = r.as_object() else {
        return false;
    };
    let Some(hash) = obj.get("sha256").and_then(|v| v.as_str()) else {
        return false;
    };
    if !is_valid_sha256(hash) {
        return false;
    }
    let expected_path = format!("blobs/{module}/{}/{hash}.{format}", &hash[..2]);
    let max_size: u64 = if module == "ui" { 34 } else { 96 } * 1024 * 1024;
    let size = obj.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    size > 0
        && size <= max_size
        && obj.get("path").and_then(|v| v.as_str()) == Some(expected_path.as_str())
        && obj.get("format").and_then(|v| v.as_str()) == Some(format)
}

fn validate_v2_manifest_structure(manifest: &Value, channel: &str, platform: &str) -> bool {
    if manifest["schema_version"] != 2 || manifest["channel"] != channel {
        return false;
    }
    for key in ["version", "release_plan_id", "published_at"] {
        if !manifest[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return false;
        }
    }
    let ui = &manifest["components"]["ui"];
    if !is_valid_component_ref("ui", ui, "tar.gz")
        || !ui["ui_version"].as_str().is_some_and(|s| !s.trim().is_empty())
        || !ui["ui_manifest_sha256"].as_str().is_some_and(is_valid_sha256)
    {
        return false;
    }
    let plat = &manifest["components"]["platforms"][platform];
    if !plat.is_object() {
        return false;
    }
    let fmt = if platform.starts_with("win32") { "zip" } else { "tar.gz" };
    ["node", "git", "cli"]
        .iter()
        .all(|part| is_valid_component_ref(part, &plat[*part], fmt))
}

fn compare_versions_for_channel(remote: &str, current: &str, channel: &str) -> &'static str {
    let (Ok(v), Ok(cur)) = (semver::Version::parse(remote), semver::Version::parse(current)) else {
        return "unavailable";
    };
    if !v.build.is_empty() || !cur.build.is_empty() {
        return "unavailable";
    }
    let track = |version: &semver::Version| match version.pre.as_str().split('.').next() {
        None | Some("") => Some("stable"),
        Some("canary") => Some("canary"),
        Some("beta") => Some("beta"),
        _ => None,
    };
    let remote_track = track(&v);
    let current_track = track(&cur);
    if v == cur {
        "up_to_date"
    } else if remote_track == current_track {
        if v > cur { "available" } else { "up_to_date" }
    } else if remote_track == Some(channel) {
        "available"
    } else if v > cur {
        "available"
    } else {
        "up_to_date"
    }
}

fn canonical_release_notes_url(raw: &str) -> Option<String> {
    fn fits_limit(value: &str) -> bool {
        value.len() <= 512 && !value.bytes().any(|b| b.is_ascii_control())
    }
    if !fits_limit(raw) {
        return None;
    }
    let parsed = ureq::get(raw).request_url().ok()?;
    let url = parsed.as_url();
    let allowed = fits_limit(url.as_str())
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && match url.host_str() {
            Some("qbase.zgq.me") => url.path().starts_with('/'),
            Some("github.com") => url.path().starts_with("/zgq354/qbase/"),
            _ => false,
        };
    allowed.then(|| url.as_str().to_owned())
}

pub fn is_allowed_release_notes_url(raw: &str) -> bool {
    canonical_release_notes_url(raw).is_some()
}

fn canonical_gui_download_url(raw: &str) -> Option<String> {
    if raw.len() > 512 || raw.bytes().any(|b| b.is_ascii_control()) || raw.contains(['?', '#']) { return None; }
    let parsed = ureq::get(raw).request_url().ok()?;
    let url = parsed.as_url();
    if url.as_str() != raw || url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() ||
        url.path().split('/').any(|part| part == "..") || {
            let path = url.path().to_ascii_lowercase();
            path.contains("%2e") || path.contains("%2f") || path.contains("%5c")
        } { return None; }
    let allowed = match url.host_str() {
        Some("dl-qbase.zgq.me") => {
            let path = url.path();
            ["canary", "beta", "stable"].iter().any(|channel| {
                path.strip_prefix(&format!("/installers/{channel}/win32-x64/"))
                    .is_some_and(|name| {
                        !name.contains('/')
                            && name.strip_suffix(".exe").is_some_and(|stem| {
                                !stem.is_empty()
                                    && stem
                                        .bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                            })
                    })
            })
        }
        Some("github.com") => url.path().starts_with("/zgq354/qbase/releases/") && url.path().len() > "/zgq354/qbase/releases/".len(),
        _ => false,
    };
    allowed.then(|| raw.to_owned())
}

pub fn is_allowed_gui_download_url(raw: &str) -> bool { canonical_gui_download_url(raw).is_some() }

fn parse_release_notes(raw: &Value) -> Option<Value> {
    fn text(value: &Value, limit: usize) -> Option<&str> {
        let raw = value.as_str()?;
        // Match ECMAScript trim, including BOM and excluding NEXT LINE.
        let trimmed =
            raw.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
        (!raw.bytes().any(|b| b.is_ascii_control())
            && !trimmed.is_empty()
            && trimmed.chars().count() <= limit)
            .then_some(trimmed)
    }

    let mut notes = serde_json::Map::new();
    if let Some(summary) = raw.get("summary").and_then(|v| text(v, 280)) {
        notes.insert("summary".into(), json!(summary));
    }
    if let Some(items) = raw
        .get("items")
        .and_then(Value::as_array)
        .filter(|v| (1..=20).contains(&v.len()))
    {
        if let Some(list) = items
            .iter()
            .map(|v| text(v, 240))
            .collect::<Option<Vec<_>>>()
        {
            notes.insert("items".into(), json!(list));
        }
    }
    if let Some(url) = raw
        .get("url")
        .and_then(Value::as_str)
        .and_then(canonical_release_notes_url)
    {
        notes.insert("url".into(), json!(url.as_str()));
    }
    (!notes.is_empty()).then_some(Value::Object(notes))
}

pub fn evaluate_gui_hint(
    manifest: &Value,
    channel: &str,
    platform: &str,
    current_version: &str,
) -> Value {
    if !validate_v2_manifest_structure(manifest, channel, platform) {
        return json!({"state": "unavailable"});
    }
    let Some(plat) = manifest["components"]["platforms"][platform].as_object() else {
        return json!({"state": "unavailable"});
    };
    match plat.get("gui") {
        None | Some(Value::Null) => {
            let installer = match plat.get("gui_installer") {
                None | Some(Value::Null) => {
                    return json!({
                        "state": "not_published_on_channel",
                        "channel": channel,
                    });
                }
                Some(installer) => installer,
            };
            if platform != "win32-x64" || !installer.is_object() || installer["format"] != "exe" ||
                !installer["sha256"].as_str().is_some_and(is_valid_sha256) ||
                !installer["size"].as_u64().is_some_and(|size| size > 0 && size <= 96 * 1024 * 1024) { return json!({"state":"unavailable"}); }
            let Some(version) = installer["gui_version"].as_str().filter(|v| !v.trim().is_empty()) else { return json!({"state":"unavailable"}); };
            let Some(path) = installer["path"].as_str() else { return json!({"state":"unavailable"}); };
            let expected_url = format!("https://dl-qbase.zgq.me/{path}");
            let installer_prefix = format!("installers/{channel}/win32-x64/qbase-setup-");
            let valid_file = path.strip_prefix(&installer_prefix).is_some_and(|rest| {
                !rest.contains('/')
                    && rest.strip_suffix(".exe").is_some_and(|stem| {
                        !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    })
            });
            if path.contains("..") || !valid_file || installer["url"].as_str() != Some(expected_url.as_str()) { return json!({"state":"unavailable"}); }
            let Some(url) = installer["url"].as_str().and_then(canonical_gui_download_url) else { return json!({"state":"unavailable"}); };
            let state = compare_versions_for_channel(version, current_version, channel);
            if state == "available" {
                let mut hint = json!({"state":state,"channel":channel,"available":version,"delivery":"manual","download_url":url});
                if let Some(notes) = installer.get("release_notes").and_then(parse_release_notes) { hint["release_notes"] = notes; }
                hint
            } else if state == "up_to_date" { json!({"state":state,"channel":channel}) } else { json!({"state":"unavailable"}) }
        },
        Some(gui) => {
            if !is_valid_component_ref("gui", gui, "zip") {
                return json!({"state": "unavailable"});
            }
            let Some(remote) = gui.get("gui_version").and_then(|v| v.as_str()) else {
                return json!({"state": "unavailable"});
            };
            let state = compare_versions_for_channel(remote, current_version, channel);
            if state == "available" {
                let mut hint = json!({"state": state, "channel": channel, "available": remote});
                if let Some(notes) = gui.get("release_notes").and_then(parse_release_notes) {
                    hint["release_notes"] = notes;
                }
                hint
            } else if state == "unavailable" {
                json!({"state": "unavailable"})
            } else {
                json!({"state": state, "channel": channel})
            }
        }
    }
}

fn refresh_once() -> bool {
    with_auto_check(auto_check_updates_enabled(), true, refresh_once_enabled)
}

fn refresh_once_enabled() -> bool {
    let Ok(platform) = platform(std::env::consts::OS, std::env::consts::ARCH) else {
        return false;
    };
    match paths::launcher().and_then(|file| manifest(&file.channel).map(|v| (file, v))) {
        Ok((file, v)) => {
            let value = evaluate_gui_hint(&v, &file.channel, platform, env!("QBASE_GUI_VERSION"));
            *HINT.lock().unwrap() = Some(CachedHint {
                channel: file.channel,
                release_id: file.release_id,
                value,
                fetched_at: std::time::Instant::now(),
            });
            true
        }
        Err(_) => {
            *HINT.lock().unwrap() = None;
            false
        }
    }
}

#[cfg(test)]
mod hint_tests {
    use super::{is_hint_fresh, with_auto_check, CachedHint, HINT, HINT_TTL};
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn cached_hint_expires_at_ttl() {
        assert!(is_hint_fresh("canary", "r1", HINT_TTL - Duration::from_secs(1), "canary", "r1"));
        assert!(!is_hint_fresh("canary", "r1", HINT_TTL, "canary", "r1"));
        assert!(!is_hint_fresh("canary", "r1", Duration::ZERO, "beta", "r1"));
        assert!(!is_hint_fresh("canary", "r1", Duration::ZERO, "canary", "r2"));
    }

    #[test]
    fn disabled_auto_check_clears_hint_and_skips_refresh_action() {
        *HINT.lock().unwrap() = Some(CachedHint {
            channel: "beta".into(),
            release_id: "r1".into(),
            value: json!({"state": "available"}),
            fetched_at: std::time::Instant::now(),
        });
        let mut hint_action_called = false;
        let hint = with_auto_check(false, json!({"state": "unavailable"}), || {
            hint_action_called = true;
            json!({"state": "available"})
        });
        assert_eq!(hint, json!({"state": "unavailable"}));
        assert!(!hint_action_called);
        assert!(HINT.lock().unwrap().is_none());

        *HINT.lock().unwrap() = Some(CachedHint {
            channel: "beta".into(),
            release_id: "r1".into(),
            value: json!({"state": "available"}),
            fetched_at: std::time::Instant::now(),
        });
        let mut refresh_action_called = false;
        let refresh_success = with_auto_check(false, true, || {
            refresh_action_called = true;
            false
        });
        assert!(refresh_success);
        assert!(!refresh_action_called);
        assert!(HINT.lock().unwrap().is_none());
    }
}

static REFRESH_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn trigger_refresh_once() {
    use std::sync::atomic::Ordering;
    if REFRESH_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    std::thread::spawn(|| {
        let _ = refresh_once();
        REFRESH_IN_FLIGHT.store(false, Ordering::SeqCst);
    });
}

pub fn refresh() {
    std::thread::spawn(|| {
        let mut retry = 60;
        loop {
            let delay = if refresh_once() {
                retry = 60;
                21600
            } else {
                let wait = retry;
                retry = (retry * 2).min(21600);
                wait
            };
            std::thread::sleep(Duration::from_secs(delay));
        }
    });
}
fn try_cached_archive(
    root: &Path,
    hash: &str,
    format: &str,
    size: u64,
    progress: &mut Progress<'_>,
) -> Result<Option<File>> {
    let cache_dir = root.join("cache");
    if !cache_dir.try_exists()? || cache_dir.is_symlink() || paths::plain(&cache_dir, true).is_err() {
        return Ok(None);
    }
    let cached = cache_dir.join(format!("{hash}.{format}"));
    if !matches!(regular_if_present(&cached), Ok(true)) {
        return Ok(None);
    }
    let Ok(mut file) = File::open(&cached) else {
        return Ok(None);
    };
    if file.metadata().map(|m| m.len()).unwrap_or(0) != size {
        return Ok(None);
    }
    let mut sha = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut read_total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        read_total += n as u64;
        if read_total > size {
            return Ok(None);
        }
        sha.update(&buf[..n]);
    }
    if read_total != size || format!("{:x}", sha.finalize()) != hash {
        crate::platform::diagnostics::log("WARN", "install", "cache_miss_mismatch");
        return Ok(None);
    }
    let verified = File::open(&cached)?;
    progress.advance(size);
    crate::platform::diagnostics::log("INFO", "install", &format!("cache_hit hash={}", &hash[..12]));
    Ok(Some(verified))
}

fn acquire_archive_with<R: Read, F>(
    root: &Path,
    part: &str,
    r: &Value,
    dir: &Path,
    progress: &mut Progress<'_>,
    fetch_fn: F,
) -> Result<File>
where
    F: FnOnce(&str) -> Result<R>,
{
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
    if let Some(cached) = try_cached_archive(root, hash, format, size, progress)? {
        return Ok(cached);
    }
    let file = dir.join(part);
    let mut out = File::create_new(&file)?;
    stream_archive(fetch_fn(&path)?, &mut out, size, hash, progress)?;
    ensure!(out.metadata()?.len() == size);
    Ok(File::open(file)?)
}

fn download(
    root: &Path,
    part: &str,
    r: &Value,
    dir: &Path,
    progress: &mut Progress<'_>,
) -> Result<File> {
    acquire_archive_with(root, part, r, dir, progress, |path| fetch(path, 180))
}

fn stream_archive(
    reader: impl Read,
    mut out: impl Write,
    size: u64,
    hash: &str,
    progress: &mut Progress<'_>,
) -> Result<()> {
    let mut reader = reader.take(size + 1);
    let mut sha = Sha256::new();
    let mut buf = [0; 65536];
    let mut remaining = size;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        remaining = remaining.checked_sub(n as u64).context("oversized archive")?;
        sha.update(&buf[..n]);
        let mut written = 0;
        while written < n {
            match out.write(&buf[written..n]) {
                Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero).into()),
                Ok(k) => {
                    written += k;
                    progress.advance(k as u64);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.into()),
            }
        }
    }
    ensure!(remaining == 0, "incomplete archive");
    ensure!(format!("{:x}", sha.finalize()) == hash, "checksum mismatch");
    Ok(())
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
pub(crate) fn validate_channel(channel: &str) -> Result<(), InstallProgress> {
    if matches!(channel, "beta" | "canary" | "stable") {
        return Ok(());
    }
    crate::platform::diagnostics::log("WARN", "install", "invalid_channel");
    Err(InstallProgress::REJECTED)
}

pub fn install(
    channel: &str,
    mut send: impl FnMut(InstallProgress),
) -> Result<(), InstallProgress> {
    validate_channel(channel).inspect_err(|failure| send(*failure))?;
    crate::platform::diagnostics::log("INFO", "install", &format!("started channel={channel}"));
    let mut progress = Progress::new(&mut send);
    install_release(channel, &mut progress)
        .and_then(|_| crate::daemon::control::connected(Value::Null))
        // Return the same bounded snapshot even when the Channel is absent or delayed.
        .inspect(|_| progress.done())
        .map_err(|err| {
            progress.failed(&err);
            progress.fail()
        })
}

fn probe_runtime_executable(dir: &Path, part: &str) -> bool {
    let (exe, expected_prefix) = match part {
        "node" => (
            dir.join(if cfg!(windows) { "node.exe" } else { "bin/node" }),
            "v",
        ),
        "git" => (
            dir.join(if cfg!(windows) {
                "git/bin/git.exe"
            } else {
                "git/bin/git"
            }),
            "git version ",
        ),
        _ => return false,
    };
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.arg("--version");
    if part == "node" {
        cmd.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
    } else if part == "git" {
        cmd.env("GIT_EXEC_PATH", dir.join("git/bin"));
        #[cfg(target_os = "linux")]
        cmd.env("LD_LIBRARY_PATH", dir.join("git/lib"));
    }
    cmd.output().ok().is_some_and(|out| {
        out.status.success()
            && String::from_utf8_lossy(&out.stdout)
                .trim_start()
                .starts_with(expected_prefix)
    })
}

fn assess_existing_runtime(root: &Path, part: &str, hash: &str) -> Result<bool> {
    if !root.try_exists()? && !root.is_symlink() {
        return Ok(false);
    }
    paths::plain(root, true)?;
    let runtime_root = root.join("runtime");
    if !runtime_root.try_exists()? && !runtime_root.is_symlink() {
        return Ok(false);
    }
    paths::plain(&runtime_root, true)?;
    let target = runtime_root.join(format!("{part}.{hash}"));
    match uninstall::inspect_runtime_part(&target, part)? {
        uninstall::RuntimePartState::Missing | uninstall::RuntimePartState::IncompleteOwned => {
            Ok(false)
        }
        uninstall::RuntimePartState::Complete => Ok(probe_runtime_executable(&target, part)),
    }
}

fn probe_target(node_bin: &Path, dir: &Path, flag: &str) -> Result<Value> {
    let mut cmd = Command::new(node_bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = cmd
        .arg(dir.join("cli.mjs"))
        .arg(flag)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .output()?;
    ensure!(output.status.success(), "target CLI probe failed");
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub(crate) fn verify_then_retire(root: &Path, verify: impl FnOnce() -> Result<()>) -> Result<()> {
    verify()?;
    maintenance::retire_before_fresh_install(root, crate::daemon::client::stop_at)
        .inspect(|_| crate::platform::diagnostics::log("INFO", "install", "legacy_retirement_checked"))
        .inspect_err(|_| crate::platform::diagnostics::log("ERROR", "install", "legacy_retirement_failed"))
}

fn install_release(channel: &str, progress: &mut Progress<'_>) -> Result<()> {
    let platform = platform(std::env::consts::OS, std::env::consts::ARCH)?;
    let root = paths::managed();
    let m = manifest(channel)?;
    ensure!(validate_v2_manifest_structure(&m, channel, platform));
    let id = nonce()?;
    let temp = root.parent().unwrap().join(format!("download.{id}"));
    fs::create_dir_all(root.parent().unwrap())?;
    fs::create_dir(&temp)?;
    let result = (|| -> Result<()> {
        let mut v1_receipt = json!({"schema_version":1,"version":m["version"],"channel":channel});
        let ui = &m["components"]["ui"];
        let mut receipt = json!({"schema_version":2,"version":m["version"],"channel":channel,"release_plan_id":m["release_plan_id"],
 "ui_version":ui["ui_version"],"ui_archive_sha256":ui["sha256"],"ui_manifest_sha256":ui["ui_manifest_sha256"]});
        for key in ["version", "release_plan_id", "ui_version"] {
            ensure!(receipt[key].as_str().is_some_and(|s| !s.is_empty()))
        }
        let name = format!("release.{id}");
        let stage = temp.join(&name);
        fs::create_dir(&stage)?;
        let platform_parts = &m["components"]["platforms"][platform];
        let node_ref = &platform_parts["node"];
        let git_ref = &platform_parts["git"];
        let cli_ref = &platform_parts["cli"];
        let node_sha = node_ref["sha256"].as_str().context("node hash")?;
        let git_sha = git_ref["sha256"].as_str().context("git hash")?;
        let mut reuse_node = assess_existing_runtime(&root, "node", node_sha)?;
        let mut reuse_git = assess_existing_runtime(&root, "git", git_sha)?;
        crate::platform::diagnostics::log(
            "INFO",
            "install",
            &format!("runtime_reuse node={reuse_node} git={reuse_git}"),
        );
        for (part, r) in [("node", node_ref), ("git", git_ref), ("cli", cli_ref)] {
            v1_receipt[format!("{platform}-{part}")] = r["sha256"].clone();
            receipt[part] = r["sha256"].clone();
        }
        let mut download_parts = vec![("cli", cli_ref), ("ui", ui)];
        if !reuse_node {
            download_parts.push(("node", node_ref));
        }
        if !reuse_git {
            download_parts.push(("git", git_ref));
        }
        // All sizes are positive and bounded by validate_v2_manifest_structure.
        progress.start_download(
            download_parts
                .iter()
                .map(|(_, r)| r["size"].as_u64().unwrap())
                .sum(),
        );
        let mut archives = Vec::new();
        for (part, r) in download_parts {
            archives.push((part, download(&root, part, r, &temp, progress)?));
        }
        progress.stage(Stage::Unpack);
        let ui_dir = stage.join("ui");
        for (part, file) in archives {
            unpack(part, file, if part == "ui" { &ui_dir } else { &stage })?;
        }
        let node_rel = if cfg!(windows) { "node.exe" } else { "bin/node" };
        let existing_node_dir = root.join("runtime").join(format!("node.{node_sha}"));
        let existing_git_dir = root.join("runtime").join(format!("git.{git_sha}"));
        let probe_node_bin = if reuse_node {
            existing_node_dir.join(node_rel)
        } else {
            stage.join(node_rel)
        };
        let initial_capabilities =
            probe_target(&probe_node_bin, &stage, "--distribution-capabilities")?;
        let supports_shared = initial_capabilities["shared_runtime_v1"] == true
            && initial_capabilities["managed_layout"] == true;
        if !supports_shared && (reuse_node || reuse_git) {
            let mut missing_parts = Vec::new();
            if reuse_node {
                missing_parts.push(("node", node_ref));
                reuse_node = false;
            }
            if reuse_git {
                missing_parts.push(("git", git_ref));
                reuse_git = false;
            }
            progress.add_download_total(
                missing_parts
                    .iter()
                    .map(|(_, r)| r["size"].as_u64().unwrap())
                    .sum(),
            );
            let mut extra_archives = Vec::new();
            for (part, r) in missing_parts {
                extra_archives.push((part, download(&root, part, r, &temp, progress)?));
            }
            progress.stage(Stage::Unpack);
            for (part, file) in extra_archives {
                unpack(part, file, &stage)?;
            }
        }
        let mut shared_runtime = None;
        progress.stage(Stage::Verify);
        ensure!(
            format!(
                "{:x}",
                Sha256::digest(fs::read(stage.join("ui/ui-manifest.json"))?)
            ) == ui["ui_manifest_sha256"]
        );
        let _lock = lock(&root)?;
        ensure!(!root.is_symlink());
        fs::create_dir_all(&root)?;
        paths::plain(&root, true)?;
        let db_path = root.join("update.lock.sqlite");
        regular_if_present(&db_path)?;
        let mut db = rusqlite::Connection::open(db_path)?;
        db.busy_timeout(Duration::ZERO)?;
        let _tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure!(
            !crate::daemon::keepalive::state_file_in_progress(&root.join("gui-update-state.json")),
            "desktop update busy"
        );
        #[cfg(unix)]
        let external = std::env::home_dir()
            .context("home directory")?
            .join(".local/bin/qbase");
        #[cfg(unix)]
        let cli = Some((external.as_path(), true));
        #[cfg(windows)]
        let cli = None;
        verify_then_retire(&root, || {
            if reuse_node {
                uninstall::verify_runtime_part(&existing_node_dir, "node")?;
                ensure!(
                    probe_runtime_executable(&existing_node_dir, "node"),
                    "reused node runtime probe failed"
                );
            }
            if reuse_git {
                uninstall::verify_runtime_part(&existing_git_dir, "git")?;
                ensure!(
                    probe_runtime_executable(&existing_git_dir, "git"),
                    "reused git runtime probe failed"
                );
            }
            let verify_node_bin = if reuse_node {
                existing_node_dir.join(node_rel)
            } else {
                stage.join(node_rel)
            };
            let capabilities = probe_target(
                &verify_node_bin,
                &stage,
                "--distribution-capabilities",
            )?;
            ensure!(capabilities["schema_version"] == 1
                && capabilities["internal_launcher"] == true
                && capabilities["manifest_versions"].as_array().is_some_and(|v| v.contains(&json!(2))));
            legacy_preview::write_receipt(&stage, &v1_receipt, capabilities["managed_layout"] == true)?;
            fs::write(stage.join("release-v2.json"), receipt.to_string())?;
            fs::write(stage.join("install.json"),json!({"schema_version":1,"install_kind":"managed","channel":channel,"install_root":root}).to_string())?;
            if capabilities["shared_runtime_v1"] == true && capabilities["managed_layout"] == true {
                let runtime = temp.join("runtime");
                if !reuse_node || !reuse_git {
                    fs::create_dir_all(&runtime)?;
                }
                let node_action = if reuse_node {
                    RuntimePartAction::Reuse
                } else {
                    let node_dir = runtime.join(format!("node.{node_sha}"));
                    fs::create_dir(&node_dir)?;
                    fs::rename(stage.join("node.LICENSE"), node_dir.join("node.LICENSE"))?;
                    let node_payload = if cfg!(windows) { "node.exe" } else { "bin" };
                    fs::rename(stage.join(node_payload), node_dir.join(node_payload))?;
                    RuntimePartAction::Stage(node_dir)
                };
                let git_action = if reuse_git {
                    RuntimePartAction::Reuse
                } else {
                    let git_dir = runtime.join(format!("git.{git_sha}"));
                    fs::create_dir(&git_dir)?;
                    fs::rename(stage.join("git"), git_dir.join("git"))?;
                    RuntimePartAction::Stage(git_dir)
                };
                shared_runtime = Some(RuntimeStage {
                    node_hash: node_sha.to_owned(),
                    git_hash: git_sha.to_owned(),
                    node: node_action,
                    git: git_action,
                });
                if cfg!(windows) {
                    fs::write(stage.join("run.cmd"), crate::platform::windows_run_script(node_sha))?;
                }
            }
            let node_bin = match shared_runtime.as_ref().map(|r| &r.node) {
                Some(RuntimePartAction::Reuse) => existing_node_dir.join(node_rel),
                Some(RuntimePartAction::Stage(node_dir)) => node_dir.join(node_rel),
                None => stage.join(node_rel),
            };
            let check = probe_target(&node_bin, &stage, "--verify-ui")?;
            ensure!(check["ui_mode"] == "full" && check["ui_version"] == ui["ui_version"]);
            Ok(())
        })?;
        commit_release(
            &root,
            &stage,
            &name,
            &m["release_plan_id"],
            shared_runtime,
            cli,
            |_| {
                progress.stage(Stage::Publish);
                Ok(())
            },
            || {
                #[cfg(windows)]
                ensure!(user_path::edit(&root.join("bin"), Some(true))?);
                Ok(())
            },
        )
    })();
    // Keep recovery copies if rollback itself failed.
    if result.as_ref().err().is_none_or(|e| !e.is::<RollbackFailed>()) {
        let _ = fs::remove_dir_all(temp);
    }
    result
}
fn restore(path: &Path, backup: &Path) -> io::Result<()> {
    if backup.try_exists()? {
        fs::rename(backup, path)
    } else {
        fs::remove_file(path)
    }
}

#[derive(Debug)]
struct RollbackFailed(Vec<String>);

impl std::fmt::Display for RollbackFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "安装回滚失败：{}", self.0.join(", "))
    }
}

// Caller holds the installation and update locks until rollback completes.
enum RuntimePartAction {
    Reuse,
    Stage(std::path::PathBuf),
}

struct RuntimeStage {
    node_hash: String,
    git_hash: String,
    node: RuntimePartAction,
    git: RuntimePartAction,
}

struct ReplacedRuntime {
    target: std::path::PathBuf,
    backup: std::path::PathBuf,
    published: bool,
}

fn replace_runtime_dir(
    target: &Path,
    staged: &Path,
    backup: &Path,
    replaced: &mut Vec<ReplacedRuntime>,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<()> {
    rename(target, backup)?;
    replaced.push(ReplacedRuntime {
        target: target.to_owned(),
        backup: backup.to_owned(),
        published: false,
    });
    rename(staged, target)?;
    replaced.last_mut().unwrap().published = true;
    Ok(())
}

fn rollback_replaced_runtimes(
    replaced: Vec<ReplacedRuntime>,
    rollback: &mut impl FnMut(io::Result<()>),
    mut remove_dir_all: impl FnMut(&Path) -> io::Result<()>,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) {
    for entry in replaced.into_iter().rev() {
        if entry.published {
            rollback(remove_dir_all(&entry.target).and_then(|_| rename(&entry.backup, &entry.target)));
        } else {
            rollback(rename(&entry.backup, &entry.target));
        }
    }
}

fn commit_release(
    root: &Path,
    stage: &Path,
    name: &str,
    plan: &Value,
    runtime: Option<RuntimeStage>,
    cli: Option<(&Path, bool)>,
    verify: impl FnOnce(&Path) -> Result<()>,
    finish: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let dir = root.join(name);
    let bin = root.join("bin");
    let marker = root.join("v2-migrated.json");
    let target = bin.join(if cfg!(windows) { "qbase.cmd" } else { "qbase" });
    let temp = stage.parent().context("missing staging parent")?;
    let runtime_root = root.join("runtime");
    let old_launcher = temp.join("launcher.old");
    let old_marker = temp.join("marker.old");
    let prior = repair::inspect(root, &target, cli)?;
    let state = root.join("update-state.json");
    let old_state = temp.join("update-state.old");
    let old_external = temp.join("external.old");
    let mut changed_external = None;
    let mut retired = false;
    let mut created_bin = false;
    let mut created_marker = false;
    let mut created_launcher = false;
    let mut created_runtimes = Vec::new();
    let mut replaced_runtimes = Vec::new();
    let mut created_runtime_root = false;
    ensure!(!dir.is_symlink() && !dir.try_exists()?);
    fs::rename(stage, &dir)?;
    let result = (|| -> Result<()> {
        verify(&dir)?;
        if let Some(runtime) = &runtime {
            if !runtime_root.try_exists()? {
                fs::create_dir(&runtime_root)?;
                created_runtime_root = true;
            }
            paths::plain(&runtime_root, true)?;
            for (part, hash, action) in [
                ("node", &runtime.node_hash, &runtime.node),
                ("git", &runtime.git_hash, &runtime.git),
            ] {
                let target = runtime_root.join(format!("{part}.{hash}"));
                match action {
                    RuntimePartAction::Reuse => {
                        uninstall::verify_runtime_part(&target, part)?;
                    }
                    RuntimePartAction::Stage(staged) => {
                        uninstall::verify_runtime_part(staged, part)?;
                        match uninstall::inspect_runtime_part(&target, part)? {
                            uninstall::RuntimePartState::Missing => {
                                fs::rename(staged, &target)?;
                                created_runtimes.push(target);
                            }
                            uninstall::RuntimePartState::Complete
                            | uninstall::RuntimePartState::IncompleteOwned => {
                                let backup = temp.join(format!("runtime-backup.{name}.{part}"));
                                replace_runtime_dir(
                                    &target,
                                    staged,
                                    &backup,
                                    &mut replaced_runtimes,
                                    |from, to| fs::rename(from, to),
                                )?;
                            }
                        }
                    }
                }
            }
        }
        if !bin.try_exists()? {
            fs::create_dir(&bin)?;
            created_bin = true;
        }
        paths::plain(&bin, true)?;
        // Retire before switching launchers so a new release never sees a
        // terminal record bound to the previous one.
        if prior.retire_state {
            fs::rename(&state, &old_state)?;
            retired = true;
        }
        replace_owned(
            &marker,
            &json!({"schema_version":1,"release_plan_id":plan,"release":name}).to_string(),
            &old_marker,
            validate_migration_marker,
        )?;
        created_marker = true;
        replace_launcher(
            &target,
            &legacy_preview::target_launcher(&dir, name, runtime.as_ref().map(|r| r.node_hash.as_str()))?,
            &old_launcher,
            prior.internal.as_deref(),
        )?;
        created_launcher = true;
        if let Some((path, _)) = cli.filter(|_| prior.write_forwarder) {
            fs::create_dir_all(path.parent().context("external bin")?)?;
            replace_launcher(
                path,
                repair::FORWARDER,
                &old_external,
                prior.external.as_deref(),
            )?;
            changed_external = Some(path);
        }
        finish()
    })();
    if result.is_ok() {
        for entry in replaced_runtimes {
            let _ = fs::remove_dir_all(entry.backup);
        }
        return Ok(());
    }
    if let Err(error) = result {
        let mut failures = Vec::new();
        let mut rollback = |result: io::Result<()>| {
            if let Err(e) = result {
                failures.push(e.to_string());
            }
        };
        if let Some(path) = changed_external {
            rollback(restore(path, &old_external));
        }
        if created_launcher {
            rollback(restore(&target, &old_launcher));
        }
        if created_marker {
            rollback(restore(&marker, &old_marker));
        }
        if retired {
            rollback(fs::rename(&old_state, &state));
        }
        if created_bin {
            rollback(fs::remove_dir(bin));
        }
        rollback_replaced_runtimes(
            replaced_runtimes,
            &mut rollback,
            |path| fs::remove_dir_all(path),
            |from, to| fs::rename(from, to),
        );
        for path in created_runtimes.into_iter().rev() {
            rollback(fs::remove_dir_all(path));
        }
        if created_runtime_root {
            rollback(fs::remove_dir(runtime_root));
        }
        // An entry that could not be restored may still point to this release.
        if failures.is_empty() {
            if let Err(e) = fs::rename(dir, stage) {
                failures.push(e.to_string());
            }
        }
        if !failures.is_empty() {
            crate::platform::diagnostics::log("ERROR", "install", "rollback_failed");
            return Err(error.context(RollbackFailed(failures)));
        }
        crate::platform::diagnostics::log("WARN", "install", "rolled_back");
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_notes_shared_vectors() {
        let cases: Value = serde_json::from_str(include_str!("../../../core/test/release-notes.json")).unwrap();
        for case in cases["urls"].as_array().unwrap() {
            let raw = case[0].as_str().unwrap();
            let expected = case[1].as_str();
            assert_eq!(is_allowed_release_notes_url(raw), expected.is_some(), "{raw}");
            let notes = parse_release_notes(&json!({"url":raw}));
            assert_eq!(notes.as_ref().and_then(|n| n["url"].as_str()), expected, "{raw}");
        }
        for case in cases["lengths"].as_array().unwrap() {
            let suffix = case[0].as_str().unwrap().repeat(case[1].as_u64().unwrap() as usize);
            let raw = format!("https://qbase.zgq.me/{suffix}");
            assert_eq!(is_allowed_release_notes_url(&raw), case[2].as_bool().unwrap(), "{raw}");
        }
        // 孤立代理项在进入可选字段清洗前就会被 JSON 解码器拒绝。
        for encoded in cases["invalidStrings"].as_array().unwrap() {
            assert!(serde_json::from_str::<Value>(encoded.as_str().unwrap()).is_err());
        }
    }

    #[test]
    fn release_notes_boundaries() {
        let base = "https://qbase.zgq.me/";
        let limit = format!("{base}{}", "x".repeat(512 - base.len()));
        assert!(is_allowed_release_notes_url(&limit));
        assert!(is_allowed_release_notes_url(
            "https://github.com:443/zgq354/qbase/releases"
        ));
        for url in [
            &format!("{limit}x")[..],
            "http://qbase.zgq.me/",
            "https://qbase.zgq.me:444/",
            "https://user@qbase.zgq.me/",
            "https://github.com/zgq354/qbase/../other",
            "https://qbase.zgq.me.evil.org/",
            "https://qbase.zgq.me/\n",
        ] {
            assert!(!is_allowed_release_notes_url(url));
        }
        assert_eq!(
            parse_release_notes(&json!({"summary":"文".repeat(281),"items":["", "a"]})),
            None
        );
        assert_eq!(
            parse_release_notes(&json!({"summary":"a\n","items":[" 修改 "],"url":false})),
            Some(json!({"items":["修改"]}))
        );
    }

    #[test]
    fn gui_download_url_allowlist_is_strict() {
        let installer = format!("https://dl-qbase.zgq.me/installers/{}/win32-x64/qbase-setup-1.exe", "beta");
        assert!(is_allowed_gui_download_url(&installer));
        for url in [
            "https://github.com/zgq354/qbase/releases/download/v1/qbase-setup.exe",
        ] { assert!(is_allowed_gui_download_url(url), "{url}"); }
        for url in [
            "https://dl-qbase.zgq.me/installers/stable/win32-x64/setup.zip",
            "https://dl-qbase.zgq.me/installers/canary/win32-x64/nested/qbase-setup-1.exe",
            "https://dl-qbase.zgq.me:443/installers/canary/win32-x64/setup.exe",
            "https://user@github.com/zgq354/qbase/releases/download/v1/setup.exe",
            "https://github.com/zgq354/qbase/releases/download/v1/setup.exe?x=1",
            "https://github.com/zgq354/qbase/releases/download/v1/setup.exe#x",
            "https://github.com/zgq354/qbase/releases/../private.exe",
            "https://example.org/installers/stable/win32-x64/setup.exe",
        ] { assert!(!is_allowed_gui_download_url(url), "{url}"); }
    }

    #[test]
    fn rejection_exposes_only_the_final_snapshot() {
        let mut events = Vec::new();
        for channel in ["beta", "canary", "stable"] {
            assert!(validate_channel(channel).is_ok());
        }
        assert!(validate_channel("preview\nprivate").is_err());
        let failure = install("invalid/private/path", |event| events.push(event)).unwrap_err();
        let snapshot = serde_json::to_value(failure).unwrap();
        assert_eq!(snapshot, json!({
            "stage": "manifest", "downloaded_bytes": 0, "total_bytes": 0, "failed": true
        }));
        assert_eq!(snapshot, serde_json::to_value(events.last()).unwrap());
    }

    #[test]
    fn interrupted_then_partial_write_counts_only_committed_bytes() {
        struct Writer {
            calls: usize,
            zero: bool,
        }
        impl Write for Writer {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.calls += 1;
                match self.calls {
                    1 => Err(io::ErrorKind::Interrupted.into()),
                    2 => Ok(buf.len() / 2),
                    3 => {
                        assert_eq!(buf, b"efgh");
                        if self.zero { Ok(0) } else { Err(io::Error::other("disk full")) }
                    }
                    _ => panic!("unexpected retry"),
                }
            }
            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }
        for zero in [false, true] {
            let mut ignore = |_| {};
            let mut progress = Progress::new(&mut ignore);
            progress.start_download(8);
            let writer = Writer { calls: 0, zero };
            let error = stream_archive(&b"abcdefgh"[..], writer, 8, "", &mut progress).unwrap_err();
            let expected = if zero { io::ErrorKind::WriteZero } else { io::ErrorKind::Other };
            assert_eq!(error.downcast_ref::<io::Error>().unwrap().kind(), expected);
            assert_eq!(serde_json::to_value(progress.fail()).unwrap(), json!({
                "stage": "download", "downloaded_bytes": 4, "total_bytes": 8, "failed": true
            }));
        }
    }

    #[test]
    fn archive_progress_spans_files_and_rejects_invalid_streams() -> Result<()> {
        let mut events = vec![];
        let mut record = |event| events.push(serde_json::to_value(event).unwrap());
        let mut progress = Progress::new(&mut record);
        let data = vec![5u8; 65537];
        let hash = format!("{:x}", Sha256::digest(&data));
        progress.start_download(2 * data.len() as u64);
        for _ in 0..2 {
            stream_archive(&data[..], io::sink(), data.len() as u64, &hash, &mut progress)?;
        }
        let last = events.last().unwrap();
        assert_eq!(last["downloaded_bytes"], 131074);
        assert_eq!(last["total_bytes"], 131074);
        for (size, expected_hash) in [(65536, &hash[..]), (65538, &hash[..]), (65537, "invalid")] {
            let mut events = vec![];
            let mut record = |event| events.push(serde_json::to_value(event).unwrap());
            let mut progress = Progress::new(&mut record);
            progress.start_download(size);
            assert!(stream_archive(&data[..], io::sink(), size, expected_hash, &mut progress).is_err());
            progress.fail();
            let last = events.last().unwrap();
            assert_eq!(last["stage"], "download");
            assert_eq!(last["failed"], true);
            assert!(last["downloaded_bytes"].as_u64().unwrap() <= size);
        }
        Ok(())
    }

    #[test]
    fn supported_platforms_are_explicit() {
        assert_eq!(platform("windows", "x86_64").unwrap(), "win32-x64");
        assert_eq!(platform("macos", "aarch64").unwrap(), "darwin-arm64");
        assert_eq!(platform("linux", "x86_64").unwrap(), "linux-x64");
        assert!(platform("macos", "x86_64").is_err());
        assert!(platform("windows", "aarch64").is_err());
        assert!(platform("other", "x86_64").is_err());
    }

    #[test]
    fn failed_publication_preserves_unowned_files_and_allows_retry() -> Result<()> {
        for failure in ["rename", "verification", "launcher"] {
            let temp = std::env::temp_dir().join(nonce()?);
            let root = temp.join("managed");
            let stage = temp.join("stage");
            fs::create_dir_all(&root)?;
            fs::create_dir(&stage)?;
            fs::write(stage.join("payload"), "verified")?;
            fs::write(root.join("cache"), "keep")?;
            let marker = root.join("v2-migrated.json");
            let result = commit_release(
                &root,
                &stage,
                "release.test",
                &json!("plan"),
                None,
                None,
                |dir| {
                    assert!(dir.join("payload").exists());
                    ensure!(failure != "rename");
                    if failure == "verification" {
                        fs::write(&marker, "foreign")?;
                    }
                    Ok(())
                },
                || {
                    assert!(root.join("bin").read_dir()?.next().is_some());
                    anyhow::bail!("launcher")
                },
            );
            assert!(result.is_err());
            if failure == "verification" {
                assert_eq!(fs::read_to_string(&marker)?, "foreign");
                fs::remove_file(&marker)?;
            }
            assert_eq!(root.read_dir()?.count(), 1);
            assert_eq!(fs::read_to_string(root.join("cache"))?, "keep");
            commit_release(
                &root,
                &stage,
                "release.test",
                &json!("plan"),
                None,
                None,
                |_| Ok(()),
                || Ok(()),
            )?;
            assert!(marker.exists());
            fs::remove_dir_all(temp)?;
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn shared_runtime_commit_publishes_slim_release_and_shared_launcher() -> Result<()> {
        let temp = std::env::temp_dir().join(nonce()?);
        let root = temp.join("managed");
        let stage = temp.join("release-stage");
        let node_dir = temp.join("runtime/node-stage");
        let git_dir = temp.join("runtime/git-stage");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&stage)?;
        fs::create_dir_all(node_dir.join("bin"))?;
        fs::write(node_dir.join("bin/node"), b"node")?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(node_dir.join("bin/node"), fs::Permissions::from_mode(0o755))?;
        }
        fs::write(node_dir.join("node.LICENSE"), b"license")?;
        fs::create_dir_all(git_dir.join("git/bin"))?;
        fs::write(git_dir.join("git/bin/git"), b"git")?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(git_dir.join("git/bin/git"), fs::Permissions::from_mode(0o755))?;
        }
        fs::write(git_dir.join("git/COPYING"), b"license")?;
        std::os::unix::fs::symlink("git", git_dir.join("git/bin/git-upload-pack"))?;
        std::os::unix::fs::symlink("git", git_dir.join("git/bin/git-receive-pack"))?;
        let node_hash = "a".repeat(64);
        let git_hash = "b".repeat(64);
        let target_platform = platform(std::env::consts::OS, std::env::consts::ARCH)?;
        fs::write(stage.join("release.json"), json!({
            "schema_version": 1, "version": "1.0.0", "channel": "beta",
            (format!("{target_platform}-node")): node_hash,
            (format!("{target_platform}-git")): git_hash,
            (format!("{target_platform}-cli")): "c".repeat(64),
        }).to_string())?;
        commit_release(
            &root,
            &stage,
            "release.shared",
            &json!("plan"),
            Some(RuntimeStage {
                node_hash: node_hash.clone(),
                git_hash: git_hash.clone(),
                node: RuntimePartAction::Stage(node_dir.clone()),
                git: RuntimePartAction::Stage(git_dir.clone()),
            }),
            None,
            |_| Ok(()),
            || Ok(()),
        ).context("shared runtime commit")?;
        let release = root.join("release.shared");
        assert!(!release.join("bin/node").exists());
        assert!(!release.join("git").exists());
        assert!(root.join(format!("runtime/node.{node_hash}/bin/node")).is_file());
        assert!(root.join(format!("runtime/git.{git_hash}/git/bin/git")).is_file());
        assert_eq!(fs::read_to_string(uninstall::internal(&root))?, legacy_preview::target_launcher(&release, "release.shared", Some(&node_hash))?);
        let retry = temp.join("release-retry");
        fs::create_dir(&retry)?;
        fs::write(retry.join("release.json"), fs::read(release.join("release.json"))?)?;
        let staged_node = temp.join("runtime/node-retry");
        let staged_git = temp.join("runtime/git-retry");
        fs::create_dir_all(staged_node.join("bin"))?;
        fs::write(staged_node.join("bin/node"), b"replacement")?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(staged_node.join("bin/node"), fs::Permissions::from_mode(0o755))?;
        }
        fs::write(staged_node.join("node.LICENSE"), b"license")?;
        fs::create_dir_all(staged_git.join("git/bin"))?;
        fs::write(staged_git.join("git/bin/git"), b"replacement")?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(staged_git.join("git/bin/git"), fs::Permissions::from_mode(0o755))?;
        }
        fs::write(staged_git.join("git/COPYING"), b"license")?;
        std::os::unix::fs::symlink("git", staged_git.join("git/bin/git-upload-pack"))?;
        std::os::unix::fs::symlink("git", staged_git.join("git/bin/git-receive-pack"))?;
        assert!(commit_release(
            &root,
            &retry,
            "release.retry",
            &json!("retry"),
            Some(RuntimeStage {
                node_hash: node_hash.clone(),
                git_hash: git_hash.clone(),
                node: RuntimePartAction::Stage(staged_node),
                git: RuntimePartAction::Stage(staged_git),
            }),
            None,
            |_| Ok(()),
            || anyhow::bail!("forced rollback"),
        ).is_err());
        assert_eq!(fs::read(root.join(format!("runtime/node.{node_hash}/bin/node")))?, b"node");
        assert_eq!(fs::read(root.join(format!("runtime/git.{git_hash}/git/bin/git")))?, b"git");
        fs::remove_dir_all(temp)?;
        Ok(())
    }

    #[test]
    fn repair_preserves_old_release_and_refuses_foreign_entry() -> Result<()> {
        let temp = std::env::temp_dir().join(nonce()?);
        let root = temp.join("managed");
        fs::create_dir_all(&root)?;
        let target = root.join(if cfg!(windows) {
            "bin/qbase.cmd"
        } else {
            "bin/qbase"
        });
        let marker = root.join("v2-migrated.json");
        let install = |id: &str, fail: bool| -> Result<()> {
            let stage = temp.join(id).join("stage");
            fs::create_dir_all(&stage)?;
            commit_release(
                &root,
                &stage,
                &format!("release.{id}"),
                &json!(id),
                None,
                None,
                |_| Ok(()),
                || {
                    ensure!(!fail);
                    Ok(())
                },
            )
        };
        let guard = lock(&root)?;
        assert!(lock(&root).is_err());
        drop(guard);
        let sentinel = root.join("registry.yaml");
        fs::write(&sentinel, "unchanged")?;
        install("first", false)?;
        let original = fs::read(&target)?;
        let receipt = fs::read(&marker)?;
        assert!(install("failed", true).is_err());
        assert_eq!(fs::read(&target)?, original);
        assert_eq!(fs::read(&marker)?, receipt);
        install("second", false)?;
        assert!(root.join("release.first").exists());
        assert_ne!(fs::read(&target)?, original);
        fs::remove_file(&target)?;
        install("missing", false)?;
        assert_eq!(fs::read_to_string(&sentinel)?, "unchanged");
        fs::write(&target, "foreign")?;
        assert!(install("foreign", false).is_err());
        assert_eq!(fs::read_to_string(&target)?, "foreign");
        #[cfg(unix)]
        {
            fs::remove_file(&target)?;
            std::os::unix::fs::symlink(&marker, &target)?;
            assert!(install("link", false).is_err());
            assert!(target.is_symlink());
        }
        fs::remove_dir_all(temp)?;
        Ok(())
    }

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
        assert_eq!(compare_versions_for_channel("1.0.0-beta.1", "0.1.0", "beta"), "available");
        assert_eq!(compare_versions_for_channel("0.0.1", "0.1.0", "beta"), "up_to_date");
        assert_eq!(compare_versions_for_channel("1.2", "0.1.0", "beta"), "unavailable");
        for (remote, current, channel, expected) in [
            ("0.1.0-canary.191", "0.1.0-canary.190", "canary", "available"),
            ("0.1.0-canary.190", "0.1.0-canary.191", "canary", "up_to_date"),
            ("0.1.0-canary.191", "0.1.0-canary.190.gc93eb47", "canary", "available"),
            ("0.1.0-canary.190.gc93eb47", "0.1.0-canary.191", "canary", "up_to_date"),
            ("0.1.0-beta.10", "0.1.0-beta.2", "beta", "available"),
            ("0.1.0-beta.1", "0.1.0-beta.2", "beta", "up_to_date"),
            ("0.1.0", "0.2.0", "stable", "up_to_date"),
            ("0.1.0-beta.1", "0.1.0-canary.190", "beta", "available"),
            ("0.1.0-canary.190", "0.1.0-beta.1", "canary", "available"),
            ("0.1.0-beta.1", "0.1.0", "beta", "available"),
            ("0.1.0-canary.190", "0.1.0", "canary", "available"),
            ("0.1.0-canary.462+meta", "0.1.0", "canary", "unavailable"),
        ] { assert_eq!(compare_versions_for_channel(remote, current, channel), expected); }

    }

    #[test]
    fn gui_hint_distinguishes_all_four_states_and_rejects_malformed_manifests() {
        let sha = "a".repeat(64);
        let comp = |module: &str, format: &str| {
            json!({
                "sha256": sha,
                "path": format!("blobs/{module}/aa/{sha}.{format}"),
                "format": format,
                "size": 1024
            })
        };
        let make_manifest = |channel: &str, gui_entry: Option<Value>| {
            let mut plat = serde_json::Map::new();
            plat.insert("node".into(), comp("node", "tar.gz"));
            plat.insert("git".into(), comp("git", "tar.gz"));
            plat.insert("cli".into(), comp("cli", "tar.gz"));
            if let Some(g) = gui_entry {
                plat.insert("gui".into(), g);
            }
            json!({
                "schema_version": 2,
                "channel": channel,
                "version": "0.2.0",
                "release_plan_id": "plan-1",
                "published_at": "2026-12-22T00:00:00Z",
                "components": {
                    "ui": {
                        "sha256": sha,
                        "path": format!("blobs/ui/aa/{sha}.tar.gz"),
                        "format": "tar.gz",
                        "size": 1024,
                        "ui_version": "0.2.0",
                        "ui_manifest_sha256": sha
                    },
                    "platforms": {
                        "darwin-arm64": Value::Object(plat)
                    }
                }
            })
        };

        let mut gui_ok = comp("gui", "zip");
        gui_ok["gui_version"] = json!("0.2.0");
        gui_ok["release_notes"] = json!({"summary":" 修复启动问题 ", "url":"javascript:alert(1)"});
        let available = make_manifest("canary", Some(gui_ok));
        assert_eq!(
            evaluate_gui_hint(&available, "canary", "darwin-arm64", "0.1.0"),
            json!({"state": "available", "channel": "canary", "available":"0.2.0", "release_notes":{"summary":"修复启动问题"}})
        );
        let mut paired = available.clone();
        let dmg_path = "installers/canary/darwin-arm64/qbase-0.2.0-arm64.dmg";
        paired["components"]["platforms"]["darwin-arm64"]["gui_installer"] = json!({
            "gui_version":"0.2.0", "format":"dmg", "sha256":sha, "size":1024,
            "path":dmg_path, "url":format!("https://dl-qbase.zgq.me/{dmg_path}"),
            "mirrors":[{"id":"mirror-one", "label":"备用", "url":"https://mirror.example/qbase.dmg"}]
        });
        assert_eq!(
            evaluate_gui_hint(&paired, "canary", "darwin-arm64", "0.1.0"),
            json!({"state": "available", "channel": "canary", "available":"0.2.0", "release_notes":{"summary":"修复启动问题"}})
        );
        assert_eq!(
            evaluate_gui_hint(&available, "canary", "darwin-arm64", "0.2.0"),
            json!({"state": "up_to_date", "channel": "canary"})
        );

        let mut windows = make_manifest("beta", None);
        let mut win_platform = serde_json::Map::new();
        win_platform.insert("node".into(), comp("node", "zip"));
        win_platform.insert("git".into(), comp("git", "zip"));
        win_platform.insert("cli".into(), comp("cli", "zip"));
        let path = format!("installers/{}/win32-x64/qbase-setup-0.3.0.exe", "beta");
        win_platform.insert("gui_installer".into(), json!({
            "gui_version":"0.3.0", "format":"exe", "sha256":sha, "size":1024,
            "path":path, "url":format!("https://dl-qbase.zgq.me/{path}"), "release_notes":{"summary":"Windows 更新"}
        }));
        windows["components"]["platforms"]["win32-x64"] = Value::Object(win_platform);
        assert_eq!(evaluate_gui_hint(&windows, "beta", "win32-x64", "0.2.0"), json!({
            "state":"available", "channel":"beta", "available":"0.3.0", "delivery":"manual",
            "download_url":format!("https://dl-qbase.zgq.me/{path}"), "release_notes":{"summary":"Windows 更新"}
        }));

        // SemVer prerelease numeric comparison parity
        let mut gui_beta10 = comp("gui", "zip");
        gui_beta10["gui_version"] = json!("1.0.0-beta.10");
        assert_eq!(
            evaluate_gui_hint(
                &make_manifest("canary", Some(gui_beta10)),
                "canary",
                "darwin-arm64",
                "1.0.0-beta.2"
            ),
            json!({"state": "available", "channel": "canary", "available":"1.0.0-beta.10"})
        );

        // Missing gui key or explicit null on valid v2 manifest -> not_published_on_channel
        assert_eq!(
            evaluate_gui_hint(
                &make_manifest("beta", None),
                "beta",
                "darwin-arm64",
                "0.1.0"
            ),
            json!({"state": "not_published_on_channel", "channel": "beta"})
        );
        assert_eq!(
            evaluate_gui_hint(
                &make_manifest("beta", Some(Value::Null)),
                "beta",
                "darwin-arm64",
                "0.1.0"
            ),
            json!({"state": "not_published_on_channel", "channel": "beta"})
        );

        // Malformed falsy gui values (false, 0, "") -> unavailable (NOT not_published_on_channel)
        for bad_gui in [json!(false), json!(0), json!("")] {
            assert_eq!(
                evaluate_gui_hint(
                    &make_manifest("beta", Some(bad_gui)),
                    "beta",
                    "darwin-arm64",
                    "0.1.0"
                ),
                json!({"state": "unavailable"})
            );
        }

        // GUI entry missing archive reference -> unavailable
        assert_eq!(
            evaluate_gui_hint(
                &make_manifest("canary", Some(json!({"gui_version": "0.2.0"}))),
                "canary",
                "darwin-arm64",
                "0.1.0"
            ),
            json!({"state": "unavailable"})
        );

        // Incomplete v2 manifest missing required components -> unavailable
        let incomplete = json!({
            "schema_version": 2,
            "channel": "beta",
            "components": { "platforms": { "darwin-arm64": {} } }
        });
        assert_eq!(
            evaluate_gui_hint(&incomplete, "beta", "darwin-arm64", "0.1.0"),
            json!({"state": "unavailable"})
        );

        // Build metadata or invalid semver -> unavailable
        let mut build_meta = comp("gui", "zip");
        build_meta["gui_version"] = json!("0.2.0+build.1");
        assert_eq!(
            evaluate_gui_hint(
                &make_manifest("canary", Some(build_meta)),
                "canary",
                "darwin-arm64",
                "0.1.0"
            ),
            json!({"state": "unavailable"})
        );
    }

    #[cfg(unix)]
    fn write_runtime_fixture(dir: &Path, part: &str, script: &[u8]) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        if part == "node" {
            fs::create_dir_all(dir.join("bin"))?;
            fs::write(dir.join("bin/node"), script)?;
            fs::set_permissions(dir.join("bin/node"), fs::Permissions::from_mode(0o755))?;
            fs::write(dir.join("node.LICENSE"), b"license")?;
        } else {
            fs::create_dir_all(dir.join("git/bin"))?;
            fs::write(dir.join("git/bin/git"), script)?;
            fs::set_permissions(dir.join("git/bin/git"), fs::Permissions::from_mode(0o755))?;
            fs::write(dir.join("git/COPYING"), b"license")?;
            std::os::unix::fs::symlink("git", dir.join("git/bin/git-upload-pack"))?;
            std::os::unix::fs::symlink("git", dir.join("git/bin/git-receive-pack"))?;
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn inspect_and_assess_runtime_distinguish_healthy_corrupted_incomplete_and_foreign() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let temp = std::env::temp_dir().join(nonce()?);
        let root = temp.join("managed");
        let node_hash = "a".repeat(64);
        let git_hash = "b".repeat(64);
        let node_dir = root.join(format!("runtime/node.{node_hash}"));
        let git_dir = root.join(format!("runtime/git.{git_hash}"));

        // Missing managed root / runtime dir -> not reusable, no error.
        assert!(!assess_existing_runtime(&root, "node", &node_hash)?);
        assert_eq!(
            uninstall::inspect_runtime_part(&node_dir, "node")?,
            uninstall::RuntimePartState::Missing
        );

        // Healthy executables -> reusable.
        // On Linux, bundled Git requires LD_LIBRARY_PATH to point at git/lib.
        write_runtime_fixture(&node_dir, "node", b"#!/bin/sh\necho v24.22.1\n")?;
        #[cfg(target_os = "linux")]
        let git_script = format!(
            "#!/bin/sh\n[ \"$LD_LIBRARY_PATH\" = \"{}\" ] || exit 1\necho 'git version 2.56.1'\n",
            git_dir.join("git/lib").display()
        );
        #[cfg(not(target_os = "linux"))]
        let git_script = "#!/bin/sh\necho 'git version 2.56.1'\n".to_string();
        write_runtime_fixture(&git_dir, "git", git_script.as_bytes())?;
        assert_eq!(
            uninstall::inspect_runtime_part(&node_dir, "node")?,
            uninstall::RuntimePartState::Complete
        );
        assert!(assess_existing_runtime(&root, "node", &node_hash)?);
        assert!(assess_existing_runtime(&root, "git", &git_hash)?);

        // Corrupted binary (structure complete, probe fails) -> not reusable, safe to replace.
        fs::write(node_dir.join("bin/node"), b"#!/bin/sh\nexit 1\n")?;
        fs::set_permissions(node_dir.join("bin/node"), fs::Permissions::from_mode(0o755))?;
        assert_eq!(
            uninstall::inspect_runtime_part(&node_dir, "node")?,
            uninstall::RuntimePartState::Complete
        );
        assert!(!assess_existing_runtime(&root, "node", &node_hash)?);

        // Missing required file -> IncompleteOwned, not reusable, safe to replace.
        fs::remove_file(node_dir.join("node.LICENSE"))?;
        assert_eq!(
            uninstall::inspect_runtime_part(&node_dir, "node")?,
            uninstall::RuntimePartState::IncompleteOwned
        );
        assert!(!assess_existing_runtime(&root, "node", &node_hash)?);

        // Foreign file inside runtime directory -> fail-closed error.
        fs::write(node_dir.join("extra.txt"), b"keep")?;
        assert!(uninstall::inspect_runtime_part(&node_dir, "node").is_err());
        assert!(assess_existing_runtime(&root, "node", &node_hash).is_err());

        fs::remove_dir_all(temp)?;
        Ok(())
    }

    #[test]
    fn acquire_archive_reuses_verified_cache_and_rejects_corrupted_or_symlink_cache() -> Result<()> {
        let temp = std::env::temp_dir().join(nonce()?);
        let root = temp.join("managed");
        let work = temp.join("work");
        fs::create_dir_all(root.join("cache"))?;
        fs::create_dir_all(&work)?;

        let payload = b"verified archive payload";
        let hash = format!("{:x}", Sha256::digest(payload));
        let format = if cfg!(windows) { "zip" } else { "tar.gz" };
        let spec = json!({
            "sha256": hash,
            "path": format!("blobs/node/{}/{hash}.{format}", &hash[..2]),
            "format": format,
            "size": payload.len() as u64,
        });
        let cached_path = root.join("cache").join(format!("{hash}.{format}"));
        fs::write(&cached_path, payload)?;

        // 1. Valid cache hits without invoking network fetcher.
        let mut events = Vec::new();
        let mut send = |e| events.push(e);
        let mut p = Progress::new(&mut send);
        p.start_download(payload.len() as u64);
        let mut fetches = 0usize;
        let mut file = acquire_archive_with(&root, "node", &spec, &work, &mut p, |_| -> Result<io::Cursor<&[u8]>> {
            fetches += 1;
            Ok(io::Cursor::new(payload))
        })?;
        let mut read_back = Vec::new();
        file.read_to_end(&mut read_back)?;
        drop(file);
        assert_eq!(fetches, 0);
        assert_eq!(read_back, payload);

        // 2. Corrupted cache falls back to remote fetch.
        fs::write(&cached_path, b"corrupted archive bytes!")?;
        let work2 = temp.join("work2");
        fs::create_dir_all(&work2)?;
        let mut p2 = Progress::new(&mut send);
        p2.start_download(payload.len() as u64);
        let mut fetches2 = 0usize;
        let mut file2 = acquire_archive_with(&root, "node", &spec, &work2, &mut p2, |_| -> Result<io::Cursor<&[u8]>> {
            fetches2 += 1;
            Ok(io::Cursor::new(payload))
        })?;
        let mut read_back2 = Vec::new();
        file2.read_to_end(&mut read_back2)?;
        drop(file2);
        assert_eq!(fetches2, 1);
        assert_eq!(read_back2, payload);

        // 3. Symlinked cache entry is ignored and falls back to remote fetch.
        #[cfg(unix)]
        {
            let outside = temp.join("outside.bin");
            fs::write(&outside, payload)?;
            fs::remove_file(&cached_path)?;
            std::os::unix::fs::symlink(&outside, &cached_path)?;
            let work3 = temp.join("work3");
            fs::create_dir_all(&work3)?;
            let mut p3 = Progress::new(&mut send);
            p3.start_download(payload.len() as u64);
            let mut fetches3 = 0usize;
            let _ = acquire_archive_with(&root, "node", &spec, &work3, &mut p3, |_| -> Result<io::Cursor<&[u8]>> {
                fetches3 += 1;
                Ok(io::Cursor::new(payload))
            })?;
            assert_eq!(fetches3, 1);
        }

        fs::remove_dir_all(temp)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn commit_release_reuses_healthy_and_atomically_replaces_corrupted_runtime() -> Result<()> {
        let temp = std::env::temp_dir().join(nonce()?);
        let root = temp.join("managed");
        fs::create_dir_all(&root)?;
        let node_hash = "c".repeat(64);
        let git_hash = "d".repeat(64);
        let target_platform = platform(std::env::consts::OS, std::env::consts::ARCH)?;
        let receipt = json!({
            "schema_version": 1, "version": "1.0.0", "channel": "beta",
            (format!("{target_platform}-node")): node_hash,
            (format!("{target_platform}-git")): git_hash,
            (format!("{target_platform}-cli")): "e".repeat(64),
        })
        .to_string();

        // Seed existing corrupted node (structure valid, binary broken) and healthy git.
        let existing_node = root.join(format!("runtime/node.{node_hash}"));
        let existing_git = root.join(format!("runtime/git.{git_hash}"));
        write_runtime_fixture(&existing_node, "node", b"#!/bin/sh\nexit 1\n")?;
        write_runtime_fixture(&existing_git, "git", b"#!/bin/sh\necho 'git version 2.56.1'\n")?;

        // 1. Reuse healthy git while replacing corrupted node atomically.
        let stage1 = temp.join("release.repair1");
        let staged_node = temp.join("staged-node");
        fs::create_dir_all(&stage1)?;
        fs::write(stage1.join("release.json"), &receipt)?;
        write_runtime_fixture(&staged_node, "node", b"#!/bin/sh\necho v24.22.1\n")?;
        commit_release(
            &root,
            &stage1,
            "release.repair1",
            &json!("plan1"),
            Some(RuntimeStage {
                node_hash: node_hash.clone(),
                git_hash: git_hash.clone(),
                node: RuntimePartAction::Stage(staged_node),
                git: RuntimePartAction::Reuse,
            }),
            None,
            |_| Ok(()),
            || Ok(()),
        )?;
        assert_eq!(fs::read(existing_node.join("bin/node"))?, b"#!/bin/sh\necho v24.22.1\n");
        assert_eq!(fs::read(existing_git.join("git/bin/git"))?, b"#!/bin/sh\necho 'git version 2.56.1'\n");

        // 2. Replace incomplete owned runtime (missing LICENSE) succeeds.
        fs::remove_file(existing_node.join("node.LICENSE"))?;
        let stage2 = temp.join("release.repair2");
        let staged_node2 = temp.join("staged-node2");
        fs::create_dir_all(&stage2)?;
        fs::write(stage2.join("release.json"), &receipt)?;
        write_runtime_fixture(&staged_node2, "node", b"#!/bin/sh\necho v24.22.1-fixed\n")?;
        commit_release(
            &root,
            &stage2,
            "release.repair2",
            &json!("plan2"),
            Some(RuntimeStage {
                node_hash: node_hash.clone(),
                git_hash: git_hash.clone(),
                node: RuntimePartAction::Stage(staged_node2),
                git: RuntimePartAction::Reuse,
            }),
            None,
            |_| Ok(()),
            || Ok(()),
        )?;
        assert!(existing_node.join("node.LICENSE").is_file());
        assert_eq!(fs::read(existing_node.join("bin/node"))?, b"#!/bin/sh\necho v24.22.1-fixed\n");

        // 3. Foreign file in runtime directory causes fail-closed refusal without deleting it.
        fs::write(existing_node.join("user-file.txt"), b"do-not-delete")?;
        let stage3 = temp.join("release.repair3");
        let staged_node3 = temp.join("staged-node3");
        fs::create_dir_all(&stage3)?;
        fs::write(stage3.join("release.json"), &receipt)?;
        write_runtime_fixture(&staged_node3, "node", b"#!/bin/sh\necho v24.22.1-v3\n")?;
        assert!(commit_release(
            &root,
            &stage3,
            "release.repair3",
            &json!("plan3"),
            Some(RuntimeStage {
                node_hash: node_hash.clone(),
                git_hash: git_hash.clone(),
                node: RuntimePartAction::Stage(staged_node3),
                git: RuntimePartAction::Reuse,
            }),
            None,
            |_| Ok(()),
            || Ok(()),
        )
        .is_err());
        assert_eq!(fs::read(existing_node.join("user-file.txt"))?, b"do-not-delete");
        assert_eq!(fs::read(existing_node.join("bin/node"))?, b"#!/bin/sh\necho v24.22.1-fixed\n");

        fs::remove_dir_all(temp)?;
        Ok(())
    }

    #[test]
    fn failed_runtime_publish_tracks_backup_and_propagates_restore_failure() -> Result<()> {
        let temp = std::env::temp_dir().join(nonce()?);
        let target = temp.join("runtime/node.target");
        let staged = temp.join("staged/node.new");
        let backup = temp.join("backup/node.old");
        fs::create_dir_all(&target)?;
        fs::create_dir_all(&staged)?;
        fs::create_dir_all(backup.parent().unwrap())?;
        fs::write(target.join("marker"), b"old")?;
        fs::write(staged.join("marker"), b"new")?;

        let mut replaced = Vec::new();
        let mut calls = 0usize;
        let err = replace_runtime_dir(&target, &staged, &backup, &mut replaced, |from, to| {
            calls += 1;
            if calls == 1 {
                fs::rename(from, to)
            } else {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "publish failed"))
            }
        });
        assert!(err.is_err());
        // Backup is tracked even though publish failed, with published == false.
        assert_eq!(replaced.len(), 1);
        assert!(!replaced[0].published);
        assert!(backup.join("marker").is_file());
        assert!(!target.exists());

        // If rollback rename also fails, failure is propagated so caller marks RollbackFailed
        // and preserves the backup directory instead of deleting temp.
        let mut failures = Vec::new();
        let mut rollback = |res: io::Result<()>| {
            if let Err(e) = res {
                failures.push(e.to_string());
            }
        };
        rollback_replaced_runtimes(
            replaced,
            &mut rollback,
            |_| panic!("unpublished target must not be removed during rollback"),
            |_, _| Err(io::Error::new(io::ErrorKind::PermissionDenied, "restore failed")),
        );
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("restore failed"));
        assert_eq!(fs::read(backup.join("marker"))?, b"old");

        // When rollback rename succeeds for an unpublished replacement, target is restored directly.
        let mut restored_list = vec![ReplacedRuntime {
            target: target.clone(),
            backup: backup.clone(),
            published: false,
        }];
        let mut restore_failures = Vec::new();
        let mut ok_rollback = |res: io::Result<()>| {
            if let Err(e) = res {
                restore_failures.push(e.to_string());
            }
        };
        rollback_replaced_runtimes(
            std::mem::take(&mut restored_list),
            &mut ok_rollback,
            |_| panic!("unpublished target must not be removed"),
            |from, to| fs::rename(from, to),
        );
        assert!(restore_failures.is_empty());
        assert_eq!(fs::read(target.join("marker"))?, b"old");

        fs::remove_dir_all(temp)?;
        Ok(())
    }
}

#[test]
#[ignore = "cross-installer test with temporary home"]
fn installer_probe() {
    let _lock = lock(&paths::managed()).unwrap();
}
