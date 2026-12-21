use crate::{
    daemon::{self, Session, State},
    lifecycle::{
        aux_window_size, label_matches, script, should_commit_handoff, should_process_attempt,
        should_show_wait_window, Gate,
    },
    paths,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
        Arc,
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
    status: MenuItem<tauri::Wry>,
    main: WindowSlot,
    settings: WindowSlot,
    aux: Option<AuxWindow>,
    serial: u64,
    starting: Option<std::process::Child>,
    #[cfg(target_os = "windows")]
    windows_light_tray: bool,
}

impl Shell {
    fn status(&self, text: &str) {
        let _ = self.status.set_text(format!("Status · {text}"));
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
        self.slot_mut(surface).destroy();
        self.sync_activation_policy();
    }
    fn destroy_surface_matching(&mut self, surface: Surface, label: &str) {
        if label_matches(self.slot(surface).window.as_ref().map(|w| w.label()), label) {
            self.destroy_surface(surface);
        }
    }
    fn destroy_all(&mut self) {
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
    fn connect(&mut self, id: u64, event: Event) {
        let boot = matches!(event, Event::Boot);
        let browser = matches!(event, Event::Browser);
        let (target_surface, reconnect) = match event {
            Event::Open(s) => (Some(s), false),
            Event::Reconnect(s) => (Some(s), true),
            _ => (None, false),
        };

        if let Some(surface) = target_surface {
            if !reconnect && self.slot(surface).session.is_some() {
                if let Some(w) = &self.slot(surface).window {
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
                return;
            }
        }

        if paths::launcher().is_err() && !reconnect {
            self.status("请安装受管 CLI");
            if !browser && !boot {
                self.show_aux(id, "install.html")
            }
            return;
        }
        self.status("正在连接");
        let started_at = Instant::now();
        let deadline = started_at + Duration::from_secs(30);
        let mut started = false;
        let mut wait_shown = false;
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
                        } else if let Some(surface) = target_surface {
                            self.show_surface(id, surface, s);
                        } else {
                            s.logout();
                        }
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
            match rx.recv_timeout(Duration::from_secs(2)) {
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
                        self.destroy_surface_matching(surface, &label)
                    }
                    Event::Close(WindowTarget::Aux(label)) => self.destroy_aux_matching(&label),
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
                    for surface in [Surface::Main, Surface::Settings] {
                        let stale = self
                            .slot(surface)
                            .session
                            .as_ref()
                            .is_some_and(|s| !matches!(daemon::probe(), State::Running(d) if d.current(s)));
                        if stale && self.active(id) {
                            self.connect(id, Event::Reconnect(surface))
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                _ => {}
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
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![bootstrap_managed_core])
        .plugin(tauri_plugin_single_instance::init(move |_, args, _| {
            if !args.iter().any(|arg| arg == "--background")
                && crate::control::launch_allowed().unwrap_or(false)
            {
                second.send(Event::Open(Surface::Main))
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
            menu.append(&MenuItem::with_id(
                app,
                "settings",
                "Settings…",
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
                    "open" => clicks.send(Event::Open(Surface::Main)),
                    "settings" => clicks.send(Event::Open(Surface::Settings)),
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
                Event::Open(Surface::Main)
            });
            let shell = Shell {
                app: app.handle().clone(),
                control,
                status,
                main: WindowSlot::default(),
                settings: WindowSlot::default(),
                aux: None,
                serial: 0,
                starting: None,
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
