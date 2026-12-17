use crate::{
    daemon::{self, Session, State},
    lifecycle::{script, Gate},
    paths,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
    AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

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

enum Event {
    Boot,
    Remote(bool, crate::control::Reply),
    Open,
    Browser,
    Reconnect,
    Close,
    Quit,
}
#[derive(Clone)]
struct Control {
    gate: Gate,
    tx: Sender<(u64, Event)>,
}
impl Control {
    fn send(&self, event: Event) {
        if matches!(event, Event::Close | Event::Quit | Event::Remote(true, _)) {
            self.gate.cancel()
        }
        let _ = self.tx.send((self.gate.generation(), event));
    }
}
struct Shell {
    app: AppHandle,
    control: Control,
    status: MenuItem<tauri::Wry>,
    window: Option<WebviewWindow>,
    session: Option<Session>,
    serial: u64,
    starting: Option<std::process::Child>,
    geometry: Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>)>,
}
impl Shell {
    fn status(&self, text: &str) {
        let _ = self.status.set_text(format!("Status · {text}"));
    }
    fn active(&self, id: u64) -> bool {
        self.control.gate.generation() == id
    }
    fn destroy(&mut self) {
        if let Some(w) = self.window.take() {
            if let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) {
                self.geometry = Some((pos, size))
            }
            let _ = w.destroy();
            #[cfg(target_os = "macos")]
            let _ = self
                .app
                .set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
        if let Some(s) = self.session.take() {
            s.logout()
        }
    }
    fn show(&mut self, id: u64, page: &str, session: Option<Session>) {
        self.destroy();
        self.session = session;
        if !self.active(id) {
            self.destroy();
            return;
        }
        if let Some(s) = &self.session {
            if !matches!(daemon::probe(), State::Running(d) if d.current(s)) {
                self.destroy();
                self.control.send(Event::Reconnect);
                return;
            }
        }
        self.serial += 1;
        let url = match &self.session {
            Some(s) => WebviewUrl::External(s.origin.parse().unwrap()),
            None => WebviewUrl::App(page.into()),
        };
        let mut builder = WebviewWindowBuilder::new(
            &self.app,
            if page == "install.html" {
                "install".to_string()
            } else {
                format!("view-{}", self.serial)
            },
            url,
        )
        .title("qbase")
        .background_color(tauri::webview::Color(248, 250, 252, 255))
        .visible(false)
        .on_new_window(|_, _| NewWindowResponse::Deny);
        if let Some(s) = &self.session {
            let target = format!("{}/", s.origin);
            let used = AtomicBool::new(false);
            builder = builder
                .initialization_script(script(&s.origin, &s.token, &s.scope, s.modern))
                .on_navigation(move |url| {
                    url.as_str() == target && !used.swap(true, Ordering::SeqCst)
                });
        } else {
            let path = format!("/{page}");
            builder = builder.on_navigation(move |url| {
                matches!(url.host_str(), Some("localhost" | "tauri.localhost"))
                    && url.path() == path
            });
        }
        let Ok(w) = builder.build() else {
            self.destroy();
            self.status("建窗失败，请重试");
            return;
        };
        if matches!(w.theme(), Ok(tauri::Theme::Dark)) {
            let _ = w.set_background_color(Some(tauri::webview::Color(17, 24, 39, 255)));
        }
        let control = self.control.clone();
        w.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                control.send(Event::Close);
            }
        });
        if let Some((pos, size)) = self.geometry {
            let _ = w.set_size(size);
            let _ = w.set_position(pos);
        }
        #[cfg(target_os = "macos")]
        let _ = self
            .app
            .set_activation_policy(tauri::ActivationPolicy::Regular);
        self.window = Some(w.clone());
        let gate = self.control.gate.clone();
        let _ = self.app.run_on_main_thread(move || {
            if gate.generation() == id {
                let _ = w.show();
                let _ = w.set_focus();
            } else {
                let _ = w.destroy();
            }
        });
    }
    fn connect(&mut self, id: u64, event: Event) {
        let boot = matches!(event, Event::Boot);
        let browser = matches!(event, Event::Browser);
        let reconnect = matches!(event, Event::Reconnect);
        if !boot && !browser && !reconnect && self.session.is_some() {
            if let Some(w) = &self.window {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            return;
        }
        if paths::launcher().is_err() && !reconnect {
            self.status("请安装受管 CLI");
            if !browser && !boot {
                self.show(id, "install.html", None)
            }
            return;
        }
        if !boot && !browser {
            self.show(id, "wait.html", None);
        }
        self.status("正在连接");
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut started = false;
        while self.active(id) && Instant::now() < deadline {
            let state = daemon::probe();
            if !self.active(id) {
                return;
            }
            if self
                .starting
                .as_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))))
            {
                self.starting = None;
            }
            if !started && self.starting.is_none() && state.startable() {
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
            if let State::Running(d) = state {
                if crate::control::connected(d.instance()).is_err() {
                    self.status("无法更新桌面控制信息");
                    return;
                }
                if boot {
                    self.status("运行中");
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
                        } else {
                            self.show(id, "", Some(s))
                        }
                        return;
                    }
                    if !browser {
                        s.logout()
                    }
                }
            }
            thread::sleep(Duration::from_millis(350));
        }
        if self.active(id) {
            self.status("无法连接，请重试");
            if !boot && !browser {
                self.show(id, "retry.html", None)
            }
        }
    }
    fn worker(mut self, rx: Receiver<(u64, Event)>) {
        loop {
            let id = self.control.gate.generation();
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok((id, event)) if self.active(id) => match event {
                    Event::Remote(quit, reply) => {
                        let had = self.window.is_some();
                        let revoked = !quit || self.session.as_ref().is_none_or(|s| s.revoke());
                        if quit && revoked {
                            self.session = None;
                            self.destroy();
                        }
                        let _ = reply.send((had, revoked));
                        if quit && revoked {
                            return;
                        }
                    }
                    Event::Close => self.destroy(),
                    Event::Quit => {
                        self.destroy();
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
                },
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Some(s) = &self.session {
                        if !matches!(daemon::probe(),State::Running(d) if d.current(s))
                            && self.active(id)
                        {
                            self.connect(id, Event::Reconnect)
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                _ => {}
            }
        }
    }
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
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![bootstrap_managed_core])
        .plugin(tauri_plugin_single_instance::init(move |_, args, _| {
            if !args.iter().any(|arg| arg == "--background")
                && crate::control::launch_allowed().unwrap_or(false)
            {
                second.send(Event::Open)
            }
        }))
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let menu = Menu::new(app)?;
            let status = MenuItem::with_id(app, "status", "Status", false, None::<&str>)?;
            menu.append(&MenuItem::with_id(
                app,
                "open",
                "Open qbase",
                true,
                None::<&str>,
            )?)?;
            menu.append(&status)?;
            if cfg!(debug_assertions) || std::env::var("QBASE_DEV").as_deref() == Ok("1") {
                menu.append(&MenuItem::with_id(
                    app,
                    "browser",
                    "Open in Browser",
                    true,
                    None::<&str>,
                )?)?;
            }
            menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
            let clicks = control.clone();
            let mut tray = TrayIconBuilder::new();
            #[cfg(target_os = "macos")]
            {
                tray = tray
                    .icon(tauri::include_image!("tray-icon.png"))
                    .icon_as_template(true);
            }
            #[cfg(not(target_os = "macos"))]
            {
                tray = tray.icon(app.default_window_icon().unwrap().clone());
            }
            tray.menu(&menu)
                .on_menu_event(move |_, event| match event.id.as_ref() {
                    "open" => clicks.send(Event::Open),
                    "browser" => clicks.send(Event::Browser),
                    "quit" => clicks.send(Event::Quit),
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
            control.send(if std::env::args().any(|arg| arg == "--background") {
                Event::Boot
            } else {
                Event::Open
            });
            let shell = Shell {
                app: app.handle().clone(),
                control,
                status,
                window: None,
                session: None,
                serial: 0,
                starting: None,
                geometry: None,
            };
            thread::spawn(move || shell.worker(rx));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("tray initialization failed")
        .run(move |_, event| {
            #[cfg(target_os = "macos")]
            if matches!(&event, tauri::RunEvent::Reopen { .. }) {
                reopen.send(Event::Open)
            }
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                api.prevent_exit()
            }
        });
}
