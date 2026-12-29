use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

/// Best-effort delay checked between daemon probe iterations before showing `wait.html`.
pub const WAIT_WINDOW_DELAY: Duration = Duration::from_millis(350);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuxPhase {
    Idle,
    Retrying,
    Waiting,
}

impl AuxPhase {
    pub fn cleanup_after_attempt(self) -> bool {
        matches!(self, Self::Retrying | Self::Waiting)
    }
}

pub fn should_show_wait_window(
    boot: bool,
    browser: bool,
    wait_shown: bool,
    has_business_window: bool,
    elapsed: Duration,
) -> bool {
    !boot && !browser && !wait_shown && !has_business_window && elapsed >= WAIT_WINDOW_DELAY
}

pub fn aux_window_size(page: &str) -> (f64, f64) {
    match page {
        "install.html" => (520.0, 332.0),
        "upgrade.html" => (520.0, 441.0),
        "retry.html" => (520.0, 441.0),
        _ => (520.0, 252.0),
    }
}

pub fn label_matches(current: Option<&str>, target: &str) -> bool {
    current == Some(target)
}

pub fn should_commit_handoff(
    current_generation: u64,
    attempt_id: u64,
    show_succeeded: bool,
) -> bool {
    current_generation == attempt_id && show_succeeded
}

pub fn should_process_attempt(
    current_generation: u64,
    attempt_id: u64,
    always_process: bool,
) -> bool {
    current_generation == attempt_id || always_process
}

#[derive(Default)]
struct GateState {
    generation: u64,
    auxiliary: Option<ActiveAuxiliary>,
}

struct ActiveAuxiliary {
    serial: u64,
    wait_generation: Option<u64>,
}

#[derive(Clone, Default)]
pub struct Gate(Arc<Mutex<GateState>>);
impl Gate {
    pub fn generation(&self) -> u64 {
        self.0.lock().unwrap().generation
    }
    pub fn cancel(&self) {
        self.0.lock().unwrap().generation += 1;
    }
    pub fn activate_aux(&self, id: u64, serial: u64, waiting: bool) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.generation != id {
            return false;
        }
        state.auxiliary = Some(ActiveAuxiliary {
            serial,
            wait_generation: waiting.then_some(id),
        });
        true
    }
    // Never resurrect a token consumed by a concurrent CloseRequested.
    pub fn bind_aux_attempt(
        &self,
        id: u64,
        serial: u64,
        phase: &mut AuxPhase,
        next: AuxPhase,
    ) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.generation != id {
            return false;
        }
        let Some(active) = state.auxiliary.as_mut().filter(|aux| aux.serial == serial) else {
            return false;
        };
        *phase = next;
        active.wait_generation = next.cleanup_after_attempt().then_some(id);
        true
    }
    pub fn retire_aux(&self, serial: u64) {
        let mut state = self.0.lock().unwrap();
        if state
            .auxiliary
            .as_ref()
            .is_some_and(|aux| aux.serial == serial)
        {
            state.auxiliary = None;
        }
    }
    // Validate, consume the token and cancel only its own wait attempt in
    // one critical section. A delayed callback cannot cancel a replacement.
    pub fn close_aux(&self, serial: u64) -> Option<u64> {
        let mut state = self.0.lock().unwrap();
        let active = state
            .auxiliary
            .as_ref()
            .filter(|aux| aux.serial == serial)?;
        if active.wait_generation == Some(state.generation) {
            state.generation += 1;
        }
        state.auxiliary = None;
        Some(state.generation)
    }
    pub fn run<T>(&self, id: u64, action: impl FnOnce() -> T) -> Option<T> {
        let current = self.0.lock().unwrap();
        if current.generation == id {
            Some(action())
        } else {
            None
        }
    }
}
fn host_capabilities(surface: &str, picker: bool, autostart: bool) -> serde_json::Value {
    serde_json::json!({
        (crate::capabilities::HOST_CLI_LAUNCHER.trim_start_matches("host.")): surface == "settings",
        (crate::capabilities::HOST_SERVICE_LIFECYCLE.trim_start_matches("host.")): surface == "settings",
        (crate::capabilities::HOST_SERVICE_UPDATE_ALL.trim_start_matches("host.")): surface == "settings",
        (crate::capabilities::HOST_AUTOSTART.trim_start_matches("host.")): surface == "settings" && autostart,
        (crate::capabilities::HOST_DIRECTORY_PICKER.trim_start_matches("host.")): surface == "main" && picker,
        (crate::capabilities::HOST_SETTINGS_SECTION_ANCHOR.trim_start_matches("host.")): surface == "main"
    })
}

pub fn script(
    origin: &str,
    token: &str,
    scope: &str,
    surface: &str,
    modern: bool,
    shell_hint: Option<&str>,
    service_result: Option<&str>,
    settings_section: Option<&str>,
) -> String {
    let mut grant = if modern {
        serde_json::json!({
            "token": token,
            "scope": scope,
            "surface": surface,
            "gui_update": crate::bootstrap::hint(),
            "gui_version": env!("QBASE_GUI_VERSION"),
            "runtime_location": crate::platform::runtime_location(),
            "host_capabilities": host_capabilities(
                surface,
                crate::platform::picker::is_supported(),
                crate::platform::autostart::is_supported()
            )
        })
    } else {
        serde_json::json!(token)
    };
    if modern && surface == "settings" {
        if let Some(section @ ("about" | "cli")) = settings_section {
            grant["settings_section"] = serde_json::json!(section);
        }
        if let Some(result @ ("restart" | "update_core" | "update_all_gui_failed" | "update_all_gui_alternate_or_mounted_running" | "update_all_gui_target_missing" | "update_all_gui_version_mismatch" | "update_all_gui_duplicate_app" | "failed")) =
            service_result
        {
            grant["service_result"] = serde_json::json!(result);
        }
    }
    if modern && surface == "main" {
        if let Some(hint @ ("welcome" | "workspace")) = shell_hint {
            grant["shell_hint"] = serde_json::json!(hint);
        }
    }
    format!(
        r#"if(window===window.top && location.href==="{origin}/" && performance.getEntriesByType("navigation")[0]?.type!=="reload"){{window.qbaseSession={grant}}}"#
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn surface_limits_hold_even_when_both_features_are_supported() {
        for (surface, picker, autostart) in [
            ("main", true, false),
            ("settings", false, true),
            ("unknown", false, false),
        ] {
            assert_eq!(
                host_capabilities(surface, true, true),
                serde_json::json!({"directory_picker": picker, "autostart": autostart, "cli_launcher": autostart, "service_lifecycle": autostart, "service_update_all": surface == "settings", "settings_section_anchor": surface == "main"})
            );
        }
    }

    #[test]
    fn injection_is_scoped_and_legacy_safe() {
        for modern in [false, true] {
            for surface in ["main", "settings"] {
                let js = script(
                    "http://127.0.0.1:1",
                    "secret",
                    "read",
                    surface,
                    modern,
                    Some("welcome"),
                    Some("restart"),
                    None,
                );
                assert_eq!(
                    js.contains(&format!(r#""gui_version":"{}""#, env!("QBASE_GUI_VERSION"))),
                    modern
                );
                assert_eq!(
                    js.contains("service_result"),
                    modern && surface == "settings"
                );
                assert_eq!(
                    js.contains(r#""cli_launcher":true"#),
                    modern && surface == "settings"
                );
                assert_eq!(
                    js.contains(r#""service_lifecycle":true"#),
                    modern && surface == "settings"
                );
                assert_eq!(js.contains("shell_hint"), modern && surface == "main");
                for hint in [None, Some("unknown")] {
                    let grant = script(
                        "origin", "secret", "read", surface, modern, hint, None, None,
                    );
                    assert!(!grant.contains("shell_hint"));
                }
                assert!(js.contains("window===window.top"));
                assert!(js.contains(r#"location.href==="http://127.0.0.1:1/""#));
                assert!(js.contains(r#"type!=="reload""#));
                assert_eq!(js.contains(r#"qbaseSession="secret""#), !modern);
                assert_eq!(js.contains(r#""scope":"read""#), modern);
                assert_eq!(js.contains(r#""token":"secret""#), modern);
                assert_eq!(js.contains(&format!(r#""surface":"{surface}""#)), modern);
                assert_eq!(js.contains(r#""host_capabilities""#), modern);
                assert_eq!(
                    js.contains(r#""directory_picker":true"#),
                    modern && surface == "main" && crate::platform::picker::is_supported()
                );
                assert_eq!(
                    js.contains(r#""autostart":true"#),
                    modern && surface == "settings" && crate::platform::autostart::is_supported()
                );
            }
        }
    }

    #[test]
    fn update_all_gui_failure_is_a_settings_only_result() {
        let settings = script(
            "origin",
            "token",
            "read",
            "settings",
            true,
            None,
            Some("update_all_gui_failed"),
            None,
        );
        assert!(settings.contains(r#""service_result":"update_all_gui_failed""#));
        assert!(settings.contains(r#""service_update_all":true"#));
        let main = script(
            "origin",
            "token",
            "read",
            "main",
            true,
            None,
            Some("update_all_gui_failed"),
            None,
        );
        assert!(!main.contains("service_result"));
        assert!(!main.contains(r#""service_update_all":true"#));
    }

    #[test]
    fn settings_section_grant_is_modern_settings_only_and_allowlisted() {
        for (surface, modern, section, expected) in [
            ("settings", true, Some("about"), true),
            ("settings", true, Some("cli"), true),
            ("settings", true, Some("other"), false),
            ("main", true, Some("about"), false),
            ("settings", false, Some("about"), false),
        ] {
            let js = script(
                "origin", "token", "read", surface, modern, None, None, section,
            );
            assert_eq!(
                js.contains(r#""settings_section":"about""#)
                    || js.contains(r#""settings_section":"cli""#),
                expected
            );
        }
    }
    #[test]
    fn close_invalidates_pending_work() {
        let gate = Gate::default();
        let pending = gate.generation();
        gate.clone().cancel();
        assert_eq!(gate.run(pending, || panic!("late spawn")), None::<()>);
        assert_eq!(gate.run(gate.generation(), || 42), Some(42));
    }

    #[test]
    fn retry_source_survives_until_handoff_or_attempt_cleanup() {
        let gate = Gate::default();
        assert!(gate.activate_aux(0, 7, false));
        let mut phase = AuxPhase::Idle;
        assert!(gate.bind_aux_attempt(0, 7, &mut phase, AuxPhase::Retrying));
        assert!(phase.cleanup_after_attempt());
        for business in [false, true] {
            assert_eq!(
                should_show_wait_window(
                    false,
                    false,
                    phase == AuxPhase::Waiting,
                    business,
                    WAIT_WINDOW_DELAY
                ),
                !business
            );
        }
        // Missing launcher: keep the install window without cancelling later attempts.
        assert!(gate.bind_aux_attempt(0, 7, &mut phase, AuxPhase::Idle));
        assert!(!phase.cleanup_after_attempt());
        assert_eq!(gate.close_aux(7), Some(0));
        assert!(!gate.bind_aux_attempt(0, 7, &mut phase, AuxPhase::Retrying));
    }

    #[test]
    fn close_during_retry_cancels_only_before_handoff() {
        for replaced in [false, true] {
            let gate = Gate::default();
            let mut phase = AuxPhase::Idle;
            assert!(gate.activate_aux(0, 1, false));
            assert!(gate.bind_aux_attempt(0, 1, &mut phase, AuxPhase::Retrying));
            if replaced {
                gate.retire_aux(1);
                assert!(gate.activate_aux(0, 2, true));
                assert_eq!(gate.close_aux(1), None);
                assert_eq!(gate.generation(), 0);
                assert_eq!(gate.close_aux(2), Some(1));
            } else {
                assert_eq!(gate.close_aux(1), Some(1));
                assert!(!gate.activate_aux(0, 2, true));
            }
        }
    }

    #[test]
    fn wait_window_waits_for_delay_and_respects_context() {
        assert!(!should_show_wait_window(
            false,
            false,
            false,
            false,
            Duration::ZERO
        ));
        assert!(!should_show_wait_window(
            false,
            false,
            false,
            false,
            WAIT_WINDOW_DELAY - Duration::from_millis(1)
        ));
        assert!(should_show_wait_window(
            false,
            false,
            false,
            false,
            WAIT_WINDOW_DELAY
        ));
        assert!(should_show_wait_window(
            false,
            false,
            false,
            false,
            WAIT_WINDOW_DELAY + Duration::from_millis(150)
        ));
        assert!(!should_show_wait_window(
            true,
            false,
            false,
            false,
            WAIT_WINDOW_DELAY
        ));
        assert!(!should_show_wait_window(
            false,
            true,
            false,
            false,
            WAIT_WINDOW_DELAY
        ));
        assert!(!should_show_wait_window(
            false,
            false,
            true,
            false,
            WAIT_WINDOW_DELAY
        ));
        assert!(!should_show_wait_window(
            false,
            false,
            false,
            true,
            WAIT_WINDOW_DELAY
        ));
    }

    #[test]
    fn aux_window_uses_compact_explicit_sizes() {
        assert_eq!(aux_window_size("install.html"), (520.0, 332.0));
        assert_eq!(aux_window_size("upgrade.html"), (520.0, 441.0));
        assert_eq!(aux_window_size("wait.html"), (520.0, 252.0));
        assert_eq!(aux_window_size("retry.html"), (520.0, 441.0));
    }

    #[test]
    fn close_label_matching_ignores_retired_windows() {
        assert!(label_matches(Some("aux-1"), "aux-1"));
        assert!(!label_matches(Some("aux-2"), "aux-1"));
        assert!(!label_matches(None, "aux-1"));
        assert!(label_matches(Some("main-2"), "main-2"));
        assert!(!label_matches(Some("main-2"), "main-1"));
    }

    #[test]
    fn handoff_rolls_back_on_cancel_or_show_failure() {
        let gate = Gate::default();
        let attempt = gate.generation();

        assert!(should_commit_handoff(gate.generation(), attempt, true));
        assert!(!should_commit_handoff(gate.generation(), attempt, false));

        gate.cancel();
        assert!(!should_commit_handoff(gate.generation(), attempt, true));
        assert!(!should_commit_handoff(gate.generation(), attempt, false));
    }

    #[test]
    fn reconnect_for_cancelled_attempt_is_dropped_while_cleanup_still_runs() {
        let gate = Gate::default();
        let attempt = gate.generation();

        // Active attempt processes its own reconnect.
        assert!(should_process_attempt(gate.generation(), attempt, false));

        // After user cancel, reconnect bound to original attempt id is ignored,
        // while non-cancelling Close cleanup still runs for exact-label rollback.
        gate.cancel();
        assert!(!should_process_attempt(gate.generation(), attempt, false));
        assert!(should_process_attempt(gate.generation(), attempt, true));
        assert!(label_matches(Some("main-2"), "main-2"));
        assert!(!label_matches(Some("main-3"), "main-2"));
    }
}
