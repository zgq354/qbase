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
fn local() -> PathBuf {
    let home = env::home_dir().expect("home directory");
    if cfg!(windows) {
        setting("LOCALAPPDATA").unwrap_or(home.join("AppData/Local"))
    } else {
        home.join(".local/share")
    }
}
fn preview() -> PathBuf {
    local().join("qbase").join("preview")
}
fn data() -> Result<PathBuf> {
    let path = setting("QBASE_DATA_HOME").unwrap_or_else(|| {
        let base = if cfg!(target_os = "macos") {
            env::home_dir().unwrap().join("Library/Application Support")
        } else if cfg!(windows) {
            local()
        } else {
            setting("XDG_DATA_HOME").unwrap_or_else(local)
        };
        base.join("qbase")
    });
    fs::create_dir_all(&path)?;
    Ok(dunce::canonicalize(path)?)
}
fn hash(value: &str, n: usize) -> String {
    format!("{:x}", Sha256::digest(value))[..n].into()
}
pub fn install() -> Result<Option<String>> {
    let root = match dunce::canonicalize(preview()) {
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
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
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
fn plain(path: &Path, dir: bool) -> Result<fs::Metadata> {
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
fn template(name: &str, path: &str, windows: bool) -> String {
    if windows {
        return format!("@\"%~dp0..\\{name}\\node.exe\" \"%~dp0..\\{name}\\cli.mjs\" %*\r\n");
    }
    format!("#!/bin/sh\n# qbase-preview\ndir=\"{path}\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n")
}
fn release(name: &str) -> bool {
    name.strip_prefix("release.").is_some_and(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
pub fn launcher() -> Result<PathBuf> {
    let root = dunce::canonicalize(preview())?;
    let file = if cfg!(windows) {
        root.join("bin").join("qbase.cmd")
    } else {
        env::home_dir().unwrap().join(".local/bin/qbase")
    };
    ensure!(plain(&file, false)?.len() < 16384);
    let text = fs::read_to_string(&file)?;
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !release(&name) || !entry.file_type()?.is_dir() {
            continue;
        }
        let escaped = entry
            .path()
            .to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "\\$")
            .replace('`', "\\`");
        let home = format!("$HOME/.local/share/qbase/preview/{name}");
        if text == template(&name, &escaped, cfg!(windows))
            || (!cfg!(windows) && text == template(&name, &home, false))
        {
            return Ok(file);
        }
    }
    anyhow::bail!("unmanaged launcher")
}
pub fn start(file: PathBuf) -> Result<std::process::Child> {
    let mut cmd = Command::new(file);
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
        .args(["daemon", "start"])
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
        assert_eq!(template("release.a","$HOME/x",false),"#!/bin/sh\n# qbase-preview\ndir=\"$HOME/x\"\nexec \"$dir/bin/node\" \"$dir/cli.mjs\" \"$@\"\n");
    }
}
