use super::*;
use crate::bootstrap::maintenance;
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    request: Request,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: Action,
}
#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    Restart,
    Repair,
    Uninstall,
    UpdateCore,
    UpdateGui,
}

enum Operation {
    Cli { ensure: bool },
    Service(Action),
}
pub(super) struct Job {
    issuer: String,
    label: String,
    url: String,
    operation: Operation,
    reply: Sender<Result<Value, String>>,
}

fn issuer(trust: &SettingsTrust, label: &str, url: &str) -> Option<String> {
    let active = trust.0.lock().unwrap();
    let (active_label, origin, instance) = active.as_ref()?;
    crate::autostart::trusted_settings_window(Some((active_label, origin)), label, url)
        .then(|| instance.clone())
}

fn decode<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, String> {
    // serde also accepts positional sequences for structs. IPC accepts objects only.
    if !v.is_object()
        || v.get("request")
            .is_some_and(|r| !r.is_object() || !r["action"].is_string())
    {
        return Err("invalid request".into());
    }
    serde_json::from_value(v.clone()).map_err(|_| "invalid request".into())
}

async fn submit(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    control: tauri::State<'_, Control>,
    build: fn(&Value) -> Result<Operation, String>,
) -> Result<Value, String> {
    let tauri::ipc::InvokeBody::Json(body) = request.body() else {
        return Err("invalid request".into());
    };
    let operation = build(body)?;
    let label = window.label().to_owned();
    let url = window.url().map_err(|_| "invalid window")?.to_string();
    let issuer =
        issuer(&window.state::<SettingsTrust>(), &label, &url).ok_or("untrusted window")?;
    let (reply, rx) = mpsc::channel();
    control.send(Event::Maintenance(Job {
        issuer,
        label,
        url,
        operation,
        reply,
    }));
    tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|_| "服务操作中断")?
        .map_err(|_| "设置窗口已失效")?
}

#[tauri::command]
pub(super) async fn get_cli_launcher_status(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    control: tauri::State<'_, Control>,
) -> Result<Value, String> {
    submit(window, request, control, |v| {
        decode::<Empty>(v)?;
        Ok(Operation::Cli { ensure: false })
    })
    .await
}
#[tauri::command]
pub(super) async fn ensure_cli_launcher(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    control: tauri::State<'_, Control>,
) -> Result<Value, String> {
    submit(window, request, control, |v| {
        decode::<Empty>(v)?;
        Ok(Operation::Cli { ensure: true })
    })
    .await
}
#[tauri::command]
pub(super) async fn run_service_action(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    control: tauri::State<'_, Control>,
) -> Result<Value, String> {
    submit(window, request, control, |v| {
        Ok(Operation::Service(decode::<Envelope>(v)?.request.action))
    })
    .await
}

fn verified_launcher() -> Result<paths::Launcher> {
    let file = paths::launcher()?;
    ensure!(file.launcher_path == maintenance::internal(&dunce::canonicalize(paths::managed())?));
    Ok(file)
}

pub(super) struct Completion {
    action: Action,
    success: bool,
    issuer: String,
    reply: Sender<Result<Value, String>>,
}

fn wait_for_update(
    control: Control,
    mut done: Completion,
    wait: impl FnOnce() -> bool + Send + 'static,
) {
    thread::spawn(move || {
        done.success = wait();
        control.send(Event::UpdateFinished(done));
    });
}

fn current(issuer: &str, session: Option<&Session>, daemon: &daemon::Daemon) -> bool {
    session.is_some_and(|s| {
        s.instance == issuer && daemon.instance_id() == issuer && daemon.current(s)
    })
}

fn update_notice(success: bool, original_current: bool) -> Option<&'static str> {
    if original_current {
        None
    } else if success {
        Some("update_core")
    } else {
        Some("failed")
    }
}

// A closed settings window cannot receive the IPC reply. Keep failures for
// the next successful settings handoff, even if there is no slot to restore.
fn record_update_notice(
    pending: &mut Option<&'static str>,
    success: bool,
    current: bool,
    open: bool,
) {
    if !success || open {
        *pending = update_notice(success, current).or(*pending);
    }
}

// Closing one surface must not cancel another surface's maintenance
// reconnect. A close queued behind a restore still wins for its own label.
#[derive(Default)]
pub(super) struct RecoverySlots {
    restoring: Option<Surface>,
    // Multiple replacement windows can be waiting for the UI thread at once.
    showing: std::collections::HashSet<String>,
    closing: std::collections::HashSet<String>,
}

impl RecoverySlots {
    pub(super) fn close(&mut self, surface: Surface, label: &str) -> bool {
        self.closing.insert(label.to_owned());
        self.showing.is_empty() && self.restoring.is_none_or(|active| active == surface)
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
    }

    fn begin(&mut self, surface: Surface, label: &str, visible: Option<&str>) -> bool {
        if !label_matches(visible, label) || self.closing.contains(label) {
            return false;
        }
        self.restoring = Some(surface);
        true
    }
}

pub(super) fn consume_notice(
    notice: &mut Option<&'static str>,
    visible: Option<&str>,
    shown: &str,
) {
    if label_matches(visible, shown) {
        *notice = None;
    }
}

impl Shell {
    // Called under the installation and update locks, immediately before
    // mutation. Never substitute a freshly discovered, different instance.
    fn target(&self, job: &Job) -> Result<daemon::Daemon> {
        ensure!(self
            .settings
            .window
            .as_ref()
            .is_some_and(|w| w.label() == job.label));
        ensure!(issuer(&self.settings_trust, &job.label, &job.url).as_ref() == Some(&job.issuer));
        let target =
            daemon::maintenance_target()?.ok_or_else(|| anyhow::anyhow!("service stopped"))?;
        ensure!(current(
            &job.issuer,
            self.settings.session.as_ref(),
            &target
        ));
        Ok(target)
    }

    pub(super) fn maintenance(&mut self, job: Job) {
        if self.updating {
            let _ = job.reply.send(Err("正在更新，请稍后重试。".into()));
            return;
        }
        if !self.control.allows_connection()
            || issuer(&self.settings_trust, &job.label, &job.url).as_ref() != Some(&job.issuer)
        {
            return;
        }
        if let Operation::Service(action) = job.operation {
            log("INFO", "service", &format!("started action={action:?}"));
        }
        let result = match job.operation {
            Operation::Cli { ensure } => {
                maintenance::status(ensure, || self.target(&job).map(|_| ()))
            }
            Operation::Service(action @ (Action::UpdateCore | Action::UpdateGui)) => {
                let args: &[&str] = if action == Action::UpdateCore {
                    &["update"]
                } else {
                    &["gui", "update"]
                };
                let start = maintenance::guarded(&paths::managed(), || {
                    let file = verified_launcher()?;
                    self.target(&job)?;
                    Ok(file)
                })
                .and_then(|file| paths::launch(file, args));
                match start {
                    Ok(mut child) => {
                        self.updating = true;
                        let done = Completion {
                            action,
                            success: false,
                            issuer: job.issuer,
                            reply: job.reply,
                        };
                        wait_for_update(self.control.clone(), done, move || {
                            child.wait().is_ok_and(|s| s.success())
                        });
                        return;
                    }
                    Err(e) => Err(e),
                }
            }
            Operation::Service(action) => self.service(&job, action),
        };
        if let Operation::Service(action) = job.operation {
            match &result {
                Ok(_) => log("INFO", "service", &format!("completed action={action:?}")),
                Err(err) => log(
                    "ERROR",
                    "service",
                    &format!(
                        "failed action={action:?} code={}",
                        crate::diagnostics::reason(err)
                    ),
                ),
            }
        }
        if result.is_err() && !is_update_in_progress(&paths::managed()) {
            self.restore_stale(Some("failed"), Some(daemon::probe()));
        }
        let _ = job.reply.send(result.map_err(|_| {
            if matches!(job.operation, Operation::Service(Action::Uninstall)) {
                "卸载未完成。请检查安装目录中是否有其他文件，或稍后重试。".into()
            } else {
                "操作未完成，请确认更新已结束且本地服务和安装文件属于当前应用。".into()
            }
        }));
    }

    pub(super) fn update_finished(&mut self, done: Completion) {
        log(
            if done.success { "INFO" } else { "ERROR" },
            "update",
            &format!("finished action={:?} success={}", done.action, done.success),
        );
        self.updating = false;
        if done.action == Action::UpdateCore && self.control.allows_connection() {
            let state = (!is_update_in_progress(&paths::managed())).then(daemon::probe);
            let original_current = matches!(&state, Some(State::Running(d))
                if current(&done.issuer, self.settings.session.as_ref(), d))
                && self
                    .settings
                    .window
                    .as_ref()
                    .is_some_and(|w| !self.control.recovery.lock().unwrap().closing(w.label()));
            record_update_notice(
                &mut self.service_result,
                done.success,
                original_current,
                self.settings.window.is_some(),
            );
            if state.is_some() {
                self.restore_stale(None, state);
            }
        }
        let _ = done.reply.send(if done.success {
            Ok(json!({"completed":true}))
        } else if done.action == Action::UpdateGui {
            Err("桌面端更新失败，请稍后重试。".into())
        } else {
            Err("本地服务更新失败，请稍后重试。".into())
        });
    }

    fn restore_stale(&mut self, notice: Option<&'static str>, state: Option<State>) {
        for surface in [Surface::Main, Surface::Settings] {
            let slot = self.slot(surface);
            let Some(w) = slot.window.as_ref() else {
                continue;
            };
            if matches!(&state, Some(State::Running(d)) if slot.session.as_ref().is_some_and(|s|d.current(s)))
            {
                continue;
            }
            let label = w.label().to_owned();
            // A stale Some(session) is not a recovered slot. Retire it now
            // so a failed reconnect cannot leave a dead authorized WebView.
            if let Some(stale) = self.slot_mut(surface).session.take() {
                self.control.retire_session(stale, true);
            }
            if surface == Surface::Settings {
                self.service_result = self.service_result.or(notice);
                *self.settings_trust.0.lock().unwrap() = None;
            } else {
                self.main_trust.0.lock().unwrap().revoke();
            }
            // Queue behind any CloseRequested received during shutdown.
            self.control.send(Event::RestoreSurface(surface, label));
        }
    }

    pub(super) fn restore_surface(&mut self, id: u64, surface: Surface, label: String) {
        let visible = self.slot(surface).window.as_ref().map(|w| w.label());
        if !self.control.allows_connection()
            || !self
                .control
                .recovery
                .lock()
                .unwrap()
                .begin(surface, &label, visible)
        {
            return;
        }
        if self.active(id) {
            self.connect(id, Event::Open(surface));
        }
        let closed_during_restore = {
            let mut recovery = self.control.recovery.lock().unwrap();
            recovery.restoring = None;
            recovery.closing(&label)
        };
        if closed_during_restore {
            self.destroy_surface(surface);
            return;
        }
        if !self.active(id) {
            // Another slot closed during connection. Re-evaluate this label
            // after processing that close, with the latest generation.
            self.control.send(Event::RestoreSurface(surface, label));
        } else if self.slot(surface).session.is_none() {
            self.destroy_surface_matching(surface, &label);
        }
    }

    fn stop_owned(&mut self, job: &Job) -> Result<()> {
        let target = self.target(job)?;
        self.main_trust.0.lock().unwrap().revoke();
        *self.settings_trust.0.lock().unwrap() = None;
        let mut sessions = [self.main.session.take(), self.settings.session.take()];
        let revoked = self.control.resolve_sessions(&mut sessions);
        [self.main.session, self.settings.session] = sessions;
        ensure!(revoked);
        target.shutdown()?;
        ensure!(daemon::probe().startable());
        Ok(())
    }

    fn service(&mut self, job: &Job, action: Action) -> Result<Value> {
        let root = paths::managed();
        match action {
            Action::UpdateGui | Action::UpdateCore => unreachable!("handled asynchronously"),
            Action::Restart => {
                maintenance::guarded(&root, || {
                    let file = verified_launcher()?;
                    self.stop_owned(job)?;
                    self.starting = Some(paths::start(file)?);
                    Ok(())
                })?;
                self.restore_stale(Some("restart"), None);
            }
            Action::Repair | Action::Uninstall => {
                if action == Action::Repair {
                    maintenance::guarded(&root, || self.stop_owned(job))?;
                } else {
                    maintenance::uninstall(|| self.stop_owned(job))?;
                }
                self.suspend_keepalive();
                self.destroy_all();
                self.apply_tray_menu(None);
                self.show_aux(self.control.gate.generation(), "install.html");
            }
        }
        Ok(json!({"started":true}))
    }
}

#[test]
fn settings_lifecycle_validation() {
    let trust = SettingsTrust::default();
    let origin = "http://127.0.0.1:3210";
    *trust.0.lock().unwrap() = Some(("settings-1".into(), origin.into(), "original".into()));
    assert_eq!(
        issuer(&trust, "settings-1", &format!("{origin}/")).as_deref(),
        Some("original")
    );
    assert!(issuer(&trust, "main-1", &format!("{origin}/")).is_none());
    assert!(issuer(&trust, "settings-1", "http://127.0.0.1:3211/").is_none());
    for v in [
        json!(null),
        json!([]),
        json!({"request":null}),
        json!({"request":["repair"]}),
        json!({"request":{"action":"exec"}}),
        json!({"request":{"action":null}}),
        json!({"request":{"action":{"restart":null}}}),
        json!({"request":{"action":"restart","path":null}}),
        json!({"request":{"action":"restart"},"args":[]}),
    ] {
        assert!(decode::<Envelope>(&v).is_err());
    }
    for v in [
        json!({"enabled":false}),
        json!({"enabled":null}),
        json!({"enabled":1}),
        json!({"enabled":true,"url":null}),
    ] {
        assert!(decode::<Empty>(&v).is_err());
    }
    assert!(decode::<Envelope>(&json!({"request":{"action":"restart"}})).is_ok());
}

#[test]
fn update_wait_does_not_block_close_and_completion_survives_cancellation() {
    let (control, events) = Control::channel();
    let (release, blocked) = mpsc::channel();
    let (reply, _response) = mpsc::channel();
    let done = Completion {
        action: Action::UpdateCore,
        issuer: "original".into(),
        success: false,
        reply,
    };
    wait_for_update(control.clone(), done, move || {
        blocked.recv_timeout(Duration::from_secs(3)).is_ok()
    });
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-1".into(),
    )));
    let (_, event) = events.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(event, Event::Close(_)));
    release.send(()).unwrap();
    let (id, event) = events.recv_timeout(Duration::from_secs(1)).unwrap();
    control.gate.cancel();
    assert!(control.process_event(id, &event));
    assert!(matches!(
        event,
        Event::UpdateFinished(Completion { success: true, .. })
    ));
}

#[test]
fn queued_action_cannot_target_a_replacement_even_at_the_same_origin() {
    let trust = SettingsTrust::default();
    let origin = "http://127.0.0.1:3210";
    *trust.0.lock().unwrap() = Some(("settings-1".into(), origin.into(), "test".into()));
    let bound = issuer(&trust, "settings-1", &format!("{origin}/")).unwrap();
    let (control, events) = Control::channel();
    let (reply, _rx) = mpsc::channel();
    control.send(Event::Maintenance(Job {
        issuer: bound,
        label: "settings-1".into(),
        url: format!("{origin}/"),
        operation: Operation::Service(Action::Uninstall),
        reply,
    }));
    let session = Session::missing_issuer(origin.into());
    let new = daemon::Daemon::for_test_instance("replacement");
    let (_, Event::Maintenance(job)) = events.recv().unwrap() else {
        panic!()
    };
    assert!(!current(&job.issuer, Some(&session), &new));
    assert!(!current(&job.issuer, None, &new));
}

#[test]
fn rollback_to_another_instance_keeps_failure_until_replacement_is_shown() {
    let session = Session::missing_issuer("http://127.0.0.1:1234".into());
    let replacement = daemon::Daemon::for_test_instance("rolled-back");
    let mut notice = update_notice(false, current("test", Some(&session), &replacement));
    assert_eq!(notice, Some("failed"));
    consume_notice(&mut notice, Some("settings-2"), "settings-1");
    assert_eq!(notice, Some("failed"));
    let grant = script(
        &session.origin,
        &session.token,
        "read",
        "settings",
        true,
        None,
        notice,
    );
    assert!(grant.contains(r#""service_result":"failed""#));
    consume_notice(&mut notice, Some("settings-2"), "settings-2");
    assert_eq!(notice, None);
    assert_eq!(update_notice(false, true), None);
}

#[test]
fn close_during_restart_only_retires_the_requested_slot() {
    let (control, events) = Control::channel();
    let before = control.gate.generation();
    control.send(Event::RestoreSurface(
        Surface::Settings,
        "settings-2".into(),
    ));
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-1".into(),
    )));
    let (id, event) = events.recv().unwrap();
    assert_eq!(id, before);
    assert_ne!(control.gate.generation(), id);
    assert!(control.process_event(id, &event));
    control.send(event);
    assert!(matches!(events.recv().unwrap().1, Event::Close(_)));
    let (id, Event::RestoreSurface(surface, label)) = events.recv().unwrap() else {
        panic!()
    };
    assert_eq!(id, control.gate.generation());
    let mut slots = control.recovery.lock().unwrap();
    assert!(!slots.begin(Surface::Main, "main-1", Some("main-1")));
    assert!(slots.begin(surface, &label, Some("settings-2")));
    drop(slots);
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-1".into(),
    )));
    assert_eq!(id, control.gate.generation());
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Settings,
        label,
    )));
    assert_ne!(id, control.gate.generation());
}

#[test]
fn closed_settings_retains_rollback_failure_until_reopened() {
    let replacement = daemon::Daemon::for_test_instance("rolled-back");
    let mut pending = None;
    record_update_notice(
        &mut pending,
        false,
        current("original", None, &replacement),
        false,
    );
    consume_notice(&mut pending, None, "settings-1");
    assert_eq!(pending, Some("failed"));
    let session = Session::missing_issuer("http://127.0.0.1:1234".into());
    let grant = script(
        &session.origin,
        &session.token,
        "read",
        "settings",
        true,
        None,
        pending,
    );
    assert!(grant.contains(r#""service_result":"failed""#));
    consume_notice(&mut pending, Some("settings-2"), "settings-2");
    assert!(pending.is_none());
}

#[test]
fn delayed_main_show_survives_settings_close_after_worker_handoff() {
    let (control, _events) = Control::channel();
    let id = control.gate.generation();
    {
        let mut slots = control.recovery.lock().unwrap();
        assert!(slots.begin(Surface::Main, "main-1", Some("main-1")));
        slots.handoff(Surface::Main, "main-2");
        slots.restoring = None;
    }
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Settings,
        "settings-1".into(),
    )));
    assert!(should_commit_handoff(control.gate.generation(), id, true));
    control.recovery.lock().unwrap().finish_show("main-2");
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-2".into(),
    )));
    assert_ne!(control.gate.generation(), id);
}
