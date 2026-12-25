use crate::platform::paths;
use anyhow::{ensure, Result};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const LIMIT: u64 = 2 * 1024 * 1024;
static WRITER: Mutex<()> = Mutex::new(());

fn ensure_dir(path: &Path, home: bool) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(home);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(path)?;
        }
        result => {
            result?;
        }
    }
    if home {
        paths::plain(path, true)?;
        Ok(())
    } else {
        paths::private(path, true)
    }
}

// Do not use paths::runtime(), which canonicalizes the data home first.
fn directory(home: &Path) -> Result<PathBuf> {
    let home: PathBuf = home.components().collect();
    ensure_dir(&home, true)?;
    let runtime = home.join("runtime");
    ensure_dir(&runtime, false)?;
    let dir = runtime.join("logs");
    ensure_dir(&dir, false)?;
    Ok(dir)
}

#[cfg(any(feature = "desktop", test))]
fn checked_directory(home: &Path) -> Result<PathBuf> {
    let dir = directory(home)?;
    for source in ["shell", "daemon", "cli"] {
        validate(&dir.join(format!("{source}.log")))?;
        validate(&dir.join(format!("{source}.log.1")))?;
    }
    Ok(dir)
}

#[cfg(feature = "desktop")]
pub fn open_logs() -> Result<()> {
    open::that_detached(checked_directory(&paths::data_path()?)?)?;
    Ok(())
}

fn validate(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => paths::private(path, false),
    }
}

fn append(home: &Path, line: &str) -> Result<()> {
    let dir = directory(home)?;
    let path = dir.join("shell.log");
    let previous = dir.join("shell.log.1");
    validate(&path)?;
    validate(&previous)?;
    if fs::symlink_metadata(&previous).is_ok_and(|meta| meta.len() > LIMIT) {
        fs::remove_file(&previous)?;
    }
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
        if meta.len() <= LIMIT && meta.len() + line.len() as u64 <= LIMIT {
            file.write_all(line.as_bytes())?;
            return Ok(());
        }
        drop(file);
        validate(&path)?;
        if meta.len() > LIMIT {
            // Windows append-only handles cannot always truncate.
            fs::remove_file(&path)?;
        } else {
            validate(&previous)?;
            fs::rename(&path, &previous)?;
        }
        opts.create_new(true);
    }
    Ok(())
}

fn normalize(input: &str) -> String {
    let mut chars = input.chars().peekable();
    let mut output = String::with_capacity(input.len());
    let mut unterminated_osc = false;
    'scan: while let Some(c) = chars.next() {
        // Commit the lookahead only for complete sequences. An unfinished
        // OSC must not swallow the remaining fields or trigger repeated scans.
        let mut rest = chars.clone();
        if !unterminated_osc && (c == '\u{9d}' || (c == '\x1b' && rest.next_if_eq(&']').is_some()))
        {
            while let Some(ch) = rest.next() {
                if matches!(ch, '\x07' | '\u{9c}')
                    || (ch == '\x1b' && rest.next_if_eq(&'\\').is_some())
                {
                    chars = rest;
                    continue 'scan;
                }
            }
            unterminated_osc = true;
        } else if c == '\u{9b}' || (c == '\x1b' && rest.next_if_eq(&'[').is_some()) {
            while rest.next_if(|c| ('0'..='?').contains(c)).is_some() {}
            while rest.next_if(|c| (' '..='/').contains(c)).is_some() {}
            if rest.next_if(|c| ('@'..='~').contains(c)).is_some() {
                chars = rest;
                continue;
            }
        }
        output.push(if c.is_control() || c.is_whitespace() {
            ' '
        } else {
            c
        });
    }
    output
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
    line = normalize(&line);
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
    line = line.split_whitespace().collect::<Vec<_>>().join(" ");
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
    try_write(|| append(&paths::data_path()?, &record(level, component, event)));
}

fn try_write(write: impl FnOnce() -> Result<()>) {
    if let Ok(_guard) = WRITER.try_lock() {
        let _ = write();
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
            "Bearer\tprivate",
            "Be\x1b[31marer\x1b[0m private",
            "Be\u{9b}31marer\u{9b}0m private",
            "Be\x1b]0;title\x07arer private",
            "Bearer \x1b]0;title\x07private",
            "Be\x1b]0;title\x1b\\arer private",
            "Be\u{9d}0;title\u{9c}arer private",
            "Be\u{9d}0;title\x07arer private",
            "Be\u{9d}0;title\x1b\\arer private",
            &"a".repeat(64),
        ] {
            if secret.contains("title") {
                assert_eq!(normalize(secret), "Bearer private");
            }
            let line = record("ERROR", "ipc", &format!("failed\r\n\x1b {secret}"));
            assert!(line.ends_with("[redacted]\n"));
            assert!(!line.contains("private") && !line.contains("31m"));
            assert_eq!(line.chars().filter(|c| c.is_control()).count(), 1);
        }
        assert_eq!(
            normalize("ok\x1b]unterminated next=kept"),
            "ok ]unterminated next=kept"
        );
        let line = record("INFO", "ipc", &"雪".repeat(3000));
        assert!(line.len() <= 2048 && line.ends_with("...\n"));
    }

    #[test]
    fn busy_writer_drops_without_waiting() -> Result<()> {
        let _held = WRITER.try_lock().map_err(|_| anyhow::anyhow!("busy"))?;
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            try_write(|| panic!("contended writer executed"));
            let _ = tx.send(());
        });
        rx.recv_timeout(std::time::Duration::from_secs(1))?;
        worker.join().map_err(|_| anyhow::anyhow!("writer failed"))
    }

    #[cfg(unix)]
    #[test]
    fn linked_home_is_rejected_before_creation_or_open() -> Result<()> {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(crate::platform::nonce()?);
        fs::create_dir(&root)?;
        let link = root.join("link");
        symlink(&root, &link)?;
        assert!(checked_directory(&link).is_err());
        assert!(append(&link, "secret").is_err());
        assert!(!root.join("runtime").exists());
        append(&root, "original")?;
        assert!(checked_directory(&link).is_err());
        assert!(append(&link, "secret").is_err());
        assert_eq!(
            fs::read_to_string(directory(&root)?.join("shell.log"))?,
            "original"
        );
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn oversized_history_is_discarded() -> Result<()> {
        let root = std::env::temp_dir().join(crate::platform::nonce()?);
        append(&root, "start")?;
        let file = directory(&root)?.join("shell.log");
        let old = file.with_extension("log.1");
        OpenOptions::new().write(true).open(&file)?.set_len(LIMIT)?;
        append(&root, "rotate")?;
        for path in [&file, &old] {
            OpenOptions::new()
                .write(true)
                .open(path)?
                .set_len(LIMIT + 1)?;
        }
        append(&root, "next")?;
        assert_eq!(fs::read_to_string(file)?, "next");
        assert!(!old.exists() || fs::metadata(old)?.len() <= LIMIT);
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rotation_and_links() -> Result<()> {
        use std::os::unix::fs::{symlink, DirBuilderExt};
        let root = std::env::temp_dir().join(crate::platform::nonce()?);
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
