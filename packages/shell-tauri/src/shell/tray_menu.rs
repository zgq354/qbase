use anyhow::{ensure, Result};
use serde_json::Value;
use std::collections::HashMap;

pub const MAX_MENU_DEPTH: usize = 3;
pub const MAX_MENU_NODES: usize = 256;
pub const MAX_LABEL_CHARS: usize = 120;
use crate::daemon::client::MAX_ACTION_ID_BYTES;
pub const DYNAMIC_ID_PREFIX: &str = "dyn:";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MenuMode {
    #[default]
    Normal,
    UpgradeRequired,
}

pub const ID_UPGRADE: &str = "upgrade";
pub const ID_EXIT_DESKTOP: &str = "exit-desktop";
pub const UPGRADE_ITEMS: [(&str, &str, bool); 3] = [
    (ID_STATUS, "版本不兼容，需升级", false),
    (ID_UPGRADE, "查看升级指引", true),
    (ID_EXIT_DESKTOP, "仅退出桌面端", true),
];

pub const ID_OPEN: &str = "open";
pub const ID_SETTINGS: &str = "settings";
pub const ID_BROWSER: &str = "browser";
pub const ID_STATUS: &str = "status";
pub const ID_QUIT: &str = "quit";

pub const LABEL_OPEN: &str = "打开 qbase";
pub const LABEL_SETTINGS: &str = "设置…";
pub const LABEL_BROWSER: &str = "在浏览器中打开";
pub const LABEL_QUIT: &str = "退出";

pub fn format_status_label(text: &str) -> String {
    let clean = sanitize_label(text);
    match clean {
        Some(s) => format!("服务 · {s}"),
        None => "服务".to_string(),
    }
}

pub fn escape_mnemonic_for_os(label: &str, escape_ampersand: bool) -> String {
    if escape_ampersand {
        label.replace('&', "&&")
    } else {
        label.to_string()
    }
}

#[cfg(feature = "desktop")]
fn escape_native_mnemonic(label: &str) -> String {
    escape_mnemonic_for_os(label, !cfg!(target_os = "macos"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SanitizedNode {
    Header {
        label: String,
    },
    Separator,
    Action {
        shell_id: String,
        label: String,
        enabled: bool,
    },
    Submenu {
        label: String,
        items: Vec<SanitizedNode>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTrayMenu {
    pub revision: String,
    pub items: Vec<SanitizedNode>,
    pub actions: HashMap<String, String>,
}

/// Retains the current and previous generation of `dyn:<gen>:<idx>` -> opaque `action_id`
/// mappings so an in-flight click from the previous menu never routes to the wrong action.
#[derive(Debug, Default, Clone)]
pub struct ActionRegistry {
    current: HashMap<String, String>,
    previous: HashMap<String, String>,
}

impl ActionRegistry {
    pub fn replace(&mut self, next: HashMap<String, String>) {
        self.previous = std::mem::take(&mut self.current);
        self.current = next;
    }

    #[allow(dead_code)]
    pub fn clear(&mut self) {
        self.previous.clear();
        self.current.clear();
    }

    pub fn resolve(&self, shell_id: &str) -> Option<String> {
        self.current
            .get(shell_id)
            .or_else(|| self.previous.get(shell_id))
            .cloned()
    }
}

pub fn sanitize_label(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|&c| !(c <= '\u{001f}' || c == '\u{007f}'))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_LABEL_CHARS).collect())
}

fn is_valid_action_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_ACTION_ID_BYTES
        && raw.bytes().all(|b| b > 0x1f && b != 0x7f)
}

fn parse_nodes(
    raw_items: &[Value],
    generation: u64,
    depth: usize,
    node_count: &mut usize,
    next_action_idx: &mut usize,
    actions: &mut HashMap<String, String>,
) -> Vec<SanitizedNode> {
    let mut out: Vec<SanitizedNode> = Vec::new();
    for item in raw_items {
        if *node_count >= MAX_MENU_NODES {
            break;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(kind) = obj.get("kind").and_then(|v| v.as_str()) else {
            continue;
        };
        match kind {
            "header" => {
                let Some(label) = obj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .and_then(sanitize_label)
                else {
                    continue;
                };
                *node_count += 1;
                out.push(SanitizedNode::Header { label });
            }
            "separator" => {
                // Collapse leading or consecutive separators immediately.
                if out.is_empty() || matches!(out.last(), Some(SanitizedNode::Separator)) {
                    continue;
                }
                *node_count += 1;
                out.push(SanitizedNode::Separator);
            }
            "action" => {
                let Some(action_id) = obj.get("id").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !is_valid_action_id(action_id) {
                    continue;
                }
                let enabled = match obj.get("enabled") {
                    None => true,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => continue,
                };
                let Some(label) = obj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .and_then(sanitize_label)
                else {
                    continue;
                };
                let shell_id = format!("{DYNAMIC_ID_PREFIX}{generation}:{}", *next_action_idx);
                *next_action_idx += 1;
                *node_count += 1;
                actions.insert(shell_id.clone(), action_id.to_string());
                out.push(SanitizedNode::Action {
                    shell_id,
                    label,
                    enabled,
                });
            }
            "submenu" => {
                if depth >= MAX_MENU_DEPTH {
                    continue;
                }
                let Some(label) = obj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .and_then(sanitize_label)
                else {
                    continue;
                };
                let Some(children) = obj.get("items").and_then(|v| v.as_array()) else {
                    continue;
                };
                // Reserve one slot for the submenu node itself.
                *node_count += 1;
                let sub_items = parse_nodes(
                    children,
                    generation,
                    depth + 1,
                    node_count,
                    next_action_idx,
                    actions,
                );
                if sub_items.is_empty() {
                    *node_count -= 1;
                    continue;
                }
                out.push(SanitizedNode::Submenu {
                    label,
                    items: sub_items,
                });
            }
            _ => continue,
        }
    }
    while matches!(out.last(), Some(SanitizedNode::Separator)) {
        out.pop();
        *node_count = node_count.saturating_sub(1);
    }
    out
}

pub fn parse_tray_menu(raw: &Value, generation: u64) -> Result<ParsedTrayMenu> {
    let obj = raw
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("tray menu payload must be an object"))?;
    ensure!(
        obj.get("version").and_then(|v| v.as_u64()) == Some(1),
        "unsupported tray menu version"
    );
    let revision = obj
        .get("revision")
        .and_then(|v| v.as_str())
        .and_then(sanitize_label)
        .filter(|s| s.len() <= 128)
        .ok_or_else(|| anyhow::anyhow!("missing or invalid tray menu revision"))?;
    let raw_items = obj
        .get("items")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow::anyhow!("tray menu items must be an array"))?;

    let mut node_count = 0usize;
    let mut next_action_idx = 0usize;
    let mut actions = HashMap::new();
    let items = parse_nodes(
        raw_items,
        generation,
        0,
        &mut node_count,
        &mut next_action_idx,
        &mut actions,
    );

    Ok(ParsedTrayMenu {
        revision,
        items,
        actions,
    })
}

#[cfg(feature = "desktop")]
fn build_submenu(
    app: &tauri::AppHandle,
    label: &str,
    items: &[SanitizedNode],
    next_aux_id: &mut usize,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let sub_id = format!("dyn:sub:{}", *next_aux_id);
    *next_aux_id += 1;
    let escaped = escape_native_mnemonic(label);
    let submenu = tauri::menu::Submenu::with_id(app, sub_id, escaped, true)?;
    append_nodes(app, &submenu, items, next_aux_id)?;
    Ok(submenu)
}

#[cfg(feature = "desktop")]
trait MenuContainer {
    fn append_item(&self, item: &dyn tauri::menu::IsMenuItem<tauri::Wry>) -> tauri::Result<()>;
}

#[cfg(feature = "desktop")]
impl MenuContainer for tauri::menu::Menu<tauri::Wry> {
    fn append_item(&self, item: &dyn tauri::menu::IsMenuItem<tauri::Wry>) -> tauri::Result<()> {
        self.append(item)
    }
}

#[cfg(feature = "desktop")]
impl MenuContainer for tauri::menu::Submenu<tauri::Wry> {
    fn append_item(&self, item: &dyn tauri::menu::IsMenuItem<tauri::Wry>) -> tauri::Result<()> {
        self.append(item)
    }
}

#[cfg(feature = "desktop")]
fn append_nodes<C: MenuContainer>(
    app: &tauri::AppHandle,
    container: &C,
    nodes: &[SanitizedNode],
    next_aux_id: &mut usize,
) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, PredefinedMenuItem};

    for node in nodes {
        match node {
            SanitizedNode::Header { label } => {
                let hdr_id = format!("dyn:hdr:{}", *next_aux_id);
                *next_aux_id += 1;
                let escaped = escape_native_mnemonic(label);
                let item = MenuItem::with_id(app, hdr_id, escaped, false, None::<&str>)?;
                container.append_item(&item)?;
            }
            SanitizedNode::Separator => {
                let sep = PredefinedMenuItem::separator(app)?;
                container.append_item(&sep)?;
            }
            SanitizedNode::Action {
                shell_id,
                label,
                enabled,
            } => {
                let escaped = escape_native_mnemonic(label);
                let item = MenuItem::with_id(app, shell_id, escaped, *enabled, None::<&str>)?;
                container.append_item(&item)?;
            }
            SanitizedNode::Submenu { label, items } => {
                let sub = build_submenu(app, label, items, next_aux_id)?;
                container.append_item(&sub)?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
enum MenuPart {
    Fixed(&'static str, &'static str),
    Separator,
    Vaults,
    Status,
}

fn normal_menu(nodes: &[SanitizedNode], dev_mode: bool) -> Vec<MenuPart> {
    use MenuPart::*;
    let mut parts = vec![Fixed(ID_OPEN, LABEL_OPEN)];
    if !nodes.is_empty() {
        parts.extend([Separator, Vaults, Separator]);
    }
    parts.push(Fixed(ID_SETTINGS, LABEL_SETTINGS));
    if dev_mode {
        parts.push(Fixed(ID_BROWSER, LABEL_BROWSER));
    }
    parts.extend([Status, Fixed(ID_QUIT, LABEL_QUIT)]);
    parts
}

#[cfg(feature = "desktop")]
pub fn build_tray_menu(
    app: &tauri::AppHandle,
    mode: MenuMode,
    dynamic: Option<&[SanitizedNode]>,
    status_text: &str,
    dev_mode: bool,
) -> tauri::Result<(
    tauri::menu::Menu<tauri::Wry>,
    tauri::menu::MenuItem<tauri::Wry>,
)> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::new(app)?;
    if mode == MenuMode::UpgradeRequired {
        let [status, guide, quit] = UPGRADE_ITEMS
            .map(|(id, text, enabled)| MenuItem::with_id(app, id, text, enabled, None::<&str>));
        let status = status?;
        menu.append(&status)?;
        menu.append(&guide?)?;
        menu.append(&quit?)?;
        return Ok((menu, status));
    }
    let nodes = dynamic.unwrap_or_default();
    let status = MenuItem::with_id(
        app,
        ID_STATUS,
        format_status_label(status_text),
        false,
        None::<&str>,
    )?;
    for part in normal_menu(nodes, dev_mode) {
        match part {
            MenuPart::Fixed(id, text) => {
                menu.append(&MenuItem::with_id(app, id, text, true, None::<&str>)?)?
            }
            MenuPart::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
            MenuPart::Vaults => append_nodes(app, &menu, nodes, &mut 0)?,
            MenuPart::Status => menu.append(&status)?,
        }
    }
    Ok((menu, status))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normal_menu_order() {
        use MenuPart::*;
        for dev in [false, true] {
            let mut expected = vec![Fixed(ID_OPEN, "打开 qbase"), Fixed(ID_SETTINGS, "设置…")];
            if dev {
                expected.push(Fixed(ID_BROWSER, "在浏览器中打开"));
            }
            expected.extend([Status, Fixed(ID_QUIT, "退出")]);
            assert_eq!(normal_menu(&[], dev), expected);
            expected.splice(1..1, [Separator, Vaults, Separator]);
            let vault = SanitizedNode::Header { label: "Vault".into() };
            assert_eq!(normal_menu(&[vault], dev), expected);
        }
    }

    fn count_nodes(nodes: &[SanitizedNode]) -> usize {
        nodes
            .iter()
            .map(|n| match n {
                SanitizedNode::Submenu { items, .. } => 1 + count_nodes(items),
                _ => 1,
            })
            .sum()
    }

    #[test]
    fn rejects_invalid_version_or_shape() {
        assert!(parse_tray_menu(&json!({"version": 2, "revision": "r1", "items": []}), 1).is_err());
        assert!(parse_tray_menu(&json!({"version": 1, "revision": "", "items": []}), 1).is_err());
        assert!(parse_tray_menu(&json!({"version": 1, "revision": "r1", "items": {}}), 1).is_err());
        assert!(parse_tray_menu(&json!([]), 1).is_err());
    }

    #[test]
    fn enforces_max_depth_three() {
        // Depth 1 (其他知识库) -> Depth 2 (Vault) -> Depth 3 (新建 AI 对话) -> Depth 4 (must be truncated)
        let payload = json!({
            "version": 1,
            "revision": "rev-depth",
            "items": [
                {
                    "kind": "submenu",
                    "label": "其他知识库",
                    "items": [
                        {
                            "kind": "submenu",
                            "label": "Work",
                            "items": [
                                {
                                    "kind": "submenu",
                                    "label": "新建 AI 对话",
                                    "items": [
                                        { "kind": "action", "id": "act_ok", "label": "在 Codex 中新建对话" },
                                        {
                                            "kind": "submenu",
                                            "label": "Too Deep Level 4",
                                            "items": [
                                                { "kind": "action", "id": "act_deep", "label": "Should Drop" }
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        });
        let parsed = parse_tray_menu(&payload, 7).unwrap();
        assert_eq!(parsed.actions.len(), 1);
        assert_eq!(
            parsed.actions.get("dyn:7:0").map(String::as_str),
            Some("act_ok")
        );
        let SanitizedNode::Submenu { items: l1, .. } = &parsed.items[0] else {
            panic!("expected level 1 submenu");
        };
        let SanitizedNode::Submenu { items: l2, .. } = &l1[0] else {
            panic!("expected level 2 submenu");
        };
        let SanitizedNode::Submenu { items: l3, .. } = &l2[0] else {
            panic!("expected level 3 submenu");
        };
        assert_eq!(l3.len(), 1);
        assert!(matches!(l3[0], SanitizedNode::Action { .. }));
    }

    #[test]
    fn enforces_max_node_cap_256() {
        let items: Vec<Value> = (0..320)
            .map(|i| json!({ "kind": "action", "id": format!("act_{i:04}"), "label": format!("Item {i}") }))
            .collect();
        let parsed = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-cap",
                "items": items
            }),
            1,
        )
        .unwrap();
        assert_eq!(count_nodes(&parsed.items), MAX_MENU_NODES);
        assert_eq!(parsed.actions.len(), MAX_MENU_NODES);
    }

    #[test]
    fn sanitizes_control_chars_truncates_long_labels_skips_empty_and_invalid_enabled() {
        let long_label = "中".repeat(150);
        let parsed = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-san",
                "items": [
                    { "kind": "header", "label": "  \u{0000}\u{001f}\u{007f}  " },
                    { "kind": "action", "id": "act_1", "label": "  Codex\u{0007}\n打开\u{007f} " },
                    { "kind": "action", "id": "act_2", "label": long_label, "enabled": false },
                    { "kind": "action", "id": "act_bad_enabled", "label": "Bad Enabled", "enabled": "yes" },
                    { "kind": "action", "id": "bad\nid", "label": "Should Skip Bad Id" }
                ]
            }),
            2,
        )
        .unwrap();
        assert_eq!(parsed.items.len(), 2);
        match &parsed.items[0] {
            SanitizedNode::Action {
                label,
                shell_id,
                enabled,
            } => {
                assert_eq!(shell_id, "dyn:2:0");
                assert_eq!(label, "Codex打开");
                assert!(*enabled);
            }
            _ => panic!("expected action"),
        }
        match &parsed.items[1] {
            SanitizedNode::Action {
                label,
                shell_id,
                enabled,
            } => {
                assert_eq!(shell_id, "dyn:2:1");
                assert_eq!(label.chars().count(), MAX_LABEL_CHARS);
                assert!(!*enabled);
            }
            _ => panic!("expected action"),
        }
    }

    #[test]
    fn collapses_leading_trailing_and_consecutive_separators() {
        let parsed = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-sep",
                "items": [
                    { "kind": "separator" },
                    { "kind": "separator" },
                    { "kind": "action", "id": "act_a", "label": "A" },
                    { "kind": "separator" },
                    { "kind": "separator" },
                    { "kind": "action", "id": "act_b", "label": "B" },
                    { "kind": "separator" },
                    { "kind": "separator" }
                ]
            }),
            1,
        )
        .unwrap();
        assert_eq!(parsed.items.len(), 3);
        assert!(matches!(parsed.items[0], SanitizedNode::Action { .. }));
        assert!(matches!(parsed.items[1], SanitizedNode::Separator));
        assert!(matches!(parsed.items[2], SanitizedNode::Action { .. }));
    }

    #[test]
    fn isolates_dynamic_ids_with_generation_and_two_gen_registry() {
        let gen1 = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-1",
                "items": [
                    { "kind": "action", "id": "quit", "label": "Fake Quit" },
                    { "kind": "action", "id": "open", "label": "Fake Open" }
                ]
            }),
            1,
        )
        .unwrap();
        let gen2 = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-2",
                "items": [
                    { "kind": "action", "id": "act_new_zero", "label": "New Zero" }
                ]
            }),
            2,
        )
        .unwrap();
        let gen3 = parse_tray_menu(
            &json!({
                "version": 1,
                "revision": "rev-3",
                "items": [
                    { "kind": "action", "id": "act_gen3", "label": "Gen 3" }
                ]
            }),
            3,
        )
        .unwrap();

        for (idx, node) in gen1.items.iter().enumerate() {
            let SanitizedNode::Action { shell_id, .. } = node else {
                panic!("expected action");
            };
            assert_eq!(shell_id, &format!("dyn:1:{idx}"));
            assert!(!matches!(
                shell_id.as_str(),
                ID_OPEN | ID_SETTINGS | ID_BROWSER | ID_STATUS | ID_QUIT
            ));
        }

        let mut reg = ActionRegistry::default();
        reg.replace(gen1.actions);
        reg.replace(gen2.actions);
        // Late click on gen 1 item 0 still resolves to gen 1's action, never misrouted to gen 2 item 0.
        assert_eq!(reg.resolve("dyn:1:0").as_deref(), Some("quit"));
        assert_eq!(reg.resolve("dyn:2:0").as_deref(), Some("act_new_zero"));

        // After gen 3 replaces gen 2, gen 1 is evicted while gen 2 remains in previous.
        reg.replace(gen3.actions);
        assert_eq!(reg.resolve("dyn:1:0"), None);
        assert_eq!(reg.resolve("dyn:2:0").as_deref(), Some("act_new_zero"));
        assert_eq!(reg.resolve("dyn:3:0").as_deref(), Some("act_gen3"));
    }

    #[test]
    fn escapes_ampersands_only_on_mnemonic_platforms() {
        assert_eq!(
            escape_mnemonic_for_os("R&D Vault & Notes", true),
            "R&&D Vault && Notes"
        );
        assert_eq!(
            escape_mnemonic_for_os("R&D Vault & Notes", false),
            "R&D Vault & Notes"
        );
    }

    #[test]
    fn formats_chinese_status_and_base_labels() {
        assert_eq!(LABEL_OPEN, "打开 qbase");
        assert_eq!(LABEL_SETTINGS, "设置…");
        assert_eq!(LABEL_BROWSER, "在浏览器中打开");
        assert_eq!(LABEL_QUIT, "退出");
        assert_eq!(format_status_label("运行中"), "服务 · 运行中");
        assert_eq!(format_status_label(""), "服务");
    }
}
