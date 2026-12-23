// AUTO-GENERATED from docs/spec/capabilities.json by pnpm spec:sync
use serde_json::Value;

pub const TRAY_MENU: &str = "tray.menu";
pub const TRAY_ACTION: &str = "tray.action";
pub const HOST_AUTOSTART: &str = "host.autostart";
pub const HOST_DIRECTORY_PICKER: &str = "host.directory_picker";
pub const OPEN_VAULT: &str = "open_vault";

pub fn is_valid_capability_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub fn parse_capabilities(health: &Value) -> Option<Vec<String>> {
    let Some(value) = health.get("capabilities") else {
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
