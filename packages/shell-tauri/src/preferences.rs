use std::{fs::File, io::Read, path::Path};

pub(crate) fn dark(home: &Path) -> Option<bool> {
    const LIMIT: u64 = 64 * 1024;
    crate::paths::plain(home, true).ok()?;
    let path = home.join("preferences.json");
    if crate::paths::plain(&path, false).ok()?.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > LIMIT as usize {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if data["schema_version"].as_u64()? != 1 {
        return None;
    }
    match data["theme"].as_str()? {
        "dark" => Some(true),
        "light" => Some(false),
        _ => None,
    }
}

#[test]
fn reads_only_explicit_current_themes() {
    use std::fs;
    let home = std::env::temp_dir().join(crate::bootstrap::nonce().unwrap());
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
