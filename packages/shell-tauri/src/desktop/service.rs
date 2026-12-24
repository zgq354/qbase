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
struct Toggle {
    enabled: bool,
}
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
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    Restart,
    Repair,
    Uninstall,
    UpdateCore,
    UpdateGui,
}

enum Operation {
    Cli(Option<bool>),
    Service(Action),
}
pub(super) struct Job {
    label: String,
    url: String,
    operation: Operation,
    reply: Sender<Result<Value, String>>,
}

fn trusted(trust: &SettingsTrust, label: &str, url: &str) -> bool {
    let active = trust.0.lock().unwrap();
    crate::autostart::trusted_settings_window(
        active.as_ref().map(|(l, o)| (l.as_str(), o.as_str())),
        label,
        url,
    )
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
    if !trusted(&window.state::<SettingsTrust>(), &label, &url) {
        return Err("untrusted window".into());
    }
    let (reply, rx) = mpsc::channel();
    control.send(Event::Maintenance(Job {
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
        Ok(Operation::Cli(None))
    })
    .await
}
#[tauri::command]
pub(super) async fn set_cli_launcher_enabled(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    control: tauri::State<'_, Control>,
) -> Result<Value, String> {
    submit(window, request, control, |v| {
        Ok(Operation::Cli(Some(decode::<Toggle>(v)?.enabled)))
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
    ensure!(file.launcher_path == maintenance::internal(&dunce::canonicalize(paths::preview())?));
    Ok(file)
}

impl Shell {
    pub(super) fn maintenance(&mut self, id: u64, job: Job) {
        if !trusted(&self.settings_trust, &job.label, &job.url) || !self.control.allows_connection()
        {
            return;
        }
        if self.gui_updating.load(Ordering::SeqCst) {
            let _ = job.reply.send(Err("桌面端正在更新，请稍后重试。".into()));
            return;
        }
        let result = match job.operation {
            Operation::Cli(set) => maintenance::status(set),
            Operation::Service(Action::UpdateGui) => {
                match maintenance::guarded(&paths::preview(), verified_launcher)
                    .and_then(|file| paths::launch(file, &["gui", "update"]))
                {
                    Ok(mut child) => {
                        // Leave the worker available for quit_for_update. If the updater
                        // exits before replacing us, report its actual outcome.
                        let busy = self.gui_updating.clone();
                        busy.store(true, Ordering::SeqCst);
                        thread::spawn(move || {
                            let success = child.wait().is_ok_and(|s| s.success());
                            busy.store(false, Ordering::SeqCst);
                            let _ = job.reply.send(if success {
                                Ok(json!({"completed":true}))
                            } else {
                                Err("桌面端更新失败，请稍后重试。".into())
                            });
                        });
                        return;
                    }
                    Err(error) => Err(error),
                }
            }
            Operation::Service(action) => {
                let result = self.service(id, action);
                if result.is_err()
                    && self.settings.window.is_some()
                    && (self.settings.session.is_none()
                        || (self.main.window.is_some() && self.main.session.is_none()))
                {
                    // Revocation can succeed before shutdown or deletion fails.
                    // Never leave privileged windows using retired sessions.
                    self.service_result = Some("failed");
                    if self.main.window.is_some() {
                        self.connect(id, Event::Open(Surface::Main));
                    }
                    self.connect(id, Event::Open(Surface::Settings));
                    self.service_result = None;
                }
                result
            }
        };
        let _ =
            job.reply.send(result.map_err(|_| {
                "操作未完成，请确认更新已结束且本地服务和安装文件属于当前应用。".into()
            }));
    }

    fn stop_owned(&mut self) -> Result<()> {
        let target = daemon::maintenance_target()?;
        self.main_trust.0.lock().unwrap().revoke();
        *self.settings_trust.0.lock().unwrap() = None;
        let mut sessions = [self.main.session.take(), self.settings.session.take()];
        let revoked = self.control.resolve_sessions(&mut sessions);
        [self.main.session, self.settings.session] = sessions;
        ensure!(revoked);
        if let Some(d) = target {
            d.shutdown()?;
        }
        ensure!(daemon::probe().startable());
        Ok(())
    }

    fn service(&mut self, id: u64, action: Action) -> Result<Value> {
        let root = paths::preview();
        let main = self.main.window.is_some();
        match action {
            Action::UpdateGui => unreachable!("handled asynchronously"),
            Action::UpdateCore => {
                let file = maintenance::guarded(&root, verified_launcher)?;
                let status = paths::launch(file, &["update"])?.wait()?;
                ensure!(status.success());
            }
            Action::Restart => maintenance::guarded(&root, || {
                let file = verified_launcher()?;
                self.stop_owned()?;
                self.starting = Some(paths::start(file)?);
                Ok(())
            })?,
            Action::Repair | Action::Uninstall => {
                if action == Action::Repair {
                    maintenance::guarded(&root, || self.stop_owned())?;
                } else {
                    maintenance::uninstall(|| self.stop_owned())?;
                }
                self.suspend_keepalive();
                self.destroy_all();
                self.apply_tray_menu(None);
                self.show_aux(self.control.gate.generation(), "install.html");
                return Ok(json!({"started":true}));
            }
        }
        self.service_result = Some(if action == Action::Restart {
            "restart"
        } else {
            "update_core"
        });
        if main {
            self.connect(id, Event::Open(Surface::Main));
        }
        self.connect(id, Event::Open(Surface::Settings));
        self.service_result = None;
        ensure!(self.settings.session.is_some());
        Ok(json!({"completed":true}))
    }
}

#[test]
fn settings_lifecycle_validation() {
    let trust = SettingsTrust::default();
    let origin = "http://127.0.0.1:3210";
    *trust.0.lock().unwrap() = Some(("settings-1".into(), origin.into()));
    assert!(trusted(&trust, "settings-1", &format!("{origin}/")));
    assert!(!trusted(&trust, "main-1", &format!("{origin}/")));
    assert!(!trusted(&trust, "settings-1", "http://127.0.0.1:3211/"));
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
        json!({"enabled":null}),
        json!({"enabled":1}),
        json!({"enabled":true,"url":null}),
    ] {
        assert!(decode::<Toggle>(&v).is_err());
        assert!(decode::<Empty>(&v).is_err());
    }
    assert!(decode::<Envelope>(&json!({"request":{"action":"restart"}})).is_ok());
}
