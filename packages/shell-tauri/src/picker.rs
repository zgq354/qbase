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

/// Generation-tracked trust state for `main-*` windows so in-flight async picker dialogs
/// cannot return results to a window whose session was revoked or replaced while awaiting.
#[derive(Clone, Default)]
pub struct MainTrustState {
    generation: u64,
    active: Option<(String, String)>,
}

impl MainTrustState {
    pub fn authorize(&mut self, label: String, origin: String) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.active = Some((label, origin));
        self.generation
    }

    pub fn revoke(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.active = None;
    }

    /// Re-authorize a still-valid active window if trust was temporarily revoked (e.g. during
    /// an update check yield where the daemon was not replaced). Always advances `generation`
    /// when transitioning from revoked -> authorized so any pre-revocation in-flight picker
    /// remains rejected.
    pub fn ensure_authorized(&mut self, label: &str, origin: &str) {
        let already_same = self
            .active
            .as_ref()
            .is_some_and(|(l, o)| l == label && o == origin);
        if !already_same {
            self.authorize(label.to_string(), origin.to_string());
        }
    }

    pub fn check(&self, label: &str, url: &str) -> Option<u64> {
        let active_ref = self
            .active
            .as_ref()
            .map(|(l, o)| (l.as_str(), o.as_str()));
        trusted_main_window(active_ref, label, url).then_some(self.generation)
    }

    pub fn check_generation(&self, expected_gen: u64, label: &str, url: &str) -> bool {
        self.generation == expected_gen && self.check(label, url) == Some(expected_gen)
    }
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
    fn main_trust_state_revokes_and_rejects_stale_generation_after_await() {
        let mut state = MainTrustState::default();
        let gen1 = state.authorize("main-1".into(), "http://127.0.0.1:43210".into());
        assert_eq!(state.check("main-1", "http://127.0.0.1:43210/"), Some(gen1));
        assert!(state.check_generation(gen1, "main-1", "http://127.0.0.1:43210/"));

        // Revoking invalidates gen1 even if later reauthorized with the same label & origin.
        state.revoke();
        assert!(!state.check_generation(gen1, "main-1", "http://127.0.0.1:43210/"));

        let gen2 = state.authorize("main-1".into(), "http://127.0.0.1:43210".into());
        assert_ne!(gen1, gen2);
        assert!(!state.check_generation(gen1, "main-1", "http://127.0.0.1:43210/"));
        assert!(state.check_generation(gen2, "main-1", "http://127.0.0.1:43210/"));
    }

    #[test]
    fn main_trust_state_reauthorizes_after_update_yield_with_new_generation() {
        let mut state = MainTrustState::default();
        let gen1 = state.authorize("main-1".into(), "http://127.0.0.1:43210".into());
        // Simulate update-in-progress yield revoking trust.
        state.revoke();
        assert_eq!(state.check("main-1", "http://127.0.0.1:43210/"), None);

        // After update yields and original daemon is still current, re-authorize advances generation.
        state.ensure_authorized("main-1", "http://127.0.0.1:43210");
        let gen2 = state
            .check("main-1", "http://127.0.0.1:43210/")
            .expect("reauthorized");
        assert_ne!(gen1, gen2);
        // Any picker opened before yield is still rejected.
        assert!(!state.check_generation(gen1, "main-1", "http://127.0.0.1:43210/"));
        assert!(state.check_generation(gen2, "main-1", "http://127.0.0.1:43210/"));
        // Calling ensure_authorized again when already authorized keeps the same generation.
        state.ensure_authorized("main-1", "http://127.0.0.1:43210");
        assert_eq!(
            state.check("main-1", "http://127.0.0.1:43210/"),
            Some(gen2)
        );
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
