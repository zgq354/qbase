fn main() {
    #[cfg(feature = "desktop")]
    {
        let attributes = tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "bootstrap_managed_core",
                "get_autostart_status",
                "set_autostart_enabled",
                "pick_vault_directory",
            ]),
        );
        tauri_build::try_build(attributes).expect("failed to run tauri-build");
    }
}
