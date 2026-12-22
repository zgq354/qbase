use std::path::Path;

pub fn is_supported() -> bool {
    true
}

/// Strict window trust gate for the narrow OS folder picker command.
/// Only the currently active `main-*` window at the exact active Session origin is allowed.
pub fn trusted_main_window(active: Option<(&str, &str)>, label: &str, url: &str) -> bool {
    let Some((active_label, active_origin)) = active else {
        return false;
    };
    if !label.starts_with("main-") || label != active_label {
        return false;
    }
    let without_fragment = url.split('#').next().unwrap_or("");
    without_fragment == format!("{active_origin}/")
}

/// Canonicalize a user-selected directory path and verify it is an accessible directory.
pub fn canonicalize_selected_dir(path: &Path) -> Result<String, String> {
    let canonical = dunce::canonicalize(path).map_err(|_| "无法访问所选目录，请确认目录存在并有权限".to_string())?;
    let meta = std::fs::metadata(&canonical).map_err(|_| "无法读取所选目录信息".to_string())?;
    if !meta.is_dir() {
        return Err("所选路径不是有效文件夹".to_string());
    }
    let raw = canonical
        .to_str()
        .ok_or_else(|| "所选目录路径包含无法识别的字符".to_string())?;
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("所选目录路径包含无效字符".to_string());
    }
    Ok(raw.to_string())
}

#[cfg(feature = "desktop")]
pub async fn pick_vault_directory() -> Result<Option<String>, String> {
    let handle = rfd::AsyncFileDialog::new()
        .set_title("选择知识库目录")
        .pick_folder()
        .await;
    match handle {
        Some(dir) => canonicalize_selected_dir(dir.path()).map(Some),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("qbase-picker-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn trusted_main_window_requires_exact_active_main_label_and_origin() {
        let active = Some(("main-1", "http://127.0.0.1:43210"));
        assert!(trusted_main_window(
            active,
            "main-1",
            "http://127.0.0.1:43210/"
        ));
        assert!(trusted_main_window(
            active,
            "main-1",
            "http://127.0.0.1:43210/#/v/vk_0123456789abcdef/overview"
        ));
        // Wrong label, wrong prefix, wrong origin, wrong path, or cleared trust must fail closed.
        assert!(!trusted_main_window(
            active,
            "main-2",
            "http://127.0.0.1:43210/"
        ));
        assert!(!trusted_main_window(
            active,
            "settings-1",
            "http://127.0.0.1:43210/"
        ));
        assert!(!trusted_main_window(
            active,
            "main-1",
            "http://127.0.0.1:43211/"
        ));
        assert!(!trusted_main_window(
            active,
            "main-1",
            "http://127.0.0.1:43210/other"
        ));
        assert!(!trusted_main_window(
            None,
            "main-1",
            "http://127.0.0.1:43210/"
        ));
    }

    #[test]
    fn canonicalize_selected_dir_accepts_dir_and_rejects_file_or_missing() {
        let dir = temp_dir("valid");
        let canonical = canonicalize_selected_dir(&dir).expect("valid dir");
        assert!(!canonical.is_empty());

        let file = dir.join("note.md");
        fs::write(&file, "# hi").unwrap();
        assert!(canonicalize_selected_dir(&file).is_err());

        let missing = dir.join("does-not-exist");
        assert!(canonicalize_selected_dir(&missing).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
