use std::{fs::OpenOptions, io::Read, path::Path};

fn read_v1(home: &Path) -> Option<serde_json::Value> {
    const LIMIT: u64 = 64 * 1024;
    crate::platform::paths::plain(home, true).ok()?;
    let path = home.join("preferences.json");
    let before = crate::platform::paths::plain(&path, false).ok()?;
    if before.len() > LIMIT {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || opened.len() > LIMIT {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != opened.dev() || before.ino() != opened.ino() {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if opened.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > LIMIT as usize {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    (data["schema_version"].as_u64()? == 1).then_some(data)
}

pub(crate) fn dark(home: &Path) -> Option<bool> {
    let data = read_v1(home)?;
    match data["theme"].as_str()? {
        "dark" => Some(true),
        "light" => Some(false),
        _ => None,
    }
}

pub(crate) fn auto_check_updates(home: &Path) -> bool {
    read_v1(home)
        .and_then(|data| data["autoCheckUpdates"].as_bool())
        .unwrap_or(true)
}

#[test]
fn reads_only_explicit_current_themes() {
    use std::fs;
    let home = std::env::temp_dir().join(crate::platform::nonce().unwrap());
    fs::create_dir(&home).unwrap();
    let path = home.join("preferences.json");
    assert_eq!(dark(&home), None);
    for (version, theme, expected) in [
        (1, "dark", Some(true)),
        (1, "light", Some(false)),
        (1, "system", None),
        (2, "dark", None),
    ] {
        fs::write(
            &path,
            serde_json::json!({"schema_version": version,"theme": theme}).to_string(),
        )
        .unwrap();
        assert_eq!(dark(&home), expected);
    }
    #[cfg(unix)]
    {
        let target = home.join("target");
        fs::write(&target, r#"{"schema_version":1,"theme":"dark"}"#).unwrap();
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(target, &path).unwrap();
        assert_eq!(dark(&home), None);
        fs::remove_file(&path).unwrap();
    }
    fs::write(&path, vec![0; 65537]).unwrap();
    assert_eq!(dark(&home), None);
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn auto_check_updates_defaults_on_except_explicit_v1_false() {
    use std::fs;
    let home = std::env::temp_dir().join(crate::platform::nonce().unwrap());
    fs::create_dir(&home).unwrap();
    let path = home.join("preferences.json");
    assert!(auto_check_updates(&home));
    for content in [
        r#"{"schema_version":1}"#,
        r#"{"schema_version":1,"autoCheckUpdates":null}"#,
        r#"{"schema_version":1,"autoCheckUpdates":"false"}"#,
        r#"{"schema_version":2,"autoCheckUpdates":false}"#,
    ] {
        fs::write(&path, content).unwrap();
        assert!(auto_check_updates(&home));
    }
    fs::write(&path, r#"{"schema_version":1,"autoCheckUpdates":true}"#).unwrap();
    assert!(auto_check_updates(&home));
    fs::write(&path, r#"{"schema_version":1,"autoCheckUpdates":false}"#).unwrap();
    assert!(!auto_check_updates(&home));
    #[cfg(unix)]
    {
        let target = home.join("target");
        fs::write(&target, r#"{"schema_version":1,"autoCheckUpdates":false}"#).unwrap();
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(target, &path).unwrap();
        assert!(auto_check_updates(&home));
        fs::remove_file(&path).unwrap();
    }
    fs::write(&path, vec![0; 65537]).unwrap();
    assert!(auto_check_updates(&home));
    fs::remove_dir_all(home).unwrap();
}
