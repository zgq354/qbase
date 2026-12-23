use crate::{
    daemon::{self, Session, State},
    keepalive::{
        decide_auto_reconnect, is_update_in_progress, AutoReconnectDecision, KeepaliveAction,
        KeepalivePolicy, KeepaliveProbe, KEEPALIVE_POLL_INTERVAL,
    },
    lifecycle::{
        aux_window_size, label_matches, script, should_commit_handoff, should_process_attempt,
        should_show_wait_window, Gate,
    },
    paths, tray_menu,
};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, Sender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::MenuItem,
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
    AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const TRAY_MENU_REFRESH_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone, Default)]
struct SettingsTrust(Arc<Mutex<Option<(String, String)>>>);

#[derive(Clone, Default)]
struct MainTrust(Arc<Mutex<crate::picker::MainTrustState>>);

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
    let picked = crate::picker::pick_vault_directory().await?;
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
    let active_ref = active.as_ref().map(|(l, o)| (l.as_str(), o.as_str()));
    if !crate::autostart::trusted_settings_window(active_ref, window.label(), url.as_str()) {
        return Err("untrusted window".into());
    }
    Ok(crate::autostart::status().to_json())
}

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
    let active_ref = active.as_ref().map(|(l, o)| (l.as_str(), o.as_str()));
    if !crate::autostart::trusted_settings_window(active_ref, window.label(), url.as_str()) {
        return Err("untrusted window".into());
    }
    crate::autostart::set_enabled(enabled).map(|s| s.to_json())
}

#[tauri::command(rename_all = "snake_case")]
async fn bootstrap_managed_core(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    channel: String,
    enable_cli: bool,
) -> Result<(), String> {
    if !matches!(request.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|args|args.len()==2 && args.contains_key("channel") && args.contains_key("enable_cli")))
    {
        return Err("unexpected installer arguments".into());
    }
    let url = window.url().map_err(|_| "invalid window")?;
    if !crate::bootstrap::trusted(window.label(), url.as_str()) {
        return Err("untrusted window".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::bootstrap::install(&channel, enable_cli)?;
        crate::control::connected(serde_json::Value::Null)
    })
    .await
    .map_err(|_| "安装进程中断")?
    .map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Surface {
    Main,
    Settings,
}

impl Surface {
    fn as_str(self) -> &'static str {
        match self {
            Surface::Main => "main",
            Surface::Settings => "settings",
        }
    }
    fn title(self) -> &'static str {
        match self {
            Surface::Main => "qbase",
            Surface::Settings => "qbase · 设置",
        }
    }
    fn default_size(self) -> Option<(f64, f64)> {
        match self {
            Surface::Main => Some((1040.0, 720.0)),
            Surface::Settings => Some((680.0, 560.0)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum WindowTarget {
    Surface(Surface, String),
    Aux(String),
}

enum Event {
    Boot,
    Remote(bool, crate::control::Reply),
    Open(Surface),
    Browser,
    TrayAction(String),
    Reconnect(Surface),
    Close(WindowTarget),
    Quit,
}

#[derive(Clone)]
struct Control {
    gate: Gate,
    tx: Sender<(u64, Event)>,
}

impl Control {
    fn send(&self, event: Event) {
        if matches!(event, Event::Close(_) | Event::Quit | Event::Remote(true, _)) {
            self.gate.cancel()
        }
        let _ = self.tx.send((self.gate.generation(), event));
    }
    fn send_for(&self, id: u64, event: Event) {
        let _ = self.tx.send((id, event));
    }
    fn send_cleanup(&self, target: WindowTarget) {
        let _ = self.tx.send((self.gate.generation(), Event::Close(target)));
    }
}

#[derive(Default)]
struct WindowSlot {
    window: Option<WebviewWindow>,
    session: Option<Session>,
    geometry: Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>)>,
}

impl WindowSlot {
    fn destroy(&mut self) {
        if let Some(w) = self.window.take() {
            if let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) {
                self.geometry = Some((pos, size))
            }
            let _ = w.destroy();
        }
        if let Some(s) = self.session.take() {
            s.logout();
        }
    }
}

#[derive(Clone)]
struct AuxWindow {
    window: WebviewWindow,
    retiring: Arc<AtomicBool>,
}

struct Shell {
    app: AppHandle,
    control: Control,
    status: Arc<Mutex<MenuItem<tauri::Wry>>>,
    status_text: Arc<Mutex<String>>,
    tray_actions: Arc<Mutex<tray_menu::ActionRegistry>>,
    installed_revision: Arc<Mutex<Option<String>>>,
    tray_menu_last_dispatched: Option<String>,
    menu_apply_seq: Arc<AtomicU64>,
    last_tray_menu_refresh: Instant,
    dev_mode: bool,
    main: WindowSlot,
    settings: WindowSlot,
    main_trust: MainTrust,
    settings_trust: SettingsTrust,
    aux: Option<AuxWindow>,
    serial: u64,
    starting: Option<std::process::Child>,
    keepalive: KeepalivePolicy,
    keepalive_starting: Option<Instant>,
    last_keepalive_check: Instant,
    #[cfg(target_os = "windows")]
    windows_light_tray: bool,
}

impl Shell {
    fn status(&self, text: &str) {
        *self.status_text.lock().unwrap() = text.to_string();
        // Clone MenuItem and release the mutex BEFORE invoking any Tauri call on the main thread.
        let item = self.status.lock().unwrap().clone();
        let formatted = tray_menu::format_status_label(text);
        let _ = self.app.run_on_main_thread(move || {
            let _ = item.set_text(formatted);
        });
    }
    fn current_installed_revision(&self) -> Option<String> {
        self.installed_revision.lock().unwrap().clone()
    }
    fn apply_tray_menu(&mut self, parsed: Option<tray_menu::ParsedTrayMenu>) {
        let next_revision = parsed.as_ref().map(|p| p.revision.clone());
        if self.current_installed_revision() == next_revision
            && self.tray_menu_last_dispatched == next_revision
        {
            return;
        }
        let seq = self.menu_apply_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.tray_menu_last_dispatched = next_revision.clone();
        let dynamic_items = parsed.as_ref().map(|p| p.items.clone());
        let next_actions = parsed.map(|p| p.actions).unwrap_or_default();
        let app = self.app.clone();
        let status_handle = self.status.clone();
        let status_text_handle = self.status_text.clone();
        let actions_handle = self.tray_actions.clone();
        let installed_rev_handle = self.installed_revision.clone();
        let seq_handle = self.menu_apply_seq.clone();
        let dev_mode = self.dev_mode;
        let _ = self.app.run_on_main_thread(move || {
            if seq_handle.load(Ordering::SeqCst) != seq {
                return;
            }
            let current_status = status_text_handle.lock().unwrap().clone();
            if let Ok((menu, new_status)) = tray_menu::build_tray_menu(
                &app,
                dynamic_items.as_deref(),
                &current_status,
                dev_mode,
            ) {
                if seq_handle.load(Ordering::SeqCst) != seq {
                    return;
                }
                if let Some(tray) = app.tray_by_id("main") {
                    if tray.set_menu(Some(menu)).is_ok()
                        && seq_handle.load(Ordering::SeqCst) == seq
                    {
                        *status_handle.lock().unwrap() = new_status;
                        actions_handle.lock().unwrap().replace(next_actions);
                        *installed_rev_handle.lock().unwrap() = next_revision;
                    }
                }
            }
        });
    }
    fn refresh_tray_menu_from(&mut self, daemon: &daemon::Daemon) {
        // Mandatory Yield #1: centralized update guard before any IPC call.
        if is_update_in_progress(&paths::preview()) {
            return;
        }
        self.last_tray_menu_refresh = Instant::now();
        if !daemon.supports_tray_menu() {
            self.apply_tray_menu(None);
            return;
        }
        if let Ok(raw) = daemon.tray_menu() {
            let gen = self.menu_apply_seq.load(Ordering::SeqCst) + 1;
            match tray_menu::parse_tray_menu(&raw, gen) {
                Ok(parsed) => self.apply_tray_menu(Some(parsed)),
                Err(_) => self.apply_tray_menu(None),
            }
        }
    }
    fn refresh_tray_menu_if_running(&mut self) {
        // Mandatory Yield #1: never probe while update is active.
        if is_update_in_progress(&paths::preview()) {
            return;
        }
        // Mandatory Yield #2: never resurrect or probe aggressively after explicit stop.
        if self.keepalive.is_user_stopped() {
            self.apply_tray_menu(None);
            return;
        }
        self.last_tray_menu_refresh = Instant::now();
        match daemon::probe() {
            State::Running(d) => self.refresh_tray_menu_from(&d),
            State::Absent
            | State::ConfirmedDead
            | State::Unknown(daemon::Unknown::Draining) => self.apply_tray_menu(None),
            _ => {}
        }
    }
    fn handle_tray_action(&mut self, action_id: &str) {
        if is_update_in_progress(&paths::preview()) {
            self.status("服务正在更新，请稍后重试");
            return;
        }
        match daemon::probe() {
            State::Running(d) if d.supports_tray_menu() => match d.tray_action(action_id) {
                Ok(()) => {
                    self.status("运行中");
                    self.refresh_tray_menu_from(&d);
                }
                Err(_) => {
                    self.status("打开失败，请确认应用已就绪");
                }
            },
            _ => {
                self.status("打开失败，请确认应用已就绪");
            }
        }
    }
    fn active(&self, id: u64) -> bool {
        self.control.gate.generation() == id
    }
    fn slot(&self, surface: Surface) -> &WindowSlot {
        match surface {
            Surface::Main => &self.main,
            Surface::Settings => &self.settings,
        }
    }
    fn slot_mut(&mut self, surface: Surface) -> &mut WindowSlot {
        match surface {
            Surface::Main => &mut self.main,
            Surface::Settings => &mut self.settings,
        }
    }
    fn has_any_window(&self) -> bool {
        self.main.window.is_some() || self.settings.window.is_some() || self.aux.is_some()
    }
    fn sync_activation_policy(&self) {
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
    fn retire_aux(&mut self, old_aux: Option<AuxWindow>) {
        if let Some(old) = old_aux {
            old.retiring.store(true, Ordering::SeqCst);
            let _ = old.window.destroy();
        }
        self.sync_activation_policy();
    }
    fn destroy_aux(&mut self) {
        let old = self.aux.take();
        self.retire_aux(old);
    }
    fn destroy_aux_matching(&mut self, label: &str) {
        if label_matches(self.aux.as_ref().map(|aux| aux.window.label()), label) {
            self.destroy_aux();
        }
    }
    fn destroy_surface(&mut self, surface: Surface) {
        match surface {
            Surface::Main => self.main_trust.0.lock().unwrap().revoke(),
            Surface::Settings => *self.settings_trust.0.lock().unwrap() = None,
        }
        self.slot_mut(surface).destroy();
        self.sync_activation_policy();
    }
    fn destroy_surface_matching(&mut self, surface: Surface, label: &str) {
        if label_matches(self.slot(surface).window.as_ref().map(|w| w.label()), label) {
            self.destroy_surface(surface);
        }
    }
    fn destroy_all(&mut self) {
        self.main_trust.0.lock().unwrap().revoke();
        *self.settings_trust.0.lock().unwrap() = None;
        self.main.destroy();
        self.settings.destroy();
        if let Some(old) = self.aux.take() {
            old.retiring.store(true, Ordering::SeqCst);
            let _ = old.window.destroy();
        }
        self.sync_activation_policy();
    }
    fn show_aux(&mut self, id: u64, page: &str) {
        if page == "install.html" && self.active(id) {
            if let Some(existing) = &self.aux {
                if existing.window.label() == "install" {
                    let w = existing.window.clone();
                    let gate = self.control.gate.clone();
                    let _ = self.app.run_on_main_thread(move || {
                        if gate.generation() == id {
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    });
                    return;
                }
            }
        }
        let old_aux = self.aux.take();
        if !self.active(id) {
            self.retire_aux(old_aux);
            return;
        }
        self.serial += 1;
        let label = if page == "install.html" {
            "install".to_string()
        } else {
            format!("aux-{}", self.serial)
        };
        let path = format!("/{page}");
        let (width, height) = aux_window_size(page);
        let builder = WebviewWindowBuilder::new(&self.app, label.clone(), WebviewUrl::App(page.into()))
            .title("qbase")
            .inner_size(width, height)
            .center()
            .background_color(tauri::webview::Color(245, 247, 250, 255))
            .visible(false)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_navigation(move |url| {
                matches!(url.host_str(), Some("localhost" | "tauri.localhost"))
                    && url.path() == path
            });
        let Ok(w) = builder.build() else {
            self.retire_aux(old_aux);
            self.status("建窗失败，请重试");
            return;
        };
        if !self.active(id) {
            let _ = w.destroy();
            self.retire_aux(old_aux);
            return;
        }
        if matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(tauri::webview::Color(16, 20, 25, 255)));
        }
        let retiring = Arc::new(AtomicBool::new(false));
        let control = self.control.clone();
        let event_label = label.clone();
        let event_retiring = retiring.clone();
        w.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if !event_retiring.load(Ordering::SeqCst) {
                    control.send(Event::Close(WindowTarget::Aux(event_label.clone())));
                }
            }
        });
        if let Some(old) = &old_aux {
            old.retiring.store(true, Ordering::SeqCst);
        }
        self.aux = Some(AuxWindow {
            window: w.clone(),
            retiring,
        });
        self.sync_activation_policy();
        let gate = self.control.gate.clone();
        let cleanup = self.control.clone();
        let cleanup_label = label.clone();
        let main_cleanup_label = label;
        let old_aux_for_main = old_aux.clone();
        if self
            .app
            .run_on_main_thread(move || {
                let shown = gate.generation() == id && w.show().is_ok();
                if should_commit_handoff(gate.generation(), id, shown) {
                    let _ = w.set_focus();
                } else {
                    let _ = w.destroy();
                    cleanup.send_cleanup(WindowTarget::Aux(main_cleanup_label));
                }
                if let Some(old) = old_aux_for_main {
                    let _ = old.window.destroy();
                }
            })
            .is_err()
        {
            self.destroy_aux_matching(&cleanup_label);
            self.retire_aux(old_aux);
        }
    }
    fn show_surface(&mut self, id: u64, surface: Surface, session: Session) {
        let old_aux = self.aux.take();
        self.slot_mut(surface).destroy();
        self.slot_mut(surface).session = Some(session);
        if !self.active(id) {
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            return;
        }
        if let Some(s) = &self.slot(surface).session {
            if !matches!(daemon::probe(), State::Running(d) if d.current(s)) {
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
            Surface::Settings => *self.settings_trust.0.lock().unwrap() = Some((label.clone(), s.origin.clone())),
        }
        let target = format!("{}/", s.origin);
        let settings_trigger = format!("{}/#surface=settings", s.origin);
        let used = AtomicBool::new(false);
        let nav_control = self.control.clone();

        let mut builder = WebviewWindowBuilder::new(&self.app, label.clone(), url)
            .title(surface.title())
            .background_color(tauri::webview::Color(245, 247, 250, 255))
            .visible(false)
            .initialization_script(script(&s.origin, &s.token, &s.scope, surface.as_str(), s.modern))
            .on_new_window(move |req_url, _| {
                if surface == Surface::Main && req_url.as_str() == settings_trigger.as_str() {
                    nav_control.send(Event::Open(Surface::Settings));
                }
                NewWindowResponse::Deny
            })
            .on_navigation(move |nav_url| {
                nav_url.as_str() == target && !used.swap(true, Ordering::SeqCst)
            });

        if self.slot(surface).geometry.is_none() {
            if let Some((width, height)) = surface.default_size() {
                builder = builder.inner_size(width, height);
            }
        }

        let Ok(w) = builder.build() else {
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            self.status("建窗失败，请重试");
            return;
        };
        if !self.active(id) {
            let _ = w.destroy();
            self.destroy_surface(surface);
            self.retire_aux(old_aux);
            return;
        }
        if matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(tauri::webview::Color(16, 20, 25, 255)));
        }
        let control = self.control.clone();
        let event_label = label.clone();
        w.on_window_event(move |event| {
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
            old.retiring.store(true, Ordering::SeqCst);
        }
        self.slot_mut(surface).window = Some(w.clone());
        self.sync_activation_policy();
        let gate = self.control.gate.clone();
        let cleanup = self.control.clone();
        let cleanup_label = label.clone();
        let main_cleanup_label = label;
        let old_aux_for_main = old_aux.clone();
        if self
            .app
            .run_on_main_thread(move || {
                let shown = gate.generation() == id && w.show().is_ok();
                if should_commit_handoff(gate.generation(), id, shown) {
                    let _ = w.set_focus();
                } else {
                    let _ = w.destroy();
                    cleanup.send_cleanup(WindowTarget::Surface(surface, main_cleanup_label));
                }
                if let Some(old) = old_aux_for_main {
                    let _ = old.window.destroy();
                }
            })
            .is_err()
        {
            self.destroy_surface_matching(surface, &cleanup_label);
            self.retire_aux(old_aux);
        }
    }
    fn reap_starting(&mut self) {
        if self
            .starting
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))))
        {
            self.starting = None;
        }
    }
    fn probe_to_keepalive(state: &State) -> KeepaliveProbe {
        match state {
            State::Running(_) => KeepaliveProbe::Running,
            State::Absent => KeepaliveProbe::Absent,
            State::ConfirmedDead => KeepaliveProbe::ConfirmedDead,
            State::Unknown(daemon::Unknown::Draining) => KeepaliveProbe::Draining,
            State::Unknown(daemon::Unknown::Foreign) => KeepaliveProbe::Foreign,
            State::Unknown(daemon::Unknown::IncompatibleProtocol { .. }) => {
                KeepaliveProbe::Incompatible
            }
            State::Unknown(daemon::Unknown::Unverified) => KeepaliveProbe::Unverified,
        }
    }
    fn connect(&mut self, id: u64, event: Event) {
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
                if let Some(s) = self.slot(surface).session.as_ref() {
                    if matches!(daemon::probe(), State::Running(d) if d.current(s)) {
                        if let Some(w) = &self.slot(surface).window {
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                        return;
                    }
                }
            }
        }

        if paths::launcher().is_err() && !reconnect {
            self.status("请安装本地服务");
            if !browser && !boot {
                self.show_aux(id, "install.html")
            }
            return;
        }
        if (boot || reconnect) && is_update_in_progress(&paths::preview()) {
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
            if (boot || reconnect) && is_update_in_progress(&paths::preview()) {
                if boot {
                    self.keepalive.request_background_boot();
                    self.status("等待更新完成");
                }
                return;
            }
            let state = daemon::probe();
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
                if is_update_in_progress(&paths::preview()) {
                    if boot {
                        self.keepalive.request_background_boot();
                        self.status("等待更新完成");
                        return;
                    }
                    thread::sleep(Duration::from_millis(350));
                    continue;
                }
                if let Ok(file) = paths::launcher() {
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
            if matches!(
                state,
                State::Unknown(daemon::Unknown::IncompatibleProtocol { .. })
            ) {
                self.status("协议版本不兼容，请更新核心或桌面壳");
                return;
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
                if crate::control::connected(d.instance()).is_err() {
                    self.status("无法更新桌面控制信息");
                    return;
                }
                if boot {
                    self.status("运行中");
                    self.refresh_tray_menu_from(&d);
                    return;
                }
                if let Ok(s) = d.issue(browser) {
                    if !self.active(id) {
                        if !browser {
                            s.logout()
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
                            s.logout();
                        }
                        self.refresh_tray_menu_from(&d);
                        return;
                    }
                    if !browser {
                        s.logout()
                    }
                }
            }
            if self.active(id)
                && should_show_wait_window(
                    boot,
                    browser,
                    wait_shown,
                    self.has_any_window(),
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
    fn worker(mut self, rx: Receiver<(u64, Event)>) {
        loop {
            let id = self.control.gate.generation();
            let timeout = self
                .keepalive
                .next_wakeup(Instant::now())
                .map(|d| d.min(Duration::from_secs(2)))
                .unwrap_or(Duration::from_secs(2));
            match rx.recv_timeout(timeout) {
                Ok((id, event))
                    if should_process_attempt(
                        self.control.gate.generation(),
                        id,
                        matches!(event, Event::Close(_) | Event::Quit | Event::Remote(_, _)),
                    ) =>
                {
                    match event {
                    Event::Remote(quit, reply) => {
                        let had = self.has_any_window();
                        let main_ok = !quit || self.main.session.as_ref().is_none_or(|s| s.revoke());
                        let settings_ok =
                            !quit || self.settings.session.as_ref().is_none_or(|s| s.revoke());
                        let revoked = main_ok && settings_ok;
                        if quit && revoked {
                            self.main.session = None;
                            self.settings.session = None;
                            self.destroy_all();
                        }
                        let _ = reply.send((had, revoked));
                        if quit && revoked {
                            return;
                        }
                    }
                    Event::Close(WindowTarget::Surface(surface, label)) => {
                        self.destroy_surface_matching(surface, &label);
                        self.refresh_tray_menu_if_running();
                    }
                    Event::Close(WindowTarget::Aux(label)) => self.destroy_aux_matching(&label),
                    Event::TrayAction(action_id) => self.handle_tray_action(&action_id),
                    Event::Quit => {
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
                    event => self.connect(id, event),
                }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    #[cfg(target_os = "windows")]
                    if let Some(light) = windows_taskbar_uses_light_theme() {
                        if light != self.windows_light_tray {
                            if let Some(tray) = self.app.tray_by_id("main") {
                                let icon = if light {
                                    tauri::include_image!("tray-icon-dark.png")
                                } else {
                                    tauri::include_image!("tray-icon-light.png")
                                };
                                if tray.set_icon(Some(icon)).is_ok() {
                                    self.windows_light_tray = light;
                                }
                            }
                        }
                    }
                    self.reap_starting();
                    // Mandatory Yield #1: check update activity BEFORE any daemon::probe()
                    // so we never contend on daemon.lock.sqlite during qbase update.
                    if is_update_in_progress(&paths::preview()) {
                        self.main_trust.0.lock().unwrap().revoke();
                        *self.settings_trust.0.lock().unwrap() = None;
                        self.keepalive_starting = None;
                        continue;
                    }
                    let has_sessions =
                        self.main.session.is_some() || self.settings.session.is_some();
                    if has_sessions {
                        let now = Instant::now();
                        let state = daemon::probe();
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
                                        Surface::Settings => *self.settings_trust.0.lock().unwrap() = None,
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
                                                *guard = Some((w.label().to_string(), s.origin.clone()));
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
                    self.poll_keepalive();
                    if !is_update_in_progress(&paths::preview())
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
    fn poll_keepalive(&mut self) {
        let now = Instant::now();
        self.reap_starting();
        // Mandatory Yield #1: never call daemon::probe() or count failures while update is active.
        if is_update_in_progress(&paths::preview()) {
            self.keepalive_starting = None;
            return;
        }
        if let Some(started_at) = self.keepalive_starting {
            let state = daemon::probe();
            if let State::Running(d) = state {
                let _ = crate::control::connected(d.instance());
                self.keepalive.observe_running(now);
                self.keepalive_starting = None;
                self.status("运行中");
                self.refresh_tray_menu_from(&d);
                return;
            }
            if matches!(state, State::Unknown(daemon::Unknown::Draining))
                || is_update_in_progress(&paths::preview())
            {
                self.keepalive_starting = None;
                self.apply_tray_menu(None);
                return;
            }
            let exited = self.starting.is_none();
            if exited || started_at.elapsed() >= Duration::from_secs(15) {
                self.keepalive_starting = None;
                if !is_update_in_progress(&paths::preview())
                    && self.keepalive.record_start_failure(now)
                {
                    self.status("后台服务异常，请点击 打开 qbase 重试");
                }
            }
            return;
        }
        let due_for_retry = self
            .keepalive
            .next_wakeup(now)
            .is_some_and(|d| d.is_zero());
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
            match daemon::probe() {
                State::Running(d) => {
                    let _ = crate::control::connected(d.instance());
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
                State::Unknown(daemon::Unknown::IncompatibleProtocol { .. }) => {
                    self.status("协议版本不兼容，请更新核心或桌面壳");
                    KeepaliveProbe::Incompatible
                }
                State::Unknown(daemon::Unknown::Unverified) => KeepaliveProbe::Unverified,
            }
        };
        match self.keepalive.evaluate(now, probe, false) {
            KeepaliveAction::Idle => {}
            KeepaliveAction::Yield => {
                if self.keepalive.is_user_stopped() {
                    self.status("已停止（按需启动）");
                }
            }
            KeepaliveAction::CircuitTripped => {
                self.status("后台服务异常，请点击 打开 qbase 重试");
            }
            KeepaliveAction::StartDaemon => {
                // Recheck update activity immediately before spawning.
                if is_update_in_progress(&paths::preview()) {
                    return;
                }
                if let Ok(file) = paths::launcher() {
                    match paths::start(file) {
                        Ok(child) => {
                            self.starting = Some(child);
                            self.keepalive_starting = Some(now);
                            self.status("正在恢复后台服务");
                        }
                        Err(_) => {
                            if !is_update_in_progress(&paths::preview())
                                && self.keepalive.record_start_failure(now)
                            {
                                self.status("后台服务异常，请点击 打开 qbase 重试");
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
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

pub fn run() {
    if !crate::control::launch_allowed().unwrap_or(false) {
        return;
    }
    let (tx, rx) = mpsc::channel();
    let control = Control {
        gate: Gate::default(),
        tx,
    };
    let second = control.clone();
    #[cfg(target_os = "macos")]
    let reopen = control.clone();
    let main_trust = MainTrust::default();
    let main_trust_for_shell = main_trust.clone();
    let settings_trust = SettingsTrust::default();
    let settings_trust_for_shell = settings_trust.clone();
    tauri::Builder::default()
        .manage(main_trust)
        .manage(settings_trust)
        .invoke_handler(tauri::generate_handler![
            bootstrap_managed_core,
            get_autostart_status,
            set_autostart_enabled,
            pick_vault_directory
        ])
        .plugin(tauri_plugin_single_instance::init(move |_, args, _| {
            if !args.iter().any(|arg| arg == "--background")
                && crate::control::launch_allowed().unwrap_or(false)
            {
                second.send(Event::Open(Surface::Main))
            }
        }))
        .setup(move |app| {
            let background = std::env::args().any(|arg| arg == crate::autostart::BACKGROUND_ARG)
                || crate::autostart::launched_as_login_item();
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let dev_mode =
                cfg!(debug_assertions) || std::env::var("QBASE_DEV").as_deref() == Ok("1");
            let (menu, status_item) =
                tray_menu::build_tray_menu(app.handle(), None, "", dev_mode)?;
            let status = Arc::new(Mutex::new(status_item));
            let status_text = Arc::new(Mutex::new(String::new()));
            let tray_actions = Arc::new(Mutex::new(tray_menu::ActionRegistry::default()));
            let tray_actions_for_events = tray_actions.clone();
            let clicks = control.clone();
            let mut tray = TrayIconBuilder::with_id("main");
            #[cfg(target_os = "macos")]
            {
                tray = tray
                    .icon(tauri::include_image!("tray-icon.png"))
                    .icon_as_template(true);
            }
            #[cfg(target_os = "windows")]
            let windows_light_tray = windows_taskbar_uses_light_theme().unwrap_or(false);
            #[cfg(target_os = "windows")]
            {
                // W2: transparent monochrome silhouette matching Windows taskbar theme
                // (dark charcoal on light taskbar, white on dark taskbar).
                let tray_icon = if windows_light_tray {
                    tauri::include_image!("tray-icon-dark.png")
                } else {
                    tauri::include_image!("tray-icon-light.png")
                };
                tray = tray.icon(tray_icon);
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                tray = tray.icon(app.default_window_icon().unwrap().clone());
            }
            tray.menu(&menu)
                .on_menu_event(move |_, event| match event.id.as_ref() {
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
            crate::control::start(
                move |quit, tx| remote.send(Event::Remote(quit, tx)),
                move || handle.exit(0),
            )?;
            crate::bootstrap::refresh();
            control.send(if background {
                Event::Boot
            } else {
                Event::Open(Surface::Main)
            });
            let shell = Shell {
                app: app.handle().clone(),
                control,
                status,
                status_text,
                tray_actions,
                installed_revision: Arc::new(Mutex::new(None)),
                tray_menu_last_dispatched: None,
                menu_apply_seq: Arc::new(AtomicU64::new(0)),
                last_tray_menu_refresh: Instant::now(),
                dev_mode,
                main: WindowSlot::default(),
                settings: WindowSlot::default(),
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
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                api.prevent_exit()
            }
        });
}
