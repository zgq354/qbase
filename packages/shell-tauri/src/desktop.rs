use crate::diagnostics::log;
mod service;
use crate::tray_menu::MenuMode;
use crate::{
    bootstrap::InstallProgress,
    daemon::{self, Issuer, Session, State},
    keepalive::{
        decide_auto_reconnect, is_update_in_progress, AutoReconnectDecision, KeepaliveAction,
        KeepalivePolicy, KeepaliveProbe, KEEPALIVE_POLL_INTERVAL,
    },
    lifecycle::{
        aux_window_size, label_matches, script, should_commit_handoff, should_process_attempt,
        should_show_wait_window, AuxPhase, Gate,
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
    menu::MenuItem, tray::TrayIconBuilder, webview::NewWindowResponse, AppHandle, WebviewUrl,
    Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

fn auxiliary_url(url: &str, path: &str) -> bool {
    ["tauri://localhost", "http://tauri.localhost"]
        .iter()
        .any(|origin| url.strip_prefix(origin) == Some(path))
}

#[derive(Debug, PartialEq, Eq)]
enum Recovery {
    Retry,
    Repair,
    Website,
    OpenLogs,
}

fn recovery(source: &str, url: &str) -> Option<Recovery> {
    match source {
        "/install.html" | "/retry.html" if auxiliary_url(url, "/open-logs") => {
            Some(Recovery::OpenLogs)
        }
        "/retry.html" | "/upgrade.html" | "/install.html" if auxiliary_url(url, "/wait.html") => {
            Some(Recovery::Retry)
        }
        "/retry.html" | "/upgrade.html" if auxiliary_url(url, "/install.html") => {
            Some(Recovery::Repair)
        }
        "/upgrade.html" if auxiliary_url(url, "/website.html") => Some(Recovery::Website),
        _ => None,
    }
}

#[test]
fn recovery_requires_allowed_source_and_exact_destination() {
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        for source in ["/retry.html", "/upgrade.html"] {
            assert_eq!(
                recovery(source, &format!("{origin}/wait.html")),
                Some(Recovery::Retry)
            );
            assert_eq!(
                recovery(source, &format!("{origin}/install.html")),
                Some(Recovery::Repair)
            );
            for suffix in ["?url=x", "#", "/"] {
                assert_eq!(
                    recovery(source, &format!("{origin}/install.html{suffix}")),
                    None
                );
            }
        }
        let website = format!("{origin}/website.html");
        assert_eq!(recovery("/upgrade.html", &website), Some(Recovery::Website));
        assert_eq!(recovery("/retry.html", &website), None);
        assert_eq!(
            recovery("/install.html", &format!("{origin}/wait.html")),
            Some(Recovery::Retry)
        );
        assert_eq!(
            recovery("/wait.html", &format!("{origin}/install.html")),
            None
        );
        assert_eq!(recovery("/main", &website), None);
        assert_eq!(recovery("/upgrade.html", "https://qbase.zgq.me/"), None);
    }
}

#[test]
fn auxiliary_navigation_requires_exact_url() {
    for url in [
        "tauri://localhost/wait.html",
        "http://tauri.localhost/wait.html",
    ] {
        assert!(auxiliary_url(url, "/wait.html"));
        for suffix in ["?x", "#x", "/extra"] {
            assert!(!auxiliary_url(&format!("{url}{suffix}"), "/wait.html"));
        }
    }
    for url in [
        "http://localhost/wait.html",
        "http://tauri.localhost:8080/wait.html",
        "tauri://user@localhost/wait.html",
    ] {
        assert!(!auxiliary_url(url, "/wait.html"));
    }
}

const TRAY_MENU_REFRESH_INTERVAL: Duration = Duration::from_secs(15);

fn tray_interaction_due(mode: MenuMode, user_stopped: bool, elapsed: Duration) -> bool {
    mode == MenuMode::Normal && !user_stopped && elapsed >= Duration::from_secs(1)
}

#[test]
fn tray_interactions_respect_throttle_and_connection_state() {
    let interval = Duration::from_secs(1);
    assert!(!tray_interaction_due(MenuMode::Normal, false, Duration::from_millis(999)));
    assert!(tray_interaction_due(MenuMode::Normal, false, interval));
    assert!(!tray_interaction_due(MenuMode::Normal, true, interval));
    assert!(!tray_interaction_due(MenuMode::UpgradeRequired, false, interval));
}

#[derive(Clone, Default)]
struct SettingsTrust(Arc<Mutex<Option<(String, String, String)>>>);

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
    let active_ref = active.as_ref().map(|(l, o, _)| (l.as_str(), o.as_str()));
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
    let active_ref = active.as_ref().map(|(l, o, _)| (l.as_str(), o.as_str()));
    if !crate::autostart::trusted_settings_window(active_ref, window.label(), url.as_str()) {
        return Err("untrusted window".into());
    }
    crate::autostart::set_enabled(enabled)
        .inspect_err(|_| log("ERROR", "autostart", "toggle_failed"))
        .map(|s| s.to_json())
}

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
    let progress = args.get("progress")
        .map(|id| id.as_str().ok_or(invalid)?.parse().map_err(|_| invalid))
        .transpose()?;
    Ok((channel, progress))
}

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
    for invalid in [json!({"channel":"/private/file"}), json!({}), json!({"channel": null}), json!({"channel": 7})] {
        assert!(installer_args(&invalid).is_err());
    }
    for extra in [json!({"progress":null}), json!({"progress":"7"}), json!({"extra":1})] {
        let mut body = extra;
        body["channel"] = json!("preview");
        assert!(installer_args(&body).is_err());
    }
}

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Surface {
    Main,
    Settings,
}

fn allow_external_release_notes(surface: Surface, url: &str) -> bool {
    surface == Surface::Settings && crate::bootstrap::is_allowed_release_notes_url(url)
}

#[test]
fn only_settings_can_open_official_release_notes() {
    let official = "https://qbase.zgq.me/changelog.md";
    assert!(allow_external_release_notes(Surface::Settings, official));
    assert!(!allow_external_release_notes(Surface::Main, official));
    for surface in [Surface::Main, Surface::Settings] {
        assert!(!allow_external_release_notes(surface, "https://example.org/"));
    }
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
    Aux(u64),
}

enum Event {
    Maintenance(service::Job),
    UpdateFinished(service::Completion),
    RestoreSurface(Surface, String),
    ServiceResultShown(String),
    Boot,
    Guide,
    Recover(u64, Recovery),
    ExitDesktop,
    QuitForUpdate(crate::control::Reply),
    Open(Surface),
    Browser,
    RefreshTray,
    TrayAction(String),
    Reconnect(Surface),
    Close(WindowTarget),
    Quit,
}

struct RetiredSession {
    session: Arc<Session>,
    in_flight: bool,
}

#[derive(Default)]
struct Retirements {
    // Lost issuance replies have no token to retry. One entry per issuer suffices.
    uncertain: std::collections::HashSet<String>,
    sessions: Vec<RetiredSession>,
}

impl Retirements {
    fn is_empty(&self) -> bool {
        self.uncertain.is_empty() && self.sessions.is_empty()
    }

    fn finish(&mut self, session: &Arc<Session>, confirmed: bool) {
        self.sessions.retain_mut(|entry| {
            if !Arc::ptr_eq(&entry.session, session) {
                return true;
            }
            entry.in_flight = false;
            !confirmed
        });
    }
}

#[derive(Clone)]
struct Control {
    gate: Gate,
    recovery: Arc<Mutex<service::RecoverySlots>>,
    menu_apply_seq: Arc<AtomicU64>,
    tray_actions: Arc<Mutex<tray_menu::ActionRegistry>>,
    has_window: Arc<AtomicBool>,
    upgrading: Arc<AtomicBool>,
    retirements: Arc<Mutex<Retirements>>,
    probe_issuer: fn() -> Issuer,
    revoke_session: Arc<dyn Fn(&Session) -> bool + Send + Sync>,
    tx: Sender<(u64, Event)>,
}

impl Control {
    fn channel() -> (Self, Receiver<(u64, Event)>) {
        let (tx, rx) = mpsc::channel();
        let control = Self {
            gate: Gate::default(),
            recovery: Arc::default(),
            tray_actions: Arc::default(),
            menu_apply_seq: Arc::default(),
            has_window: Arc::default(),
            upgrading: Arc::default(),
            retirements: Arc::default(),
            probe_issuer: daemon::probe_issuer,
            revoke_session: Arc::new(Session::revoke),
            tx,
        };
        (control, rx)
    }

    fn allows_connection(&self) -> bool {
        self.mode() == MenuMode::Normal
    }

    fn exit_desktop_only(&self, event: &Event) -> bool {
        matches!(event, Event::ExitDesktop)
            || (matches!(event, Event::Quit) && !self.allows_connection())
    }

    fn mode(&self) -> MenuMode {
        if self.upgrading.load(Ordering::SeqCst) {
            MenuMode::UpgradeRequired
        } else {
            MenuMode::Normal
        }
    }

    fn remote(&self, quit: bool, reply: crate::control::Reply) {
        if quit {
            self.send(Event::QuitForUpdate(reply));
        } else {
            // Status must not queue behind a connection attempt.
            let _ = reply.send(crate::control::Response {
                window: self.has_window.load(Ordering::SeqCst),
                revoked: true,
                upgrading: self.upgrading.load(Ordering::SeqCst),
            });
        }
    }
    fn process_event(&self, id: u64, event: &Event) -> bool {
        let urgent = matches!(
            event,
            Event::UpdateFinished(_) | Event::RestoreSurface(..) | Event::ServiceResultShown(_)
                | Event::Close(_) | Event::Quit | Event::ExitDesktop | Event::QuitForUpdate(_)
        );
        let foreground =
            !self.allows_connection() && matches!(event, Event::Open(_) | Event::Guide);
        should_process_attempt(self.gate.generation(), id, urgent || foreground)
    }

    // The worker registers each retirement before starting background IPC.
    // A late receipt can only complete that exact session, never a replacement.
    fn track(&self, session: Session, in_flight: bool) -> Arc<Session> {
        let session = Arc::new(session);
        self.retirements
            .lock()
            .unwrap()
            .sessions
            .push(RetiredSession {
                session: session.clone(),
                in_flight,
            });
        session
    }

    fn retire_session(&self, session: Session, reverify: bool) -> Option<thread::JoinHandle<()>> {
        let session = self.track(session, reverify);
        if !reverify {
            // Discovery already found an incompatible peer. Do not send credentials.
            return None;
        }
        let pending = self.retirements.clone();
        let probe = self.probe_issuer;
        let revoke = self.revoke_session.clone();
        let retry = session.clone();
        let job = thread::Builder::new().spawn(move || {
            let confirmed = match probe() {
                Issuer::Gone => true,
                Issuer::Running(id) => id != session.instance || revoke(&session),
                Issuer::Unknown => false,
            };
            pending.lock().unwrap().finish(&session, confirmed);
        });
        if job.is_err() {
            self.retirements.lock().unwrap().finish(&retry, false);
        }
        job.ok()
    }

    fn uncertain_issue(&self, issuer: &str) {
        self.retirements
            .lock()
            .unwrap()
            .uncertain
            .insert(issuer.to_owned());
    }

    fn logout(&self, session: Session) {
        self.track(session, false);
        self.resolve_sessions(&mut []);
    }

    // Only the worker adds sessions. Background jobs may finish while probing;
    // never hold the tracking lock across discovery or revocation IPC.
    fn resolve_sessions(&self, active: &mut [Option<Session>]) -> bool {
        let has_active = active.iter().any(Option::is_some);
        if !has_active && self.retirements.lock().unwrap().is_empty() {
            return true;
        }
        let issuer = (self.probe_issuer)();
        let mut pending = self.retirements.lock().unwrap();
        let id = match issuer {
            Issuer::Unknown => return !has_active && pending.is_empty(),
            Issuer::Gone => {
                *pending = Retirements::default();
                return true;
            }
            Issuer::Running(id) => id,
        };
        // Sessions live only in the issuing process's memory.
        pending.uncertain.retain(|issuer| *issuer == id);
        pending
            .sessions
            .retain(|entry| entry.session.instance == id);
        let retries: Vec<_> = pending
            .sessions
            .iter()
            .filter(|entry| !entry.in_flight)
            .map(|entry| entry.session.clone())
            .collect();
        drop(pending);
        for session in retries {
            if (self.revoke_session)(&session) {
                self.retirements.lock().unwrap().finish(&session, true);
            }
        }
        if !self.retirements.lock().unwrap().is_empty() {
            return false;
        }

        // The worker may receive quit before reconnect replaces a stale window.
        // Do not retry an already confirmed slot if the other one fails.
        for slot in active.iter_mut() {
            if slot
                .as_ref()
                .is_some_and(|session| session.instance != id || (self.revoke_session)(session))
            {
                *slot = None;
            }
        }
        active.iter().all(Option::is_none)
    }

    // Called on the worker, after any in-flight transition has retired its windows.
    fn quit_for_update(
        &self,
        reply: crate::control::Reply,
        active: &mut [Option<Session>],
        close: impl FnOnce(),
    ) -> bool {
        let window = self.has_window.load(Ordering::SeqCst);
        let upgrading = !self.allows_connection();
        let revoked = self.resolve_sessions(active);
        if revoked {
            close();
        }
        let delivered = reply
            .send(crate::control::Response {
                window,
                revoked,
                upgrading,
            })
            .is_ok();
        revoked && delivered
    }
    fn send(&self, event: Event) {
        let id = match &event {
            Event::Close(WindowTarget::Aux(serial)) => {
                let Some(id) = self.gate.close_aux(*serial) else {
                    return;
                };
                id
            }
            Event::Close(WindowTarget::Surface(surface, label)) => {
                if self.recovery.lock().unwrap().close(*surface, label) {
                    self.gate.cancel();
                }
                self.gate.generation()
            }
            Event::Quit
            | Event::ExitDesktop
            | Event::QuitForUpdate(_) => {
                self.gate.cancel();
                self.gate.generation()
            }
            _ => self.gate.generation(),
        };
        self.send_for(id, event);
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
    fn destroy(&mut self, control: &Control) {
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
struct AuxWindow {
    serial: u64,
    window: WebviewWindow,
    phase: AuxPhase,
}

// Keep policy publication outside the namesake unregistration gap. Build
// returns only after the replacement is registered, or on any early exit.
trait AuxiliaryHost {
    fn discard_namesake(&mut self, label: &str);
    fn sync_activation_policy(&self);
    fn replace_aux<T>(&mut self, label: &str, build: impl FnOnce(&mut Self) -> T) -> T {
        self.discard_namesake(label);
        let result = build(self);
        self.sync_activation_policy();
        result
    }
}

struct Shell {
    app: AppHandle,
    control: Control,
    status: Arc<Mutex<MenuItem<tauri::Wry>>>,
    status_text: Arc<Mutex<String>>,
    installed_revision: Arc<Mutex<(MenuMode, Option<String>)>>,
    tray_menu_last_dispatched: (MenuMode, Option<String>),
    last_tray_menu_refresh: Instant,
    dev_mode: bool,
    main: WindowSlot,
    settings: WindowSlot,
    service_result: Option<&'static str>,
    updating: bool,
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

// The worker owns the transition. Only native window and menu operations
// need a Tauri runtime, so the same transition can run in headless tests.
trait UpgradeHost {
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
        if self.aux.as_ref().is_some_and(|old| old.window.label() == label) {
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
        self.installed_revision.lock().unwrap().1.clone()
    }
    fn apply_tray_menu(&mut self, parsed: Option<tray_menu::ParsedTrayMenu>) {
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
    fn probe(&mut self, foreground: bool) -> Option<State> {
        if !self.control.allows_connection() {
            return None;
        }
        self.accept_probe(daemon::probe(), foreground)
    }
    fn refresh_tray_menu_from(&mut self, daemon: &daemon::Daemon) {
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
    fn refresh_tray_menu_if_running(&mut self) {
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
    fn handle_tray_action(&mut self, action_id: &str) {
        if is_update_in_progress(&paths::managed()) {
            self.status("服务正在更新，请稍后重试");
            return;
        }
        let Some(state) = self.probe(false) else {
            return;
        };
        match state {
            State::Running(d) if d.supports_tray_menu() => {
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
    fn dispose_aux(&self, old_aux: Option<AuxWindow>) {
        if let Some(old) = old_aux {
            self.control.gate.retire_aux(old.serial);
            let _ = old.window.destroy();
        }
    }
    fn retire_aux(&mut self, old_aux: Option<AuxWindow>) {
        self.dispose_aux(old_aux);
        self.sync_activation_policy();
    }
    fn destroy_aux(&mut self) {
        let old = self.aux.take();
        self.retire_aux(old);
    }
    fn destroy_aux_matching(&mut self, serial: u64) {
        if self.aux.as_ref().is_some_and(|aux| aux.serial == serial) {
            self.destroy_aux();
        }
    }
    fn destroy_surface(&mut self, surface: Surface) {
        match surface {
            Surface::Main => self.main_trust.0.lock().unwrap().revoke(),
            Surface::Settings => *self.settings_trust.0.lock().unwrap() = None,
        }
        let control = self.control.clone();
        self.slot_mut(surface).destroy(&control);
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
        self.main.destroy(&self.control);
        self.settings.destroy(&self.control);
        if let Some(old) = self.aux.take() {
            self.control.gate.retire_aux(old.serial);
            let _ = old.window.destroy();
        }
        self.sync_activation_policy();
    }
    fn show_aux(&mut self, id: u64, page: &str) {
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
                            id, existing.serial, &mut existing.phase, AuxPhase::Idle,
                        );
                    }
                    self.sync_activation_policy();
                    return;
                }
            }
        }
        let label = if page == "install.html" { "install" } else { "aux" };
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
            .state::<crate::window_sizing::WindowSizing>()
            .begin(label);
        let dark = paths::data_path().ok().and_then(|home| crate::preferences::dark(&home));
        let builder =
            WebviewWindowBuilder::new(&self.app, label, WebviewUrl::App(page.into()))
                .title("qbase")
                .inner_size(width, height)
                .prevent_overflow()
                .center()
                .background_color(window_background(dark.unwrap_or(false)))
                .visible(false)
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
        if !self.active(id) {
            let _ = w.destroy();
            self.dispose_aux(old_aux);
            return None;
        }
        if dark.is_none() && matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(window_background(true)));
        }
        crate::window_sizing::watch(&w, sizing);
        let waiting = page == "wait.html";
        if !self.control.gate.activate_aux(id, serial, waiting) {
            let _ = w.destroy();
            self.dispose_aux(old_aux);
            return None;
        }
        let control = self.control.clone();
        w.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                control.send(Event::Close(WindowTarget::Aux(serial)));
            }
        });
        self.aux = Some(AuxWindow {
            serial,
            window: w.clone(),
            phase: if waiting { AuxPhase::Waiting } else { AuxPhase::Idle },
        });
        Some((serial, w, old_aux))
    }
    fn show_surface(&mut self, id: u64, surface: Surface, session: Session) {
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
                *self.settings_trust.0.lock().unwrap() = Some((label.clone(), s.origin.clone(), s.instance.clone()))
            }
        }
        let target = format!("{}/", s.origin);
        let settings_trigger = format!("{}/#surface=settings", s.origin);
        let used = AtomicBool::new(false);
        let nav_control = self.control.clone();

        let dark = paths::data_path().ok().and_then(|home| crate::preferences::dark(&home));
        let mut builder = WebviewWindowBuilder::new(&self.app, label.clone(), url)
            .title(surface.title())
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
            ))
            .on_new_window(move |req_url, _| {
                if surface == Surface::Main && req_url.as_str() == settings_trigger.as_str() {
                    nav_control.send(Event::Open(Surface::Settings));
                } else if allow_external_release_notes(surface, req_url.as_str()) {
                    let _ = open::that_detached(req_url.as_str());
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
        let event_label = label.clone();
        w.on_window_event(move |event| {
            if surface == Surface::Main && matches!(event, WindowEvent::Focused(false)) {
                control.send(Event::RefreshTray);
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
                let closing = cleanup.recovery.lock().unwrap().closing(&main_cleanup_label);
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
                    cleanup.send_cleanup(WindowTarget::Surface(surface, main_cleanup_label.clone()));
                }
                cleanup.recovery.lock().unwrap().finish_show(&main_cleanup_label);
                if let Some(old) = old_aux_for_main {
                    let _ = old.window.destroy();
                }
            })
            .is_err()
        {
            self.control.recovery.lock().unwrap().finish_show(&cleanup_label);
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
            State::Unknown(
                daemon::Unknown::IncompatibleProtocol { .. } | daemon::Unknown::Incompatible(_),
            ) => KeepaliveProbe::Incompatible,
            State::Unknown(daemon::Unknown::Unverified) => KeepaliveProbe::Unverified,
        }
    }
    fn connect(&mut self, id: u64, event: Event) {
        self.connect_attempt(id, event);
        // All exits, including update yields and control publication failures.
        // A handoff consumes the source. Refocusing install returns it to Idle.
        if self.aux.as_ref().is_some_and(|aux| aux.phase.cleanup_after_attempt()) {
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
                            let _ = w.unminimize();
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
                if crate::control::connected(d.instance()).is_err() {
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
                    wait_shown || self.aux.as_ref().is_some_and(|aux| aux.phase == AuxPhase::Waiting),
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
                        Event::UpdateFinished(done) => self.update_finished(done),
                        Event::RestoreSurface(surface, label) => self.restore_surface(id, surface, label),
                        Event::ServiceResultShown(label) => {
                            service::consume_notice(&mut self.service_result,
                                self.settings.window.as_ref().map(|w| w.label()), &label);
                        }
                        Event::Open(surface) if self.updating => {
                            if let Some(w) = &self.slot(surface).window {
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            } else {
                                self.status("正在更新，请稍后打开");
                            }
                        }
                        Event::Browser if self.updating => self.status("正在更新，请稍后打开"),
                        Event::Guide | Event::Open(_) if !self.control.allows_connection() => {
                            self.show_page("upgrade.html");
                        }
                        Event::Recover(source, action) => {
                            let Some(aux) = self.aux.as_mut().filter(|aux| aux.serial == source) else {
                                continue;
                            };
                            match action {
                                Recovery::OpenLogs => {
                                    if crate::diagnostics::open_logs().is_err() {
                                        log("WARN", "recovery", "open_logs_failed");
                                    }
                                }
                                Recovery::Repair => self.show_aux(id, "install.html"),
                                Recovery::Website => {
                                    let _ = open::that_detached("https://qbase.zgq.me/");
                                }
                                Recovery::Retry => {
                                    if !self.control.gate.bind_aux_attempt(
                                        id, source, &mut aux.phase, AuxPhase::Retrying,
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
                        Event::QuitForUpdate(reply) => {
                            let mut closed = false;
                            let mut active =
                                [self.main.session.take(), self.settings.session.take()];
                            if self
                                .control
                                .clone()
                                .quit_for_update(reply, &mut active, || {
                                    closed = true;
                                    self.destroy_all();
                                })
                            {
                                return;
                            }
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
                            self.destroy_surface_matching(surface, &label);
                            self.refresh_tray_menu_if_running();
                        }
                        Event::Close(WindowTarget::Aux(serial)) => self.destroy_aux_matching(serial),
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
                                                *guard = Some((w.label().to_string(), s.origin.clone(), s.instance.clone()));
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
                    if self.aux.as_ref().is_some_and(|a| a.window.label() == "install") {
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
                let _ = crate::control::connected(d.instance());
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
        .manage(crate::window_sizing::WindowSizing::default())
        .invoke_handler(tauri::generate_handler![
            bootstrap_managed_core,
            crate::window_sizing::set_window_content_size,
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
                && crate::control::launch_allowed().unwrap_or(false)
            {
                second.send(Event::Open(Surface::Main))
            }
        }))
        .setup(move |app| {
            let background = std::env::args().any(|arg| arg == crate::autostart::BACKGROUND_ARG)
                || crate::autostart::launched_as_login_item();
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
            #[cfg(target_os = "macos")]
            {
                tray = tray.icon_templated(tauri::include_image!("tray-icon.png"));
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
                .on_tray_icon_event(move |_, event| {
                    use tauri::tray::TrayIconEvent;
                    if matches!(
                        event,
                        TrayIconEvent::Enter { .. } | TrayIconEvent::Click { .. }
                    ) {
                        hover.send(Event::RefreshTray);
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
            crate::control::start(
                move |quit, tx| remote.remote(quit, tx),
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
                installed_revision: Arc::default(),
                tray_menu_last_dispatched: (MenuMode::Normal, None),
                last_tray_menu_refresh: Instant::now(),
                dev_mode,
                main: WindowSlot::default(),
                settings: WindowSlot::default(),
                service_result: None,
                updating: false,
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

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn namesake_replacement_publishes_only_the_final_activation_policy() {
        struct Host {
            label: Option<&'static str>,
            policies: std::cell::RefCell<Vec<bool>>,
        }
        impl AuxiliaryHost for Host {
            fn discard_namesake(&mut self, label: &str) {
                assert_eq!(self.label.take(), Some(label));
            }
            fn sync_activation_policy(&self) {
                self.policies.borrow_mut().push(self.label.is_some());
            }
        }
        for success in [true, false] {
            let mut host = Host { label: Some("aux"), policies: Default::default() };
            host.replace_aux("aux", |host| {
                assert!(host.label.is_none());
                assert!(host.policies.borrow().is_empty());
                if success {
                    host.label = Some("aux");
                }
            });
            assert_eq!(host.policies.into_inner(), vec![success]);
        }
    }

    #[test]
    fn delayed_wait_close_cannot_cancel_a_replacement() {
        let (control, rx) = Control::channel();
        let id = control.gate.generation();
        assert!(control.gate.activate_aux(id, 1, true));
        let callback = control.clone();
        let (ready, entered) = mpsc::channel();
        let (resume, resumed) = mpsc::channel();
        let close = thread::spawn(move || {
            ready.send(()).unwrap();
            resumed.recv().unwrap();
            callback.send(Event::Close(WindowTarget::Aux(1)));
        });
        entered.recv().unwrap();
        control.gate.retire_aux(1);
        control.gate.cancel();
        let next = control.gate.generation();
        assert!(control.gate.activate_aux(next, 2, false));
        resume.send(()).unwrap();
        close.join().unwrap();
        assert!(rx.try_recv().is_err());
        assert_eq!(control.gate.generation(), next);

        control.send(Event::Close(WindowTarget::Aux(2)));
        assert!(matches!(rx.try_recv(), Ok((_, Event::Close(WindowTarget::Aux(2))))));
        assert_eq!(control.gate.generation(), next);
        assert!(control.gate.activate_aux(next, 3, true));
        control.send(Event::Close(WindowTarget::Aux(3)));
        control.send(Event::Close(WindowTarget::Aux(3)));
        assert_eq!(control.gate.generation(), next + 1);
        assert!(matches!(rx.try_recv(), Ok((_, Event::Close(WindowTarget::Aux(3))))));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn wait_token_is_bound_to_the_attempt_even_before_retirement() {
        let gate = Gate::default();
        assert!(gate.activate_aux(0, 1, true));
        gate.cancel();
        assert!(!gate.activate_aux(0, 2, true));
        assert_eq!(gate.close_aux(1), Some(1));
        assert_eq!(gate.generation(), 1);
        assert!(gate.activate_aux(1, 3, true));
        assert!(gate.activate_aux(1, 4, true));
        gate.retire_aux(3);
        assert_eq!(gate.close_aux(3), None);
        assert_eq!(gate.close_aux(4), Some(2));
    }

    struct Host {
        control: Control,
        policy: KeepalivePolicy,
        menu: MenuMode,
        page: Option<String>,
        retired: Vec<Surface>,
        reverify: Vec<bool>,
    }

    impl UpgradeHost for Host {
        fn control(&self) -> &Control {
            &self.control
        }
        fn suspend_keepalive(&mut self) {
            self.policy
                .evaluate(Instant::now(), KeepaliveProbe::Incompatible, false);
        }
        fn install_menu(&mut self) {
            self.menu = self.control.mode();
        }
        fn retire(&mut self, surface: Surface, reverify: bool) {
            self.retired.push(surface);
            self.reverify.push(reverify);
        }
        fn show_page(&mut self, page: &str) {
            self.page = Some(page.into());
        }
    }

    fn host() -> Host {
        Host {
            control: Control::channel().0,
            policy: KeepalivePolicy::default(),
            menu: MenuMode::Normal,
            page: None,
            retired: vec![],
            reverify: vec![],
        }
    }

    fn rejected() -> anyhow::Result<serde_json::Value> {
        daemon::decode_response(json!({
            "id":"tray", "ok":false, "code":"UPGRADE_REQUIRED",
            "target":"shell", "error":"Update desktop"
        }))
    }

    #[test]
    fn discovery_replaces_wait_before_health_and_background_stays_silent() {
        for waiting in [true, false] {
            let mut shell = host();
            shell.page = waiting.then(|| "wait.html".into());
            shell.control.has_window.store(waiting, Ordering::SeqCst);
            let state = daemon::check_discovery(json!({"ipc_protocol_version": 2}), |_| {
                panic!("health must not run")
            })
            .unwrap();
            assert!(shell.accept_probe(state, false).is_none());
            assert_eq!(shell.menu, MenuMode::UpgradeRequired);
            assert_eq!(shell.page.as_deref(), waiting.then_some("upgrade.html"));
            assert_eq!(shell.reverify, [false, false]);
        }
    }

    #[test]
    fn issue_session_rejection_cancels_attempt_and_prevents_monitor_reconnect() {
        let mut shell = host();
        let attempt = shell.control.gate.generation();
        shell.policy.record_start_failure(Instant::now());
        let error = rejected().unwrap_err();
        assert_eq!(
            error.downcast_ref(),
            Some(&daemon::IpcError::UpgradeRequired {
                target: Some("shell".into()),
                message: "Update desktop".into()
            })
        );
        assert!(shell.accept_ipc(rejected(), true).is_none());
        assert_ne!(shell.control.gate.generation(), attempt);
        assert!(!shell.control.allows_connection());
        assert_eq!(shell.retired, [Surface::Main, Surface::Settings]);
        assert_eq!(shell.policy.next_wakeup(Instant::now()), None);
        assert_eq!(shell.page.as_deref(), Some("upgrade.html"));
        assert!(shell.control.exit_desktop_only(&Event::Quit));
    }

    #[test]
    fn tray_menu_rejection_invalidates_pending_install_and_both_generations() {
        let mut shell = host();
        let seq = shell.control.menu_apply_seq.load(Ordering::SeqCst);
        for id in ["old", "new"] {
            shell
                .control
                .tray_actions
                .lock()
                .unwrap()
                .replace([(id.into(), "action".into())].into());
        }
        assert!(shell.accept_ipc(rejected(), false).is_none());
        assert!(shell.control.menu_apply_seq.load(Ordering::SeqCst) > seq);
        let actions = shell.control.tray_actions.lock().unwrap();
        assert!(actions.resolve("old").is_none() && actions.resolve("new").is_none());
        assert_eq!(shell.menu, MenuMode::UpgradeRequired);
        assert_eq!(
            tray_menu::UPGRADE_ITEMS.map(|(_, text, enabled)| (text, enabled)),
            [
                ("版本不兼容，需升级", false),
                ("查看升级指引", true),
                ("仅退出桌面端", true)
            ]
        );
    }

    #[test]
    fn queued_open_survives_background_discovery_but_reconnect_does_not() {
        let (control, rx) = Control::channel();
        let mut shell = host();
        shell.control = control.clone();
        control.send(Event::Open(Surface::Main));
        control.send(Event::Reconnect(Surface::Main));
        let reason = daemon::negotiate_ipc_protocol(Some(2)).unwrap_err();
        assert!(shell.accept_probe(State::Unknown(reason), false).is_none());
        assert!(shell.page.is_none());
        let (id, open) = rx.try_recv().unwrap();
        assert_ne!(id, control.gate.generation());
        assert!(control.process_event(id, &open));
        let (id, reconnect) = rx.try_recv().unwrap();
        assert!(!control.process_event(id, &reconnect));
    }

    fn update_receipt(control: &Control) -> bool {
        let (tx, rx) = mpsc::channel();
        let mut closed = false;
        let exit = control.quit_for_update(tx, &mut [], || closed = true);
        let receipt = rx.try_recv().unwrap();
        assert_eq!(exit, receipt.revoked);
        assert_eq!(closed, receipt.revoked);
        receipt.revoked
    }

    #[test]
    fn only_uncertain_session_requests_block_update_exit() {
        let refused = json!({"id":"tray","ok":false,"code":"DAEMON_UNAVAILABLE"});
        for (browser, response, expected) in [
            (false, Ok(refused.to_string().into_bytes()), true),
            (
                false,
                Ok(br#"{"id":"tray","ok":true,"data":"#.to_vec()),
                false,
            ),
            (
                false,
                Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into()),
                false,
            ),
            (
                true,
                Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into()),
                true,
            ),
        ] {
            let (mut control, _) = Control::channel();
            control.probe_issuer = || Issuer::Running("test".into());
            assert!(daemon::issuance_response(response, browser, || {
                control.uncertain_issue("test");
            })
            .is_err());
            let (tx, rx) = mpsc::channel();
            assert_eq!(control.quit_for_update(tx, &mut [], || {}), expected);
            assert_eq!(rx.recv().unwrap().revoked, expected);
        }
    }

    fn test_session() -> Session {
        Session::missing_issuer("http://127.0.0.1:1".into())
    }

    fn failed_window_logout() -> Control {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("test".into());
        control.revoke_session = Arc::new(|_| false);
        let mut slot = WindowSlot {
            session: Some(test_session()),
            ..WindowSlot::default()
        };
        slot.destroy(&control);
        assert!(slot.session.is_none());
        assert_eq!(control.retirements.lock().unwrap().sessions.len(), 1);
        control
    }

    #[test]
    fn replacement_clears_failed_logout_and_lost_issue_reply() {
        let mut control = failed_window_logout();
        control.uncertain_issue("test");
        control.probe_issuer = || Issuer::Running("replacement".into());
        control.revoke_session = Arc::new(|_| panic!("never send a token to the replacement"));
        assert!(update_receipt(&control));
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn live_issuer_still_rejects_logout() {
        let control = failed_window_logout();
        assert!(!update_receipt(&control));
        assert!(!update_receipt(&control));
    }

    #[test]
    fn live_issuer_confirms_retry_after_transient_failure() {
        let mut control = failed_window_logout();
        control.revoke_session = Arc::new(|session| {
            assert_eq!(session.instance, "test");
            assert_eq!(session.token, "a".repeat(64));
            true
        });
        assert!(update_receipt(&control));
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn unknown_issuer_blocks_until_verified_gone() {
        let mut control = failed_window_logout();
        control.probe_issuer = || Issuer::Unknown;
        control.revoke_session = Arc::new(|_| panic!("issuer not verified"));
        assert!(!update_receipt(&control));
        control.probe_issuer = || Issuer::Gone;
        assert!(update_receipt(&control));
    }

    #[test]
    fn replacement_only_clears_the_previous_issuer() {
        let mut control = failed_window_logout();
        control.probe_issuer = || Issuer::Running("new".into());
        control.uncertain_issue("new");
        control.revoke_session = Arc::new(|_| panic!("issuer replaced"));
        control.logout(test_session());
        assert!(control.retirements.lock().unwrap().sessions.is_empty());
        assert!(!update_receipt(&control));
    }

    #[test]
    fn update_before_reconnect_skips_stale_window_and_retries_live_one() {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("new".into());
        control.revoke_session = Arc::new(|session| {
            assert_eq!(session.instance, "new");
            false
        });
        let mut live = test_session();
        live.instance = "new".into();
        let mut active = [Some(test_session()), Some(live)];
        let (tx, rx) = mpsc::channel();
        assert!(!control.quit_for_update(tx.clone(), &mut active, || panic!("still live")));
        assert!(!rx.recv().unwrap().revoked);
        assert!(active[0].is_none() && active[1].is_some());
        control.revoke_session = Arc::new(|_| true);
        assert!(control.quit_for_update(tx, &mut active, || {}));
        assert!(rx.recv().unwrap().revoked);
    }

    #[test]
    fn late_failure_cannot_restore_a_replaced_issuer() {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("test".into());
        let (started, ready) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let wait = Mutex::new(wait);
        control.revoke_session = Arc::new(move |_| {
            started.send(()).unwrap();
            wait.lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(2))
                .unwrap();
            false
        });
        let job = control.retire_session(test_session(), true).unwrap();
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        control.probe_issuer = || Issuer::Running("new".into());
        assert!(update_receipt(&control));
        release.send(()).unwrap();
        job.join().unwrap();
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn business_refusal_attempts_revocation_and_reports_only_confirmed_receipts() {
        for success in [true, false] {
            let mut shell = host();
            assert!(shell.accept_ipc(rejected(), false).is_none());
            assert_eq!(shell.reverify, [true, true]);
            let (tx, rx) = mpsc::channel();
            let rx = Mutex::new(rx);
            shell.control.probe_issuer = || Issuer::Running("test".into());
            shell.control.revoke_session = Arc::new(move |_| {
                rx.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(2))
                    .unwrap()
            });
            let job = shell
                .control
                .retire_session(test_session(), shell.reverify[0])
                .unwrap();
            assert!(!update_receipt(&shell.control));
            tx.send(success).unwrap();
            job.join().unwrap();
            shell.control.revoke_session = Arc::new(|_| false);
            assert_eq!(update_receipt(&shell.control), success);
        }
        let mut shell = host();
        shell.require_upgrade(false, false);
        shell.control.probe_issuer = || Issuer::Unknown;
        shell.control.revoke_session = Arc::new(|_| panic!("unverified issuer"));
        assert!(shell
            .control
            .retire_session(test_session(), false)
            .is_none());
        assert!(!update_receipt(&shell.control));
    }

    #[test]
    fn dropped_update_receiver_keeps_worker_alive() {
        let (control, _) = Control::channel();
        let (tx, rx) = mpsc::channel();
        drop(rx);
        assert!(!control.quit_for_update(tx, &mut [], || {}));
    }

    #[test]
    fn status_bypasses_worker_and_quit_for_update_cancels_active_attempt() {
        let (control, rx) = Control::channel();
        let mut shell = host();
        shell.control = control.clone();
        shell.require_upgrade(false, false);
        let (tx, replies) = mpsc::channel();
        control.remote(false, tx.clone());
        assert!(replies.try_recv().unwrap().upgrading);
        let attempt = control.gate.generation();
        control.remote(true, tx);
        assert_ne!(control.gate.generation(), attempt);
        let (_, Event::QuitForUpdate(reply)) = rx.try_recv().unwrap() else {
            panic!("quit must be delivered immediately");
        };
        let mut closed = false;
        assert!(control.quit_for_update(reply, &mut [], || closed = true));
        assert!(closed && replies.try_recv().unwrap().revoked);
    }
}

fn window_background(dark: bool) -> tauri::webview::Color {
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
    assert!(matches!(window_background(false), Color(245, 247, 250, 255)));
}

#[test]
fn only_failure_pages_can_open_logs() {
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        let url = format!("{origin}/open-logs");
        for page in ["/install.html", "/retry.html"] {
            assert_eq!(recovery(page, &url), Some(Recovery::OpenLogs));
            for suffix in ["?path=x", "#x", "/"] {
                assert_eq!(recovery(page, &format!("{url}{suffix}")), None);
            }
            assert_eq!(recovery(page, "https://localhost/open-logs"), None);
        }
        for page in ["/wait.html", "/upgrade.html", "/"] {
            assert_eq!(recovery(page, &url), None);
        }
    }
}
