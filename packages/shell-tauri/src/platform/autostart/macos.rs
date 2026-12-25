#[cfg(target_os = "macos")]
use super::legacy_plist::{cleanup_legacy_macos_plist_in, has_legacy_macos_plist_in};
use crate::platform::AutostartStatus;
#[cfg(target_os = "macos")]
use crate::platform::{check_executable_eligibility, current_canonical_exe};

#[cfg(target_os = "macos")]
pub(super) fn is_supported() -> bool {
    macos_sm::is_available() || has_legacy_macos_plist()
}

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
            reason: Some("请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string()),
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
            let path = c"/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement";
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
                    Err(format!(
                        "无法开启开机自动启动：{}",
                        err.localizedDescription()
                    ))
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
                    Err(format!(
                        "无法关闭开机自动启动：{}",
                        err.localizedDescription()
                    ))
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
