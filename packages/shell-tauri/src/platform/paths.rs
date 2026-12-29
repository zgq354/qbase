pub(crate) use super::{plain, shell_path};
#[cfg(test)]
pub(crate) use super::template;
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

fn setting(key: &str) -> Option<PathBuf> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(Into::into)
}
fn home() -> Result<PathBuf> {
    env::home_dir().ok_or_else(|| anyhow::anyhow!("missing home directory"))
}

fn local() -> Result<PathBuf> {
    if cfg!(windows) {
        if let Some(path) = setting("LOCALAPPDATA") {
            return Ok(path);
        }
        return Ok(home()?.join("AppData/Local"));
    }
    Ok(home()?.join(".local/share"))
}

fn managed_path() -> Result<PathBuf> {
    let base = local()?;
    if cfg!(windows) {
        Ok(base.join("Programs").join("qbase").join("managed"))
    } else {
        Ok(base.join("qbase").join("managed"))
    }
}

pub fn managed() -> PathBuf {
    managed_path().expect("home directory")
}

// Resolve the configured path without creating or following it.
pub(crate) fn data_path() -> Result<PathBuf> {
    if let Some(path) = setting("QBASE_DATA_HOME") {
        return Ok(path);
    }
    let base = if cfg!(target_os = "macos") {
        home()?.join("Library/Application Support")
    } else if cfg!(windows) {
        local()?
    } else {
        match setting("XDG_DATA_HOME") {
            Some(path) => path,
            None => local()?,
        }
    };
    Ok(base.join("qbase"))
}

pub(crate) fn data() -> Result<PathBuf> {
    let path = data_path()?;
    fs::create_dir_all(&path)?;
    Ok(dunce::canonicalize(path)?)
}
fn hash(value: &str, n: usize) -> String {
    format!("{:x}", Sha256::digest(value))[..n].into()
}
pub fn install() -> Result<Option<String>> {
    install_at(&managed())
}
pub(crate) fn install_at(root: &Path) -> Result<Option<String>> {
    let root = match dunce::canonicalize(root) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    let path = root
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid installation path"))?;
    Ok(Some(hash(path, 12)))
}
pub fn runtime() -> Result<PathBuf> {
    let dir = data()?.join("runtime");
    #[cfg(windows)]
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder
    };
    if let Err(e) = builder.create(&dir) {
        ensure!(e.kind() == std::io::ErrorKind::AlreadyExists);
    }
    private(&dir, true)?;
    Ok(dir)
}
pub fn endpoint(dir: &Path) -> Result<PathBuf> {
    let username = whoami::username();
    #[cfg(unix)]
    let username = format!("{}:{username}", unsafe { libc::getuid() });
    let scope = hash(
        &format!("{}|{}", username, dir.parent().unwrap().display()),
        16,
    );
    if cfg!(windows) {
        return Ok(format!(r"\\.\pipe\qbase-daemon-{scope}").into());
    }
    Ok(socket(dir, &env::temp_dir(), &scope))
}
fn socket(dir: &Path, tmp: &Path, scope: &str) -> PathBuf {
    let preferred = dir.join("daemon.sock");
    if preferred.as_os_str().len() <= 96 {
        return preferred;
    }
    let short = PathBuf::from(format!("qbase-daemon-{scope}/ipc.sock"));
    let candidate = tmp.join(&short);
    if candidate.as_os_str().len() <= 96 {
        candidate
    } else {
        Path::new("/tmp").join(short)
    }
}
pub fn private(path: &Path, dir: bool) -> Result<()> {
    let _m = plain(path, dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            _m.uid() == unsafe { libc::getuid() }
                && _m.mode() & 0o7777 == if dir { 0o700 } else { 0o600 }
        );
    }
    Ok(())
}
pub(crate) fn release(name: &str) -> bool {
    name.strip_prefix("release.").is_some_and(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

#[derive(Debug, PartialEq, Eq)]
pub struct Launcher {
    pub launcher_path: PathBuf,
    pub release_dir: PathBuf,
    pub install_id: String,
    pub release_id: String,
    pub channel: String,
}
fn metadata(dir: &Path, name: &str) -> Result<Option<serde_json::Value>> {
    let file = dir.join(name);
    match fs::symlink_metadata(&file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => {
            result?;
        }
    }
    ensure!(plain(&file, false)?.len() <= 65536);
    let text = fs::read_to_string(file)?;
    let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))?;
    ensure!(value["schema_version"] == 1);
    Ok(Some(value))
}
fn channel(
    receipt: Option<&serde_json::Value>,
    install: Option<&serde_json::Value>,
    allow_legacy_preview: bool,
) -> Result<String> {
    let raw = receipt.and_then(|v| v.get("channel"));
    if let Some(explicit) = install.and_then(|v| v.get("channel")) {
        ensure!(Some(explicit) == raw);
    }
    match raw {
        None => Ok(if allow_legacy_preview { "preview" } else { "beta" }.into()),
        Some(v) => {
            let name = v.as_str().unwrap_or("");
            ensure!(
                matches!(name, "beta" | "canary" | "stable")
                    || (allow_legacy_preview && name == "preview")
            );
            Ok(name.into())
        }
    }
}
pub(crate) fn read_launcher(path: &Path) -> Result<String> {
    let metadata = plain(path, false)?;
    ensure!(metadata.len() < 16384);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(metadata.uid() == unsafe { libc::getuid() } && metadata.mode() & 0o7777 == 0o755);
    }
    Ok(fs::read_to_string(path)?)
}

pub(crate) fn matches_launcher(root: &Path, name: &str, text: &str) -> bool {
    if !release(name) {
        return false;
    }
    (cfg!(windows) && text == format!("@\"%~dp0..\\{name}\\run.cmd\" %*\r\n"))
        || super::legacy_embedded_runtime::matches_embedded(root, name, text)
        || crate::platform::legacy_preview::matches_unix(root, name, text)
        || parse_shared_launcher(root, name, text).is_some()
}

pub(crate) fn parse_shared_launcher(root: &Path, name: &str, text: &str) -> Option<String> {
    if !release(name) {
        return None;
    }
    if cfg!(windows) {
        if text != format!("@\"%~dp0..\\{name}\\run.cmd\" %*\r\n") {
            return None;
        }
        let run = root.join(name).join("run.cmd");
        let info = plain(&run, false).ok()?;
        if info.len() > 4096 {
            return None;
        }
        return parse_windows_run_script(&fs::read_to_string(run).ok()?);
    }
    let prefix = "#!/bin/sh\n# qbase-managed\nroot=\"";
    let rest = text.strip_prefix(prefix)?;
    let (root_text, rest) = rest.split_once("\"\nexec \"$root/runtime/node.")?;
    let (hash, rest) = rest.split_once("/bin/node\" \"$root/")?;
    let (release_name, suffix) = rest.split_once("/cli.mjs\" \"$@\"\n")?;
    if !suffix.is_empty() || release_name != name || !super::is_valid_sha256(hash) {
        return None;
    }
    let escaped = shell_path(root);
    let expected = root_text == escaped || root_text == "$HOME/.local/share/qbase/managed";
    expected.then(|| hash.to_owned())
}

pub(crate) fn parse_windows_run_script(text: &str) -> Option<String> {
    let prefix = "@\"%~dp0..\\runtime\\node.";
    let suffix = "\\node.exe\" \"%~dp0cli.mjs\" %*\r\n";
    let hash = text.strip_prefix(prefix)?.strip_suffix(suffix)?;
    super::is_valid_sha256(hash).then(|| hash.to_owned())
}

pub fn launcher() -> Result<Launcher> {
    launcher_at(&managed_path()?)
}
pub(crate) fn launcher_at(root: &Path) -> Result<Launcher> {
    launcher_at_with_policy(root, false)
}
pub(crate) fn retirement_launcher_at(root: &Path) -> Result<Launcher> {
    launcher_at_with_policy(root, true)
}
fn launcher_at_with_policy(root: &Path, allow_legacy_preview: bool) -> Result<Launcher> {
    let root = dunce::canonicalize(root)?;
    match fs::symlink_metadata(root.join("bin")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        result => {
            result?;
            plain(&root.join("bin"), true)?;
        }
    }
    let file = if cfg!(windows) {
        root.join("bin").join("qbase.cmd")
    } else {
        let internal = root.join("bin/qbase");
        match fs::symlink_metadata(&internal) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => home()?.join(".local/bin/qbase"),
            result => {
                result?;
                internal
            }
        }
    };
    let text = read_launcher(&file)?;
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !release(&name) || !entry.file_type()?.is_dir() {
            continue;
        }
        if matches_launcher(&root, &name, &text) {
            plain(&entry.path(), true)?;
            let dir = dunce::canonicalize(entry.path())?;
            ensure!(dir.parent() == Some(root.as_path()));
            let receipt = metadata(&dir, crate::platform::legacy_preview::receipt_name(&dir)?)?;
            let node_sha = if cfg!(windows)
                && text == format!("@\"%~dp0..\\{name}\\run.cmd\" %*\r\n")
            {
                Some(parse_shared_launcher(&root, &name, &text).context("invalid shared run script")?)
            } else {
                parse_shared_launcher(&root, &name, &text)
            };
            if let Some(node_sha) = node_sha {
                let key = format!(
                    "{}-node",
                    crate::platform::platform_key(std::env::consts::OS, std::env::consts::ARCH)?
                );
                ensure!(receipt
                    .as_ref()
                    .is_some_and(|v| v[&key].as_str() == Some(&node_sha)));
                let runtime = root.join("runtime");
                let node = runtime.join(format!("node.{node_sha}"));
                plain(&runtime, true)?;
                plain(&node, true)?;
                plain(
                    &node.join(if cfg!(windows) {
                        "node.exe"
                    } else {
                        "bin/node"
                    }),
                    false,
                )?;
            }
            let install = metadata(&dir, "install.json")?;
            if let Some(v) = &receipt {
                ensure!(v["version"].is_string());
            }
            if let Some(v) = &install {
                ensure!(v["install_kind"] == "managed");
                if let Some(raw) = v["install_root"].as_str().filter(|s| !s.trim().is_empty()) {
                    ensure!(dunce::canonicalize(dir.join(raw))? == root);
                }
            } else {
                ensure!(receipt.is_some() && !dir.join("qbase.cmd").exists());
            }
            return Ok(Launcher {
                launcher_path: file,
                install_id: hash(
                    root.to_str()
                        .ok_or_else(|| anyhow::anyhow!("invalid root"))?,
                    12,
                ),
                release_id: hash(
                    dir.to_str()
                        .ok_or_else(|| anyhow::anyhow!("invalid release"))?,
                    64,
                ),
                channel: channel(receipt.as_ref(), install.as_ref(), allow_legacy_preview)?,
                release_dir: dir,
            });
        }
    }
    anyhow::bail!("unmanaged launcher")
}
pub fn start(file: Launcher) -> Result<std::process::Child> {
    launch(file, &["daemon", "start"])
}
pub fn launch(file: Launcher, args: &[&str]) -> Result<std::process::Child> {
    launch_with_stdout(file, args, false)
}
pub(crate) fn launch_piped_stdout(file: Launcher, args: &[&str]) -> Result<std::process::Child> {
    launch_with_stdout(file, args, true)
}
fn launch_with_stdout(
    file: Launcher,
    args: &[&str],
    pipe_stdout: bool,
) -> Result<std::process::Child> {
    let mut cmd = Command::new(file.launcher_path);
    cmd.env_remove("QBASE_UI_DIR")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    Ok(cmd
        .args(args)
        .stdin(Stdio::null())
        .stdout(if pipe_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(if cfg!(test) {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .spawn()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_before_default() {
        let explicit = serde_json::json!({"channel":"beta"});
        let legacy = serde_json::json!({"channel":"preview"});
        assert!(channel(None, Some(&explicit), false).is_err());
        assert!(channel(Some(&serde_json::json!({})), Some(&explicit), false).is_err());
        assert_eq!(channel(None, None, false).unwrap(), "beta");
        assert_eq!(channel(None, None, true).unwrap(), "preview");
        assert_eq!(
            channel(Some(&explicit), Some(&explicit), false).unwrap(),
            "beta"
        );
        assert!(channel(Some(&legacy), Some(&legacy), false).is_err());
        assert_eq!(
            channel(Some(&legacy), Some(&legacy), true).unwrap(),
            "preview"
        );
    }
    #[test]
    fn paths() {
        assert_eq!(
            socket(Path::new(&"a".repeat(84)), Path::new("/tmp"), "x")
                .as_os_str()
                .len(),
            96
        );
        assert_eq!(
            socket(Path::new(&"a".repeat(85)), Path::new(&"b".repeat(100)), "x"),
            Path::new("/tmp/qbase-daemon-x/ipc.sock")
        );
    }
    #[test]
    fn templates() {
        assert!(!release("release.x\"&exit"));
        assert!(!release("release..."));
        assert!(release("release.a-1"));
        assert_eq!(
            crate::platform::template("release.a", "", true),
            "@\"%~dp0..\\release.a\\node.exe\" \"%~dp0..\\release.a\\cli.mjs\" %*\r\n"
        );
        assert_eq!(crate::platform::template("release.a","$HOME/x",false),"#!/bin/sh\n# qbase-managed\ndir=\"$HOME/x\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n");
    }
    #[test]
    fn shared_launcher_is_exact_and_hash_bound() -> Result<()> {
        let root = Path::new("/tmp/qbase-managed");
        let hash = "a".repeat(64);
        let text = super::super::shared_template(
            "release.test",
            "$HOME/.local/share/qbase/managed",
            &hash,
            cfg!(windows),
        );
        if !cfg!(windows) {
            assert_eq!(
                parse_shared_launcher(root, "release.test", &text),
                Some(hash.clone())
            );
            assert!(matches_launcher(root, "release.test", &text));
            assert!(parse_shared_launcher(root, "release.other", &text).is_none());
            let absolute = super::super::shared_template("release.test", "/tmp/qbase-managed", &hash, false);
            assert_eq!(parse_shared_launcher(root, "release.test", &absolute), Some(hash.clone()));
            assert!(parse_shared_launcher(root, "release.test", &text.replace(&hash, &"A".repeat(64))).is_none());
        } else {
            let home = std::env::temp_dir().join(format!("qbase-shared-launcher-{}", crate::platform::nonce()?));
            let release = home.join("release.test");
            let runtime = home.join(format!("runtime/node.{hash}"));
            fs::create_dir_all(&release)?;
            fs::create_dir_all(&runtime)?;
            fs::create_dir(home.join("bin"))?;
            fs::write(release.join("run.cmd"), crate::platform::windows_run_script(&hash))?;
            fs::write(release.join("release.json"), serde_json::json!({
                "schema_version": 1, "version": "1.0.0", "channel": "beta", "win32-x64-node": hash.clone(),
            }).to_string())?;
            fs::write(runtime.join("node.exe"), b"node")?;
            fs::write(home.join("bin/qbase.cmd"), &text)?;
            assert_eq!(text, "@\"%~dp0..\\release.test\\run.cmd\" %*\r\n");
            assert_eq!(parse_windows_run_script(&fs::read_to_string(release.join("run.cmd"))?), Some(hash.clone()));
            assert_eq!(parse_shared_launcher(&home, "release.test", &text), Some(hash.clone()));
            assert!(matches_launcher(&home, "release.test", &text));
            assert_eq!(launcher_at(&home)?.release_dir, dunce::canonicalize(&release)?);
            fs::write(release.join("release.json"), serde_json::json!({
                "schema_version": 1, "version": "1.0.0", "channel": "beta", "win32-x64-node": "b".repeat(64),
            }).to_string())?;
            assert!(launcher_at(&home).is_err());
            fs::remove_dir_all(home)?;
        }
        Ok(())
    }
}
