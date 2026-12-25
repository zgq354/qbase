use anyhow::{ensure, Result};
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
    Ok(local()?.join("qbase").join("managed"))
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
pub(crate) fn plain(path: &Path, dir: bool) -> Result<fs::Metadata> {
    let m = fs::symlink_metadata(path)?;
    ensure!(if dir { m.is_dir() } else { m.is_file() });
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(m.file_attributes() & 0x400 == 0);
    }
    Ok(m)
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
pub fn template(name: &str, path: &str, windows: bool) -> String {
    if windows {
        return format!("@\"%~dp0..\\{name}\\node.exe\" \"%~dp0..\\{name}\\cli.mjs\" %*\r\n");
    }
    format!("#!/bin/sh\n# qbase-managed\ndir=\"{path}\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n")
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
) -> Result<String> {
    let raw = receipt.and_then(|v| v.get("channel"));
    if let Some(explicit) = install.and_then(|v| v.get("channel")) {
        ensure!(Some(explicit) == raw);
    }
    match raw {
        None => Ok("preview".into()),
        Some(v) => {
            let name = v.as_str().unwrap_or("");
            ensure!(matches!(name, "preview" | "canary" | "stable"));
            Ok(name.into())
        }
    }
}
pub(crate) fn shell_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('`', "\\`")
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
    let escaped = shell_path(&root.join(name));
    text == template(name, &escaped, cfg!(windows))
        || crate::bootstrap::legacy_preview::matches_unix(root, name, text)
}

pub fn launcher() -> Result<Launcher> {
    launcher_at(&managed_path()?)
}
pub(crate) fn launcher_at(root: &Path) -> Result<Launcher> {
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
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                home()?.join(".local/bin/qbase")
            }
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
            let receipt = metadata(&dir, crate::bootstrap::legacy_preview::receipt_name(&dir)?)?;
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
                channel: channel(receipt.as_ref(), install.as_ref())?,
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
        .stdout(Stdio::null())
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
        let explicit = serde_json::json!({"channel":"preview"});
        assert!(channel(None, Some(&explicit)).is_err());
        assert!(channel(Some(&serde_json::json!({})), Some(&explicit)).is_err());
        assert_eq!(channel(None, None).unwrap(), "preview");
        assert_eq!(
            channel(Some(&explicit), Some(&explicit)).unwrap(),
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
            template("release.a", "", true),
            "@\"%~dp0..\\release.a\\node.exe\" \"%~dp0..\\release.a\\cli.mjs\" %*\r\n"
        );
        assert_eq!(template("release.a","$HOME/x",false),"#!/bin/sh\n# qbase-managed\ndir=\"$HOME/x\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n");
    }
}
