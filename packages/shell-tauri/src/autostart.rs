use serde_json::{json, Value};
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;

pub const MACOS_LAUNCH_AGENT_LABEL: &str = "me.zgq.qbase.tray";
pub const WINDOWS_RUN_VALUE_NAME: &str = "qbase";
pub const BACKGROUND_ARG: &str = "--background";
pub const WINDOWS_RUN_MAX_UTF16_LEN: usize = 260;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub reason: Option<String>,
}

impl AutostartStatus {
    pub fn to_json(&self) -> Value {
        let mut obj = json!({
            "supported": self.supported,
            "enabled": self.enabled,
        });
        if let Some(reason) = &self.reason {
            obj["reason"] = json!(reason);
        }
        obj
    }
}

pub fn is_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

/// Strict window trust gate for narrow OS host-preference commands.
/// Only the currently active `settings-*` window at the exact active Session origin is allowed.
pub fn trusted_settings_window(
    active: Option<(&str, &str)>,
    label: &str,
    url: &str,
) -> bool {
    let Some((active_label, active_origin)) = active else {
        return false;
    };
    if !label.starts_with("settings-") || label != active_label {
        return false;
    }
    let without_fragment = url.split('#').next().unwrap_or("");
    without_fragment == format!("{active_origin}/")
}

/// Validate that the current executable path is eligible for OS autostart registration.
pub fn check_executable_eligibility(path: &Path) -> Result<(), String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "无法识别当前应用路径，暂不支持设置开机自动启动".to_string())?;
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("当前应用路径包含无效字符，暂不支持设置开机自动启动".to_string());
    }
    let normalized = raw.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    if lower.contains("/.trash/")
        || lower.contains("/trash/")
        || lower.contains("/$recycle.bin/")
    {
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

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn xml_unescape(input: &str) -> String {
    input
        .replace("&apos;", "'")
        .replace("&quot;", "\"")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&")
}

pub fn generate_macos_plist(exe_path: &str) -> String {
    let escaped = xml_escape(exe_path);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{MACOS_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped}</string>
    <string>{BACKGROUND_ARG}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
"#
    )
}

fn take_tag<'a>(input: &'a str, open: &str, close: &str) -> Option<(String, &'a str)> {
    let rest = input.trim_start().strip_prefix(open)?;
    let end = rest.find(close)?;
    let inner = &rest[..end];
    if inner.contains('<') {
        return None;
    }
    Some((xml_unescape(inner), &rest[end + close.len()..]))
}

#[derive(Debug, PartialEq, Eq)]
enum PlistValue {
    String(String),
    Array(Vec<String>),
    Bool(bool),
}

fn parse_top_level_plist_dict(xml: &str) -> Option<std::collections::HashMap<String, PlistValue>> {
    // Reject XML comments or nested dictionaries to prevent spoofing/ambiguous matching.
    if xml.contains("<!--") || xml.contains("-->") {
        return None;
    }
    let plist_start = xml.find("<plist")?;
    let plist_tag_end = xml[plist_start..].find('>')? + plist_start + 1;
    let plist_end = xml.rfind("</plist>")?;
    if plist_end <= plist_tag_end {
        return None;
    }
    let body = xml[plist_tag_end..plist_end].trim();
    let dict_body = body.strip_prefix("<dict>")?.strip_suffix("</dict>")?.trim();
    if dict_body.contains("<dict>") || dict_body.contains("</dict>") {
        return None;
    }

    let mut entries = std::collections::HashMap::new();
    let mut cursor = dict_body;
    while !cursor.is_empty() {
        let (key, after_key) = take_tag(cursor, "<key>", "</key>")?;
        // Reject duplicate keys.
        if entries.contains_key(&key) {
            return None;
        }
        let trimmed = after_key.trim_start();
        let (val, next) = if let Some((s, rest)) = take_tag(trimmed, "<string>", "</string>") {
            (PlistValue::String(s), rest)
        } else if let Some(rest) = trimmed.strip_prefix("<true/>") {
            (PlistValue::Bool(true), rest)
        } else if let Some(rest) = trimmed.strip_prefix("<false/>") {
            (PlistValue::Bool(false), rest)
        } else if let Some(after_arr) = trimmed.strip_prefix("<array>") {
            let arr_end = after_arr.find("</array>")?;
            let mut arr_cursor = after_arr[..arr_end].trim();
            let mut items = Vec::new();
            while !arr_cursor.is_empty() {
                let (item, rest) = take_tag(arr_cursor, "<string>", "</string>")?;
                items.push(item);
                arr_cursor = rest.trim();
            }
            (PlistValue::Array(items), &after_arr[arr_end + "</array>".len()..])
        } else {
            return None;
        };
        entries.insert(key, val);
        cursor = next.trim();
    }
    Some(entries)
}

pub fn plist_matches_executable(xml: &str, expected_exe: &str) -> bool {
    let Some(entries) = parse_top_level_plist_dict(xml) else {
        return false;
    };
    // Reject conflicting Program key (launchd prefers Program over ProgramArguments[0]).
    if entries.contains_key("Program") {
        return false;
    }
    if entries.get("Label") != Some(&PlistValue::String(MACOS_LAUNCH_AGENT_LABEL.to_string())) {
        return false;
    }
    if entries.get("RunAtLoad") != Some(&PlistValue::Bool(true)) {
        return false;
    }
    if let Some(keep_alive) = entries.get("KeepAlive") {
        if keep_alive != &PlistValue::Bool(false) {
            return false;
        }
    }
    entries.get("ProgramArguments")
        == Some(&PlistValue::Array(vec![
            expected_exe.to_string(),
            BACKGROUND_ARG.to_string(),
        ]))
}

pub fn format_windows_run_command(exe_path: &str) -> Result<String, String> {
    if exe_path.is_empty()
        || exe_path.contains('"')
        || exe_path.chars().any(|c| c.is_control())
    {
        return Err("当前应用路径无法安全写入自启配置".to_string());
    }
    let cmd = format!("\"{exe_path}\" {BACKGROUND_ARG}");
    if cmd.encode_utf16().count() > WINDOWS_RUN_MAX_UTF16_LEN {
        return Err(
            "当前应用路径过长（超出 Windows 自启项 260 字符限制），请移至更短路径后再开启开机自动启动"
                .to_string(),
        );
    }
    Ok(cmd)
}

pub fn windows_run_command_matches(command: &str, expected_exe: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.encode_utf16().count() > WINDOWS_RUN_MAX_UTF16_LEN {
        return false;
    }
    let Some(rest) = trimmed.strip_prefix('"') else {
        return false;
    };
    let Some(close_quote) = rest.find('"') else {
        return false;
    };
    let exe_part = &rest[..close_quote];
    let after_quote = &rest[close_quote + 1..];
    // Require an explicit whitespace separator between the closing quote and `--background`.
    if !after_quote.starts_with(|c: char| c.is_ascii_whitespace()) {
        return false;
    }
    let tail = after_quote.trim();
    exe_part.eq_ignore_ascii_case(expected_exe) && tail == BACKGROUND_ARG
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn current_canonical_exe() -> Result<PathBuf, String> {
    let raw = std::env::current_exe().map_err(|_| "无法定位当前应用可执行文件".to_string())?;
    dunce::canonicalize(raw).map_err(|_| "无法解析当前应用真实路径".to_string())
}

#[cfg(target_os = "macos")]
fn ensure_safe_macos_launch_agents_dir(create: bool) -> Result<PathBuf, String> {
    use std::os::unix::fs::DirBuilderExt;
    let home = std::env::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let library = home.join("Library");
    let lib_meta = std::fs::symlink_metadata(&library)
        .map_err(|e| format!("无法访问 Library 目录：{e}"))?;
    if !lib_meta.file_type().is_dir() {
        return Err("Library 目录不是有效本地目录，拒绝操作开机自启配置".to_string());
    }
    let agents = library.join("LaunchAgents");
    match std::fs::symlink_metadata(&agents) {
        Ok(m) => {
            if !m.file_type().is_dir() {
                return Err("LaunchAgents 路径不是有效本地目录，拒绝操作开机自启配置".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if create {
                std::fs::DirBuilder::new()
                    .mode(0o755)
                    .create(&agents)
                    .map_err(|err| format!("无法创建 LaunchAgents 目录：{err}"))?;
            }
        }
        Err(e) => return Err(format!("无法访问 LaunchAgents 目录：{e}")),
    }
    Ok(agents)
}

#[cfg(target_os = "macos")]
fn macos_plist_path(create_parent: bool) -> Result<PathBuf, String> {
    Ok(ensure_safe_macos_launch_agents_dir(create_parent)?
        .join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
pub fn status() -> AutostartStatus {
    let exe = match current_canonical_exe() {
        Ok(p) => p,
        Err(reason) => {
            return AutostartStatus {
                supported: true,
                enabled: false,
                reason: Some(reason),
            }
        }
    };
    if let Err(reason) = check_executable_eligibility(&exe) {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: Some(reason),
        };
    }
    let Some(exe_str) = exe.to_str() else {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: Some("无法识别当前应用路径".to_string()),
        };
    };
    let Ok(plist_path) = macos_plist_path(false) else {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        };
    };
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let enabled = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&plist_path)
        .ok()
        .and_then(|mut f| {
            let meta = f.metadata().ok()?;
            if !meta.is_file() || meta.len() > 65536 {
                return None;
            }
            let mut xml = String::new();
            f.read_to_string(&mut xml).ok()?;
            Some(plist_matches_executable(&xml, exe_str))
        })
        .unwrap_or(false);
    AutostartStatus {
        supported: true,
        enabled,
        reason: None,
    }
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    if !enabled {
        let plist_path = macos_plist_path(false)?;
        match std::fs::symlink_metadata(&plist_path) {
            Ok(m) if m.file_type().is_file() => {
                std::fs::remove_file(&plist_path)
                    .map_err(|e| format!("无法移除开机自启配置：{e}"))?;
            }
            Ok(_) => {
                return Err("开机自启配置文件路径异常（非普通文件），已拒绝删除".to_string());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("无法访问开机自启配置：{e}")),
        }
        return Ok(AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        });
    }
    let exe = current_canonical_exe()?;
    check_executable_eligibility(&exe)?;
    let exe_str = exe
        .to_str()
        .ok_or_else(|| "无法识别当前应用路径".to_string())?;
    let xml = generate_macos_plist(exe_str);
    let plist_path = macos_plist_path(true)?;
    let parent = plist_path
        .parent()
        .ok_or_else(|| "无法定位 LaunchAgents 目录".to_string())?;
    let nonce = crate::bootstrap::nonce().unwrap_or_else(|_| format!("{}", std::process::id()));
    let tmp = parent.join(format!(".{MACOS_LAUNCH_AGENT_LABEL}.{nonce}.tmp"));
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)
            .map_err(|e| format!("无法写入开机自启配置：{e}"))?;
        f.write_all(xml.as_bytes())
            .and_then(|()| f.sync_all())
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("无法保存开机自启配置：{e}")
            })?;
    }
    std::fs::rename(&tmp, &plist_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("无法生效开机自启配置：{e}")
    })?;
    Ok(AutostartStatus {
        supported: true,
        enabled: true,
        reason: None,
    })
}

#[cfg(target_os = "windows")]
mod win_reg {
    use super::WINDOWS_RUN_VALUE_NAME;

    const HKEY_CURRENT_USER: isize = -2147483647;
    const KEY_SET_VALUE: u32 = 0x0002;
    const REG_SZ: u32 = 1;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const RUN_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

    #[link(name = "advapi32")]
    extern "system" {
        fn RegCreateKeyExW(
            hkey: isize,
            lp_sub_key: *const u16,
            reserved: u32,
            lp_class: *const u16,
            dw_options: u32,
            sam_desired: u32,
            lp_security_attributes: *const core::ffi::c_void,
            phk_result: *mut isize,
            lpdw_disposition: *mut u32,
        ) -> i32;
        fn RegSetValueExW(
            hkey: isize,
            lp_value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            lp_data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegDeleteValueW(hkey: isize, lp_value_name: *const u16) -> i32;
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut core::ffi::c_void,
            pcb_data: *mut u32,
        ) -> i32;
        fn RegCloseKey(hkey: isize) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub fn read_run_value() -> Option<String> {
        let subkey = wide(RUN_SUBKEY);
        let value = wide(WINDOWS_RUN_VALUE_NAME);
        let mut size: u32 = 0;
        let probe = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if probe != 0 || size == 0 || size > 65536 {
            return None;
        }
        let mut buf: Vec<u16> = vec![0; (size as usize).div_ceil(2)];
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status != 0 {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16(&buf[..len]).ok()
    }

    pub fn write_run_value(command: &str) -> Result<(), String> {
        let subkey = wide(RUN_SUBKEY);
        let value = wide(WINDOWS_RUN_VALUE_NAME);
        let data = wide(command);
        let mut hkey: isize = 0;
        let open_status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_SET_VALUE,
                std::ptr::null(),
                &mut hkey,
                std::ptr::null_mut(),
            )
        };
        if open_status != 0 {
            return Err(format!("无法打开 Windows 自启注册表项（错误码 {open_status}）"));
        }
        let set_status = unsafe {
            RegSetValueExW(
                hkey,
                value.as_ptr(),
                0,
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * std::mem::size_of::<u16>()) as u32,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if set_status != 0 {
            return Err(format!("无法写入 Windows 自启注册表项（错误码 {set_status}）"));
        }
        Ok(())
    }

    pub fn delete_run_value() -> Result<(), String> {
        let subkey = wide(RUN_SUBKEY);
        let value = wide(WINDOWS_RUN_VALUE_NAME);
        let mut hkey: isize = 0;
        let open_status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_SET_VALUE,
                std::ptr::null(),
                &mut hkey,
                std::ptr::null_mut(),
            )
        };
        if open_status == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if open_status != 0 {
            return Err(format!("无法打开 Windows 自启注册表项（错误码 {open_status}）"));
        }
        let del_status = unsafe { RegDeleteValueW(hkey, value.as_ptr()) };
        unsafe {
            RegCloseKey(hkey);
        }
        if del_status != 0 && del_status != ERROR_FILE_NOT_FOUND {
            return Err(format!("无法移除 Windows 自启注册表项（错误码 {del_status}）"));
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub fn status() -> AutostartStatus {
    let exe = match current_canonical_exe() {
        Ok(p) => p,
        Err(reason) => {
            return AutostartStatus {
                supported: true,
                enabled: false,
                reason: Some(reason),
            }
        }
    };
    if let Err(reason) = check_executable_eligibility(&exe) {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: Some(reason),
        };
    }
    let Some(exe_str) = exe.to_str() else {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: Some("无法识别当前应用路径".to_string()),
        };
    };
    let enabled = win_reg::read_run_value()
        .is_some_and(|cmd| windows_run_command_matches(&cmd, exe_str));
    AutostartStatus {
        supported: true,
        enabled,
        reason: None,
    }
}

#[cfg(target_os = "windows")]
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    if !enabled {
        win_reg::delete_run_value()?;
        return Ok(AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        });
    }
    let exe = current_canonical_exe()?;
    check_executable_eligibility(&exe)?;
    let exe_str = exe
        .to_str()
        .ok_or_else(|| "无法识别当前应用路径".to_string())?;
    let cmd = format_windows_run_command(exe_str)?;
    win_reg::write_run_value(&cmd)?;
    Ok(AutostartStatus {
        supported: true,
        enabled: true,
        reason: None,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn status() -> AutostartStatus {
    AutostartStatus {
        supported: false,
        enabled: false,
        reason: None,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn set_enabled(_enabled: bool) -> Result<AutostartStatus, String> {
    Ok(AutostartStatus {
        supported: false,
        enabled: false,
        reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_trust_gate_enforces_active_label_and_exact_origin() {
        let active = Some(("settings-3", "http://127.0.0.1:45678"));
        assert!(trusted_settings_window(
            active,
            "settings-3",
            "http://127.0.0.1:45678/"
        ));
        assert!(trusted_settings_window(
            active,
            "settings-3",
            "http://127.0.0.1:45678/#/settings"
        ));
        assert!(!trusted_settings_window(
            active,
            "main-1",
            "http://127.0.0.1:45678/"
        ));
        assert!(!trusted_settings_window(
            active,
            "settings-2",
            "http://127.0.0.1:45678/"
        ));
        assert!(!trusted_settings_window(
            active,
            "install",
            "http://127.0.0.1:45678/"
        ));
        assert!(!trusted_settings_window(
            active,
            "settings-3",
            "http://127.0.0.1:45679/"
        ));
        assert!(!trusted_settings_window(
            active,
            "settings-3",
            "http://127.0.0.1:45678/evil"
        ));
        assert!(!trusted_settings_window(
            active,
            "settings-3",
            "http://127.0.0.1:45678/?x=1"
        ));
        assert!(!trusted_settings_window(
            None,
            "settings-3",
            "http://127.0.0.1:45678/"
        ));
    }

    #[test]
    fn executable_eligibility_rejects_trash_translocation_volumes_and_control_chars() {
        assert!(check_executable_eligibility(Path::new(
            "/Applications/qbase.app/Contents/MacOS/qbase-tray"
        ))
        .is_ok());
        assert!(check_executable_eligibility(Path::new(
            r"C:\Users\alice\AppData\Local\qbase\gui\qbase-tray.exe"
        ))
        .is_ok());

        assert!(check_executable_eligibility(Path::new(
            "/Users/alice/.Trash/qbase.app/Contents/MacOS/qbase-tray"
        ))
        .is_err());
        assert!(check_executable_eligibility(Path::new(
            r"C:\$Recycle.Bin\S-1-5-21\qbase-tray.exe"
        ))
        .is_err());
        assert!(check_executable_eligibility(Path::new(
            "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/qbase.app/Contents/MacOS/qbase-tray"
        ))
        .is_err());
        assert!(check_executable_eligibility(Path::new(
            "/Volumes/qbase/qbase.app/Contents/MacOS/qbase-tray"
        ))
        .is_err());
        // XML 1.0 invalid control characters rejected
        assert!(check_executable_eligibility(Path::new("/Applications/qbase\x07/qbase-tray")).is_err());
        assert!(check_executable_eligibility(Path::new("/Applications/qbase\x1b/qbase-tray")).is_err());
    }

    #[test]
    fn macos_plist_generation_and_strict_matching() {
        let exe = "/Applications/qbase & Co/qbase.app/Contents/MacOS/qbase-tray";
        let xml = generate_macos_plist(exe);
        assert!(plist_matches_executable(&xml, exe));

        // Different executable path must NOT match
        assert!(!plist_matches_executable(
            &xml,
            "/Users/alice/Applications/qbase.app/Contents/MacOS/qbase-tray"
        ));
        // Missing --background must NOT match
        let no_bg = xml.replace("<string>--background</string>", "");
        assert!(!plist_matches_executable(&no_bg, exe));
        // RunAtLoad false must NOT match
        let no_run = xml.replace(
            "<key>RunAtLoad</key>\n  <true/>",
            "<key>RunAtLoad</key>\n  <false/>",
        );
        assert!(!plist_matches_executable(&no_run, exe));
        // KeepAlive true must NOT match
        let keep_alive_true = xml.replace(
            "<key>KeepAlive</key>\n  <false/>",
            "<key>KeepAlive</key>\n  <true/>",
        );
        assert!(!plist_matches_executable(&keep_alive_true, exe));
        // Conflicting Program key must NOT match
        let with_program = xml.replace(
            "<key>RunAtLoad</key>",
            "<key>Program</key><string>/bin/evil</string>\n  <key>RunAtLoad</key>",
        );
        assert!(!plist_matches_executable(&with_program, exe));
        // XML comment spoofing must NOT match
        let with_comment = xml.replace("<dict>", "<dict><!-- comment -->");
        assert!(!plist_matches_executable(&with_comment, exe));
        // Nested dict must NOT match
        let with_nested = xml.replace(
            "</dict>",
            "<key>Env</key><dict><key>A</key><string>B</string></dict></dict>",
        );
        assert!(!plist_matches_executable(&with_nested, exe));
    }

    #[test]
    fn windows_run_command_formatting_length_and_separator() {
        let exe = r"C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe";
        let cmd = format_windows_run_command(exe).unwrap();
        assert_eq!(
            cmd,
            r#""C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe" --background"#
        );
        assert!(windows_run_command_matches(&cmd, exe));
        assert!(windows_run_command_matches(
            &cmd,
            r"c:\users\alice smith\appdata\local\qbase\gui\qbase-tray.exe"
        ));
        // Missing whitespace separator between closing quote and --background must fail
        assert!(!windows_run_command_matches(
            r#""C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe"--background"#,
            exe
        ));
        // Over 260 UTF-16 code units must fail
        let long_exe = format!(r"C:\{}\qbase-tray.exe", "a".repeat(250));
        assert!(format_windows_run_command(&long_exe).is_err());
        assert!(!windows_run_command_matches(
            &format!("\"{long_exe}\" --background"),
            &long_exe
        ));
        // Quote injection rejected
        assert!(format_windows_run_command(r#"C:\bad"path\qbase.exe"#).is_err());
    }
}
