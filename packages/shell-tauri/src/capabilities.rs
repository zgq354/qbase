// AUTO-GENERATED from docs/spec/capabilities.json by pnpm spec:sync
use serde_json::Value;

pub const TRAY_MENU: &str = "tray.menu";
pub const TRAY_ACTION: &str = "tray.action";
pub const HOST_AUTOSTART: &str = "host.autostart";
pub const HOST_CLI_LAUNCHER: &str = "host.cli_launcher";
pub const HOST_SERVICE_LIFECYCLE: &str = "host.service_lifecycle";
pub const HOST_DIRECTORY_PICKER: &str = "host.directory_picker";
pub const HOST_SERVICE_UPDATE_ALL: &str = "host.service_update_all";
pub const HOST_SETTINGS_SECTION_ANCHOR: &str = "host.settings_section_anchor";

pub fn is_valid_capability_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub fn parse_capabilities(health: &Value) -> Option<Vec<String>> {
    let object = health.as_object()?;
    let Some(value) = object.get("capabilities") else {
        return Some(Vec::new());
    };
    let entries = value.as_array()?;
    if entries.len() > 256 {
        return None;
    }
    entries
        .iter()
        .map(|item| {
            let id = item.as_str()?;
            is_valid_capability_id(id).then(|| id.to_owned())
        })
        .collect()
}
