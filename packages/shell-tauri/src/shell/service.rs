#[cfg(test)]
use super::lifecycle::{script, should_commit_handoff};
use crate::platform::diagnostics::log;
use crate::{
    daemon::client::{self as daemon, Session, State},
    daemon::keepalive::is_update_in_progress,
    platform::paths,
    shell::lifecycle::label_matches,
};
#[cfg(test)]
use std::time::Duration;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::Child,
    sync::{atomic::Ordering, mpsc},
    thread,
};
use tauri::{Manager, WebviewWindow};

use super::{session::*, windows::*};
use crate::bootstrap::maintenance;
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const UPDATE_ALL_HANDOFF_FILE: &str = "update-all-handoff.json";
const UPDATE_ALL_HANDOFF_MAX_BYTES: usize = 1024;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateAllHandoff {
    pub(super) schema_version: u8,
    pub(super) transaction_id: String,
    pub(super) reopen_main: bool,
    pub(super) reopen_settings: bool,
}

impl UpdateAllHandoff {
    fn validate(&self) -> Result<()> {
        ensure!(self.schema_version == 1, "invalid update handoff schema");
        ensure!(!self.transaction_id.is_empty(), "missing update transaction id");
        Ok(())
    }
}

pub(super) fn update_all_handoff_path() -> Result<PathBuf> {
    Ok(paths::runtime()?.join(UPDATE_ALL_HANDOFF_FILE))
}

pub(super) fn write_update_all_handoff(path: &Path, handoff: &UpdateAllHandoff) -> Result<()> {
    handoff.validate()?;
    let bytes = serde_json::to_vec(handoff)?;
    ensure!(bytes.len() <= UPDATE_ALL_HANDOFF_MAX_BYTES, "update handoff too large");
    let parent = path.parent().ok_or_else(|| anyhow::anyhow!("missing handoff directory"))?;
    paths::private(parent, true)?;
    let temp = parent.join(format!(".update-all-handoff-{}", crate::platform::nonce()?));
    let result = (|| -> Result<()> {
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.write(true).create_new(true).open(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        // Verify the newly-created file's privacy before publishing it.
        crate::platform::transport::record(&temp)?;
        fs::rename(&temp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub(super) fn read_update_all_handoff(path: &Path) -> Result<Option<UpdateAllHandoff>> {
    let metadata = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    paths::private(path, false)?;
    ensure!(metadata.len() <= UPDATE_ALL_HANDOFF_MAX_BYTES as u64, "update handoff too large");
    let bytes = crate::platform::transport::record(path)?;
    ensure!(bytes.len() <= UPDATE_ALL_HANDOFF_MAX_BYTES, "update handoff too large");
    let handoff: UpdateAllHandoff = serde_json::from_slice(&bytes)?;
    handoff.validate()?;
    Ok(Some(handoff))
}

pub(super) fn resolve_update_all_handoff(
    path: &Path,
    restore: bool,
    transaction_id: Option<&str>,
) -> Option<UpdateAllHandoff> {
    let handoff = match read_update_all_handoff(path) {
        Ok(Some(handoff)) => handoff,
        Ok(None) => return None,
        Err(_) => {
            let _ = fs::remove_file(path);
            return None;
        }
    };
    if transaction_id != Some(handoff.transaction_id.as_str()) {
        let _ = fs::remove_file(path);
        return None;
    }
    if !restore {
        return None;
    }
    fs::remove_file(path).ok().map(|_| handoff)
}

pub(super) fn clear_update_all_handoff(path: &Path) {
    let _ = fs::remove_file(path);
}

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
fn issuer(trust: &SettingsTrust, label: &str, url: &str) -> Option<String> {
    let active = trust.0.lock().unwrap();
    let (active_label, origin, instance) = active.as_ref()?;
    crate::platform::autostart::trusted_settings_window(Some((active_label, origin)), label, url)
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

fn is_update_swapping_line(line: &str) -> bool {
    let line = line.trim_start();
    line.starts_with("[qbase] 4/7 ") || line.starts_with("4/7 ")
}

fn wait_for_update(
    control: Control,
    mut done: Completion,
    wait: impl FnOnce(&Control) -> (bool, Option<&'static str>) + Send + 'static,
) {
    thread::spawn(move || {
        (done.success, done.gui_error_code) = wait(&control);
        control.send(Event::UpdateFinished(done));
    });
}

fn wait_for_core_update(mut child: Child, control: &Control) -> bool {
    let Some(stdout) = child.stdout.take() else {
        return child.wait().is_ok_and(|s| s.success());
    };
    let mut swapping_sent = false;
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        if !swapping_sent && is_update_swapping_line(&line) {
            control.send(Event::UpdateSwapping);
            swapping_sent = true;
        }
    }
    child.wait().is_ok_and(|status| status.success())
}

const GUI_UPDATE_ERROR_LIMIT: usize = 16 * 1024;
fn gui_update_code(code: &str) -> Option<&'static str> {
    match code {
        "alternate_or_mounted_running" => Some("alternate_or_mounted_running"),
        "target_missing" => Some("target_missing"),
        "version_mismatch" => Some("version_mismatch"),
        "duplicate_app" => Some("duplicate_app"),
        _ => None,
    }
}
fn gui_update_error(code: &str) -> Option<&'static str> {
    match code {
        "alternate_or_mounted_running" => Some("当前运行的是磁盘映像或其他目录中的副本。请先退出 qbase 并推出 DMG 映像，再从「应用程序」重新打开后重试更新。"),
        "target_missing" => Some("未在「应用程序」目录找到 qbase。请先将 qbase 拖入「应用程序」，退出当前窗口并从「应用程序」打开后再试。"),
        "version_mismatch" => Some("当前运行的桌面端版本与「应用程序」目录中的版本不一致。请先完全退出 qbase，再从「应用程序」重新打开后重试更新。"),
        "duplicate_app" => Some("检测到多个 qbase 桌面端副本。请仅保留「应用程序」目录中的一份，退出其他副本后重试更新。"),
        _ => None,
    }
}
fn gui_update_result(code: Option<&str>) -> &'static str {
    match code {
        Some("alternate_or_mounted_running") => "update_all_gui_alternate_or_mounted_running",
        Some("target_missing") => "update_all_gui_target_missing",
        Some("version_mismatch") => "update_all_gui_version_mismatch",
        Some("duplicate_app") => "update_all_gui_duplicate_app",
        _ => "update_all_gui_failed",
    }
}
fn parse_gui_update_error_code(bytes: &[u8]) -> Option<&'static str> {
    if bytes.is_empty() || bytes.len() > GUI_UPDATE_ERROR_LIMIT {
        return None;
    }
    let value = serde_json::from_slice::<Value>(bytes).ok()?;
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    value.get("code").and_then(Value::as_str).and_then(gui_update_code)
}

fn wait_for_gui_update(mut child: Child) -> (bool, Option<&'static str>) {
    let mut bytes = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let _ = stdout.take((GUI_UPDATE_ERROR_LIMIT + 1) as u64).read_to_end(&mut bytes);
    }
    let status = child.wait().is_ok_and(|status| status.success());
    if status {
        return (true, None);
    }
    (false, parse_gui_update_error_code(&bytes))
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
    pub(super) fn reopen_surface(&mut self, surface: Surface, label: String) {
        if !self.control.allows_connection() || self.updating || self.slot(surface).window.is_some()
        {
            self.control.recovery.lock().unwrap().parked.remove(&label);
            return;
        }
        let id = self.control.gate.generation();
        if !self
            .control
            .recovery
            .lock()
            .unwrap()
            .begin_reopen(surface, &label)
        {
            return;
        }
        if self.active(id) {
            self.connect(id, Event::Open(surface));
        }
        let closed_during_reopen = self.control.recovery.lock().unwrap().closing(&label);
        if closed_during_reopen {
            self.control
                .recovery
                .lock()
                .unwrap()
                .finish_reopen(&label, false);
            self.destroy_surface(surface);
            return;
        }
        let retry = !self.active(id)
            && self.slot(surface).window.is_none()
            && self.control.allows_connection()
            && !self.updating;
        self.control
            .recovery
            .lock()
            .unwrap()
            .finish_reopen(&label, retry);
        if retry {
            self.control.send(Event::ReopenSurface(surface, label));
        }
    }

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
            if matches!(action, Action::UpdateCore | Action::UpdateGui | Action::UpdateAll) {
                self.control
                    .update_all_gui_phase
                    .store(false, Ordering::SeqCst);
            }
        }
        let result = match job.operation {
            Operation::Cli { ensure } => {
                maintenance::status(ensure, || self.target(&job).map(|_| ()))
            }
            Operation::Service(action @ (Action::UpdateCore | Action::UpdateGui)) => {
                let args: &[&str] = if action == Action::UpdateCore {
                    &["update"]
                } else {
                    &["gui", "update", "--json"]
                };
                let start = maintenance::guarded(&paths::managed(), || {
                    let file = verified_launcher()?;
                    self.target(&job)?;
                    Ok(file)
                })
                .and_then(|file| {
                    paths::launch_piped_stdout(file, args)
                });
                match start {
                    Ok(child) => {
                        self.updating = true;
                        let done = Completion {
                            action,
                            success: false,
                            core_updated: false,
                            gui_error_code: None,
                            issuer: job.issuer,
                            reply: job.reply,
                        };
                        wait_for_update(self.control.clone(), done, move |control| {
                            if action == Action::UpdateCore {
                                (wait_for_core_update(child, control), None)
                            } else {
                                wait_for_gui_update(child)
                            }
                        });
                        return;
                    }
                    Err(e) => Err(e),
                }
            }
            Operation::Service(Action::UpdateAll) => {
                let start = maintenance::guarded(&paths::managed(), || {
                    let file = verified_launcher()?;
                    self.target(&job)?;
                    Ok(file)
                })
                .and_then(|file| paths::launch_piped_stdout(file, &["update"]));
                match start {
                    Ok(child) => {
                        self.updating = true;
                        let control = self.control.clone();
                        let done = Completion {
                            action: Action::UpdateAll,
                            success: false,
                            core_updated: false,
                            gui_error_code: None,
                            issuer: job.issuer,
                            reply: job.reply,
                        };
                        thread::spawn(move || {
                            let core_ok = wait_for_core_update(child, &control);
                            let mut done = done;
                            done.core_updated = core_ok;
                            if core_ok {
                                control
                                    .update_all_gui_phase
                                    .store(true, Ordering::SeqCst);
                                let result = verified_launcher()
                                    .and_then(|file| paths::launch_piped_stdout(file, &["gui", "update", "--json"]))
                                    .map(wait_for_gui_update);
                                if let Ok((success, code)) = result {
                                    done.success = success;
                                    done.gui_error_code = code;
                                }
                            }
                            control.send(Event::UpdateFinished(done));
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
                        crate::platform::diagnostics::reason(err)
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

    pub(super) fn update_swapping(&mut self) {
        if self.updating && self.maintenance_reopen.is_empty() {
            self.maintenance_reopen = self.park_surfaces_for_maintenance(false);
        }
    }

    pub(super) fn update_finished(&mut self, done: Completion) {
        self.control
            .update_all_gui_phase
            .store(false, Ordering::SeqCst);
        log(
            if done.success { "INFO" } else { "ERROR" },
            "update",
            &format!("finished action={:?} success={}", done.action, done.success),
        );
        self.updating = false;
        if matches!(done.action, Action::UpdateCore | Action::UpdateAll)
            && self.control.allows_connection()
        {
            let state = (!is_update_in_progress(&paths::managed())).then(daemon::probe);
            let original_current = matches!(&state, Some(State::Running(d))
                if current(&done.issuer, self.settings.session.as_ref(), d))
                && self
                    .settings
                    .window
                    .as_ref()
                    .is_some_and(|w| !self.control.recovery.lock().unwrap().closing(w.label()));
            let recovery = self.control.recovery.lock().unwrap();
            let settings_open = self.settings.window.is_some()
                || self.maintenance_reopen.iter().any(|(surface, label)| {
                    *surface == Surface::Settings && recovery.parked.contains(label)
                });
            if done.action == Action::UpdateCore {
                record_update_notice(
                    &mut self.service_result,
                    done.success,
                    original_current,
                    settings_open,
                );
            } else if settings_open && !original_current {
                self.service_result = Some(if done.success {
                    "update_core"
                } else if done.core_updated {
                    gui_update_result(done.gui_error_code)
                } else {
                    "failed"
                });
            }
            drop(recovery);
            if state.is_some() {
                self.restore_stale(None, state);
            }
        }
        let reopen = std::mem::take(&mut self.maintenance_reopen);
        if self.control.allows_connection() {
            for (surface, label) in reopen {
                self.control.send(Event::ReopenSurface(surface, label));
            }
        }
        let gui_message = done.gui_error_code.and_then(gui_update_error);
        let _ = done.reply.send(if done.success {
            Ok(json!({"completed":true}))
        } else if done.action == Action::UpdateGui {
            Err(gui_message.unwrap_or("桌面端更新失败，请稍后重试。").into())
        } else if done.action == Action::UpdateAll && done.core_updated {
            Err(gui_message.map(|message| format!("本地服务已更新。{message}")).unwrap_or_else(|| "本地服务已更新，桌面端更新失败，请稍后重试。".into()))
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

    fn stop_owned(&mut self, job: &Job, reopen: &mut Vec<(Surface, String)>) -> Result<()> {
        let target = self.target(job)?;
        *reopen = self.park_surfaces_for_maintenance(true);
        let mut sessions = [self.main.session.take(), self.settings.session.take()];
        let revoked = self.control.resolve_sessions(&mut sessions);
        if !revoked {
            for session in sessions.iter_mut().filter_map(Option::take) {
                self.control.retire_session(session, true);
            }
        }
        [self.main.session, self.settings.session] = sessions;
        ensure!(revoked);
        target.shutdown()?;
        ensure!(daemon::probe().startable());
        Ok(())
    }

    fn service(&mut self, job: &Job, action: Action) -> Result<Value> {
        let root = paths::managed();
        match action {
            Action::UpdateGui | Action::UpdateCore | Action::UpdateAll => {
                unreachable!("handled asynchronously")
            }
            Action::Restart => {
                let mut reopen = Vec::new();
                let result = maintenance::guarded(&root, || {
                    let file = verified_launcher()?;
                    self.stop_owned(job, &mut reopen)?;
                    self.starting = Some(paths::start(file)?);
                    Ok(())
                });
                if reopen
                    .iter()
                    .any(|(surface, _)| *surface == Surface::Settings)
                {
                    self.service_result = Some(if result.is_ok() { "restart" } else { "failed" });
                }
                for (surface, label) in reopen {
                    self.control.send(Event::ReopenSurface(surface, label));
                }
                result?;
            }
            Action::Repair | Action::Uninstall => {
                let mut reopen = Vec::new();
                let stopped = if action == Action::Repair {
                    maintenance::guarded(&root, || self.stop_owned(job, &mut reopen))
                } else {
                    maintenance::uninstall(|| self.stop_owned(job, &mut reopen))
                };
                if let Err(error) = stopped {
                    if reopen
                        .iter()
                        .any(|(surface, _)| *surface == Surface::Settings)
                    {
                        self.service_result = Some("failed");
                    }
                    for (surface, label) in reopen {
                        self.control.send(Event::ReopenSurface(surface, label));
                    }
                    return Err(error);
                }
                self.suspend_keepalive();
                self.clear_business_for_aux_transition();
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
    assert!(decode::<Envelope>(&json!({"request":{"action":"update_all"}})).is_ok());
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
        core_updated: false,
        gui_error_code: None,
        reply,
    };
    wait_for_update(control.clone(), done, move |_| {
        (blocked.recv_timeout(Duration::from_secs(3)).is_ok(), None)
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
fn gui_update_error_mapping_is_stable_and_unknown_codes_fall_back() {
    assert!(gui_update_error("target_missing").unwrap().contains("应用程序"));
    assert!(gui_update_error("alternate_or_mounted_running").unwrap().contains("推出 DMG"));
    assert!(gui_update_error("version_mismatch").unwrap().contains("完全退出"));
    assert!(gui_update_error("duplicate_app").unwrap().contains("多个 qbase"));
    assert_eq!(gui_update_error("future_code"), None);
    assert_eq!(gui_update_result(Some("duplicate_app")), "update_all_gui_duplicate_app");
    assert_eq!(gui_update_result(None), "update_all_gui_failed");
    assert_eq!(
        parse_gui_update_error_code(br#"{"ok":false,"code":"alternate_or_mounted_running","error":"blocked"}"#),
        Some("alternate_or_mounted_running")
    );
    assert_eq!(parse_gui_update_error_code(br#"{"ok":true,"code":"target_missing"}"#), None);
    assert_eq!(parse_gui_update_error_code(br#"{"ok":false,"code":"future_code"}"#), None);
    assert_eq!(parse_gui_update_error_code(b"Quit the alternate or mounted application first"), None);
    assert_eq!(parse_gui_update_error_code(&vec![b' '; GUI_UPDATE_ERROR_LIMIT + 1]), None);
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
        None,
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
        None,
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

#[test]
fn update_swapping_line_matches_only_stop_stage() {
    assert!(is_update_swapping_line(
        "[qbase] 4/7 排空并停止当前 Daemon..."
    ));
    assert!(is_update_swapping_line("4/7 stopping"));
    for line in [
        "[qbase] 1/7 download",
        "[qbase] 2/7 verify",
        "[qbase] 3/7 unpack",
        "unrelated 4/7 text",
        "[qbase] 5/7 start",
    ] {
        assert!(!is_update_swapping_line(line), "{line}");
    }
}

#[test]
fn update_notice_tracks_stage_failure_rollback_and_explicit_close() {
    let mut pending = None;
    // Failure before stage 4 leaves the still-open settings page able to receive its IPC error.
    record_update_notice(&mut pending, false, true, true);
    assert_eq!(pending, None);
    // Failure after parking has no current session and keeps a notice for the replacement.
    record_update_notice(&mut pending, false, false, true);
    assert_eq!(pending, Some("failed"));
    // A successful replacement gets update_core; an explicitly closed settings slot is not reopened.
    let reopen = maintenance_surfaces(&[Surface::Main, Surface::Settings], &[Surface::Settings]);
    record_update_notice(&mut pending, true, false, false);
    assert_eq!(pending, Some("failed"));
    assert_eq!(reopen, vec![Surface::Main]);
    let mut success_notice = None;
    record_update_notice(&mut success_notice, true, false, true);
    assert_eq!(success_notice, Some("update_core"));
    assert_eq!(update_notice(true, false), Some("update_core"));
}

#[test]
fn restart_failure_after_parking_retains_failed_notice_and_reopen_set() {
    let reopened = vec![Surface::Main, Surface::Settings];
    let result: Result<()> = Err(anyhow::anyhow!("start failed"));
    let notice = reopened
        .contains(&Surface::Settings)
        .then_some(if result.is_ok() { "restart" } else { "failed" });
    assert_eq!(notice, Some("failed"));
    assert_eq!(reopened, vec![Surface::Main, Surface::Settings]);
}

#[test]
fn update_swapping_and_reopen_survive_generation_cancellation() {
    let (control, _events) = Control::channel();
    let id = control.gate.generation();
    let events = [
        Event::UpdateSwapping,
        Event::ReopenSurface(Surface::Settings, "settings-2".into()),
    ];
    control.gate.cancel();
    for event in &events {
        assert!(control.process_event(id, event));
    }
}

#[test]
fn closing_main_does_not_cancel_settings_handoff() {
    let (control, _events) = Control::channel();
    let id = control.gate.generation();
    {
        let mut recovery = control.recovery.lock().unwrap();
        recovery.restoring = Some(Surface::Settings);
        recovery.handoff(Surface::Settings, "settings-2");
    }
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-2".into(),
    )));
    assert_eq!(control.gate.generation(), id);
}

#[test]
fn parked_surface_close_prevents_reopen_before_and_after_closed_event() {
    let (control, _events) = Control::channel();
    assert!(control.recovery.lock().unwrap().park("main-1"));
    control.send(Event::Close(WindowTarget::Surface(
        Surface::Main,
        "main-1".into(),
    )));
    {
        let mut recovery = control.recovery.lock().unwrap();
        assert!(!recovery.begin_reopen(Surface::Main, "main-1"));
        recovery.closed("main-1");
        assert!(!recovery.begin_reopen(Surface::Main, "main-1"));
    }
}

fn handoff_test_path() -> PathBuf {
    let dir = std::env::temp_dir()
        .join(format!("qbase-update-all-test-{}", crate::platform::nonce().unwrap()));
    fs::create_dir(&dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    #[cfg(windows)]
    crate::platform::win_ipc::secure_private_dir(&dir).unwrap();
    dir.join(UPDATE_ALL_HANDOFF_FILE)
}

fn write_raw_private(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn sample_update_all_handoff() -> UpdateAllHandoff {
    UpdateAllHandoff {
        schema_version: 1,
        transaction_id: "tx-restore-1".into(),
        reopen_main: true,
        reopen_settings: true,
    }
}

#[test]
fn update_all_handoff_round_trips_and_rejects_invalid_private_records() {
    let path = handoff_test_path();
    let handoff = sample_update_all_handoff();
    write_update_all_handoff(&path, &handoff).unwrap();
    assert_eq!(read_update_all_handoff(&path).unwrap(), Some(handoff));

    write_raw_private(&path, br#"{"schema_version":2,"transaction_id":"tx","reopen_main":true,"reopen_settings":false}"#);
    assert!(read_update_all_handoff(&path).is_err());

    write_raw_private(&path, b"not-json");
    assert!(read_update_all_handoff(&path).is_err());

    write_raw_private(&path, br#"{"schema_version":1,"transaction_id":"","reopen_main":true,"reopen_settings":false}"#);
    assert!(read_update_all_handoff(&path).is_err());

    write_raw_private(&path, &vec![b'x'; UPDATE_ALL_HANDOFF_MAX_BYTES + 1]);
    assert!(read_update_all_handoff(&path).is_err());
    let _ = fs::remove_file(&path);
    let _ = fs::remove_dir(path.parent().unwrap());
}

#[test]
fn update_all_handoff_startup_matrix_consumes_preserves_or_cleans() {
    let path = handoff_test_path();
    let handoff = sample_update_all_handoff();

    write_update_all_handoff(&path, &handoff).unwrap();
    let restored = resolve_update_all_handoff(&path, true, Some("tx-restore-1")).unwrap();
    assert_eq!(restored, handoff);
    assert!(!path.exists());

    write_update_all_handoff(&path, &handoff).unwrap();
    assert!(resolve_update_all_handoff(&path, false, Some("tx-restore-1")).is_none());
    assert!(path.exists(), "candidate shell must retain rollback handoff");

    assert!(resolve_update_all_handoff(&path, false, None).is_none());
    assert!(!path.exists(), "ordinary launch must clear stale handoff");

    write_update_all_handoff(&path, &handoff).unwrap();
    assert!(resolve_update_all_handoff(&path, true, Some("different-tx")).is_none());
    assert!(!path.exists(), "different transaction must clear stale handoff");

    write_raw_private(&path, b"damaged");
    assert!(resolve_update_all_handoff(&path, true, Some("tx-restore-1")).is_none());
    assert!(!path.exists(), "damaged handoff must be cleared");
    let _ = fs::remove_dir(path.parent().unwrap());
}
