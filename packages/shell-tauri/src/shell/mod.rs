mod lifecycle;
#[cfg(feature = "desktop")]
mod recovery;
#[cfg(feature = "desktop")]
mod service;
#[cfg(feature = "desktop")]
mod session;
pub(crate) mod tray_menu;
mod window_sizing;
#[cfg(feature = "desktop")]
mod windows;

#[cfg(feature = "desktop")]
use self::{recovery::Recovery, session::*, windows::*};
#[cfg(feature = "desktop")]
use crate::platform::diagnostics::log;
#[cfg(feature = "desktop")]
use crate::shell::tray_menu::MenuMode;
#[cfg(feature = "desktop")]
use crate::{
    bootstrap::InstallProgress,
    daemon::client::{self as daemon, State},
    daemon::keepalive::{
        decide_auto_reconnect, is_update_in_progress, AutoReconnectDecision, KeepaliveAction,
        KeepalivePolicy, KeepaliveProbe, KEEPALIVE_POLL_INTERVAL,
    },
    platform::paths,
    shell::lifecycle::AuxPhase,
};
#[cfg(feature = "desktop")]
use std::{
    sync::{
        atomic::Ordering,
        mpsc::{self, Receiver},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
#[cfg(feature = "desktop")]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
#[cfg(feature = "desktop")]
use tauri::{tray::TrayIconBuilder, Manager, WebviewWindow};

#[cfg(feature = "desktop")]
fn preferred_theme(dark: Option<bool>) -> Option<tauri::Theme> {
    dark.map(|value| {
        if value {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }
    })
}

#[cfg(feature = "desktop")]
fn parse_window_theme(body: &serde_json::Value) -> Option<&'static str> {
    let args = body.as_object()?;
    if args.len() != 1 {
        return None;
    }
    match args.get("theme")?.as_str()? {
        "system" => Some("system"),
        "light" => Some("light"),
        "dark" => Some("dark"),
        _ => None,
    }
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn window_theme_parser_requires_exact_enum_object() {
    use serde_json::json;
    for (value, expected) in [("system", "system"), ("light", "light"), ("dark", "dark")] {
        assert_eq!(parse_window_theme(&json!({"theme": value})), Some(expected));
    }
    for value in [
        json!({}),
        json!({"theme":"auto"}),
        json!({"theme":null}),
        json!({"theme":"dark","extra":true}),
        json!([]),
    ] {
        assert_eq!(parse_window_theme(&value), None);
    }
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn window_theme_trust_is_limited_to_active_labels_and_origins() {
    let main = MainTrust::default();
    main.0
        .lock()
        .unwrap()
        .authorize("main-7".into(), "http://127.0.0.1:3456".into());
    let settings = SettingsTrust::default();
    *settings.0.lock().unwrap() = Some((
        "settings-8".into(),
        "http://127.0.0.1:3456".into(),
        "instance".into(),
    ));
    assert!(trusted_theme_window(
        "main-7",
        "http://127.0.0.1:3456/",
        &main,
        &settings
    ));
    assert!(trusted_theme_window(
        "settings-8",
        "http://127.0.0.1:3456/",
        &main,
        &settings
    ));
    assert!(trusted_theme_window(
        "settings-8",
        "http://127.0.0.1:3456/#/settings",
        &main,
        &settings
    ));
    assert!(!trusted_theme_window(
        "main-9",
        "http://127.0.0.1:3456/",
        &main,
        &settings
    ));
    assert!(!trusted_theme_window(
        "settings-8",
        "http://127.0.0.1:3456/evil",
        &main,
        &settings
    ));
    assert!(!trusted_theme_window(
        "settings-8",
        "http://127.0.0.1:3457/#/settings",
        &main,
        &settings
    ));
}

#[cfg(feature = "desktop")]
fn trusted_theme_window(
    label: &str,
    url: &str,
    main: &MainTrust,
    settings: &SettingsTrust,
) -> bool {
    if label.starts_with("main-") {
        return main.0.lock().unwrap().check(label, url).is_some();
    }
    if label.starts_with("settings-") {
        let active = settings.0.lock().unwrap();
        return active.as_ref().is_some_and(|(l, origin, _)| {
            l == label && url.split('#').next().unwrap_or("") == format!("{origin}/")
        });
    }
    false
}

#[cfg(feature = "desktop")]
fn empty_object_args(body: &serde_json::Value) -> bool {
    body.as_object().is_some_and(|args| args.is_empty())
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn foreground_yield_requires_exact_empty_object() {
    use serde_json::json;
    for value in [json!({}), json!([]), json!(null), json!({"extra": true})] {
        assert_eq!(empty_object_args(&value), value == json!({}));
    }
}

/// Hand off the foreground lock to an external GUI launcher (runtime-and-ipc.md §9.2).
#[cfg(feature = "desktop")]
#[tauri::command(rename_all = "snake_case")]
fn yield_foreground(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    main: tauri::State<'_, MainTrust>,
    settings: tauri::State<'_, SettingsTrust>,
) -> Result<(), &'static str> {
    if !matches!(request.body(), tauri::ipc::InvokeBody::Json(body) if empty_object_args(body)) {
        return Err("unexpected foreground arguments");
    }
    let url = window.url().map_err(|_| "invalid window")?;
    if !trusted_theme_window(window.label(), url.as_str(), &main, &settings) {
        return Err("untrusted window");
    }
    if window.is_focused().unwrap_or(false) {
        crate::platform::allow_external_foreground();
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn set_window_theme(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    main: tauri::State<'_, MainTrust>,
    settings: tauri::State<'_, SettingsTrust>,
    theme: String,
) -> Result<(), &'static str> {
    let parsed = match request.body() {
        tauri::ipc::InvokeBody::Json(body) => parse_window_theme(body),
        _ => None,
    }
    .ok_or("invalid theme arguments")?;
    if parsed != theme {
        return Err("invalid theme arguments");
    }
    let url = window.url().map_err(|_| "invalid window")?;
    if !trusted_theme_window(window.label(), url.as_str(), &main, &settings) {
        return Err("untrusted window");
    }
    let native = match parsed {
        "system" => None,
        "light" => Some(tauri::Theme::Light),
        _ => Some(tauri::Theme::Dark),
    };
    let app = window.app_handle();
    app.set_theme(native);
    for webview in app.webview_windows().values() {
        webview
            .set_theme(native)
            .map_err(|_| "theme update failed")?;
        let is_dark = native
            .map(|t| t == tauri::Theme::Dark)
            .unwrap_or_else(|| matches!(webview.theme(), Ok(tauri::Theme::Dark)));
        webview
            .set_background_color(Some(crate::shell::windows::window_background(is_dark)))
            .map_err(|_| "theme update failed")?;
    }
    Ok(())
}

#[cfg(feature = "desktop")]
const TRAY_MENU_REFRESH_INTERVAL: Duration = Duration::from_secs(15);

#[cfg(feature = "desktop")]
fn tray_interaction_due(mode: MenuMode, user_stopped: bool, elapsed: Duration) -> bool {
    mode == MenuMode::Normal && !user_stopped && elapsed >= Duration::from_secs(1)
}

#[cfg(feature = "desktop")]
fn tray_event_action(windows: bool, mode: MenuMode, event: &TrayIconEvent) -> Option<Event> {
    match (windows, event) {
        (
            true,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            },
        ) => Some(if mode == MenuMode::UpgradeRequired {
            Event::Guide
        } else {
            Event::Open(Surface::Main)
        }),
        (
            true,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Down,
                ..
            },
        ) => None,
        (true, TrayIconEvent::Enter { .. })
        | (
            true,
            TrayIconEvent::Click {
                button: MouseButton::Right,
                ..
            },
        ) => Some(Event::RefreshTray),
        (false, TrayIconEvent::Enter { .. } | TrayIconEvent::Click { .. }) => {
            Some(Event::RefreshTray)
        }
        _ => None,
    }
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn tray_event_actions_follow_platform_interaction_contract() {
    use tauri::PhysicalPosition;
    let click = |button, button_state| TrayIconEvent::Click {
        id: "main".into(),
        position: PhysicalPosition::new(0.0, 0.0),
        rect: tauri::Rect {
            position: tauri::Position::Physical(PhysicalPosition::new(0, 0)),
            size: tauri::Size::Physical(tauri::PhysicalSize::new(16, 16)),
        },
        button,
        button_state,
    };
    let enter = TrayIconEvent::Enter {
        id: "main".into(),
        position: PhysicalPosition::new(0.0, 0.0),
        rect: tauri::Rect {
            position: tauri::Position::Physical(PhysicalPosition::new(0, 0)),
            size: tauri::Size::Physical(tauri::PhysicalSize::new(16, 16)),
        },
    };
    assert!(matches!(
        tray_event_action(
            true,
            MenuMode::Normal,
            &click(MouseButton::Left, MouseButtonState::Up)
        ),
        Some(Event::Open(Surface::Main))
    ));
    assert!(matches!(
        tray_event_action(
            true,
            MenuMode::UpgradeRequired,
            &click(MouseButton::Left, MouseButtonState::Up)
        ),
        Some(Event::Guide)
    ));
    assert!(tray_event_action(
        true,
        MenuMode::Normal,
        &click(MouseButton::Left, MouseButtonState::Down)
    )
    .is_none());
    assert!(matches!(
        tray_event_action(
            true,
            MenuMode::Normal,
            &click(MouseButton::Right, MouseButtonState::Up)
        ),
        Some(Event::RefreshTray)
    ));
    assert!(matches!(
        tray_event_action(true, MenuMode::Normal, &enter),
        Some(Event::RefreshTray)
    ));
    for event in [
        click(MouseButton::Left, MouseButtonState::Up),
        click(MouseButton::Left, MouseButtonState::Down),
        click(MouseButton::Right, MouseButtonState::Up),
    ] {
        assert!(matches!(
            tray_event_action(false, MenuMode::Normal, &event),
            Some(Event::RefreshTray)
        ));
    }
    assert!(matches!(
        tray_event_action(false, MenuMode::Normal, &enter),
        Some(Event::RefreshTray)
    ));
}

#[cfg(feature = "desktop")]
#[test]
fn tray_interactions_respect_throttle_and_connection_state() {
    let interval = Duration::from_secs(1);
    assert!(!tray_interaction_due(
        MenuMode::Normal,
        false,
        Duration::from_millis(999)
    ));
    assert!(tray_interaction_due(MenuMode::Normal, false, interval));
    assert!(!tray_interaction_due(MenuMode::Normal, true, interval));
    assert!(!tray_interaction_due(
        MenuMode::UpgradeRequired,
        false,
        interval
    ));
}

#[cfg(feature = "desktop")]
#[tauri::command(rename_all = "snake_case")]
async fn pick_vault_directory(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    trust: tauri::State<'_, MainTrust>,
) -> Result<Option<String>, String> {
    if !matches!(request.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|args| args.is_empty()))
    {
        return Err("unexpected directory picker arguments".into());
    }
    let url = window.url().map_err(|_| "invalid window")?;
    let expected_gen = trust
        .0
        .lock()
        .unwrap()
        .check(window.label(), url.as_str())
        .ok_or_else(|| "untrusted window".to_string())?;
    let picked = crate::platform::picker::pick_vault_directory().await?;
    let after_url = window.url().map_err(|_| "invalid window")?;
    if !trust
        .0
        .lock()
        .unwrap()
        .check_generation(expected_gen, window.label(), after_url.as_str())
    {
        return Err("untrusted window".into());
    }
    Ok(picked)
}

#[cfg(feature = "desktop")]
#[tauri::command(rename_all = "snake_case")]
fn get_autostart_status(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    trust: tauri::State<'_, SettingsTrust>,
) -> Result<serde_json::Value, String> {
    if !matches!(request.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|args| args.is_empty()))
    {
        return Err("unexpected autostart arguments".into());
    }
    let url = window.url().map_err(|_| "invalid window")?;
    let active = trust.0.lock().unwrap().clone();
    let active_ref = active.as_ref().map(|(l, o, _)| (l.as_str(), o.as_str()));
    if !crate::platform::autostart::trusted_settings_window(
        active_ref,
        window.label(),
        url.as_str(),
    ) {
        return Err("untrusted window".into());
    }
    Ok(crate::platform::autostart::status().to_json())
}

#[cfg(feature = "desktop")]
#[tauri::command(rename_all = "snake_case")]
fn set_autostart_enabled(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    trust: tauri::State<'_, SettingsTrust>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    if !matches!(request.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|args| args.len() == 1 && args.get("enabled").is_some_and(|b| b.is_boolean())))
    {
        return Err("unexpected autostart arguments".into());
    }
    let url = window.url().map_err(|_| "invalid window")?;
    let active = trust.0.lock().unwrap().clone();
    let active_ref = active.as_ref().map(|(l, o, _)| (l.as_str(), o.as_str()));
    if !crate::platform::autostart::trusted_settings_window(
        active_ref,
        window.label(),
        url.as_str(),
    ) {
        return Err("untrusted window".into());
    }
    crate::platform::autostart::set_enabled(enabled)
        .inspect_err(|_| log("ERROR", "autostart", "toggle_failed"))
        .map(|s| s.to_json())
}

#[cfg(feature = "desktop")]
fn installer_args(
    body: &serde_json::Value,
) -> Result<(&str, Option<tauri::ipc::JavaScriptChannelId>), InstallProgress> {
    let invalid = InstallProgress::REJECTED;
    let args = body.as_object().ok_or(invalid)?;
    if args.keys().any(|k| k != "channel" && k != "progress") {
        return Err(invalid);
    }
    let channel = body["channel"].as_str().ok_or(invalid)?;
    crate::bootstrap::validate_channel(channel)?;
    let progress = args
        .get("progress")
        .map(|id| id.as_str().ok_or(invalid)?.parse().map_err(|_| invalid))
        .transpose()?;
    Ok((channel, progress))
}

#[cfg(feature = "desktop")]
#[test]
fn installer_only_accepts_channel_and_optional_callback() {
    use serde_json::json;
    assert!(matches!(
        installer_args(&json!({"channel":"preview"})),
        Ok(("preview", None))
    ));
    assert!(matches!(
        installer_args(&json!({"channel":"canary","progress":"__CHANNEL__:7"})),
        Ok(("canary", Some(_)))
    ));
    for invalid in [
        json!({"channel":"/private/file"}),
        json!({}),
        json!({"channel": null}),
        json!({"channel": 7}),
    ] {
        assert!(installer_args(&invalid).is_err());
    }
    for extra in [
        json!({"progress":null}),
        json!({"progress":"7"}),
        json!({"extra":1}),
    ] {
        let mut body = extra;
        body["channel"] = json!("preview");
        assert!(installer_args(&body).is_err());
    }
}

#[cfg(feature = "desktop")]
#[tauri::command(rename_all = "snake_case")]
async fn bootstrap_managed_core(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), tauri::ipc::InvokeError> {
    let rejected = InstallProgress::REJECTED;
    let url = window.url().map_err(|_| rejected)?;
    if !crate::bootstrap::trusted(window.label(), url.as_str()) {
        return Err(rejected.into());
    }
    let tauri::ipc::InvokeBody::Json(body) = request.body() else {
        return Err(rejected.into());
    };
    let (channel, progress) = installer_args(body)?;
    let channel = channel.to_owned();
    let progress = progress.map(|id| id.channel_on::<_, InstallProgress>(window.as_ref().clone()));
    tauri::async_runtime::spawn_blocking(move || {
        crate::bootstrap::install(&channel, |event| {
            if let Some(sink) = &progress {
                // Closing the page must not interrupt publication or rollback.
                let _ = sink.send(event);
            }
        })
    })
    .await
    // A lost worker has no authoritative stage. Let the page keep its last snapshot.
    .map_err(|_| serde_json::json!({"code": "interrupted"}))?
    .map_err(Into::into)
}

#[cfg(feature = "desktop")]
impl Shell {
    fn worker(mut self, rx: Receiver<(u64, Event)>) {
        let mut yielded_update = false;
        loop {
            let id = self.control.gate.generation();
            let timeout = self
                .keepalive
                .next_wakeup(Instant::now())
                .map(|d| d.min(Duration::from_secs(2)))
                .unwrap_or(Duration::from_secs(2));
            match rx.recv_timeout(timeout) {
                Ok((id, event)) if self.control.process_event(id, &event) => {
                    match event {
                        Event::Maintenance(job) => self.maintenance(job),
                        Event::UpdateSwapping => self.update_swapping(),
                        Event::UpdateFinished(done) => self.update_finished(done),
                        Event::ReopenSurface(surface, label) => self.reopen_surface(surface, label),
                        Event::RestoreSurface(surface, label) => {
                            self.restore_surface(id, surface, label)
                        }
                        Event::ServiceResultShown(label) => {
                            service::consume_notice(
                                &mut self.service_result,
                                self.settings.window.as_ref().map(|w| w.label()),
                                &label,
                            );
                        }
                        Event::SettingsPageLoaded(label) => {
                            let current = self.settings.window.as_ref();
                            if current.is_some_and(|window| window.label() == label) {
                                self.settings_page_loaded = Some(label.clone());
                                if let Some(section) = take_pending_settings_section(
                                    &label,
                                    self.settings_page_loaded.as_deref(),
                                    &mut self.pending_settings_section,
                                ) {
                                    if let Some(window) = current {
                                        let _ = window.eval(settings_section_eval_script(section));
                                    }
                                }
                            }
                        }
                        Event::Guide | Event::Open(_) | Event::OpenSettings(_)
                            if !self.control.allows_connection() =>
                        {
                            self.show_page("upgrade.html");
                        }
                        Event::Open(surface) if self.updating => {
                            if let Some(w) = &self.slot(surface).window {
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            } else {
                                self.status("正在更新，请稍后打开");
                            }
                        }
                        Event::OpenSettings(section) if self.updating => {
                            if let Some(w) = &self.settings.window {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            } else {
                                self.status("正在更新，请稍后打开");
                            }
                            let _ = section;
                        }
                        Event::OpenSettings(section) => {
                            let valid = self.settings.window.is_some()
                                && self.settings.session.is_some()
                                && self.probe(true).is_some_and(|state| matches!(state, State::Running(d) if self.settings.session.as_ref().is_some_and(|s| d.current(s))));
                            if valid {
                                if let Some(w) = &self.settings.window {
                                    let _ = w.unminimize();
                                    let _ = w.show();
                                    let _ = w.set_focus();
                                    if let Some(section) = section {
                                        if settings_page_is_loaded(
                                            w.label(),
                                            self.settings_page_loaded.as_deref(),
                                        ) {
                                            let _ = w.eval(settings_section_eval_script(section));
                                        } else {
                                            self.pending_settings_section = Some(section);
                                        }
                                    }
                                }
                            } else {
                                self.pending_settings_section = section;
                                self.connect(id, Event::Open(Surface::Settings));
                            }
                        }
                        Event::Browser if self.updating => self.status("正在更新，请稍后打开"),
                        Event::Recover(source, action) => {
                            let Some(aux) = self.aux.as_mut().filter(|aux| aux.serial == source)
                            else {
                                continue;
                            };
                            match action {
                                Recovery::OpenLogs => {
                                    if crate::platform::diagnostics::open_logs().is_err() {
                                        log("WARN", "recovery", "open_logs_failed");
                                    }
                                }
                                Recovery::Repair => self.show_aux(id, "install.html"),
                                Recovery::Website => {
                                    let _ = open::that_detached("https://qbase.zgq.me/");
                                }
                                Recovery::Retry => {
                                    if !self.control.gate.bind_aux_attempt(
                                        id,
                                        source,
                                        &mut aux.phase,
                                        AuxPhase::Retrying,
                                    ) {
                                        continue;
                                    }
                                    if self.control.upgrading.swap(false, Ordering::SeqCst) {
                                        self.apply_tray_menu(None);
                                    }
                                    self.connect(id, Event::Open(Surface::Main));
                                }
                            }
                        }
                        ref event if self.control.exit_desktop_only(event) => {
                            self.destroy_all();
                            self.app.exit(0);
                            return;
                        }
                        Event::Guide => {}
                        Event::QuitForUpdate(transaction_id, reply) => {
                            let mut closed = false;
                            let (has_parked, reopen_main, reopen_settings) = {
                                let recovery = self.control.recovery.lock().unwrap();
                                let parked = |surface| {
                                    self.maintenance_reopen.iter().any(|(parked_surface, label)| {
                                        *parked_surface == surface
                                            && recovery.parked.contains(label)
                                            && !recovery.closing(label)
                                    })
                                };
                                let live = |surface| {
                                    self.slot(surface).window.as_ref().is_some_and(|window| {
                                        !recovery.closing(window.label())
                                    })
                                };
                                let has_parked = self
                                    .maintenance_reopen
                                    .iter()
                                    .any(|(_, label)| recovery.parked.contains(label));
                                (
                                    has_parked,
                                    live(Surface::Main) || parked(Surface::Main),
                                    live(Surface::Settings) || parked(Surface::Settings),
                                )
                            };
                            let update_all_gui_phase = self
                                .control
                                .update_all_gui_phase
                                .load(Ordering::SeqCst);
                            let handoff_path = if update_all_gui_phase {
                                match service::update_all_handoff_path() {
                                    Ok(path) => {
                                        let handoff = service::UpdateAllHandoff {
                                            schema_version: 1,
                                            transaction_id: transaction_id.clone(),
                                            reopen_main,
                                            reopen_settings,
                                        };
                                        if let Err(error) =
                                            service::write_update_all_handoff(&path, &handoff)
                                        {
                                            log(
                                                "ERROR",
                                                "update",
                                                &format!(
                                                    "handoff_write_failed code={}",
                                                    crate::platform::diagnostics::reason(&error)
                                                ),
                                            );
                                            let _ = reply.send(crate::daemon::control::Response {
                                                window: reopen_main || reopen_settings,
                                                revoked: false,
                                                upgrading: !self.control.allows_connection(),
                                            });
                                            continue;
                                        }
                                        Some(path)
                                    }
                                    Err(error) => {
                                        log(
                                            "ERROR",
                                            "update",
                                            &format!(
                                                "handoff_path_failed code={}",
                                                crate::platform::diagnostics::reason(&error)
                                            ),
                                        );
                                        let _ = reply.send(crate::daemon::control::Response {
                                            window: reopen_main || reopen_settings,
                                            revoked: false,
                                            upgrading: !self.control.allows_connection(),
                                        });
                                        continue;
                                    }
                                }
                            } else {
                                None
                            };
                            let mut active =
                                [self.main.session.take(), self.settings.session.take()];
                            if self.control.clone().quit_for_update(
                                reply,
                                &mut active,
                                has_parked,
                                || {
                                    closed = true;
                                    self.destroy_all();
                                },
                            ) {
                                return;
                            }
                            if let Some(path) = handoff_path {
                                service::clear_update_all_handoff(&path);
                            }
                            self.maintenance_reopen.clear();
                            self.control.recovery.lock().unwrap().parked.clear();
                            if !closed {
                                // A partial failure must not leave an authorized window
                                // whose session has already been revoked.
                                for (surface, session) in
                                    [Surface::Main, Surface::Settings].into_iter().zip(active)
                                {
                                    if session.is_none() && self.slot(surface).window.is_some() {
                                        self.destroy_surface(surface);
                                    } else {
                                        self.slot_mut(surface).session = session;
                                    }
                                }
                            }
                        }
                        Event::Close(WindowTarget::Surface(surface, label)) => {
                            self.control.recovery.lock().unwrap().closed(&label);
                            self.maintenance_reopen
                                .retain(|(parked_surface, parked_label)| {
                                    !(*parked_surface == surface && parked_label == &label)
                                });
                            self.destroy_surface_matching(surface, &label);
                            self.refresh_tray_menu_if_running();
                        }
                        Event::Close(WindowTarget::Aux(serial)) => {
                            self.destroy_aux_matching(serial)
                        }
                        Event::RefreshTray => {
                            if tray_interaction_due(
                                self.control.mode(),
                                self.keepalive.is_user_stopped(),
                                self.last_tray_menu_refresh.elapsed(),
                            ) {
                                self.refresh_tray_menu_if_running();
                            }
                        }
                        Event::TrayAction(action_id) if self.control.allows_connection() => {
                            self.handle_tray_action(&action_id)
                        }
                        Event::Quit if self.updating => {
                            // Never race the updater's own shutdown/start sequence.
                            self.destroy_all();
                            self.app.exit(0);
                            return;
                        }
                        Event::Quit => {
                            // A protocol change may precede the next monitor tick.
                            if (self.starting.is_some()
                                || self.main.session.is_some()
                                || self.settings.session.is_some())
                                && !is_update_in_progress(&paths::managed())
                                && daemon::probe().incompatible()
                            {
                                for surface in [Surface::Main, Surface::Settings] {
                                    self.retire(surface, false);
                                }
                                self.destroy_all();
                                self.app.exit(0);
                                return;
                            }
                            self.destroy_all();
                            // A just-spawned launcher may not have published daemon.json yet.
                            if let Some(child) = self.starting.as_mut() {
                                if !matches!(child.try_wait(), Ok(Some(_))) {
                                    self.status("服务正在启动，请稍后重试退出");
                                    continue;
                                }
                                self.starting = None;
                            }
                            if daemon::quit() {
                                self.app.exit(0);
                                return;
                            }
                            self.status("服务忙或身份未确认，请稍后重试退出");
                        }
                        Event::Open(surface) if self.control.allows_connection() => {
                            if surface == Surface::Settings {
                                self.pending_settings_section = None;
                            }
                            self.connect(id, Event::Open(surface));
                        }
                        event if self.control.allows_connection() => self.connect(id, event),
                        _ => {}
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let due_for_retry = self.keepalive.consume_expired(Instant::now());
                    #[cfg(target_os = "windows")]
                    if let Some(light) = windows_taskbar_uses_light_theme() {
                        if light != self.windows_light_tray {
                            if let Some(tray) = self.app.tray_by_id("main") {
                                let icon = if light {
                                    tauri::include_image!("assets/icons/tray-icon-dark.png")
                                } else {
                                    tauri::include_image!("assets/icons/tray-icon-light.png")
                                };
                                if tray.set_icon(Some(icon)).is_ok() {
                                    self.windows_light_tray = light;
                                }
                            }
                        }
                    }
                    self.reap_starting();
                    if !self.control.allows_connection() {
                        self.apply_tray_menu(None);
                        continue;
                    }
                    // Mandatory Yield #1: check update activity BEFORE any daemon::probe()
                    // so we never contend on daemon.lock.sqlite during qbase update.
                    if is_update_in_progress(&paths::managed()) {
                        if !yielded_update {
                            log("INFO", "keepalive", "yield_update_lock");
                            yielded_update = true;
                        }
                        self.main_trust.0.lock().unwrap().revoke();
                        *self.settings_trust.0.lock().unwrap() = None;
                        self.keepalive_starting = None;
                        continue;
                    }
                    yielded_update = false;
                    // Wait for the completion receipt before a monitor reconnect
                    // can consume the old slot and lose a rollback notification.
                    if self.updating {
                        continue;
                    }
                    let has_sessions =
                        self.main.session.is_some() || self.settings.session.is_some();
                    if has_sessions {
                        let now = Instant::now();
                        let Some(state) = self.probe(false) else {
                            continue;
                        };
                        let probe = Self::probe_to_keepalive(&state);
                        if matches!(state, State::Unknown(daemon::Unknown::Draining)) {
                            self.main_trust.0.lock().unwrap().revoke();
                            *self.settings_trust.0.lock().unwrap() = None;
                        } else {
                            let mut reconnected = false;
                            for surface in [Surface::Main, Surface::Settings] {
                                let stale = self.slot(surface).session.as_ref().is_some_and(
                                    |s| !matches!(&state, State::Running(d) if d.current(s)),
                                );
                                if stale {
                                    match surface {
                                        Surface::Main => self.main_trust.0.lock().unwrap().revoke(),
                                        Surface::Settings => {
                                            *self.settings_trust.0.lock().unwrap() = None
                                        }
                                    }
                                    if self.active(id) {
                                        match decide_auto_reconnect(
                                            &mut self.keepalive,
                                            now,
                                            probe,
                                            false,
                                        ) {
                                            AutoReconnectDecision::ReconnectNow => {
                                                self.connect(id, Event::Reconnect(surface));
                                                reconnected = true;
                                            }
                                            AutoReconnectDecision::YieldUserStopped => {
                                                self.status("已停止（按需启动）");
                                            }
                                            AutoReconnectDecision::WaitForRecovery => {}
                                        }
                                    }
                                } else if let (Some(w), Some(s)) = (
                                    self.slot(surface).window.as_ref(),
                                    self.slot(surface).session.as_ref(),
                                ) {
                                    // Restore trust after an update yield when the original daemon
                                    // remained current (new generation still invalidates pre-yield pickers).
                                    match surface {
                                        Surface::Main => self
                                            .main_trust
                                            .0
                                            .lock()
                                            .unwrap()
                                            .ensure_authorized(w.label(), &s.origin),
                                        Surface::Settings => {
                                            let mut guard = self.settings_trust.0.lock().unwrap();
                                            if guard.is_none() {
                                                *guard = Some((
                                                    w.label().to_string(),
                                                    s.origin.clone(),
                                                    s.instance.clone(),
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                            if reconnected {
                                continue;
                            }
                        }
                    }
                    if self
                        .aux
                        .as_ref()
                        .is_some_and(|a| a.window.label() == "install")
                    {
                        continue;
                    }
                    self.poll_keepalive(due_for_retry);
                    if !is_update_in_progress(&paths::managed())
                        && !self.keepalive.is_user_stopped()
                        && self.last_tray_menu_refresh.elapsed() >= TRAY_MENU_REFRESH_INTERVAL
                    {
                        self.refresh_tray_menu_if_running();
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                _ => {}
            }
        }
    }
    fn poll_keepalive(&mut self, due_for_retry: bool) {
        let now = Instant::now();
        self.reap_starting();
        // Mandatory Yield #1: never call daemon::probe() or count failures while update is active.
        if is_update_in_progress(&paths::managed()) {
            self.keepalive_starting = None;
            return;
        }
        if let Some(started_at) = self.keepalive_starting {
            let Some(state) = self.probe(false) else {
                return;
            };
            if let State::Running(d) = state {
                let _ = crate::daemon::control::connected(d.instance());
                self.keepalive.observe_running(now);
                self.keepalive_starting = None;
                self.status("运行中");
                self.refresh_tray_menu_from(&d);
                return;
            }
            if matches!(state, State::Unknown(daemon::Unknown::Draining))
                || is_update_in_progress(&paths::managed())
            {
                self.keepalive_starting = None;
                self.apply_tray_menu(None);
                return;
            }
            let exited = self.starting.is_none();
            if exited || started_at.elapsed() >= Duration::from_secs(15) {
                self.keepalive_starting = None;
                if !is_update_in_progress(&paths::managed())
                    && self.keepalive.record_start_failure(now)
                {
                    self.status("本地服务异常，请从托盘选择「打开 qbase」重试");
                }
            }
            return;
        }
        if !due_for_retry
            && !self.keepalive.has_pending_boot()
            && self.last_keepalive_check.elapsed() < KEEPALIVE_POLL_INTERVAL
        {
            return;
        }
        self.last_keepalive_check = now;
        if self.starting.is_some() {
            return;
        }
        let probe = if paths::launcher().is_err() {
            self.apply_tray_menu(None);
            KeepaliveProbe::NoLauncher
        } else {
            let Some(state) = self.probe(false) else {
                return;
            };
            match state {
                State::Running(d) => {
                    let _ = crate::daemon::control::connected(d.instance());
                    if self.current_installed_revision().is_none()
                        || self.last_tray_menu_refresh.elapsed() >= TRAY_MENU_REFRESH_INTERVAL
                    {
                        self.refresh_tray_menu_from(&d);
                    }
                    KeepaliveProbe::Running
                }
                State::Absent => {
                    self.apply_tray_menu(None);
                    KeepaliveProbe::Absent
                }
                State::ConfirmedDead => {
                    self.apply_tray_menu(None);
                    KeepaliveProbe::ConfirmedDead
                }
                State::Unknown(daemon::Unknown::Draining) => {
                    self.apply_tray_menu(None);
                    KeepaliveProbe::Draining
                }
                State::Unknown(daemon::Unknown::Foreign) => KeepaliveProbe::Foreign,
                State::Unknown(
                    daemon::Unknown::IncompatibleProtocol { .. } | daemon::Unknown::Incompatible(_),
                ) => {
                    unreachable!("handled by probe")
                }
                State::Unknown(daemon::Unknown::Unverified) => KeepaliveProbe::Unverified,
            }
        };
        if !self.control.allows_connection() {
            return;
        }
        match self.keepalive.evaluate(now, probe, false) {
            KeepaliveAction::Idle => {}
            KeepaliveAction::Yield => {
                if self.keepalive.is_user_stopped() {
                    self.status("已停止（按需启动）");
                }
            }
            KeepaliveAction::CircuitTripped => {
                self.status("本地服务异常，请从托盘选择「打开 qbase」重试");
            }
            KeepaliveAction::StartDaemon => {
                // Recheck update activity immediately before spawning.
                if is_update_in_progress(&paths::managed()) {
                    return;
                }
                if let Ok(file) = paths::launcher() {
                    match paths::start(file) {
                        Ok(child) => {
                            self.starting = Some(child);
                            self.keepalive.record_spawn();
                            self.keepalive_starting = Some(now);
                            self.status("正在恢复本地服务");
                        }
                        Err(_) => {
                            if !is_update_in_progress(&paths::managed())
                                && self.keepalive.record_start_failure(now)
                            {
                                self.status("本地服务异常，请从托盘选择「打开 qbase」重试");
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
#[cfg(feature = "desktop")]
fn windows_taskbar_uses_light_theme() -> Option<bool> {
    const HKEY_CURRENT_USER: isize = -2147483647;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut core::ffi::c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }
    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
        .encode_utf16()
        .collect();
    let value: Vec<u16> = "SystemUsesLightTheme\0".encode_utf16().collect();
    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    (status == 0).then_some(data == 1)
}

#[cfg(feature = "desktop")]
pub fn run() {
    if !crate::daemon::control::launch_allowed().unwrap_or(false) {
        return;
    }
    let (control, rx) = Control::channel();
    let second = control.clone();
    #[cfg(target_os = "macos")]
    let reopen = control.clone();
    let main_trust = MainTrust::default();
    let main_trust_for_shell = main_trust.clone();
    let settings_trust = SettingsTrust::default();
    let settings_trust_for_shell = settings_trust.clone();
    tauri::Builder::default()
        .manage(control.clone())
        .manage(main_trust)
        .manage(settings_trust)
        .manage(crate::shell::window_sizing::WindowSizing::default())
        .invoke_handler(tauri::generate_handler![
            bootstrap_managed_core,
            crate::shell::window_sizing::set_window_content_size,
            set_window_theme,
            yield_foreground,
            service::get_cli_launcher_status,
            service::ensure_cli_launcher,
            service::run_service_action,
            get_autostart_status,
            set_autostart_enabled,
            pick_vault_directory
        ])
        .plugin(tauri_plugin_single_instance::init(move |_, args, _| {
            log("INFO", "process", "handoff");
            if !args.iter().any(|arg| arg == "--background")
                && crate::daemon::control::launch_allowed().unwrap_or(false)
            {
                second.send(Event::Open(Surface::Main))
            }
        }))
        .setup(move |app| {
            let dark = paths::data_path()
                .ok()
                .and_then(|home| crate::platform::preferences::dark(&home));
            app.set_theme(preferred_theme(dark));
            let background = std::env::args()
                .any(|arg| arg == crate::platform::autostart::BACKGROUND_ARG)
                || crate::platform::autostart::launched_as_login_item();
            let restore_gui = std::env::var("QBASE_GUI_RESTORE").as_deref() == Ok("1");
            let gui_transaction = std::env::var("QBASE_GUI_TRANSACTION").ok();
            let startup_handoff = service::update_all_handoff_path().ok().and_then(|path| {
                service::resolve_update_all_handoff(
                    &path,
                    restore_gui,
                    gui_transaction.as_deref(),
                )
            });
            let channel = paths::launcher()
                .map(|file| file.channel)
                .unwrap_or_else(|_| "unknown".into());
            log(
                "INFO",
                "process",
                &format!(
                    "started version={} channel={channel} os={} arch={} background={background}",
                    app.package_info().version,
                    std::env::consts::OS,
                    std::env::consts::ARCH
                ),
            );
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let dev_mode =
                cfg!(debug_assertions) || std::env::var("QBASE_DEV").as_deref() == Ok("1");
            let (menu, status_item) =
                tray_menu::build_tray_menu(app.handle(), MenuMode::Normal, None, "", dev_mode)?;
            let status = Arc::new(Mutex::new(status_item));
            let status_text = Arc::new(Mutex::new(String::new()));
            let tray_actions_for_events = control.tray_actions.clone();
            let hover = control.clone();
            let clicks = control.clone();
            let mut tray = TrayIconBuilder::with_id("main");
            #[cfg(target_os = "windows")]
            {
                tray = tray.show_menu_on_left_click(false);
            }
            #[cfg(target_os = "macos")]
            {
                tray = tray.icon_templated(tauri::include_image!("assets/icons/tray-icon.png"));
            }
            #[cfg(target_os = "windows")]
            let windows_light_tray = windows_taskbar_uses_light_theme().unwrap_or(false);
            #[cfg(target_os = "windows")]
            {
                // W2: transparent monochrome silhouette matching Windows taskbar theme
                // (dark charcoal on light taskbar, white on dark taskbar).
                let tray_icon = if windows_light_tray {
                    tauri::include_image!("assets/icons/tray-icon-dark.png")
                } else {
                    tauri::include_image!("assets/icons/tray-icon-light.png")
                };
                tray = tray.icon(tray_icon);
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                tray = tray.icon(app.default_window_icon().unwrap().clone());
            }
            tray.menu(&menu)
                .on_tray_icon_event(move |_, event| {
                    if let Some(action) =
                        tray_event_action(cfg!(target_os = "windows"), hover.mode(), &event)
                    {
                        hover.send(action);
                    }
                })
                .on_menu_event(move |_, event| match event.id.as_ref() {
                    tray_menu::ID_UPGRADE => clicks.send(Event::Guide),
                    tray_menu::ID_EXIT_DESKTOP => clicks.send(Event::ExitDesktop),
                    tray_menu::ID_OPEN => clicks.send(Event::Open(Surface::Main)),
                    tray_menu::ID_SETTINGS => clicks.send(Event::Open(Surface::Settings)),
                    tray_menu::ID_BROWSER => clicks.send(Event::Browser),
                    tray_menu::ID_QUIT => clicks.send(Event::Quit),
                    id if id.starts_with(tray_menu::DYNAMIC_ID_PREFIX) => {
                        let resolved = tray_actions_for_events.lock().unwrap().resolve(id);
                        if let Some(action_id) = resolved {
                            clicks.send(Event::TrayAction(action_id));
                        }
                    }
                    _ => {}
                })
                .build(app)?;
            let remote = control.clone();
            let handle = app.handle().clone();
            crate::daemon::control::start(
                move |quit, transaction_id, tx| remote.remote(quit, transaction_id, tx),
                move || handle.exit(0),
            )?;
            crate::bootstrap::refresh();
            if background {
                control.send(Event::Boot);
            } else if let Some(handoff) = startup_handoff.as_ref() {
                if !handoff.reopen_main && !handoff.reopen_settings {
                    control.send(Event::Open(Surface::Main));
                } else {
                    if handoff.reopen_main {
                        control.send(Event::Open(Surface::Main));
                    }
                    if handoff.reopen_settings {
                        control.send(Event::Open(Surface::Settings));
                    }
                }
            } else {
                control.send(Event::Open(Surface::Main));
            }
            let shell = Shell {
                app: app.handle().clone(),
                control,
                status,
                status_text,
                installed_revision: Arc::default(),
                tray_menu_last_dispatched: (MenuMode::Normal, None),
                last_tray_menu_refresh: Instant::now(),
                dev_mode,
                main: WindowSlot::default(),
                settings: WindowSlot::default(),
                pending_settings_section: None,
                settings_page_loaded: None,
                service_result: startup_handoff
                    .as_ref()
                    .map(|_| "update_all_gui_failed"),
                updating: false,
                maintenance_reopen: Vec::new(),
                main_trust: main_trust_for_shell,
                settings_trust: settings_trust_for_shell,
                aux: None,
                serial: 0,
                starting: None,
                keepalive: KeepalivePolicy::default(),
                keepalive_starting: None,
                last_keepalive_check: Instant::now(),
                #[cfg(target_os = "windows")]
                windows_light_tray,
            };
            thread::spawn(move || shell.worker(rx));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("tray initialization failed")
        .run(move |_, event| {
            #[cfg(target_os = "macos")]
            if matches!(&event, tauri::RunEvent::Reopen { .. }) {
                reopen.send(Event::Open(Surface::Main))
            }
            if matches!(event, tauri::RunEvent::Exit) {
                log("INFO", "process", "exit");
            }
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                api.prevent_exit()
            }
        });
}
