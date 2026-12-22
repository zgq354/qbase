use serde_json::{json, Value};
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;

pub const MACOS_LAUNCH_AGENT_LABEL: &str = "me.zgq.qbase.tray";
pub const WINDOWS_RUN_VALUE_NAME: &str = "qbase";
pub const BACKGROUND_ARG: &str = "--background";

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
    if raw.is_empty()
        || raw
            .bytes()
            .any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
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

fn extract_tag_after_key<'a>(xml: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("<key>{key}</key>");
    let idx = xml.find(&needle)?;
    Some(xml[idx + needle.len()..].trim_start())
}

fn extract_string_value(rest: &str) -> Option<(String, &str)> {
    let after_open = rest.strip_prefix("<string>")?;
    let end = after_open.find("</string>")?;
    let val = xml_unescape(&after_open[..end]);
    Some((val, &after_open[end + "</string>".len()..]))
}

pub fn plist_matches_executable(xml: &str, expected_exe: &str) -> bool {
    // Verify Label
    let Some(label_rest) = extract_tag_after_key(xml, "Label") else {
        return false;
    };
    let Some((label, _)) = extract_string_value(label_rest) else {
        return false;
    };
    if label != MACOS_LAUNCH_AGENT_LABEL {
        return false;
    }

    // Verify RunAtLoad == <true/>
    let Some(run_at_load) = extract_tag_after_key(xml, "RunAtLoad") else {
        return false;
    };
    if !run_at_load.starts_with("<true/>") {
        return false;
    }

    // Verify KeepAlive is absent or <false/>
    if let Some(keep_alive) = extract_tag_after_key(xml, "KeepAlive") {
        if !keep_alive.starts_with("<false/>") {
            return false;
        }
    }

    // Verify ProgramArguments == [expected_exe, "--background"]
    let Some(args_rest) = extract_tag_after_key(xml, "ProgramArguments") else {
        return false;
    };
    let Some(array_body) = args_rest.strip_prefix("<array>") else {
        return false;
    };
    let Some(array_end) = array_body.find("</array>") else {
        return false;
    };
    let mut cursor = array_body[..array_end].trim();
    let mut args = Vec::new();
    while !cursor.is_empty() {
        let Some((val, next)) = extract_string_value(cursor) else {
            return false;
        };
        args.push(val);
        cursor = next.trim();
    }
    args.len() == 2 && args[0] == expected_exe && args[1] == BACKGROUND_ARG
}

pub fn format_windows_run_command(exe_path: &str) -> Result<String, String> {
    if exe_path.is_empty()
        || exe_path.contains('"')
        || exe_path
            .bytes()
            .any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return Err("当前应用路径无法安全写入自启配置".to_string());
    }
    Ok(format!("\"{exe_path}\" {BACKGROUND_ARG}"))
}

pub fn windows_run_command_matches(command: &str, expected_exe: &str) -> bool {
    let trimmed = command.trim();
    let Some(rest) = trimmed.strip_prefix('"') else {
        return false;
    };
    let Some(close_quote) = rest.find('"') else {
        return false;
    };
    let exe_part = &rest[..close_quote];
    let tail = rest[close_quote + 1..].trim();
    exe_part.eq_ignore_ascii_case(expected_exe) && tail == BACKGROUND_ARG
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn current_canonical_exe() -> Result<PathBuf, String> {
    let raw = std::env::current_exe().map_err(|_| "无法定位当前应用可执行文件".to_string())?;
    dunce::canonicalize(raw).map_err(|_| "无法解析当前应用真实路径".to_string())
}

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Result<PathBuf, String> {
    let home = std::env::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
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
    let Ok(plist_path) = macos_plist_path() else {
        return AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        };
    };
    let enabled = std::fs::symlink_metadata(&plist_path)
        .ok()
        .is_some_and(|m| m.is_file())
        && std::fs::read_to_string(&plist_path)
            .ok()
            .is_some_and(|xml| plist_matches_executable(&xml, exe_str));
    AutostartStatus {
        supported: true,
        enabled,
        reason: None,
    }
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    let plist_path = macos_plist_path()?;
    if !enabled {
        match std::fs::remove_file(&plist_path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("无法移除开机自启配置：{e}")),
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
    let parent = plist_path
        .parent()
        .ok_or_else(|| "无法定位 LaunchAgents 目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("无法创建 LaunchAgents 目录：{e}"))?;
    let nonce = crate::bootstrap::nonce().unwrap_or_else(|_| format!("{}", std::process::id()));
    let tmp = parent.join(format!(".{MACOS_LAUNCH_AGENT_LABEL}.{nonce}.tmp"));
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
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
        // Wrong window label / surface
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
        // Wrong origin / path / query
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
        // No active settings window
        assert!(!trusted_settings_window(
            None,
            "settings-3",
            "http://127.0.0.1:45678/"
        ));
    }

    #[test]
    fn executable_eligibility_rejects_trash_translocation_and_volumes() {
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
    }

    #[test]
    fn macos_plist_generation_and_matching_handles_escaping_and_mismatch() {
        let exe = "/Applications/qbase & Co/qbase.app/Contents/MacOS/qbase-tray";
        let xml = generate_macos_plist(exe);
        assert!(xml.contains("me.zgq.qbase.tray"));
        assert!(xml.contains("qbase &amp; Co"));
        assert!(xml.contains("<string>--background</string>"));
        assert!(xml.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(xml.contains("<key>KeepAlive</key>\n  <false/>"));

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
    }

    #[test]
    fn windows_run_command_formatting_and_matching() {
        let exe = r"C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe";
        let cmd = format_windows_run_command(exe).unwrap();
        assert_eq!(
            cmd,
            r#""C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe" --background"#
        );
        assert!(windows_run_command_matches(&cmd, exe));
        // Case-insensitive path match on Windows
        assert!(windows_run_command_matches(
            &cmd,
            r"c:\users\alice smith\appdata\local\qbase\gui\qbase-tray.exe"
        ));
        // Different path or missing flag fails
        assert!(!windows_run_command_matches(
            &cmd,
            r"C:\Other\qbase-tray.exe"
        ));
        assert!(!windows_run_command_matches(
            r#""C:\Users\Alice Smith\AppData\Local\qbase\gui\qbase-tray.exe""#,
            exe
        ));
        // Quote injection rejected
        assert!(format_windows_run_command(r#"C:\bad"path\qbase.exe"#).is_err());
    }
}
