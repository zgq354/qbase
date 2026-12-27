fn main() {
    println!("cargo:rerun-if-env-changed=QBASE_GUI_VERSION");
    let requested = std::env::var("QBASE_GUI_VERSION").ok().filter(|value| !value.is_empty());
    let version = requested.as_deref().unwrap_or(env!("CARGO_PKG_VERSION"));
    let mut parts = version.splitn(2, '-');
    let core = parts.next().unwrap_or_default();
    let prerelease = parts.next();
    let numeric = |value: &str| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'));
    let core_parts: Vec<_> = core.split('.').collect();
    let valid = core_parts.len() == 3 && core_parts.iter().all(|part| numeric(part))
        && !version.contains('+') && prerelease.is_none_or(|value| !value.is_empty()
            && value.split('.').all(|ident| !ident.is_empty()
                && ident.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && (!ident.bytes().all(|byte| byte.is_ascii_digit()) || ident == "0" || !ident.starts_with('0'))));
    if !valid { panic!("Invalid QBASE_GUI_VERSION: expected strict SemVer X.Y.Z or X.Y.Z-<prerelease> without build metadata"); }
    println!("cargo:rustc-env=QBASE_GUI_VERSION={version}");
    #[cfg(feature = "desktop")]
    {
        let attributes = tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "bootstrap_managed_core",
                "set_window_content_size",
                "set_window_theme",
                "yield_foreground",
                "get_autostart_status",
                "set_autostart_enabled",
                "get_cli_launcher_status",
                "ensure_cli_launcher",
                "run_service_action",
                "pick_vault_directory",
            ]),
        );
        tauri_build::try_build(attributes).expect("failed to run tauri-build");
    }
}
