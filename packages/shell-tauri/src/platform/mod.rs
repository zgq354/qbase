pub mod autostart;
pub mod diagnostics;
pub mod legacy_preview;
pub(crate) mod legacy_embedded_runtime;
pub mod paths;
pub mod picker;
pub mod preferences;
pub mod transport;
#[cfg(windows)]
pub(crate) mod win_ipc;

use anyhow::{ensure, Result};
use sha2::{Digest, Sha256};
use std::{fs, io, path::Path};

/// Release the Windows foreground lock for external GUI launches (runtime-and-ipc.md §9.2).
#[cfg(windows)]
pub fn allow_external_foreground() {
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(
            windows_sys::Win32::UI::WindowsAndMessaging::ASFW_ANY,
        );
    }
}

/// No foreground lock handoff is needed outside Windows (runtime-and-ipc.md §9.2).
#[cfg(not(windows))]
pub fn allow_external_foreground() {}

pub fn nonce() -> Result<String> {
    let mut buf = [0; 32];
    getrandom::fill(&mut buf).map_err(|_| anyhow::anyhow!("random unavailable"))?;
    Ok(format!("{:x}", Sha256::digest(buf)))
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
pub use legacy_embedded_runtime::template;
pub fn shared_template(name: &str, root_or_path: &str, node_sha: &str, windows: bool) -> String {
    if !is_valid_sha256(node_sha) {
        return String::new();
    }
    if windows {
        return format!("@\"%~dp0..\\{name}\\run.cmd\" %*\r\n");
    }
    let root =
        if root_or_path == "$HOME/.local/share/qbase/managed" || root_or_path.starts_with('/') {
            root_or_path
        } else {
            return String::new();
        };
    format!("#!/bin/sh\n# qbase-managed\nroot=\"{root}\"\nexec \"$root/runtime/node.{node_sha}/bin/node\" \"$root/{name}/cli.mjs\" \"$@\"\n")
}
pub fn windows_run_script(node_sha: &str) -> String {
    if !is_valid_sha256(node_sha) {
        return String::new();
    }
    format!("@\"%~dp0..\\runtime\\node.{node_sha}\\node.exe\" \"%~dp0cli.mjs\" %*\r\n")
}
pub(crate) fn is_valid_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
pub(crate) fn platform_key(os: &str, arch: &str) -> Result<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Ok("win32-x64"),
        ("macos", "aarch64") => Ok("darwin-arm64"),
        ("linux", "x86_64") => Ok("linux-x64"),
        _ => anyhow::bail!("unsupported platform"),
    }
}
pub(crate) fn shell_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('`', "\\`")
}

pub(crate) fn regular_if_present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        result => {
            result?;
            plain(path, false)?;
            Ok(true)
        }
    }
}

use serde_json::{json, Value};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;
pub const BACKGROUND_ARG: &str = "--background";
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub pending_approval: bool,
    pub reason: Option<String>,
}

impl AutostartStatus {
    pub fn to_json(&self) -> Value {
        let mut obj = json!({
            "supported": self.supported,
            "enabled": self.enabled,
        });
        if self.pending_approval {
            obj["pending_approval"] = json!(true);
        }
        if let Some(reason) = &self.reason {
            obj["reason"] = json!(reason);
        }
        obj
    }
}

/// Validate that the current executable path is eligible for OS autostart registration.
#[cfg(any(target_os = "macos", windows, test))]
pub fn check_executable_eligibility(path: &std::path::Path) -> std::result::Result<(), String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "无法识别当前应用路径，暂不支持设置开机自动启动".to_string())?;
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("当前应用路径包含无效字符，暂不支持设置开机自动启动".to_string());
    }
    let normalized = raw.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    if lower.contains("/.trash/") || lower.contains("/trash/") || lower.contains("/$recycle.bin/") {
        return Err("当前应用正从废纸篓运行，请先移至应用程序目录后再开启开机自动启动".to_string());
    }
    if normalized.contains("/AppTranslocation/") {
        return Err(
            "当前应用处于系统临时隔离路径（AppTranslocation），请先移至应用程序目录后再开启开机自动启动"
                .to_string(),
        );
    }
    if normalized.starts_with("/Volumes/") {
        return Err(
            "当前应用正从磁盘映像或外置卷（/Volumes）运行，请先复制到本机应用程序目录后再开启开机自动启动"
                .to_string(),
        );
    }
    Ok(())
}

pub fn classify_runtime_location(path: &std::path::Path) -> Option<&'static str> {
    let mut components = path.components();
    let first = components.next();
    let second = components.next();
    if path
        .components()
        .any(|part| matches!(part, std::path::Component::Normal(name) if name == "AppTranslocation"))
    {
        return Some("app_translocation");
    }
    if matches!(first, Some(std::path::Component::RootDir))
        && matches!(second, Some(std::path::Component::Normal(name)) if name == "Volumes")
    {
        return Some("mounted_volume");
    }
    None
}

#[cfg(test)]
mod runtime_location_tests {
    use super::classify_runtime_location;
    use std::path::Path;

    #[test]
    fn classifies_only_exact_path_components() {
        assert_eq!(classify_runtime_location(Path::new("/Volumes/QBase/qbase.app/Contents/MacOS/qbase")), Some("mounted_volume"));
        assert_eq!(classify_runtime_location(Path::new("/private/var/folders/x/AppTranslocation/ABC/d/qbase")), Some("app_translocation"));
        assert_eq!(classify_runtime_location(Path::new("/Applications/qbase.app/Contents/MacOS/qbase")), None);
        assert_eq!(classify_runtime_location(Path::new("/Users/test/Applications/qbase.app/Contents/MacOS/qbase")), None);
        assert_eq!(classify_runtime_location(Path::new("/tmp/notVolumes/qbase")), None);
        assert_eq!(classify_runtime_location(Path::new("/tmp/AppTranslocation-copy/qbase")), None);
    }
}

#[cfg(target_os = "macos")]
pub fn runtime_location() -> Option<&'static str> {
    let path = current_canonical_exe().ok()?;
    classify_runtime_location(&path)
}

#[cfg(not(target_os = "macos"))]
pub fn runtime_location() -> Option<&'static str> { None }

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn current_canonical_exe() -> std::result::Result<PathBuf, String> {
    let raw = std::env::current_exe().map_err(|_| "无法定位当前应用可执行文件".to_string())?;
    dunce::canonicalize(raw).map_err(|_| "无法解析当前应用真实路径".to_string())
}
