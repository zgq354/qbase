#[cfg(any(target_os = "macos", test))]
mod legacy_plist;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(any(windows, test))]
mod windows;

#[cfg(not(any(target_os = "macos", windows)))]
use super::AutostartStatus;
pub use super::BACKGROUND_ARG;
#[cfg(target_os = "macos")]
pub use macos::{launched_as_login_item, set_enabled, status};
#[cfg(windows)]
pub use windows::{set_enabled, status};

pub fn is_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_supported()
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
pub fn trusted_settings_window(active: Option<(&str, &str)>, label: &str, url: &str) -> bool {
    let Some((active_label, active_origin)) = active else {
        return false;
    };
    if !label.starts_with("settings-") || label != active_label {
        return false;
    }
    let without_fragment = url.split('#').next().unwrap_or("");
    without_fragment == format!("{active_origin}/")
}

#[cfg(not(target_os = "macos"))]
pub fn launched_as_login_item() -> bool {
    false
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
    use super::{legacy_plist::*, macos::*, windows::*};
    use crate::platform::{check_executable_eligibility, AutostartStatus};
    use serde_json::json;
    use std::path::Path;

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
        assert!(
            check_executable_eligibility(Path::new("/Applications/qbase\x07/qbase-tray")).is_err()
        );
        assert!(
            check_executable_eligibility(Path::new("/Applications/qbase\x1b/qbase-tray")).is_err()
        );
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
                reason: Some("请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动".to_string()),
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
        assert!(!is_legacy_macos_plist(
            &valid.replace("<string>--background</string>", "")
        ));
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
        assert!(!is_legacy_macos_plist(
            &valid.replace("<dict>", "<dict><!-- x -->")
        ));
    }

    #[cfg(unix)]
    #[test]
    fn legacy_macos_plist_detect_and_toctou_safe_cleanup() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let base = std::env::temp_dir().join(format!(
            "qbase-autostart-test-{}-{}",
            std::process::id(),
            crate::platform::nonce().unwrap_or_else(|_| "0".to_string())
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
