use anyhow::{ensure, Result};
use serde_json::Value;
use std::collections::HashMap;

pub const MAX_MENU_DEPTH: usize = 3;
pub const MAX_MENU_NODES: usize = 128;
pub const MAX_LABEL_CHARS: usize = 120;
pub const MAX_ACTION_ID_BYTES: usize = 64;
pub const DYNAMIC_ID_PREFIX: &str = "dyn:";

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
                let Some(label) = obj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .and_then(sanitize_label)
                else {
                    continue;
                };
                let enabled = obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                let shell_id = format!("{DYNAMIC_ID_PREFIX}{}", *next_action_idx);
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
                let sub_items =
                    parse_nodes(children, depth + 1, node_count, next_action_idx, actions);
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

pub fn parse_tray_menu(raw: &Value) -> Result<ParsedTrayMenu> {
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
    let items = parse_nodes(raw_items, 0, &mut node_count, &mut next_action_idx, &mut actions);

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
    let submenu = tauri::menu::Submenu::with_id(app, sub_id, label, true)?;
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
                let item = MenuItem::with_id(app, hdr_id, label, false, None::<&str>)?;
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
                let item = MenuItem::with_id(app, shell_id, label, *enabled, None::<&str>)?;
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

#[cfg(feature = "desktop")]
pub fn build_tray_menu(
    app: &tauri::AppHandle,
    dynamic: Option<&[SanitizedNode]>,
    status_text: &str,
    dev_mode: bool,
) -> tauri::Result<(tauri::menu::Menu<tauri::Wry>, tauri::menu::MenuItem<tauri::Wry>)> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::new(app)?;
    if let Some(nodes) = dynamic {
        if !nodes.is_empty() {
            let mut next_aux_id = 0usize;
            append_nodes(app, &menu, nodes, &mut next_aux_id)?;
            menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
    }

    // Fixed base items are always appended by the Rust shell and can never be hijacked.
    menu.append(&MenuItem::with_id(
        app,
        ID_OPEN,
        LABEL_OPEN,
        true,
        None::<&str>,
    )?)?;
    menu.append(&MenuItem::with_id(
        app,
        ID_SETTINGS,
        LABEL_SETTINGS,
        true,
        None::<&str>,
    )?)?;
    if dev_mode {
        menu.append(&MenuItem::with_id(
            app,
            ID_BROWSER,
            LABEL_BROWSER,
            true,
            None::<&str>,
        )?)?;
    }
    let status = MenuItem::with_id(
        app,
        ID_STATUS,
        format_status_label(status_text),
        false,
        None::<&str>,
    )?;
    menu.append(&status)?;
    menu.append(&MenuItem::with_id(
        app,
        ID_QUIT,
        LABEL_QUIT,
        true,
        None::<&str>,
    )?)?;
    Ok((menu, status))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        assert!(parse_tray_menu(&json!({"version": 2, "revision": "r1", "items": []})).is_err());
        assert!(parse_tray_menu(&json!({"version": 1, "revision": "", "items": []})).is_err());
        assert!(parse_tray_menu(&json!({"version": 1, "revision": "r1", "items": {}})).is_err());
        assert!(parse_tray_menu(&json!([])).is_err());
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
        let parsed = parse_tray_menu(&payload).unwrap();
        assert_eq!(parsed.actions.len(), 1);
        assert_eq!(parsed.actions.get("dyn:0").map(String::as_str), Some("act_ok"));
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
    fn enforces_max_node_cap_128() {
        let items: Vec<Value> = (0..200)
            .map(|i| json!({ "kind": "action", "id": format!("act_{i:04}"), "label": format!("Item {i}") }))
            .collect();
        let parsed = parse_tray_menu(&json!({
            "version": 1,
            "revision": "rev-cap",
            "items": items
        }))
        .unwrap();
        assert_eq!(count_nodes(&parsed.items), MAX_MENU_NODES);
        assert_eq!(parsed.actions.len(), MAX_MENU_NODES);
    }

    #[test]
    fn sanitizes_control_chars_truncates_long_labels_and_skips_empty() {
        let long_label = "中".repeat(150);
        let parsed = parse_tray_menu(&json!({
            "version": 1,
            "revision": "rev-san",
            "items": [
                { "kind": "header", "label": "  \u{0000}\u{001f}\u{007f}  " },
                { "kind": "action", "id": "act_1", "label": "  Codex\u{0007}\n打开\u{007f} " },
                { "kind": "action", "id": "act_2", "label": long_label },
                { "kind": "action", "id": "bad\nid", "label": "Should Skip Bad Id" }
            ]
        }))
        .unwrap();
        assert_eq!(parsed.items.len(), 2);
        match &parsed.items[0] {
            SanitizedNode::Action { label, shell_id, .. } => {
                assert_eq!(shell_id, "dyn:0");
                assert_eq!(label, "Codex打开");
            }
            _ => panic!("expected action"),
        }
        match &parsed.items[1] {
            SanitizedNode::Action { label, shell_id, .. } => {
                assert_eq!(shell_id, "dyn:1");
                assert_eq!(label.chars().count(), MAX_LABEL_CHARS);
            }
            _ => panic!("expected action"),
        }
    }

    #[test]
    fn collapses_leading_trailing_and_consecutive_separators() {
        let parsed = parse_tray_menu(&json!({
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
        }))
        .unwrap();
        assert_eq!(parsed.items.len(), 3);
        assert!(matches!(parsed.items[0], SanitizedNode::Action { .. }));
        assert!(matches!(parsed.items[1], SanitizedNode::Separator));
        assert!(matches!(parsed.items[2], SanitizedNode::Action { .. }));
    }

    #[test]
    fn isolates_dynamic_ids_from_fixed_base_ids() {
        let parsed = parse_tray_menu(&json!({
            "version": 1,
            "revision": "rev-collide",
            "items": [
                { "kind": "action", "id": "quit", "label": "Fake Quit" },
                { "kind": "action", "id": "open", "label": "Fake Open" },
                { "kind": "action", "id": "settings", "label": "Fake Settings" },
                { "kind": "action", "id": "browser", "label": "Fake Browser" },
                { "kind": "action", "id": "status", "label": "Fake Status" }
            ]
        }))
        .unwrap();
        for (idx, node) in parsed.items.iter().enumerate() {
            let SanitizedNode::Action { shell_id, .. } = node else {
                panic!("expected action");
            };
            assert_eq!(shell_id, &format!("dyn:{idx}"));
            assert!(!matches!(
                shell_id.as_str(),
                ID_OPEN | ID_SETTINGS | ID_BROWSER | ID_STATUS | ID_QUIT
            ));
        }
        assert_eq!(parsed.actions.get("dyn:0").map(String::as_str), Some("quit"));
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
