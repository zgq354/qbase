use crate::platform::BACKGROUND_ARG;
#[cfg(any(target_os = "macos", test))]
pub const MACOS_LAUNCH_AGENT_LABEL: &str = "me.zgq.qbase.tray";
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
        open_dir_nofollow_checked(lib_owned.as_raw_fd(), c"LaunchAgents", "LaunchAgents", uid)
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
