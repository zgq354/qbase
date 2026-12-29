use crate::shell::tray_menu::MenuMode;
use crate::{
    daemon::client::{self as daemon, Issuer, Session},
    shell::lifecycle::{label_matches, should_process_attempt, Gate},
    shell::tray_menu,
};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, Sender},
        Arc, Mutex,
    },
    thread,
};

use super::recovery::Recovery;
use serde::Deserialize;
use serde_json::Value;
#[derive(Clone, Default)]
pub(super) struct SettingsTrust(pub(super) Arc<Mutex<Option<(String, String, String)>>>);

#[derive(Clone, Default)]
pub(super) struct MainTrust(pub(super) Arc<Mutex<crate::platform::picker::MainTrustState>>);

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    Restart,
    Repair,
    Uninstall,
    UpdateCore,
    UpdateGui,
    UpdateAll,
}

pub(super) enum Operation {
    Cli { ensure: bool },
    Service(Action),
}
pub(super) struct Job {
    pub(super) issuer: String,
    pub(super) label: String,
    pub(super) url: String,
    pub(super) operation: Operation,
    pub(super) reply: Sender<Result<Value, String>>,
}

pub(super) struct Completion {
    pub(super) action: Action,
    pub(super) success: bool,
    pub(super) core_updated: bool,
    pub(super) gui_error_code: Option<&'static str>,
    pub(super) issuer: String,
    pub(super) reply: Sender<Result<Value, String>>,
}

// Closing one surface must not cancel another surface's maintenance
// reconnect. A close queued behind a restore still wins for its own label.
#[derive(Default)]
pub(super) struct RecoverySlots {
    pub(super) restoring: Option<Surface>,
    // Multiple replacement windows can be waiting for the UI thread at once.
    pub(super) showing: std::collections::HashSet<String>,
    pub(super) closing: std::collections::HashSet<String>,
    pub(super) parked: std::collections::HashSet<String>,
}

impl RecoverySlots {
    pub(super) fn close(&mut self, surface: Surface, label: &str) -> bool {
        self.closing.insert(label.to_owned());
        self.parked.remove(label);
        self.showing.is_empty() && self.restoring.is_none_or(|active| active == surface)
    }

    pub(super) fn park(&mut self, label: &str) -> bool {
        if self.closing.contains(label) {
            return false;
        }
        self.parked.insert(label.to_owned());
        true
    }

    pub(super) fn begin_reopen(&mut self, surface: Surface, label: &str) -> bool {
        if !self.parked.contains(label) || self.closing.contains(label) {
            return false;
        }
        self.restoring = Some(surface);
        true
    }

    pub(super) fn finish_reopen(&mut self, label: &str, keep_parked: bool) {
        self.restoring = None;
        if !keep_parked {
            self.parked.remove(label);
        }
    }

    pub(super) fn handoff(&mut self, surface: Surface, label: &str) {
        if self.restoring == Some(surface) {
            self.showing.insert(label.to_owned());
        }
    }

    pub(super) fn finish_show(&mut self, label: &str) {
        self.showing.remove(label);
    }

    pub(super) fn closing(&self, label: &str) -> bool {
        self.closing.contains(label)
    }

    pub(super) fn closed(&mut self, label: &str) {
        self.closing.remove(label);
        self.parked.remove(label);
    }

    pub(super) fn begin(&mut self, surface: Surface, label: &str, visible: Option<&str>) -> bool {
        if !label_matches(visible, label) || self.closing.contains(label) {
            return false;
        }
        self.restoring = Some(surface);
        true
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Surface {
    Main,
    Settings,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SettingsSection {
    About,
    Cli,
}

impl SettingsSection {
    pub(super) fn parse(value: &str) -> Option<Self> {
        match value {
            "about" => Some(Self::About),
            "cli" => Some(Self::Cli),
            _ => None,
        }
    }
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::About => "about",
            Self::Cli => "cli",
        }
    }
}

#[cfg(test)]
#[test]
fn settings_section_is_a_strict_allowlist() {
    assert_eq!(
        SettingsSection::parse("about"),
        Some(SettingsSection::About)
    );
    assert_eq!(SettingsSection::parse("cli"), Some(SettingsSection::Cli));
    for value in ["", "About", "settings", "about&x=y", "cli/", "other"] {
        assert_eq!(SettingsSection::parse(value), None);
    }
}

#[cfg(test)]
pub(super) fn maintenance_surfaces(live: &[Surface], closing: &[Surface]) -> Vec<Surface> {
    [Surface::Main, Surface::Settings]
        .into_iter()
        .filter(|surface| live.contains(surface) && !closing.contains(surface))
        .collect()
}

pub(super) fn allow_external_settings_url(surface: Surface, url: &str) -> bool {
    surface == Surface::Settings && (crate::bootstrap::is_allowed_release_notes_url(url) || crate::bootstrap::is_allowed_gui_download_url(url))
}

#[test]
fn only_settings_can_open_official_release_notes_or_gui_downloads() {
    let official = "https://qbase.zgq.me/changelog.md";
    assert!(allow_external_settings_url(Surface::Settings, official));
    assert!(!allow_external_settings_url(Surface::Main, official));
    let installer = format!("https://dl-qbase.zgq.me/installers/{}/win32-x64/qbase-setup-1.exe", "beta");
    assert!(allow_external_settings_url(Surface::Settings, &installer));
    assert!(!allow_external_settings_url(Surface::Main, &installer));
    for surface in [Surface::Main, Surface::Settings] {
        assert!(!allow_external_settings_url(
            surface,
            "https://example.org/"
        ));
    }
}

impl Surface {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Surface::Main => "main",
            Surface::Settings => "settings",
        }
    }
    pub(super) fn title(self) -> &'static str {
        match self {
            Surface::Main => "qbase",
            Surface::Settings => "qbase · 设置",
        }
    }
    pub(super) fn default_size(self) -> Option<(f64, f64)> {
        match self {
            Surface::Main => Some((1040.0, 720.0)),
            Surface::Settings => Some((680.0, 560.0)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum WindowTarget {
    Surface(Surface, String),
    Aux(u64),
}

pub(super) enum Event {
    Maintenance(Job),
    UpdateSwapping,
    UpdateFinished(Completion),
    ReopenSurface(Surface, String),
    RestoreSurface(Surface, String),
    ServiceResultShown(String),
    Boot,
    Guide,
    Recover(u64, Recovery),
    ExitDesktop,
    QuitForUpdate(String, crate::daemon::control::Reply),
    Open(Surface),
    OpenSettings(Option<SettingsSection>),
    SettingsPageLoaded(String),
    Browser,
    RefreshTray,
    TrayAction(String),
    Reconnect(Surface),
    Close(WindowTarget),
    Quit,
}

pub(super) fn settings_page_is_loaded(current_label: &str, loaded_label: Option<&str>) -> bool {
    loaded_label == Some(current_label)
}

pub(super) fn take_pending_settings_section(
    current_label: &str,
    loaded_label: Option<&str>,
    pending: &mut Option<SettingsSection>,
) -> Option<SettingsSection> {
    if settings_page_is_loaded(current_label, loaded_label) {
        pending.take()
    } else {
        None
    }
}

pub(super) struct RetiredSession {
    pub(super) session: Arc<Session>,
    in_flight: bool,
}

#[derive(Default)]
pub(super) struct Retirements {
    // Lost issuance replies have no token to retry. One entry per issuer suffices.
    uncertain: std::collections::HashSet<String>,
    pub(super) sessions: Vec<RetiredSession>,
}

impl Retirements {
    pub(super) fn is_empty(&self) -> bool {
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
pub(super) struct Control {
    pub(super) gate: Gate,
    pub(super) recovery: Arc<Mutex<RecoverySlots>>,
    pub(super) menu_apply_seq: Arc<AtomicU64>,
    pub(super) tray_actions: Arc<Mutex<tray_menu::ActionRegistry>>,
    pub(super) has_window: Arc<AtomicBool>,
    pub(super) update_all_gui_phase: Arc<AtomicBool>,
    pub(super) upgrading: Arc<AtomicBool>,
    pub(super) retirements: Arc<Mutex<Retirements>>,
    pub(super) probe_issuer: fn() -> Issuer,
    pub(super) revoke_session: Arc<dyn Fn(&Session) -> bool + Send + Sync>,
    pub(super) tx: Sender<(u64, Event)>,
}

impl Control {
    pub(super) fn channel() -> (Self, Receiver<(u64, Event)>) {
        let (tx, rx) = mpsc::channel();
        let control = Self {
            gate: Gate::default(),
            recovery: Arc::default(),
            tray_actions: Arc::default(),
            menu_apply_seq: Arc::default(),
            has_window: Arc::default(),
            update_all_gui_phase: Arc::default(),
            upgrading: Arc::default(),
            retirements: Arc::default(),
            probe_issuer: daemon::probe_issuer,
            revoke_session: Arc::new(Session::revoke),
            tx,
        };
        (control, rx)
    }

    pub(super) fn allows_connection(&self) -> bool {
        self.mode() == MenuMode::Normal
    }

    pub(super) fn exit_desktop_only(&self, event: &Event) -> bool {
        matches!(event, Event::ExitDesktop)
            || (matches!(event, Event::Quit) && !self.allows_connection())
    }

    pub(super) fn mode(&self) -> MenuMode {
        if self.upgrading.load(Ordering::SeqCst) {
            MenuMode::UpgradeRequired
        } else {
            MenuMode::Normal
        }
    }

    pub(super) fn remote(
        &self,
        quit: bool,
        transaction_id: String,
        reply: crate::daemon::control::Reply,
    ) {
        if quit {
            self.send(Event::QuitForUpdate(transaction_id, reply));
        } else {
            // Status must not queue behind a connection attempt.
            let _ = reply.send(crate::daemon::control::Response {
                window: self.has_window.load(Ordering::SeqCst),
                revoked: true,
                upgrading: self.upgrading.load(Ordering::SeqCst),
            });
        }
    }
    pub(super) fn process_event(&self, id: u64, event: &Event) -> bool {
        let urgent = matches!(
            event,
            Event::UpdateSwapping
                | Event::ReopenSurface(..)
                | Event::UpdateFinished(_)
                | Event::RestoreSurface(..)
                | Event::ServiceResultShown(_)
                | Event::SettingsPageLoaded(_)
                | Event::Close(_)
                | Event::Quit
                | Event::ExitDesktop
                | Event::QuitForUpdate(..)
        );
        let foreground = !self.allows_connection()
            && matches!(event, Event::Open(_) | Event::OpenSettings(_) | Event::Guide);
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

    pub(super) fn retire_session(
        &self,
        session: Session,
        reverify: bool,
    ) -> Option<thread::JoinHandle<()>> {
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

    pub(super) fn uncertain_issue(&self, issuer: &str) {
        self.retirements
            .lock()
            .unwrap()
            .uncertain
            .insert(issuer.to_owned());
    }

    pub(super) fn logout(&self, session: Session) {
        self.track(session, false);
        self.resolve_sessions(&mut []);
    }

    // Only the worker adds sessions. Background jobs may finish while probing;
    // never hold the tracking lock across discovery or revocation IPC.
    pub(super) fn resolve_sessions(&self, active: &mut [Option<Session>]) -> bool {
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
    pub(super) fn quit_for_update(
        &self,
        reply: crate::daemon::control::Reply,
        active: &mut [Option<Session>],
        has_parked: bool,
        close: impl FnOnce(),
    ) -> bool {
        let window = self.has_window.load(Ordering::SeqCst) || has_parked;
        let upgrading = !self.allows_connection();
        let revoked = self.resolve_sessions(active);
        if revoked {
            close();
        }
        let delivered = reply
            .send(crate::daemon::control::Response {
                window,
                revoked,
                upgrading,
            })
            .is_ok();
        revoked && delivered
    }
    pub(super) fn send(&self, event: Event) {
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
            Event::Quit | Event::ExitDesktop | Event::QuitForUpdate(..) => {
                self.gate.cancel();
                self.gate.generation()
            }
            _ => self.gate.generation(),
        };
        self.send_for(id, event);
    }
    pub(super) fn send_for(&self, id: u64, event: Event) {
        let _ = self.tx.send((id, event));
    }
    pub(super) fn send_cleanup(&self, target: WindowTarget) {
        let _ = self.tx.send((self.gate.generation(), Event::Close(target)));
    }
}

#[cfg(test)]
#[test]
fn upgrade_gate_processes_settings_open_like_other_foreground_open_events() {
    let (control, _events) = Control::channel();
    let id = control.gate.generation();
    control.upgrading.store(true, Ordering::SeqCst);
    assert!(control.process_event(id, &Event::Open(Surface::Settings)));
    assert!(control.process_event(
        id,
        &Event::OpenSettings(Some(SettingsSection::About))
    ));
    assert!(control.process_event(id, &Event::Guide));
}

#[cfg(test)]
#[test]
fn settings_page_load_state_is_bound_to_the_current_window_label() {
    assert!(!settings_page_is_loaded("settings-2", None));
    assert!(!settings_page_is_loaded("settings-2", Some("settings-1")));
    assert!(settings_page_is_loaded("settings-2", Some("settings-2")));
    let mut pending = Some(SettingsSection::Cli);
    assert_eq!(take_pending_settings_section("settings-2", None, &mut pending), None);
    assert_eq!(pending, Some(SettingsSection::Cli));
    assert_eq!(
        take_pending_settings_section("settings-2", Some("settings-2"), &mut pending),
        Some(SettingsSection::Cli)
    );
    assert_eq!(pending, None);
}

#[cfg(test)]
mod update_window_tests {
    use super::*;

    #[test]
    fn parked_window_is_reported_to_gui_update_handoff() {
        let (control, _) = Control::channel();
        let (reply, response) = mpsc::channel();
        assert!(control.quit_for_update(reply, &mut [], true, || {}));
        assert!(response.recv().unwrap().window);
    }
}
