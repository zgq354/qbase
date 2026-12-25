use crate::platform::BACKGROUND_ARG;
#[cfg(windows)]
use crate::platform::{check_executable_eligibility, current_canonical_exe, AutostartStatus};
#[cfg(windows)]
pub const WINDOWS_RUN_VALUE_NAME: &str = "qbase";
#[cfg(any(windows, test))]
pub const WINDOWS_RUN_MAX_UTF16_LEN: usize = 260;

#[cfg(any(windows, test))]
pub fn format_windows_run_command(exe_path: &str) -> Result<String, String> {
    if exe_path.is_empty() || exe_path.contains('"') || exe_path.chars().any(|c| c.is_control()) {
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
            return Err(format!(
                "无法打开 Windows 自启注册表项（错误码 {open_status}）"
            ));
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
            return Err(format!(
                "无法写入 Windows 自启注册表项（错误码 {set_status}）"
            ));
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
            return Err(format!(
                "无法打开 Windows 自启注册表项（错误码 {open_status}）"
            ));
        }
        let del_status = unsafe { RegDeleteValueW(hkey, value.as_ptr()) };
        unsafe {
            RegCloseKey(hkey);
        }
        if del_status != 0 && del_status != ERROR_FILE_NOT_FOUND {
            return Err(format!(
                "无法移除 Windows 自启注册表项（错误码 {del_status}）"
            ));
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
    let enabled =
        win_reg::read_run_value().is_some_and(|cmd| windows_run_command_matches(&cmd, exe_str));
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
