use crate::paths;
use anyhow::{ensure, Result};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const LIMIT: u64 = 2 * 1024 * 1024;
static WRITER: Mutex<()> = Mutex::new(());

fn directory(runtime: &Path) -> Result<PathBuf> {
    paths::private(runtime, true)?;
    let dir = runtime.join("logs");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(err) = builder.create(&dir) {
        ensure!(err.kind() == std::io::ErrorKind::AlreadyExists);
    }
    paths::private(&dir, true)?;
    Ok(dir)
}

#[cfg(feature = "desktop")]
pub fn open_logs() -> Result<()> {
    open::that_detached(directory(&paths::runtime()?)?)?;
    Ok(())
}

fn validate(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => paths::private(path, false),
    }
}

fn append(runtime: &Path, line: &str) -> Result<()> {
    let dir = directory(runtime)?;
    let path = dir.join("shell.log");
    let mut opts = OpenOptions::new();
    opts.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    for _ in 0..2 {
        validate(&path)?;
        let mut file = opts.open(&path)?;
        let meta = file.metadata()?;
        ensure!(meta.is_file());
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(meta.file_attributes() & 0x400 == 0);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                meta.nlink() == 1
                    && meta.mode() & 0o7777 == 0o600
                    && meta.uid() == unsafe { libc::getuid() }
            );
        }
        if meta.len() + line.len() as u64 <= LIMIT {
            file.write_all(line.as_bytes())?;
            return Ok(());
        }
        drop(file);
        let previous = dir.join("shell.log.1");
        validate(&previous)?;
        fs::rename(&path, previous)?;
        opts.create_new(true);
    }
    Ok(())
}

fn record(level: &str, component: &str, event: &str) -> String {
    let now = time::OffsetDateTime::now_utc();
    let mut line = format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z {level} [shell.{component}] {event}",
        now.date(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond()
    );
    line.retain(|c| !c.is_control() && !matches!(c, '\u{2028}' | '\u{2029}'));
    let lower = line.to_ascii_lowercase();
    let credential = ["token", "ticket", "authorization", "bearer"]
        .iter()
        .filter_map(|key| lower.find(key))
        .min();
    let hex = lower
        .as_bytes()
        .windows(64)
        .position(|w| w.iter().all(u8::is_ascii_hexdigit));
    if let Some(pos) = credential.into_iter().chain(hex).min() {
        line.truncate(pos);
        line.push_str("[redacted]");
    }
    if line.len() > 2047 {
        let mut end = 2044;
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        line.truncate(end);
        line.push_str("...");
    }
    line.push('\n');
    line
}

pub fn log(level: &str, component: &str, event: &str) {
    if cfg!(test) {
        return;
    }
    if let Ok(_guard) = WRITER.lock() {
        if let Ok(runtime) = paths::runtime() {
            let _ = append(&runtime, &record(level, component, event));
        }
    }
}

pub fn reason(error: &anyhow::Error) -> String {
    if let Some(io) = error.downcast_ref::<std::io::Error>() {
        return format!("{:?}", io.kind());
    }
    if error.is::<serde_json::Error>() {
        return "invalid_json".into();
    }
    if error.is::<ureq::Error>() {
        return "network".into();
    }
    let message = error.to_string().to_ascii_lowercase();
    for code in [
        "rollback",
        "sha256",
        "checksum",
        "lock",
        "manifest",
        "probe",
        "archive",
        "launcher",
        "timeout",
        "signature",
    ] {
        if message.contains(code) {
            return code.into();
        }
    }
    "validation_failed".into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_and_redacted() {
        for secret in [
            "token=private",
            "session_token=private",
            "ticket=private",
            "Authorization: private",
            "Bearer private",
            &"a".repeat(64),
        ] {
            let line = record("ERROR", "ipc", &format!("failed\r\n\x1b {secret}"));
            assert!(line.ends_with("[redacted]\n"));
            assert!(!line.contains("private"));
            assert_eq!(line.chars().filter(|c| c.is_control()).count(), 1);
        }
        let line = record("INFO", "ipc", &"雪".repeat(3000));
        assert!(line.len() <= 2048 && line.ends_with("...\n"));
    }

    #[cfg(unix)]
    #[test]
    fn rotation_and_links() -> Result<()> {
        use std::os::unix::fs::{symlink, DirBuilderExt};
        let root = std::env::temp_dir().join(crate::bootstrap::nonce()?);
        fs::DirBuilder::new().mode(0o700).create(&root)?;
        let dir = directory(&root)?;
        let file = dir.join("shell.log");
        let old = dir.join("shell.log.1");
        append(&root, "one\n")?;
        for _ in 0..2 {
            OpenOptions::new().write(true).open(&file)?.set_len(LIMIT)?;
            append(&root, "two\n")?;
            assert_eq!(fs::metadata(&old)?.len(), LIMIT);
            assert_eq!(fs::read_to_string(&file)?, "two\n");
            assert_eq!(fs::read_dir(&dir)?.count(), 2);
        }
        fs::remove_file(&old)?;
        symlink(&file, &old)?;
        OpenOptions::new().write(true).open(&file)?.set_len(LIMIT)?;
        assert!(append(&root, "x").is_err());
        fs::remove_file(&old)?;
        fs::rename(&file, &old)?;
        symlink(&old, &file)?;
        assert!(append(&root, "x").is_err());
        fs::rename(&dir, root.join("other"))?;
        symlink(root.join("other"), &dir)?;
        assert!(append(&root, "x").is_err());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
