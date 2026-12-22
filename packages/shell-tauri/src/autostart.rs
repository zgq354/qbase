use serde_json::{json, Value};
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;

pub const MACOS_LAUNCH_AGENT_LABEL: &str = "me.zgq.qbase.tray";
pub const WINDOWS_RUN_VALUE_NAME: &str = "qbase";
pub const BACKGROUND_ARG: &str = "--background";
pub const WINDOWS_RUN_MAX_UTF16_LEN: usize = 260;

pub const SM_APP_SERVICE_STATUS_NOT_REGISTERED: isize = 0;
pub const SM_APP_SERVICE_STATUS_ENABLED: isize = 1;
pub const SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL: isize = 2;
pub const SM_APP_SERVICE_STATUS_NOT_FOUND: isize = 3;

pub const K_AE_OPEN_APPLICATION: u32 = u32::from_be_bytes(*b"oapp");
pub const KEY_AE_PROP_DATA: u32 = u32::from_be_bytes(*b"prdt");
pub const KEY_AE_LAUNCHED_AS_LOGIN_ITEM: u32 = u32::from_be_bytes(*b"lgin");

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

/// Map Apple `SMAppServiceStatus` raw `NSInteger` values into `AutostartStatus`.
pub fn map_macos_sm_app_service_status(raw_status: isize) -> AutostartStatus {
    match raw_status {
        SM_APP_SERVICE_STATUS_ENABLED => AutostartStatus {
            supported: true,
            enabled: true,
            reason: None,
        },
        SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL => AutostartStatus {
            supported: true,
            enabled: false,
            reason: Some(
                "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string(),
            ),
        },
        SM_APP_SERVICE_STATUS_NOT_REGISTERED | SM_APP_SERVICE_STATUS_NOT_FOUND => AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        },
        _ => AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        },
    }
}

/// Match macOS `kAEOpenApplication` + `keyAEPropData == keyAELaunchedAsLogInItem`.
pub fn is_login_item_apple_event(event_id: u32, prop_enum_code: Option<u32>) -> bool {
    event_id == K_AE_OPEN_APPLICATION && prop_enum_code == Some(KEY_AE_LAUNCHED_AS_LOGIN_ITEM)
}

/// Safely remove any legacy `~/Library/LaunchAgents/me.zgq.qbase.tray.plist` left by older builds.
/// Verifies `Library` and `LaunchAgents` are real non-symlink directories and the target is a regular file.
pub fn cleanup_legacy_macos_plist_in(home: &Path) -> Result<(), String> {
    let library = home.join("Library");
    match std::fs::symlink_metadata(&library) {
        Ok(meta) => {
            if !meta.file_type().is_dir() {
                return Err("Library 目录不是有效本地目录，拒绝清理旧版开机自启配置".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("无法访问 Library 目录：{e}")),
    }
    let agents = library.join("LaunchAgents");
    match std::fs::symlink_metadata(&agents) {
        Ok(meta) => {
            if !meta.file_type().is_dir() {
                return Err(
                    "LaunchAgents 路径不是有效本地目录，拒绝清理旧版开机自启配置".to_string(),
                );
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("无法访问 LaunchAgents 目录：{e}")),
    }
    let plist_path = agents.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
    match std::fs::symlink_metadata(&plist_path) {
        Ok(meta) if meta.file_type().is_file() => {
            std::fs::remove_file(&plist_path)
                .map_err(|e| format!("无法移除旧版开机自启配置：{e}"))?;
            Ok(())
        }
        Ok(_) => Err("旧版开机自启配置文件路径异常（非普通文件），已拒绝删除".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("无法访问旧版开机自启配置：{e}")),
    }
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
mod macos_sm {
    use super::{
        is_login_item_apple_event, KEY_AE_PROP_DATA, SM_APP_SERVICE_STATUS_ENABLED,
        SM_APP_SERVICE_STATUS_NOT_FOUND, SM_APP_SERVICE_STATUS_NOT_REGISTERED,
        SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL,
    };
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSAppleEventDescriptor, NSAppleEventManager, NSError};
    use std::sync::Once;

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    fn ensure_service_management_loaded() {
        static LOAD: Once = Once::new();
        LOAD.call_once(|| {
            let path =
                c"/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement";
            unsafe {
                let _ = libc::dlopen(path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            }
        });
    }

    fn main_app_service() -> Option<Retained<AnyObject>> {
        ensure_service_management_loaded();
        let cls = AnyClass::get(c"SMAppService")?;
        unsafe { msg_send![cls, mainAppService] }
    }

    pub fn query_status() -> Option<isize> {
        let service = main_app_service()?;
        let status: isize = unsafe { msg_send![&*service, status] };
        Some(status)
    }

    pub fn register() -> Result<isize, String> {
        let service = main_app_service().ok_or_else(|| {
            "当前 macOS 版本不支持原生开机自动启动（需要 macOS 13 及以上）".to_string()
        })?;
        let res: Result<(), Retained<NSError>> =
            unsafe { msg_send![&*service, registerAndReturnError: _] };
        let current: isize = unsafe { msg_send![&*service, status] };
        match res {
            Ok(()) => Ok(current),
            Err(err) => {
                if current == SM_APP_SERVICE_STATUS_ENABLED
                    || current == SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL
                {
                    Ok(current)
                } else {
                    Err(format!("无法开启开机自动启动：{}", err.localizedDescription()))
                }
            }
        }
    }

    pub fn unregister() -> Result<(), String> {
        let Some(service) = main_app_service() else {
            return Ok(());
        };
        let before: isize = unsafe { msg_send![&*service, status] };
        if before == SM_APP_SERVICE_STATUS_NOT_REGISTERED
            || before == SM_APP_SERVICE_STATUS_NOT_FOUND
        {
            return Ok(());
        }
        let res: Result<(), Retained<NSError>> =
            unsafe { msg_send![&*service, unregisterAndReturnError: _] };
        match res {
            Ok(()) => Ok(()),
            Err(err) => {
                let after: isize = unsafe { msg_send![&*service, status] };
                if after == SM_APP_SERVICE_STATUS_NOT_REGISTERED
                    || after == SM_APP_SERVICE_STATUS_NOT_FOUND
                {
                    Ok(())
                } else {
                    Err(format!("无法关闭开机自动启动：{}", err.localizedDescription()))
                }
            }
        }
    }

    pub fn launched_as_login_item() -> bool {
        let manager = NSAppleEventManager::sharedAppleEventManager();
        let Some(event) = manager.currentAppleEvent() else {
            return false;
        };
        let event_id: u32 = unsafe { msg_send![&*event, eventID] };
        let prop: Option<Retained<NSAppleEventDescriptor>> =
            unsafe { msg_send![&*event, paramDescriptorForKeyword: KEY_AE_PROP_DATA] };
        let prop_enum = prop.map(|p| p.enumCodeValue());
        is_login_item_apple_event(event_id, prop_enum)
    }
}

#[cfg(target_os = "macos")]
fn cleanup_legacy_macos_plist() -> Result<(), String> {
    let Some(home) = std::env::home_dir() else {
        return Ok(());
    };
    cleanup_legacy_macos_plist_in(&home)
}

#[cfg(target_os = "macos")]
pub fn launched_as_login_item() -> bool {
    macos_sm::launched_as_login_item()
}

#[cfg(not(target_os = "macos"))]
pub fn launched_as_login_item() -> bool {
    false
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
    match macos_sm::query_status() {
        Some(raw) => map_macos_sm_app_service_status(raw),
        None => AutostartStatus {
            supported: false,
            enabled: false,
            reason: None,
        },
    }
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    if !enabled {
        macos_sm::unregister()?;
        cleanup_legacy_macos_plist()?;
        return Ok(AutostartStatus {
            supported: true,
            enabled: false,
            reason: None,
        });
    }
    let exe = current_canonical_exe()?;
    check_executable_eligibility(&exe)?;
    cleanup_legacy_macos_plist()?;
    let _ = macos_sm::register()?;
    Ok(status())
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
    fn sm_app_service_status_mapping_covers_all_variants() {
        assert_eq!(
            map_macos_sm_app_service_status(SM_APP_SERVICE_STATUS_NOT_REGISTERED),
            AutostartStatus {
                supported: true,
                enabled: false,
                reason: None,
            }
        );
        assert_eq!(
            map_macos_sm_app_service_status(SM_APP_SERVICE_STATUS_ENABLED),
            AutostartStatus {
                supported: true,
                enabled: true,
                reason: None,
            }
        );
        assert_eq!(
            map_macos_sm_app_service_status(SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL),
            AutostartStatus {
                supported: true,
                enabled: false,
                reason: Some(
                    "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string()
                ),
            }
        );
        assert_eq!(
            map_macos_sm_app_service_status(SM_APP_SERVICE_STATUS_NOT_FOUND),
            AutostartStatus {
                supported: true,
                enabled: false,
                reason: None,
            }
        );
        assert_eq!(
            map_macos_sm_app_service_status(99),
            AutostartStatus {
                supported: true,
                enabled: false,
                reason: None,
            }
        );
    }

    #[test]
    fn apple_event_login_item_detection_matches_only_oapp_with_lgin() {
        assert_eq!(K_AE_OPEN_APPLICATION, 0x6f61_7070);
        assert_eq!(KEY_AE_PROP_DATA, 0x7072_6474);
        assert_eq!(KEY_AE_LAUNCHED_AS_LOGIN_ITEM, 0x6c67_696e);

        assert!(is_login_item_apple_event(
            K_AE_OPEN_APPLICATION,
            Some(KEY_AE_LAUNCHED_AS_LOGIN_ITEM)
        ));
        assert!(!is_login_item_apple_event(K_AE_OPEN_APPLICATION, None));
        assert!(!is_login_item_apple_event(
            K_AE_OPEN_APPLICATION,
            Some(0x7365_7276) // 'serv'
        ));
        assert!(!is_login_item_apple_event(
            0x6f64_6f63, // 'odoc'
            Some(KEY_AE_LAUNCHED_AS_LOGIN_ITEM)
        ));
    }

    #[test]
    fn legacy_macos_plist_cleanup_removes_regular_file_and_rejects_symlinks() {
        let base = std::env::temp_dir().join(format!(
            "qbase-autostart-test-{}-{}",
            std::process::id(),
            crate::bootstrap::nonce().unwrap_or_else(|_| "0".to_string())
        ));
        let _ = std::fs::remove_dir_all(&base);

        // Missing Library / LaunchAgents is a clean no-op.
        std::fs::create_dir_all(&base).unwrap();
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());

        // Regular legacy plist is removed cleanly.
        let agents = base.join("Library").join("LaunchAgents");
        std::fs::create_dir_all(&agents).unwrap();
        let plist = agents.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
        std::fs::write(&plist, "<plist/>").unwrap();
        assert!(plist.exists());
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());
        assert!(!plist.exists());
        // Calling again when NotFound is still Ok.
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // Symlink plist must be rejected and target preserved.
            let target = base.join("victim.plist");
            std::fs::write(&target, "keep").unwrap();
            symlink(&target, &plist).unwrap();
            assert!(cleanup_legacy_macos_plist_in(&base).is_err());
            assert!(target.exists());
            let _ = std::fs::remove_file(&plist);

            // Symlink LaunchAgents dir must be rejected and target preserved.
            let real_dir = base.join("real-agents");
            std::fs::create_dir_all(&real_dir).unwrap();
            let real_plist = real_dir.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
            std::fs::write(&real_plist, "keep").unwrap();
            std::fs::remove_dir_all(&agents).unwrap();
            symlink(&real_dir, &agents).unwrap();
            assert!(cleanup_legacy_macos_plist_in(&base).is_err());
            assert!(real_plist.exists());

            // Symlink Library dir must be rejected.
            let lib_link_home = base.join("home-lib-link");
            std::fs::create_dir_all(&lib_link_home).unwrap();
            symlink(base.join("Library"), lib_link_home.join("Library")).unwrap();
            assert!(cleanup_legacy_macos_plist_in(&lib_link_home).is_err());
        }

        let _ = std::fs::remove_dir_all(&base);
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
