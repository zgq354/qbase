use serde_json::{json, Value};
#[cfg(any(target_os = "macos", windows, test))]
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::path::PathBuf;

#[cfg(any(target_os = "macos", test))]
pub const MACOS_LAUNCH_AGENT_LABEL: &str = "me.zgq.qbase.tray";
#[cfg(windows)]
pub const WINDOWS_RUN_VALUE_NAME: &str = "qbase";
pub const BACKGROUND_ARG: &str = "--background";
#[cfg(any(windows, test))]
pub const WINDOWS_RUN_MAX_UTF16_LEN: usize = 260;

#[cfg(any(target_os = "macos", test))]
pub const SM_APP_SERVICE_STATUS_NOT_REGISTERED: isize = 0;
#[cfg(any(target_os = "macos", test))]
pub const SM_APP_SERVICE_STATUS_ENABLED: isize = 1;
#[cfg(any(target_os = "macos", test))]
pub const SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL: isize = 2;
#[cfg(any(target_os = "macos", test))]
pub const SM_APP_SERVICE_STATUS_NOT_FOUND: isize = 3;

/// Apple Event constants from macOS SDK `AppleEvents.h` / `AERegistry.h`:
/// - `kAEOpenApplication = 'oapp'` (`0x6f617070`)
/// - `keyAEPropData = 'prdt'` (`0x70726474`)
/// - `keyAELaunchedAsLogInItem = 'lgit'` (`0x6c676974`, `AERegistry.h:1045`)
#[cfg(any(target_os = "macos", test))]
pub const K_AE_OPEN_APPLICATION: u32 = u32::from_be_bytes(*b"oapp");
#[cfg(any(target_os = "macos", test))]
pub const KEY_AE_PROP_DATA: u32 = u32::from_be_bytes(*b"prdt");
#[cfg(any(target_os = "macos", test))]
pub const KEY_AE_LAUNCHED_AS_LOGIN_ITEM: u32 = u32::from_be_bytes(*b"lgit");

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

pub fn is_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos_sm::is_available() || has_legacy_macos_plist()
    }
    #[cfg(target_os = "windows")]
    {
        true
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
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
#[cfg(any(target_os = "macos", windows, test))]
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

/// Resolve macOS `AutostartStatus` from `SMAppServiceStatus` (if available) and
/// whether a valid legacy `~/Library/LaunchAgents/me.zgq.qbase.tray.plist` exists.
#[cfg(any(target_os = "macos", test))]
pub fn resolve_macos_status(sm_status: Option<isize>, has_legacy_plist: bool) -> AutostartStatus {
    match sm_status {
        Some(SM_APP_SERVICE_STATUS_ENABLED) => AutostartStatus {
            supported: true,
            enabled: true,
            pending_approval: false,
            reason: None,
        },
        Some(SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL) => AutostartStatus {
            supported: true,
            enabled: false,
            pending_approval: true,
            reason: Some(
                "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string(),
            ),
        },
        Some(_) => AutostartStatus {
            supported: true,
            enabled: has_legacy_plist,
            pending_approval: false,
            reason: None,
        },
        None => {
            if has_legacy_plist {
                AutostartStatus {
                    supported: true,
                    enabled: true,
                    pending_approval: false,
                    reason: None,
                }
            } else {
                AutostartStatus {
                    supported: false,
                    enabled: false,
                    pending_approval: false,
                    reason: None,
                }
            }
        }
    }
}

/// Return true only for explicitly recognized `SMAppService.registerAndReturnError:` errors
/// that correspond to pending user approval or idempotent already-registered state.
#[cfg(any(target_os = "macos", test))]
pub fn is_expected_sm_register_error(domain: &str, code: isize, status_after: isize) -> bool {
    if status_after == SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL {
        return code == 1
            && matches!(
                domain,
                "NSPOSIXErrorDomain" | "SMAppServiceErrorDomain" | "CFErrorDomainLaunchd"
            );
    }
    if status_after == SM_APP_SERVICE_STATUS_ENABLED {
        return (domain == "NSPOSIXErrorDomain" && code == 37)
            || (domain == "SMAppServiceErrorDomain" && code == 2);
    }
    false
}

/// Match macOS `kAEOpenApplication` + `keyAEPropData == keyAELaunchedAsLogInItem`.
#[cfg(any(target_os = "macos", test))]
pub fn is_login_item_apple_event(event_id: u32, prop_enum_code: Option<u32>) -> bool {
    event_id == K_AE_OPEN_APPLICATION && prop_enum_code == Some(KEY_AE_LAUNCHED_AS_LOGIN_ITEM)
}

#[cfg(any(target_os = "macos", test))]
fn xml_unescape(input: &str) -> String {
    input
        .replace("&apos;", "'")
        .replace("&quot;", "\"")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&")
}

#[cfg(any(target_os = "macos", test))]
fn take_tag<'a>(input: &'a str, open: &str, close: &str) -> Option<(String, &'a str)> {
    let rest = input.trim_start().strip_prefix(open)?;
    let end = rest.find(close)?;
    let inner = &rest[..end];
    if inner.contains('<') {
        return None;
    }
    Some((xml_unescape(inner), &rest[end + close.len()..]))
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
enum PlistValue {
    String(String),
    Array(Vec<String>),
    Bool(bool),
}

#[cfg(any(target_os = "macos", test))]
fn parse_top_level_plist_dict(xml: &str) -> Option<std::collections::HashMap<String, PlistValue>> {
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
            (
                PlistValue::Array(items),
                &after_arr[arr_end + "</array>".len()..],
            )
        } else {
            return None;
        };
        entries.insert(key, val);
        cursor = next.trim();
    }
    Some(entries)
}

/// Read-only strict validator for a legacy `me.zgq.qbase.tray.plist` LaunchAgent.
#[cfg(any(target_os = "macos", test))]
pub fn is_legacy_macos_plist(xml: &str) -> bool {
    let Some(entries) = parse_top_level_plist_dict(xml) else {
        return false;
    };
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
    matches!(
        entries.get("ProgramArguments"),
        Some(PlistValue::Array(args))
            if args.len() == 2 && !args[0].is_empty() && args[1] == BACKGROUND_ARG
    )
}

#[cfg(any(target_os = "macos", all(unix, test)))]
mod unix_legacy_plist {
    use super::{is_legacy_macos_plist, MACOS_LAUNCH_AGENT_LABEL};
    use std::ffi::{CStr, CString};
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    fn open_dir_nofollow_checked(
        parent_fd: libc::c_int,
        name: &CStr,
        display_name: &str,
        expected_uid: libc::uid_t,
    ) -> Result<Option<OwnedFd>, String> {
        let fd = unsafe {
            libc::openat(
                parent_fd,
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            return match err.raw_os_error() {
                Some(libc::ENOENT) => Ok(None),
                Some(libc::ELOOP) | Some(libc::ENOTDIR) => Err(format!(
                    "{display_name} 目录不是有效本地目录，拒绝操作旧版开机自启配置"
                )),
                _ => Err(format!("无法访问 {display_name} 目录：{err}")),
            };
        }
        let owned = unsafe { OwnedFd::from_raw_fd(fd) };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(owned.as_raw_fd(), &mut st) } != 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("无法校验 {display_name} 目录元数据：{err}"));
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return Err(format!(
                "{display_name} 目录不是有效本地目录，拒绝操作旧版开机自启配置"
            ));
        }
        if st.st_uid != expected_uid {
            return Err(format!(
                "{display_name} 目录属主异常，拒绝操作旧版开机自启配置"
            ));
        }
        if (st.st_mode & 0o022) != 0 {
            return Err(format!(
                "{display_name} 目录权限过于宽松，拒绝操作旧版开机自启配置"
            ));
        }
        Ok(Some(owned))
    }

    fn open_legacy_launch_agents_dir(home: &Path) -> Result<Option<OwnedFd>, String> {
        let home_cstr = CString::new(home.as_os_str().as_bytes())
            .map_err(|_| "用户主目录路径包含无效字符".to_string())?;
        let home_fd = unsafe {
            libc::open(
                home_cstr.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if home_fd < 0 {
            let err = std::io::Error::last_os_error();
            return match err.raw_os_error() {
                Some(libc::ENOENT) => Ok(None),
                _ => Err(format!("无法访问用户主目录：{err}")),
            };
        }
        let home_owned = unsafe { OwnedFd::from_raw_fd(home_fd) };
        let uid = unsafe { libc::geteuid() };
        let Some(lib_owned) =
            open_dir_nofollow_checked(home_owned.as_raw_fd(), c"Library", "Library", uid)?
        else {
            return Ok(None);
        };
        open_dir_nofollow_checked(
            lib_owned.as_raw_fd(),
            c"LaunchAgents",
            "LaunchAgents",
            uid,
        )
    }

    fn plist_filename_cstr() -> CString {
        CString::new(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"))
            .expect("static plist filename contains no NUL")
    }

    /// Detect a valid legacy `~/Library/LaunchAgents/me.zgq.qbase.tray.plist`
    /// using TOCTOU-safe descriptor traversal (`openat` + `O_DIRECTORY | O_NOFOLLOW`).
    pub fn has_legacy_macos_plist_in(home: &Path) -> bool {
        let Ok(Some(agents_fd)) = open_legacy_launch_agents_dir(home) else {
            return false;
        };
        let plist_name = plist_filename_cstr();
        let file_fd = unsafe {
            libc::openat(
                agents_fd.as_raw_fd(),
                plist_name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if file_fd < 0 {
            return false;
        }
        let file_owned = unsafe { OwnedFd::from_raw_fd(file_fd) };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(file_owned.as_raw_fd(), &mut st) } != 0 {
            return false;
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG || st.st_size <= 0 || st.st_size > 65536 {
            return false;
        }
        let mut file = std::fs::File::from(file_owned);
        let mut xml = String::new();
        if file.read_to_string(&mut xml).is_err() {
            return false;
        }
        is_legacy_macos_plist(&xml)
    }

    /// Safely remove any legacy `~/Library/LaunchAgents/me.zgq.qbase.tray.plist`
    /// using `openat(O_DIRECTORY | O_NOFOLLOW)` -> `fstatat(AT_SYMLINK_NOFOLLOW)` -> `unlinkat`.
    pub fn cleanup_legacy_macos_plist_in(home: &Path) -> Result<(), String> {
        let Some(agents_fd) = open_legacy_launch_agents_dir(home)? else {
            return Ok(());
        };
        let plist_name = plist_filename_cstr();
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                agents_fd.as_raw_fd(),
                plist_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            let err = std::io::Error::last_os_error();
            return match err.raw_os_error() {
                Some(libc::ENOENT) => Ok(()),
                _ => Err(format!("无法访问旧版开机自启配置：{err}")),
            };
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err("旧版开机自启配置文件路径异常（非普通文件），已拒绝删除".to_string());
        }
        if unsafe { libc::unlinkat(agents_fd.as_raw_fd(), plist_name.as_ptr(), 0) } != 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOENT) {
                return Ok(());
            }
            return Err(format!("无法移除旧版开机自启配置：{err}"));
        }
        Ok(())
    }
}

#[cfg(any(target_os = "macos", all(unix, test)))]
pub use unix_legacy_plist::{cleanup_legacy_macos_plist_in, has_legacy_macos_plist_in};

#[cfg(any(windows, test))]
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

#[cfg(any(windows, test))]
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
        is_expected_sm_register_error, is_login_item_apple_event, KEY_AE_PROP_DATA,
        SM_APP_SERVICE_STATUS_NOT_FOUND, SM_APP_SERVICE_STATUS_NOT_REGISTERED,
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

    pub fn is_available() -> bool {
        main_app_service().is_some()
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
                let domain = err.domain().to_string();
                let code = err.code();
                if is_expected_sm_register_error(&domain, code, current) {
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
fn has_legacy_macos_plist() -> bool {
    let Some(home) = std::env::home_dir() else {
        return false;
    };
    has_legacy_macos_plist_in(&home)
}

#[cfg(target_os = "macos")]
fn cleanup_legacy_macos_plist() -> Result<(), String> {
    let home = std::env::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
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
    let sm_status = macos_sm::query_status();
    let has_legacy = has_legacy_macos_plist();
    if sm_status.is_none() && !has_legacy {
        return AutostartStatus {
            supported: false,
            enabled: false,
            pending_approval: false,
            reason: None,
        };
    }
    let resolved = resolve_macos_status(sm_status, has_legacy);
    if resolved.enabled || resolved.pending_approval {
        return resolved;
    }
    let exe = match current_canonical_exe() {
        Ok(p) => p,
        Err(reason) => {
            return AutostartStatus {
                supported: true,
                enabled: false,
                pending_approval: false,
                reason: Some(reason),
            }
        }
    };
    if let Err(reason) = check_executable_eligibility(&exe) {
        return AutostartStatus {
            supported: true,
            enabled: false,
            pending_approval: false,
            reason: Some(reason),
        };
    }
    resolved
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    if !enabled {
        macos_sm::unregister()?;
        cleanup_legacy_macos_plist()?;
        return Ok(AutostartStatus {
            supported: macos_sm::is_available(),
            enabled: false,
            pending_approval: false,
            reason: None,
        });
    }
    let exe = current_canonical_exe()?;
    check_executable_eligibility(&exe)?;
    // Register replacement SMAppService BEFORE cleaning any legacy LaunchAgent plist,
    // so a failed registration never destroys an existing working autostart entry.
    let reg_status = macos_sm::register()?;
    if reg_status == SM_APP_SERVICE_STATUS_ENABLED {
        cleanup_legacy_macos_plist()?;
    }
    Ok(resolve_macos_status(
        Some(reg_status),
        has_legacy_macos_plist(),
    ))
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
                pending_approval: false,
                reason: Some(reason),
            }
        }
    };
    if let Err(reason) = check_executable_eligibility(&exe) {
        return AutostartStatus {
            supported: true,
            enabled: false,
            pending_approval: false,
            reason: Some(reason),
        };
    }
    let Some(exe_str) = exe.to_str() else {
        return AutostartStatus {
            supported: true,
            enabled: false,
            pending_approval: false,
            reason: Some("无法识别当前应用路径".to_string()),
        };
    };
    let enabled = win_reg::read_run_value()
        .is_some_and(|cmd| windows_run_command_matches(&cmd, exe_str));
    AutostartStatus {
        supported: true,
        enabled,
        pending_approval: false,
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
            pending_approval: false,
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
        pending_approval: false,
        reason: None,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn status() -> AutostartStatus {
    AutostartStatus {
        supported: false,
        enabled: false,
        pending_approval: false,
        reason: None,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn set_enabled(_enabled: bool) -> Result<AutostartStatus, String> {
    Ok(AutostartStatus {
        supported: false,
        enabled: false,
        pending_approval: false,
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
        assert!(check_executable_eligibility(Path::new("/Applications/qbase\x07/qbase-tray")).is_err());
        assert!(check_executable_eligibility(Path::new("/Applications/qbase\x1b/qbase-tray")).is_err());
    }

    #[test]
    fn sm_app_service_status_and_legacy_fallback_resolution() {
        assert_eq!(
            resolve_macos_status(Some(SM_APP_SERVICE_STATUS_NOT_REGISTERED), false),
            AutostartStatus {
                supported: true,
                enabled: false,
                pending_approval: false,
                reason: None,
            }
        );
        // Legacy LaunchAgent visible as enabled when SMAppService is not registered
        assert_eq!(
            resolve_macos_status(Some(SM_APP_SERVICE_STATUS_NOT_REGISTERED), true),
            AutostartStatus {
                supported: true,
                enabled: true,
                pending_approval: false,
                reason: None,
            }
        );
        assert_eq!(
            resolve_macos_status(Some(SM_APP_SERVICE_STATUS_ENABLED), false),
            AutostartStatus {
                supported: true,
                enabled: true,
                pending_approval: false,
                reason: None,
            }
        );
        let pending = resolve_macos_status(Some(SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL), false);
        assert_eq!(
            pending,
            AutostartStatus {
                supported: true,
                enabled: false,
                pending_approval: true,
                reason: Some(
                    "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string()
                ),
            }
        );
        assert_eq!(pending.to_json()["pending_approval"], json!(true));
        assert!(
            resolve_macos_status(Some(SM_APP_SERVICE_STATUS_ENABLED), false)
                .to_json()
                .get("pending_approval")
                .is_none()
        );
        assert_eq!(
            resolve_macos_status(Some(SM_APP_SERVICE_STATUS_NOT_FOUND), false),
            AutostartStatus {
                supported: true,
                enabled: false,
                pending_approval: false,
                reason: None,
            }
        );
        // macOS < 13 (no SMAppService): unsupported unless legacy LaunchAgent exists to disable
        assert_eq!(
            resolve_macos_status(None, false),
            AutostartStatus {
                supported: false,
                enabled: false,
                pending_approval: false,
                reason: None,
            }
        );
        assert_eq!(
            resolve_macos_status(None, true),
            AutostartStatus {
                supported: true,
                enabled: true,
                pending_approval: false,
                reason: None,
            }
        );
    }

    #[test]
    fn sm_register_error_filter_accepts_only_known_approval_or_idempotent_errors() {
        assert!(is_expected_sm_register_error(
            "NSPOSIXErrorDomain",
            1,
            SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL
        ));
        assert!(is_expected_sm_register_error(
            "SMAppServiceErrorDomain",
            1,
            SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL
        ));
        // Unrelated error must NOT be swallowed even if status is requiresApproval
        assert!(!is_expected_sm_register_error(
            "NSCocoaErrorDomain",
            512,
            SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL
        ));
        assert!(!is_expected_sm_register_error(
            "NSPOSIXErrorDomain",
            22,
            SM_APP_SERVICE_STATUS_REQUIRES_APPROVAL
        ));
        // Already registered
        assert!(is_expected_sm_register_error(
            "NSPOSIXErrorDomain",
            37,
            SM_APP_SERVICE_STATUS_ENABLED
        ));
        assert!(!is_expected_sm_register_error(
            "NSPOSIXErrorDomain",
            1,
            SM_APP_SERVICE_STATUS_NOT_REGISTERED
        ));
    }

    #[test]
    fn apple_event_login_item_detection_matches_only_oapp_with_lgit() {
        assert_eq!(K_AE_OPEN_APPLICATION, 0x6f61_7070);
        assert_eq!(KEY_AE_PROP_DATA, 0x7072_6474);
        assert_eq!(KEY_AE_LAUNCHED_AS_LOGIN_ITEM, 0x6c67_6974);

        assert!(is_login_item_apple_event(
            K_AE_OPEN_APPLICATION,
            Some(KEY_AE_LAUNCHED_AS_LOGIN_ITEM)
        ));
        // Regression guard: 'lgin' (0x6c67696e) is NOT Apple's keyAELaunchedAsLogInItem ('lgit')
        assert!(!is_login_item_apple_event(
            K_AE_OPEN_APPLICATION,
            Some(0x6c67_696e)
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
    fn legacy_macos_plist_validator_enforces_strict_schema() {
        let valid = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{MACOS_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Applications/qbase.app/Contents/MacOS/qbase-tray</string>
    <string>{BACKGROUND_ARG}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
"#
        );
        assert!(is_legacy_macos_plist(&valid));
        assert!(!is_legacy_macos_plist(&valid.replace("<string>--background</string>", "")));
        assert!(!is_legacy_macos_plist(&valid.replace(
            "<key>RunAtLoad</key>\n  <true/>",
            "<key>RunAtLoad</key>\n  <false/>"
        )));
        assert!(!is_legacy_macos_plist(&valid.replace(
            "<key>KeepAlive</key>\n  <false/>",
            "<key>KeepAlive</key>\n  <true/>"
        )));
        assert!(!is_legacy_macos_plist(&valid.replace(
            "<key>RunAtLoad</key>",
            "<key>Program</key><string>/bin/evil</string>\n  <key>RunAtLoad</key>"
        )));
        assert!(!is_legacy_macos_plist(&valid.replace("<dict>", "<dict><!-- x -->")));
    }

    #[cfg(unix)]
    #[test]
    fn legacy_macos_plist_detect_and_toctou_safe_cleanup() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let base = std::env::temp_dir().join(format!(
            "qbase-autostart-test-{}-{}",
            std::process::id(),
            crate::bootstrap::nonce().unwrap_or_else(|_| "0".to_string())
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Missing Library / LaunchAgents is a clean no-op.
        assert!(!has_legacy_macos_plist_in(&base));
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());

        // Valid legacy plist is detected and removed cleanly.
        let lib = base.join("Library");
        let agents = lib.join("LaunchAgents");
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::set_permissions(&lib, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&agents, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plist = agents.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
        let valid_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>{MACOS_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key><array><string>/Applications/qbase.app/Contents/MacOS/qbase-tray</string><string>{BACKGROUND_ARG}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
</dict></plist>"#
        );
        std::fs::write(&plist, &valid_xml).unwrap();
        assert!(has_legacy_macos_plist_in(&base));
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());
        assert!(!plist.exists());
        assert!(!has_legacy_macos_plist_in(&base));
        // Idempotent when already removed (ENOENT).
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());

        // Group/world-writable LaunchAgents directory must be rejected.
        std::fs::write(&plist, &valid_xml).unwrap();
        std::fs::set_permissions(&agents, std::fs::Permissions::from_mode(0o775)).unwrap();
        assert!(!has_legacy_macos_plist_in(&base));
        assert!(cleanup_legacy_macos_plist_in(&base).is_err());
        assert!(plist.exists());
        std::fs::set_permissions(&agents, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(cleanup_legacy_macos_plist_in(&base).is_ok());

        // Symlink plist must be rejected and target preserved.
        let target = base.join("victim.plist");
        std::fs::write(&target, &valid_xml).unwrap();
        symlink(&target, &plist).unwrap();
        assert!(!has_legacy_macos_plist_in(&base));
        assert!(cleanup_legacy_macos_plist_in(&base).is_err());
        assert!(target.exists());
        let _ = std::fs::remove_file(&plist);

        // Symlink LaunchAgents dir must be rejected and target preserved.
        let real_dir = base.join("real-agents");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::set_permissions(&real_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let real_plist = real_dir.join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist"));
        std::fs::write(&real_plist, &valid_xml).unwrap();
        std::fs::remove_dir_all(&agents).unwrap();
        symlink(&real_dir, &agents).unwrap();
        assert!(!has_legacy_macos_plist_in(&base));
        assert!(cleanup_legacy_macos_plist_in(&base).is_err());
        assert!(real_plist.exists());

        // Symlink Library dir must be rejected.
        let lib_link_home = base.join("home-lib-link");
        std::fs::create_dir_all(&lib_link_home).unwrap();
        symlink(&lib, lib_link_home.join("Library")).unwrap();
        assert!(!has_legacy_macos_plist_in(&lib_link_home));
        assert!(cleanup_legacy_macos_plist_in(&lib_link_home).is_err());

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
