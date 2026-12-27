use crate::platform::diagnostics::log;
use crate::shell::tray_menu::MenuMode;
use crate::{
    daemon::client::{self as daemon, Session, State},
    daemon::keepalive::{
        decide_auto_reconnect, is_update_in_progress, AutoReconnectDecision, KeepalivePolicy,
        KeepaliveProbe,
    },
    platform::paths,
    shell::lifecycle::{
        aux_window_size, label_matches, script, should_commit_handoff, should_show_wait_window,
        AuxPhase,
    },
    shell::tray_menu,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::MenuItem, webview::NewWindowResponse, AppHandle, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use super::{
    recovery::{auxiliary_url, recovery},
    session::*,
};

fn preferred_theme(dark: Option<bool>) -> Option<tauri::Theme> {
    dark.map(|value| {
        if value {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }
    })
}

fn parse_settings_window_url(origin: &str, url: &str) -> Option<Option<SettingsSection>> {
    if url == format!("{origin}/#surface=settings") {
        return Some(None);
    }
    if url == format!("{origin}/#surface=settings&section=about") {
        return Some(SettingsSection::parse("about"));
    }
    if url == format!("{origin}/#surface=settings&section=cli") {
        return Some(SettingsSection::parse("cli"));
    }
    None
}

pub(super) fn settings_section_eval_script(section: SettingsSection) -> &'static str {
    match section {
        SettingsSection::About => {
            r#"window.__qbasePendingSettingsSection="about";window.dispatchEvent(new CustomEvent("qbase:settings-section",{detail:{section:"about"}}))"#
        }
        SettingsSection::Cli => {
            r#"window.__qbasePendingSettingsSection="cli";window.dispatchEvent(new CustomEvent("qbase:settings-section",{detail:{section:"cli"}}))"#
        }
    }
}

#[cfg(test)]
#[test]
fn settings_section_eval_scripts_are_fixed_allowlisted_literals() {
    assert_eq!(
        settings_section_eval_script(SettingsSection::About),
        r#"window.__qbasePendingSettingsSection="about";window.dispatchEvent(new CustomEvent("qbase:settings-section",{detail:{section:"about"}}))"#
    );
    assert_eq!(
        settings_section_eval_script(SettingsSection::Cli),
        r#"window.__qbasePendingSettingsSection="cli";window.dispatchEvent(new CustomEvent("qbase:settings-section",{detail:{section:"cli"}}))"#
    );
}

#[cfg(test)]
#[test]
fn settings_window_url_matches_only_the_three_supported_forms() {
    let origin = "http://127.0.0.1:1234";
    assert_eq!(
        parse_settings_window_url(origin, "http://127.0.0.1:1234/#surface=settings"),
        Some(None)
    );
    assert_eq!(
        parse_settings_window_url(
            origin,
            "http://127.0.0.1:1234/#surface=settings&section=about"
        ),
        Some(Some(SettingsSection::About))
    );
    assert_eq!(
        parse_settings_window_url(
            origin,
            "http://127.0.0.1:1234/#surface=settings&section=cli"
        ),
        Some(Some(SettingsSection::Cli))
    );
    for url in [
        "http://127.0.0.1:1234/#surface=settings&section=other",
        "http://127.0.0.1:1234/#surface=settings&section=about&x=1",
        "http://evil/#surface=settings",
        "http://127.0.0.1:1234/#surface=settings/",
    ] {
        assert_eq!(parse_settings_window_url(origin, url), None);
    }
}
#[derive(Default)]
pub(super) struct WindowSlot {
    pub(super) window: Option<WebviewWindow>,
    pub(super) session: Option<Session>,
    pub(super) geometry: Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>)>,
}

impl WindowSlot {
    pub(super) fn destroy(&mut self, control: &Control) {
        if let Some(w) = self.window.take() {
            if let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) {
                self.geometry = Some((pos, size))
            }
            let _ = w.destroy();
        }
        if let Some(s) = self.session.take() {
            control.logout(s);
        }
    }
}

#[derive(Clone)]
pub(super) struct AuxWindow {
    pub(super) serial: u64,
    pub(super) window: WebviewWindow,
    pub(super) phase: AuxPhase,
}

// Keep policy publication outside the namesake unregistration gap. Build
// returns only after the replacement is registered, or on any early exit.
pub(super) trait AuxiliaryHost {
    fn discard_namesake(&mut self, label: &str);
    fn sync_activation_policy(&self);
    fn replace_aux<T>(&mut self, label: &str, build: impl FnOnce(&mut Self) -> T) -> T {
        self.discard_namesake(label);
        let result = build(self);
        self.sync_activation_policy();
        result
    }
}

pub(super) struct Shell {
    pub(super) app: AppHandle,
    pub(super) control: Control,
    pub(super) status: Arc<Mutex<MenuItem<tauri::Wry>>>,
    pub(super) status_text: Arc<Mutex<String>>,
    pub(super) installed_revision: Arc<Mutex<(MenuMode, Option<String>)>>,
    pub(super) tray_menu_last_dispatched: (MenuMode, Option<String>),
    pub(super) last_tray_menu_refresh: Instant,
    pub(super) dev_mode: bool,
    pub(super) main: WindowSlot,
    pub(super) settings: WindowSlot,
    pub(super) pending_settings_section: Option<SettingsSection>,
    pub(super) settings_page_loaded: Option<String>,
    pub(super) service_result: Option<&'static str>,
    pub(super) updating: bool,
    pub(super) maintenance_reopen: Vec<(Surface, String)>,
    pub(super) main_trust: MainTrust,
    pub(super) settings_trust: SettingsTrust,
    pub(super) aux: Option<AuxWindow>,
    pub(super) serial: u64,
    pub(super) starting: Option<std::process::Child>,
    pub(super) keepalive: KeepalivePolicy,
    pub(super) keepalive_starting: Option<Instant>,
    pub(super) last_keepalive_check: Instant,
    #[cfg(target_os = "windows")]
    pub(super) windows_light_tray: bool,
}

// The worker owns the transition. Only native window and menu operations
// need a Tauri runtime, so the same transition can run in headless tests.
pub(super) trait UpgradeHost {
    fn control(&self) -> &Control;
    fn suspend_keepalive(&mut self);
    fn install_menu(&mut self);
    fn retire(&mut self, surface: Surface, reverify: bool);
    fn show_page(&mut self, page: &str);

    fn require_upgrade(&mut self, foreground: bool, reverify: bool) {
        log("WARN", "ipc", "UpgradeRequired");
        let control = self.control();
        let show = foreground || control.has_window.load(Ordering::SeqCst);
        control.upgrading.store(true, Ordering::SeqCst);
        control.gate.cancel();
        control.menu_apply_seq.fetch_add(1, Ordering::SeqCst);
        control.tray_actions.lock().unwrap().clear();
        self.suspend_keepalive();
        self.install_menu();
        for surface in [Surface::Main, Surface::Settings] {
            self.retire(surface, reverify);
        }
        if show {
            self.show_page("upgrade.html");
        }
    }

    fn accept_probe(&mut self, state: State, foreground: bool) -> Option<State> {
        if state.incompatible() {
            self.require_upgrade(foreground, false);
            return None;
        }
        Some(state)
    }

    fn accept_ipc<T>(
        &mut self,
        result: anyhow::Result<T>,
        foreground: bool,
    ) -> Option<anyhow::Result<T>> {
        match result
            .as_ref()
            .err()
            .and_then(|err| err.downcast_ref::<daemon::IpcError>())
        {
            Some(daemon::IpcError::UpgradeRequired { .. }) => {
                self.require_upgrade(foreground, true)
            }
            Some(daemon::IpcError::ProtocolIncompatible(_)) => {
                self.require_upgrade(foreground, false)
            }
            _ => return Some(result),
        }
        None
    }
}

impl UpgradeHost for Shell {
    fn control(&self) -> &Control {
        &self.control
    }
    fn suspend_keepalive(&mut self) {
        self.keepalive
            .evaluate(Instant::now(), KeepaliveProbe::Incompatible, false);
        self.keepalive_starting = None;
    }
    fn install_menu(&mut self) {
        self.apply_tray_menu(None);
    }
    fn retire(&mut self, surface: Surface, reverify: bool) {
        if let Some(session) = self.slot_mut(surface).session.take() {
            let _ = self.control.retire_session(session, reverify);
        }
        self.destroy_surface(surface);
    }
    fn show_page(&mut self, page: &str) {
        self.show_aux(self.control.gate.generation(), page);
    }
}

impl AuxiliaryHost for Shell {
    fn discard_namesake(&mut self, label: &str) {
        if self
            .aux
            .as_ref()
            .is_some_and(|old| old.window.label() == label)
        {
            let old = self.aux.take();
            self.dispose_aux(old);
        }
    }
    fn sync_activation_policy(&self) {
        self.control
            .has_window
            .store(self.has_any_window(), Ordering::SeqCst);
        #[cfg(target_os = "macos")]
        {
            let policy = if self.has_any_window() {
                tauri::ActivationPolicy::Regular
            } else {
                tauri::ActivationPolicy::Accessory
            };
            let _ = self.app.set_activation_policy(policy);
        }
    }
}

impl Shell {
    pub(super) fn status(&self, text: &str) {
        *self.status_text.lock().unwrap() = text.to_string();
        // Clone MenuItem and release the mutex BEFORE invoking any Tauri call on the main thread.
        let item = self.status.lock().unwrap().clone();
        let formatted = tray_menu::format_status_label(text);
        let _ = self.app.run_on_main_thread(move || {
            let _ = item.set_text(formatted);
        });
    }
    pub(super) fn current_installed_revision(&self) -> Option<String> {
        self.installed_revision.lock().unwrap().1.clone()
    }
    pub(super) fn apply_tray_menu(&mut self, parsed: Option<tray_menu::ParsedTrayMenu>) {
        let mode = self.control.mode();
        let next_revision = (mode, parsed.as_ref().map(|p| p.revision.clone()));
        if *self.installed_revision.lock().unwrap() == next_revision
            && self.tray_menu_last_dispatched == next_revision
        {
            return;
        }
        let seq = self.control.menu_apply_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.tray_menu_last_dispatched = next_revision.clone();
        let dynamic_items = parsed.as_ref().map(|p| p.items.clone());
        let next_actions = parsed.map(|p| p.actions).unwrap_or_default();
        let app = self.app.clone();
        let status_handle = self.status.clone();
        let status_text_handle = self.status_text.clone();
        let actions_handle = self.control.tray_actions.clone();
        let installed_rev_handle = self.installed_revision.clone();
        let seq_handle = self.control.menu_apply_seq.clone();
        let dev_mode = self.dev_mode;
        let _ = self.app.run_on_main_thread(move || {
            if seq_handle.load(Ordering::SeqCst) != seq {
                return;
            }
            let current_status = status_text_handle.lock().unwrap().clone();
            if let Ok((menu, new_status)) = tray_menu::build_tray_menu(
                &app,
                mode,
                dynamic_items.as_deref(),
                &current_status,
                dev_mode,
            ) {
                if seq_handle.load(Ordering::SeqCst) != seq {
                    return;
                }
                if let Some(tray) = app.tray_by_id("main") {
                    if tray
                        .set_menu(Some(menu))
                        .inspect_err(|_| log("ERROR", "tray", "menu_failed"))
                        .is_ok()
                        && seq_handle.load(Ordering::SeqCst) == seq
                    {
                        *status_handle.lock().unwrap() = new_status;
                        let mut actions = actions_handle.lock().unwrap();
                        if seq_handle.load(Ordering::SeqCst) != seq {
                            return;
                        }
                        actions.replace(next_actions);
                        *installed_rev_handle.lock().unwrap() = next_revision;
                    }
                }
            } else {
                log("ERROR", "tray", "build_failed");
            }
        });
    }
    pub(super) fn probe(&mut self, foreground: bool) -> Option<State> {
        if !self.control.allows_connection() {
            return None;
        }
        self.accept_probe(daemon::probe(), foreground)
    }
    pub(super) fn refresh_tray_menu_from(&mut self, daemon: &daemon::Daemon) {
        if !self.control.allows_connection() {
            return;
        }
        // Mandatory Yield #1: centralized update guard before any IPC call.
        if is_update_in_progress(&paths::managed()) {
            return;
        }
        self.last_tray_menu_refresh = Instant::now();
        if !daemon.supports_tray_menu() {
            self.apply_tray_menu(None);
            return;
        }
        let menu = daemon
            .tray_menu()
            .inspect_err(|_| log("WARN", "tray", "refresh_failed"));
        if let Some(Ok(raw)) = self.accept_ipc(menu, false) {
            let gen = self.control.menu_apply_seq.load(Ordering::SeqCst) + 1;
            let parsed = tray_menu::parse_tray_menu(&raw, gen)
                .inspect_err(|_| log("WARN", "tray", "invalid_menu"));
            self.apply_tray_menu(parsed.ok());
        }
    }
    pub(super) fn refresh_tray_menu_if_running(&mut self) {
        // Mandatory Yield #1: never probe while update is active.
        if is_update_in_progress(&paths::managed()) {
            return;
        }
        // Mandatory Yield #2: never resurrect or probe aggressively after explicit stop.
        if self.keepalive.is_user_stopped() {
            self.apply_tray_menu(None);
            return;
        }
        self.last_tray_menu_refresh = Instant::now();
        let Some(state) = self.probe(false) else {
            return;
        };
        match state {
            State::Running(d) => self.refresh_tray_menu_from(&d),
            State::Absent | State::ConfirmedDead | State::Unknown(daemon::Unknown::Draining) => {
                self.apply_tray_menu(None)
            }
            _ => {}
        }
    }
    pub(super) fn handle_tray_action(&mut self, action_id: &str) {
        if is_update_in_progress(&paths::managed()) {
            self.status("服务正在更新，请稍后重试");
            return;
        }
        let Some(state) = self.probe(false) else {
            return;
        };
        match state {
            State::Running(d) if d.supports_tray_menu() => {
                // The tray click owns the foreground interaction; hand it off before tray.action (runtime-and-ipc.md §9.2).
                crate::platform::allow_external_foreground();
                match self.accept_ipc(d.tray_action(action_id), true) {
                    Some(Ok(())) => {
                        self.status("运行中");
                        self.refresh_tray_menu_from(&d);
                    }
                    None => {}
                    Some(Err(_)) => {
                        log("ERROR", "tray", "action_failed");
                        self.status("打开失败，请确认应用已就绪");
                    }
                }
            }
            _ => {
                self.status("打开失败，请确认应用已就绪");
            }
        }
    }
    pub(super) fn active(&self, id: u64) -> bool {
        self.control.gate.generation() == id
    }
    pub(super) fn slot(&self, surface: Surface) -> &WindowSlot {
        match surface {
            Surface::Main => &self.main,
            Surface::Settings => &self.settings,
        }
    }
    pub(super) fn slot_mut(&mut self, surface: Surface) -> &mut WindowSlot {
        match surface {
            Surface::Main => &mut self.main,
            Surface::Settings => &mut self.settings,
        }
    }
    fn has_any_window(&self) -> bool {
        self.main.window.is_some() || self.settings.window.is_some() || self.aux.is_some()
    }
    fn dispose_aux(&self, old_aux: Option<AuxWindow>) {
        if let Some(old) = old_aux {
            self.control.gate.retire_aux(old.serial);
            let _ = old.window.destroy();
        }
    }
    pub(super) fn retire_aux(&mut self, old_aux: Option<AuxWindow>) {
        self.dispose_aux(old_aux);
        self.sync_activation_policy();
    }
    fn destroy_aux(&mut self) {
        let old = self.aux.take();
        self.retire_aux(old);
    }
    pub(super) fn destroy_aux_matching(&mut self, serial: u64) {
        if self.aux.as_ref().is_some_and(|aux| aux.serial == serial) {
            self.destroy_aux();
        }
    }
    pub(super) fn destroy_surface(&mut self, surface: Surface) {
        match surface {
            Surface::Main => self.main_trust.0.lock().unwrap().revoke(),
            Surface::Settings => {
                *self.settings_trust.0.lock().unwrap() = None;
                self.settings_page_loaded = None;
            }
        }
        let control = self.control.clone();
        self.slot_mut(surface).destroy(&control);
        self.sync_activation_policy();
    }
    // Park visible business windows without changing macOS activation policy.
    // The caller decides whether their sessions are resolved by stop_owned or retired here.
    pub(super) fn park_surfaces_for_maintenance(
        &mut self,
        preserve_sessions: bool,
    ) -> Vec<(Surface, String)> {
        let mut recovery = self.control.recovery.lock().unwrap();
        let live: Vec<_> = [Surface::Main, Surface::Settings]
            .into_iter()
            .filter_map(|surface| {
                self.slot(surface)
                    .window
                    .as_ref()
                    .map(|window| (surface, window.label().to_owned()))
            })
            .collect();
        let reopen: Vec<_> = live
            .iter()
            .filter_map(|(surface, label)| {
                recovery.park(label).then_some((*surface, label.clone()))
            })
            .collect();
        drop(recovery);
        for (surface, _) in &live {
            match surface {
                Surface::Main => self.main_trust.0.lock().unwrap().revoke(),
                Surface::Settings => {
                    *self.settings_trust.0.lock().unwrap() = None;
                    self.settings_page_loaded = None;
                }
            }
            let slot = self.slot_mut(*surface);
            if let Some(window) = slot.window.take() {
                if let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) {
                    slot.geometry = Some((position, size));
                }
                let _ = window.destroy();
            }
            if !preserve_sessions {
                if let Some(session) = slot.session.take() {
                    self.control.retire_session(session, true);
                }
            }
        }
        if reopen.is_empty() && !live.is_empty() {
            self.sync_activation_policy();
        }
        reopen
    }

    pub(super) fn destroy_surface_matching(&mut self, surface: Surface, label: &str) {
        if label_matches(self.slot(surface).window.as_ref().map(|w| w.label()), label) {
            self.destroy_surface(surface);
        }
    }
    pub(super) fn destroy_all(&mut self) {
        self.maintenance_reopen.clear();
        self.control.recovery.lock().unwrap().parked.clear();
        self.main_trust.0.lock().unwrap().revoke();
        *self.settings_trust.0.lock().unwrap() = None;
        self.settings_page_loaded = None;
        self.main.destroy(&self.control);
        self.settings.destroy(&self.control);
        if let Some(old) = self.aux.take() {
            self.control.gate.retire_aux(old.serial);
            let _ = old.window.destroy();
        }
        self.sync_activation_policy();
    }
    pub(super) fn clear_business_for_aux_transition(&mut self) {
        self.maintenance_reopen.clear();
        self.control.recovery.lock().unwrap().parked.clear();
        self.main_trust.0.lock().unwrap().revoke();
        *self.settings_trust.0.lock().unwrap() = None;
        self.settings_page_loaded = None;
        self.main.destroy(&self.control);
        self.settings.destroy(&self.control);
    }
    pub(super) fn show_aux(&mut self, id: u64, page: &str) {
        if page == "install.html" && self.active(id) {
            if let Some(existing) = &mut self.aux {
                if existing.window.label() == "install" {
                    let w = existing.window.clone();
                    let gate = self.control.gate.clone();
                    let focused = self.app.run_on_main_thread(move || {
                        if gate.generation() == id {
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    });
                    if focused.is_ok() {
                        self.control.gate.bind_aux_attempt(
                            id,
                            existing.serial,
                            &mut existing.phase,
                            AuxPhase::Idle,
                        );
                    }
                    self.sync_activation_policy();
                    return;
                }
            }
        }
        let label = if page == "install.html" {
            "install"
        } else {
            "aux"
        };
        let Some((serial, w, old_aux)) =
            self.replace_aux(label, |shell| shell.build_aux(id, page, label))
        else {
            return;
        };
        let gate = self.control.gate.clone();
        let cleanup = self.control.clone();
        let old_aux_for_main = old_aux.clone();
        if self
            .app
            .run_on_main_thread(move || {
                let shown = gate.generation() == id && w.show().is_ok();
                if !shown {
                    log("WARN", "window", "handoff_failed");
                }
                if should_commit_handoff(gate.generation(), id, shown) {
                    let _ = w.set_focus();
                } else {
                    cleanup.gate.retire_aux(serial);
                    let _ = w.destroy();
                    cleanup.send_cleanup(WindowTarget::Aux(serial));
                }
                if let Some(old) = old_aux_for_main {
                    let _ = old.window.destroy();
                }
            })
            .is_err()
        {
            self.destroy_aux_matching(serial);
            self.retire_aux(old_aux);
        }
    }
    fn build_aux(
        &mut self,
        id: u64,
        page: &str,
        label: &'static str,
    ) -> Option<(u64, WebviewWindow, Option<AuxWindow>)> {
        let old_aux = self.aux.take();
        if !self.active(id) {
            self.dispose_aux(old_aux);
            return None;
        }
        self.serial += 1;
        let serial = self.serial;
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.app.get_webview_window(label).is_some() {
            if !self.active(id) || Instant::now() >= deadline {
                self.dispose_aux(old_aux);
                if self.active(id) {
                    self.status("窗口仍在关闭，请重试");
                }
                return None;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let path = format!("/{page}");
        let actions = self.control.clone();
        let (width, height) = aux_window_size(page);
        let sizing = self
            .app
            .state::<crate::shell::window_sizing::WindowSizing>()
            .begin(label);
        let dark = paths::data_path()
            .ok()
            .and_then(|home| crate::platform::preferences::dark(&home));
        let builder = WebviewWindowBuilder::new(&self.app, label, WebviewUrl::App(page.into()))
            .title("qbase")
            .inner_size(width, height)
            .theme(preferred_theme(dark))
            .prevent_overflow()
            .center()
            .background_color(window_background(dark.unwrap_or(false)))
            .visible(false);
        // The transparent style drops FullSizeContentView, so the native title bar shows the
        // window background instead of a separate system-tinted strip.
        #[cfg(target_os = "macos")]
        let builder = builder.title_bar_style(tauri::TitleBarStyle::Transparent);
        let builder = builder
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_navigation(move |url| {
                if let Some(action) = recovery(&path, url.as_str()) {
                    actions.send(Event::Recover(serial, action));
                    return false;
                }
                auxiliary_url(url.as_str(), &path)
            });
        let Ok(w) = builder.build() else {
            log("ERROR", "window", "create_failed");
            self.dispose_aux(old_aux);
            if self.control.allows_connection() {
                self.status("建窗失败，请重试");
            }
            return None;
        };
        let inset = super::window_sizing::titlebar_inset_logical(&w);
        if inset > 0.0 {
            let _ = w.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                width,
                height + inset,
            )));
        }
        if !self.active(id) {
            let _ = w.destroy();
            self.dispose_aux(old_aux);
            return None;
        }
        if dark.is_none() && matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(window_background(true)));
        }
        crate::shell::window_sizing::watch(&w, sizing);
        let waiting = page == "wait.html";
        if !self.control.gate.activate_aux(id, serial, waiting) {
            let _ = w.destroy();
            self.dispose_aux(old_aux);
            return None;
        }
        let control = self.control.clone();
        let app_handle = self.app.clone();
        w.on_window_event(move |event| {
            match event {
                // Look the window up by label: holding a strong WebviewWindow here would keep the
                // window alive past teardown.
                WindowEvent::ThemeChanged(theme) => {
                    sync_window_background(&app_handle, label, matches!(theme, tauri::Theme::Dark));
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    control.send(Event::Close(WindowTarget::Aux(serial)));
                }
                _ => {}
            }
        });
        self.aux = Some(AuxWindow {
            serial,
            window: w.clone(),
            phase: if waiting {
                AuxPhase::Waiting
            } else {
                AuxPhase::Idle
            },
        });
        Some((serial, w, old_aux))
    }
    fn show_surface(&mut self, id: u64, surface: Surface, session: Session) {
        if surface == Surface::Settings {
            self.settings_page_loaded = None;
        }
        let old_aux = self.aux.take();
        let control = self.control.clone();
        self.slot_mut(surface).destroy(&control);
        self.slot_mut(surface).session = Some(session);
        if !self.active(id) {
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            return;
        }
        let Some(state) = self.probe(true) else {
            self.retire_aux(old_aux);
            return;
        };
        if let Some(s) = &self.slot(surface).session {
            if !matches!(state, State::Running(d) if d.current(s)) {
                self.destroy_surface(surface);
                self.retire_aux(old_aux);
                if self.active(id) {
                    self.control.send_for(id, Event::Reconnect(surface));
                }
                return;
            }
        }
        self.serial += 1;
        let s = self.slot(surface).session.as_ref().unwrap();
        let notify = surface == Surface::Settings && s.modern && self.service_result.is_some();
        let url = WebviewUrl::External(s.origin.parse().unwrap());
        let label = format!("{}-{}", surface.as_str(), self.serial);
        match surface {
            Surface::Main => {
                self.main_trust
                    .0
                    .lock()
                    .unwrap()
                    .authorize(label.clone(), s.origin.clone());
            }
            Surface::Settings => {
                *self.settings_trust.0.lock().unwrap() =
                    Some((label.clone(), s.origin.clone(), s.instance.clone()))
            }
        }
        let target = format!("{}/", s.origin);
        let settings_origin = s.origin.clone();
        let used = AtomicBool::new(false);
        let nav_control = self.control.clone();
        let load_control = self.control.clone();
        let load_label = label.clone();

        let dark = paths::data_path()
            .ok()
            .and_then(|home| crate::platform::preferences::dark(&home));
        let mut builder = WebviewWindowBuilder::new(&self.app, label.clone(), url)
            .title(surface.title())
            .theme(preferred_theme(dark))
            .background_color(window_background(dark.unwrap_or(false)))
            .visible(false)
            .initialization_script(script(
                &s.origin,
                &s.token,
                &s.scope,
                surface.as_str(),
                s.modern,
                s.shell_hint,
                self.service_result,
                if surface == Surface::Settings {
                    self.pending_settings_section.map(SettingsSection::as_str)
                } else {
                    None
                },
            ))
            .on_new_window(move |req_url, _| {
                if surface == Surface::Main {
                    if let Some(section) =
                        parse_settings_window_url(&settings_origin, req_url.as_str())
                    {
                        nav_control.send(Event::OpenSettings(section));
                    }
                } else if allow_external_release_notes(surface, req_url.as_str()) {
                    let _ = open::that_detached(req_url.as_str());
                }
                NewWindowResponse::Deny
            })
            .on_navigation(move |nav_url| {
                nav_url.as_str() == target && !used.swap(true, Ordering::SeqCst)
            })
            .on_page_load(move |_window, payload| {
                if surface == Surface::Settings
                    && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                {
                    load_control.send(Event::SettingsPageLoaded(load_label.clone()));
                }
            });

        if self.slot(surface).geometry.is_none() {
            if let Some((width, height)) = surface.default_size() {
                builder = builder.inner_size(width, height);
            }
        }

        // Same transparent title bar as the auxiliary windows: the surface background paints it.
        #[cfg(target_os = "macos")]
        {
            builder = builder.title_bar_style(tauri::TitleBarStyle::Transparent);
        }

        let Ok(w) = builder.build() else {
            log("ERROR", "window", "create_failed");
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            if self.control.allows_connection() {
                self.status("建窗失败，请重试");
            }
            return;
        };
        if !self.active(id) {
            let _ = w.destroy();
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            return;
        }
        if dark.is_none() && matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(window_background(true)));
        }
        let control = self.control.clone();
        let app_handle = self.app.clone();
        let event_label = label.clone();
        w.on_window_event(move |event| {
            if surface == Surface::Main && matches!(event, WindowEvent::Focused(false)) {
                control.send(Event::RefreshTray);
            }
            if let WindowEvent::ThemeChanged(theme) = event {
                sync_window_background(
                    &app_handle,
                    &event_label,
                    matches!(theme, tauri::Theme::Dark),
                );
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                control.send(Event::Close(WindowTarget::Surface(
                    surface,
                    event_label.clone(),
                )));
            }
        });
        if let Some((pos, size)) = self.slot(surface).geometry {
            let _ = w.set_size(size);
            let _ = w.set_position(pos);
        }
        if let Some(old) = &old_aux {
            self.control.gate.retire_aux(old.serial);
        }
        self.slot_mut(surface).window = Some(w.clone());
        if surface == Surface::Settings {
            self.pending_settings_section = None;
            self.settings_page_loaded = None;
        }
        self.sync_activation_policy();
        let gate = self.control.gate.clone();
        let cleanup = self.control.clone();
        let cleanup_label = label.clone();
        cleanup.recovery.lock().unwrap().handoff(surface, &label);
        let main_cleanup_label = label;
        let old_aux_for_main = old_aux.clone();
        if self
            .app
            .run_on_main_thread(move || {
                let closing = cleanup
                    .recovery
                    .lock()
                    .unwrap()
                    .closing(&main_cleanup_label);
                let shown = !closing && gate.generation() == id && w.show().is_ok();
                if !shown {
                    log("WARN", "window", "handoff_failed");
                }
                if should_commit_handoff(gate.generation(), id, shown) {
                    let _ = w.set_focus();
                    if notify {
                        cleanup.send(Event::ServiceResultShown(main_cleanup_label.clone()));
                    }
                } else {
                    let _ = w.destroy();
                    cleanup
                        .send_cleanup(WindowTarget::Surface(surface, main_cleanup_label.clone()));
                }
                cleanup
                    .recovery
                    .lock()
                    .unwrap()
                    .finish_show(&main_cleanup_label);
                if let Some(old) = old_aux_for_main {
                    let _ = old.window.destroy();
                }
            })
            .is_err()
        {
            self.control
                .recovery
                .lock()
                .unwrap()
                .finish_show(&cleanup_label);
            self.destroy_surface_matching(surface, &cleanup_label);
            self.retire_aux(old_aux);
        }
    }
    pub(super) fn reap_starting(&mut self) {
        if self
            .starting
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))))
        {
            self.starting = None;
        }
    }
    pub(super) fn probe_to_keepalive(state: &State) -> KeepaliveProbe {
        match state {
            State::Running(_) => KeepaliveProbe::Running,
            State::Absent => KeepaliveProbe::Absent,
            State::ConfirmedDead => KeepaliveProbe::ConfirmedDead,
            State::Unknown(daemon::Unknown::Draining) => KeepaliveProbe::Draining,
            State::Unknown(daemon::Unknown::Foreign) => KeepaliveProbe::Foreign,
            State::Unknown(
                daemon::Unknown::IncompatibleProtocol { .. } | daemon::Unknown::Incompatible(_),
            ) => KeepaliveProbe::Incompatible,
            State::Unknown(daemon::Unknown::Unverified) => KeepaliveProbe::Unverified,
        }
    }
    pub(super) fn connect(&mut self, id: u64, event: Event) {
        self.connect_attempt(id, event);
        // All exits, including update yields and control publication failures.
        // A handoff consumes the source. Refocusing install returns it to Idle.
        if self
            .aux
            .as_ref()
            .is_some_and(|aux| aux.phase.cleanup_after_attempt())
        {
            self.destroy_aux();
        }
    }

    fn connect_attempt(&mut self, id: u64, event: Event) {
        if !self.control.allows_connection() {
            return;
        }
        let boot = matches!(event, Event::Boot);
        let browser = matches!(event, Event::Browser);
        let (target_surface, reconnect) = match event {
            Event::Open(s) => (Some(s), false),
            Event::Reconnect(s) => (Some(s), true),
            _ => (None, false),
        };

        // Only explicit user actions reset the keepalive circuit breaker / user-stopped suppression.
        if target_surface.is_some() && !reconnect {
            self.keepalive.reset_breaker();
        }

        if let Some(surface) = target_surface {
            if !reconnect {
                if self.slot(surface).session.is_some() {
                    let Some(state) = self.probe(true) else {
                        return;
                    };
                    if matches!(state, State::Running(d) if self.slot(surface).session.as_ref().is_some_and(|s| d.current(s)))
                    {
                        if let Some(w) = &self.slot(surface).window {
                            // A minimized window must be restored and made visible before focus.
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                        return;
                    }
                }
            }
        }

        if paths::launcher().is_err() && !reconnect {
            if !is_update_in_progress(&paths::managed()) && self.probe(!boot).is_none() {
                return;
            }
            self.status("请安装本地服务");
            if !browser && !boot {
                self.show_aux(id, "install.html")
            }
            return;
        }
        if (boot || reconnect) && is_update_in_progress(&paths::managed()) {
            if boot {
                self.keepalive.request_background_boot();
                self.status("等待更新完成");
            }
            return;
        }
        if reconnect && self.keepalive.is_user_stopped() {
            return;
        }
        self.status("正在连接");
        let started_at = Instant::now();
        let deadline = started_at + Duration::from_secs(30);
        let mut started = false;
        let mut wait_shown = false;
        while self.active(id) && Instant::now() < deadline {
            if (boot || reconnect) && is_update_in_progress(&paths::managed()) {
                if boot {
                    self.keepalive.request_background_boot();
                    self.status("等待更新完成");
                }
                return;
            }
            let Some(state) = self.probe(!boot) else {
                return;
            };
            if !self.active(id) {
                return;
            }
            self.reap_starting();
            // Automatic reconnect must NEVER resurrect an explicitly stopped daemon.
            if reconnect && matches!(state, State::Absent) {
                let decision = decide_auto_reconnect(
                    &mut self.keepalive,
                    Instant::now(),
                    KeepaliveProbe::Absent,
                    false,
                );
                if decision == AutoReconnectDecision::YieldUserStopped {
                    self.status("已停止（按需启动）");
                }
                return;
            }
            if !started && self.starting.is_none() && state.startable() && !reconnect {
                if is_update_in_progress(&paths::managed()) {
                    if boot {
                        self.keepalive.request_background_boot();
                        self.status("等待更新完成");
                        return;
                    }
                    // Foreground attempts still reach the wait-window check below.
                } else if let Ok(file) = paths::launcher() {
                    started = true;
                    self.starting = self
                        .control
                        .gate
                        .run(id, || paths::start(file))
                        .and_then(Result::ok);
                }
            }
            if matches!(state, State::Unknown(daemon::Unknown::Foreign)) {
                break;
            }
            if matches!(state, State::Unknown(daemon::Unknown::Draining)) && (boot || reconnect) {
                if boot {
                    self.keepalive.request_background_boot();
                    self.status("服务正在更新或排空");
                }
                return;
            }
            if let State::Running(d) = state {
                self.keepalive.observe_running(Instant::now());
                self.keepalive_starting = None;
                if crate::daemon::control::connected(d.instance()).is_err() {
                    self.status("无法更新桌面控制信息");
                    return;
                }
                if boot {
                    self.status("运行中");
                    self.refresh_tray_menu_from(&d);
                    return;
                }
                let issued = d.issue(browser, |session| match session {
                    Some(session) => self.control.logout(session),
                    None => self.control.uncertain_issue(d.instance_id()),
                });
                if issued.is_err() {
                    log("ERROR", "ipc", "session_failed");
                }
                let Some(issued) = self.accept_ipc(issued, self.active(id)) else {
                    return;
                };
                if let Ok(s) = issued {
                    if !self.active(id) {
                        if !browser {
                            self.control.logout(s)
                        }
                        return;
                    }
                    if s.reachable() {
                        self.status("运行中");
                        if browser {
                            let _ =
                                open::that_detached(format!("{}/#ticket={}", s.origin, s.token));
                        } else if let Some(surface) = target_surface {
                            self.show_surface(id, surface, s);
                        } else {
                            self.control.logout(s);
                        }
                        self.refresh_tray_menu_from(&d);
                        return;
                    }
                    if !browser {
                        self.control.logout(s)
                    }
                }
            }
            if self.active(id)
                && should_show_wait_window(
                    boot,
                    browser,
                    wait_shown
                        || self
                            .aux
                            .as_ref()
                            .is_some_and(|aux| aux.phase == AuxPhase::Waiting),
                    self.main.window.is_some() || self.settings.window.is_some(),
                    started_at.elapsed(),
                )
            {
                self.show_aux(id, "wait.html");
                wait_shown = true;
            }
            thread::sleep(Duration::from_millis(350));
        }
        if self.active(id) {
            self.status("无法连接，请重试");
            if !boot && !browser {
                self.show_aux(id, "retry.html")
            }
        }
    }
}
// A transparent title bar shows NSWindow.backgroundColor, so a system theme switch has to repaint
// it through a fresh handle rather than a captured WebviewWindow.
fn sync_window_background(app: &AppHandle, label: &str, dark: bool) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.set_background_color(Some(window_background(dark)));
    }
}

pub(crate) fn window_background(dark: bool) -> tauri::webview::Color {
    if dark {
        tauri::webview::Color(16, 20, 25, 255)
    } else {
        tauri::webview::Color(245, 247, 250, 255)
    }
}

#[test]
fn initial_window_colors_match_ui() {
    use tauri::webview::Color;
    assert!(matches!(window_background(true), Color(16, 20, 25, 255)));
    assert!(matches!(
        window_background(false),
        Color(245, 247, 250, 255)
    ));
}
