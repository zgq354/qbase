use serde::{Deserialize, Deserializer, Serialize};
use std::sync::{Arc, Mutex};

#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(crate) fn titlebar_inset_logical(window: &tauri::WebviewWindow) -> f64 {
    use std::sync::mpsc;
    fn read(window: &tauri::WebviewWindow) -> f64 {
        window
            .ns_window()
            .ok()
            .and_then(|raw| {
                if raw.is_null() {
                    return None;
                }
                let ns_window: &objc2_app_kit::NSWindow = unsafe { &*raw.cast() };
                // TitleBarStyle::Transparent turns FullSizeContentView off, and then inner_size()
                // no longer contains the title bar: adding 28pt here would pad the window bottom.
                if !ns_window
                    .styleMask()
                    .contains(objc2_app_kit::NSWindowStyleMask::FullSizeContentView)
                {
                    return Some(0.0);
                }
                let frame = ns_window.frame().size.height;
                let content = ns_window.contentLayoutRect().size.height;
                let inset = (frame - content).max(0.0);
                inset.is_finite().then_some(inset.clamp(0.0, 128.0))
            })
            .unwrap_or(0.0)
    }

    if objc2_foundation::MainThreadMarker::new().is_some() {
        return read(window);
    }

    let (tx, rx) = mpsc::sync_channel(1);
    let current = window.clone();
    if window
        .run_on_main_thread(move || {
            let _ = tx.send(read(&current));
        })
        .is_err()
    {
        return 0.0;
    }
    rx.recv().unwrap_or(0.0)
}

#[cfg(all(feature = "desktop", not(target_os = "macos")))]
pub(crate) fn titlebar_inset_logical(_: &tauri::WebviewWindow) -> f64 {
    0.0
}

fn content_dimensions(inner_height: f64, outer_height: f64, inset: f64) -> (f64, f64) {
    (
        (inner_height - inset).max(0.0),
        (outer_height - inner_height).max(0.0) + inset,
    )
}

// Missing fields use Option::default. A present field must be a number,
// including when a JS non-finite number would serialize as JSON null.
fn dimension<'de, D: Deserializer<'de>>(input: D) -> Result<Option<f64>, D::Error> {
    f64::deserialize(input).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WindowContentSizeRequest {
    #[serde(default, deserialize_with = "dimension")]
    width: Option<f64>,
    #[serde(default, deserialize_with = "dimension")]
    height: Option<f64>,
}

#[derive(Debug, Serialize, PartialEq)]
pub(crate) struct WindowContentSizeResult {
    width: f64,
    height: f64,
    clamped: bool,
}

#[derive(Clone, Copy)]
struct WindowSizingPolicy {
    min_width: f64,
    max_width: f64,
    min_height: f64,
    max_height: f64,
    allow_width: bool,
    allow_height: bool,
}

const AUXILIARY: WindowSizingPolicy = WindowSizingPolicy {
    min_width: 320.0,
    max_width: 560.0,
    min_height: 200.0,
    max_height: 760.0,
    allow_width: false,
    allow_height: true,
};

fn policy(label: &str, url: &str) -> Option<WindowSizingPolicy> {
    let path = url
        .strip_prefix("tauri://localhost")
        .or_else(|| url.strip_prefix("http://tauri.localhost"))?;
    match (label, path) {
        ("install", "/install.html") | ("aux", "/wait.html" | "/retry.html" | "/upgrade.html") => {
            Some(AUXILIARY)
        }
        _ => None,
    }
}

impl WindowSizingPolicy {
    fn resolve(
        self,
        request: WindowContentSizeRequest,
        current_width: f64,
        current_height: f64,
        work_height: f64,
        top_offset: f64,
        frame_height: f64,
    ) -> Result<WindowContentSizeResult, &'static str> {
        if (request.width.is_none() && request.height.is_none())
            || [request.width, request.height]
                .into_iter()
                .flatten()
                .any(|n| !n.is_finite() || n <= 0.0)
        {
            return Err("invalid content size");
        }
        let outer_limit = (work_height * 0.85).min(work_height - top_offset);
        let available = (outer_limit - frame_height).floor();
        if !available.is_finite() || available < 1.0 {
            return Err("invalid work area");
        }
        let width = match request.width {
            Some(w) if self.allow_width => w.clamp(self.min_width, self.max_width),
            _ => current_width,
        };
        let height = match request.height {
            Some(h) if self.allow_height => {
                h.clamp(self.min_height, self.max_height).min(available)
            }
            _ => current_height,
        };
        Ok(WindowContentSizeResult {
            width,
            height,
            clamped: request.width.is_some_and(|w| w != width)
                || request.height.is_some_and(|h| h != height),
        })
    }
}

type Pixels = (u32, u32);

#[derive(Default)]
pub(crate) struct AutoFit {
    current: Option<Pixels>,
    pending: Vec<Pixels>,
    manual: bool,
}

impl AutoFit {
    // Width is preserved. Fractional scaling can round height by one pixel.
    fn pending_index(&self, size: Pixels) -> Option<usize> {
        self.pending
            .iter()
            .position(|&target| target == size)
            .or_else(|| {
                self.pending
                    .iter()
                    .position(|&(w, h)| w == size.0 && h.abs_diff(size.1) <= 1)
            })
    }

    fn resized(&mut self, size: Pixels, suspended: bool) {
        if suspended || self.manual || size.0 == 0 || size.1 == 0 {
            return;
        }
        // Rapid content changes can produce several requests before the
        // window manager delivers (or coalesces) their resize notifications.
        if let Some(i) = self.pending_index(size) {
            self.pending.drain(..=i);
        } else if self.current.is_some_and(|last| last != size) {
            self.manual = true;
            self.pending.clear();
        }
        self.current = Some(size);
    }

    fn request(&mut self, current: Pixels, target: Pixels, suspended: bool) -> bool {
        if suspended || self.manual {
            return false;
        }
        // A DOM resize may report its new content before the native event.
        // Sampling can detect a drag, but only Resized acknowledges a request.
        if self.current.is_some_and(|last| last != current) && self.pending_index(current).is_none()
        {
            self.manual = true;
            self.pending.clear();
            return false;
        }
        self.current = Some(current);
        if current == target || self.pending.last() == Some(&target) {
            return false;
        }
        self.pending.push(target);
        true
    }
}

type Instance = Arc<Mutex<AutoFit>>;

// The two ACL labels are reused. Each newly built window owns a fresh
// tracker, so late events can only modify the retired instance's tracker.
#[derive(Default)]
pub(crate) struct WindowSizing(Mutex<Option<(&'static str, Instance)>>);

impl WindowSizing {
    pub(crate) fn begin(&self, label: &'static str) -> Instance {
        let instance = Instance::default();
        *self.0.lock().unwrap() = Some((label, instance.clone()));
        instance
    }

    fn instance(&self, label: &str) -> Option<Instance> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(active, _)| *active == label)
            .map(|(_, instance)| instance.clone())
    }
}

#[cfg(feature = "desktop")]
fn suspended(window: &tauri::WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(true) || window.is_minimized().unwrap_or(true)
}

#[cfg(feature = "desktop")]
pub(crate) fn watch(window: &tauri::WebviewWindow, instance: Instance) {
    use tauri::WindowEvent;
    if let Ok(size) = window.inner_size() {
        instance
            .lock()
            .unwrap()
            .resized((size.width, size.height), false);
    }
    let current = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(size) => {
            let blocked = suspended(&current);
            instance
                .lock()
                .unwrap()
                .resized((size.width, size.height), blocked);
        }
        WindowEvent::ScaleFactorChanged { new_inner_size, .. } => {
            let mut fit = instance.lock().unwrap();
            fit.current = Some((new_inner_size.width, new_inner_size.height));
            fit.pending.clear();
        }
        _ => {}
    });
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn set_window_content_size(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, WindowSizing>,
    envelope: tauri::ipc::Request<'_>,
    request: WindowContentSizeRequest,
) -> Result<WindowContentSizeResult, &'static str> {
    if !matches!(envelope.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|a| a.len() == 1 && a.get("request").is_some_and(serde_json::Value::is_object)))
    {
        return Err("unexpected sizing arguments");
    }
    let url = window.url().map_err(|_| "invalid window")?;
    let sizing = policy(window.label(), url.as_str()).ok_or("untrusted window")?;
    let instance = state.instance(window.label()).ok_or("inactive window")?;
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .ok_or("monitor unavailable")?;
    let scale = window.scale_factor().map_err(|_| "scale unavailable")?;
    let physical = window.inner_size().map_err(|_| "size unavailable")?;
    let inner = physical.to_logical::<f64>(scale);
    let outer = window
        .outer_size()
        .map_err(|_| "frame unavailable")?
        .to_logical::<f64>(scale);
    let work = monitor
        .work_area()
        .size
        .to_logical::<f64>(monitor.scale_factor());
    let top_offset = window
        .outer_position()
        .map(|pos| {
            (f64::from(pos.y) - f64::from(monitor.work_area().position.y)) / monitor.scale_factor()
        })
        .unwrap_or(0.0);
    let inset = titlebar_inset_logical(&window);
    let (current_content_height, chrome_height) =
        content_dimensions(inner.height, outer.height, inset);
    let result = sizing.resolve(
        request,
        inner.width,
        current_content_height,
        work.height,
        top_offset,
        chrome_height,
    )?;
    let logical = tauri::LogicalSize::new(result.width, result.height + inset);
    let target = logical.to_physical::<u32>(scale);
    let pixels = (target.width, target.height);
    let blocked = suspended(&window);
    let apply =
        instance
            .lock()
            .unwrap()
            .request((physical.width, physical.height), pixels, blocked);
    if !apply {
        return Ok(WindowContentSizeResult {
            width: inner.width,
            height: (inner.height - inset).max(0.0),
            clamped: result.clamped || target != physical,
        });
    }
    // Never hold the mutex across set_size: it may dispatch Resized inline.
    if window.set_size(tauri::Size::Logical(logical)).is_err() {
        instance
            .lock()
            .unwrap()
            .pending
            .retain(|size| *size != pixels);
        return Err("resize failed");
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inset_math_recovers_visible_content_and_chrome() {
        assert_eq!(content_dimensions(360.0, 360.0, 28.0), (332.0, 28.0));
        let result = AUXILIARY
            .resolve(
                WindowContentSizeRequest {
                    width: None,
                    height: Some(600.0),
                },
                520.0,
                332.0,
                600.0,
                0.0,
                63.0,
            )
            .unwrap();
        assert_eq!(result.height, 447.0);
        let actual_native_target = result.height + 28.0;
        assert_eq!(actual_native_target, 475.0);
        assert_eq!(result.height + 28.0, actual_native_target);
        let mut fit = AutoFit {
            current: Some((520, 360)),
            ..AutoFit::default()
        };
        assert!(fit.request((520, 360), (520, actual_native_target as u32), false));
        assert_eq!(fit.pending.last(), Some(&(520, 475)));
    }

    #[test]
    fn sizing_requires_exact_local_page_and_label() {
        for origin in ["tauri://localhost", "http://tauri.localhost"] {
            for (label, page) in [
                ("install", "install"),
                ("aux", "wait"),
                ("aux", "retry"),
                ("aux", "upgrade"),
            ] {
                let url = format!("{origin}/{page}.html");
                assert!(policy(label, &url).is_some());
                for suffix in ["?", "#fragment", "/"] {
                    assert!(policy(label, &format!("{url}{suffix}")).is_none());
                }
                for other in [
                    "main-1",
                    "settings-1",
                    "aux-1",
                    if label == "aux" { "install" } else { "aux" },
                ] {
                    assert!(policy(other, &url).is_none());
                }
            }
        }
        for url in [
            "https://tauri.localhost/wait.html",
            "tauri://localhost.evil/wait.html",
            "http://127.0.0.1/wait.html",
            "tauri://localhost/other.html",
        ] {
            assert!(policy("aux", url).is_none());
        }
    }

    #[test]
    fn height_is_bounded_without_rounding_or_clamping_manual_width() {
        for (height, work, expected) in [
            (1., 1200., 200.),
            (400., 1200., 400.),
            (900., 1200., 760.),
            (750., 600., 475.),
            (500., 240., 169.),
        ] {
            let request = WindowContentSizeRequest {
                width: None,
                height: Some(height),
            };
            let result = AUXILIARY
                .resolve(request, 671.2, 425., work, 0., 35.)
                .unwrap();
            assert_eq!(
                result,
                WindowContentSizeResult {
                    width: 671.2,
                    height: expected,
                    clamped: expected != height
                }
            );
        }
        let near_bottom = WindowContentSizeRequest {
            width: Some(300.),
            height: Some(600.),
        };
        let result = AUXILIARY
            .resolve(near_bottom, 520., 252., 900., 570., 35.)
            .unwrap();
        assert_eq!(
            result,
            WindowContentSizeResult {
                width: 520.,
                height: 295.,
                clamped: true
            }
        );
        let request = WindowContentSizeRequest {
            width: Some(300.),
            height: None,
        };
        let result = AUXILIARY
            .resolve(request, 671.2, 425., 1000., 0., 35.)
            .unwrap();
        assert_eq!(
            result,
            WindowContentSizeResult {
                width: 671.2,
                height: 425.,
                clamped: true
            }
        );
    }

    #[test]
    fn rejects_invalid_dimensions_and_extra_fields() {
        for value in [f64::NAN, f64::INFINITY, -1., 0.] {
            for (width, height) in [(Some(value), Some(400.)), (None, Some(value)), (None, None)] {
                assert!(AUXILIARY
                    .resolve(
                        WindowContentSizeRequest { width, height },
                        520.,
                        425.,
                        900.,
                        0.,
                        30.
                    )
                    .is_err());
            }
        }
        for raw in [
            r#"{"height":400,"label":"main"}"#,
            r#"{"height":"400"}"#,
            r#"{"width":null,"height":400}"#,
            r#"{"width":520,"height":null}"#,
            r#"{"width":false,"height":400}"#,
            r#"{"height":null}"#,
            r#"{"width":520,"height":[]}"#,
        ] {
            assert!(serde_json::from_str::<WindowContentSizeRequest>(raw).is_err());
        }
    }

    #[test]
    fn omitted_dimension_is_distinct_from_null() {
        let request: WindowContentSizeRequest = serde_json::from_str(r#"{"height":400}"#).unwrap();
        assert_eq!(request.width, None);
        assert_eq!(request.height, Some(400.));
    }

    #[test]
    fn manual_width_height_or_corner_resize_pauses_until_new_instance() {
        let state = WindowSizing::default();
        for drag in [(640, 425), (520, 550), (660, 570)] {
            let old = state.begin("aux");
            let mut fit = old.lock().unwrap();
            fit.resized((520, 425), false);
            fit.resized(drag, false);
            assert!(!fit.request(drag, (drag.0, 480), false));
            assert!(!fit.request((640, 500), (640, 410), false));
            let next = state.begin("aux");
            fit.resized((300, 300), false);
            assert!(next.lock().unwrap().request((520, 425), (520, 480), false));
            assert!(state.instance("install").is_none());
        }
    }

    #[test]
    fn resize_before_event_and_maximize_do_not_allow_content_overwrite() {
        let mut fit = AutoFit::default();
        fit.resized((520, 425), false);
        fit.resized((1920, 1080), true);
        assert!(!fit.request((1920, 1080), (1920, 400), true));
        fit.resized((520, 425), false);
        assert!(fit.request((520, 425), (520, 470), false));
        fit.resized((520, 470), false);
        assert!(!fit.request((600, 470), (600, 480), false));
        assert!(fit.manual);
    }

    #[test]
    fn sampling_before_delayed_notifications_does_not_consume_targets() {
        for first in [590, 591] {
            let mut fit = AutoFit::default();
            assert!(fit.request((650, 530), (650, 590), false));
            assert!(fit.request((650, first), (650, 610), false));
            assert_eq!(fit.pending.len(), 2);
            fit.resized((650, first), false);
            fit.resized((650, 610), false);
            assert!(fit.pending.is_empty());
            assert!(fit.request((650, 610), (650, 540), false));
        }
    }

    #[test]
    fn programmatic_resizes_do_not_suspend_future_fitting() {
        let mut fit = AutoFit::default();
        for next in [(650, 590), (650, 610)] {
            assert!(fit.request((650, 530), next, false));
        }
        fit.resized((650, 610), false);
        fit.resized((650, 610), false);
        assert!(fit.request((650, 610), (650, 530), false));
        fit.resized((650, 530), false);
        assert!(!fit.manual && fit.pending.is_empty());
    }
}
