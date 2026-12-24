use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WindowContentSizeRequest {
    width: Option<f64>,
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

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn set_window_content_size(
    window: tauri::WebviewWindow,
    envelope: tauri::ipc::Request<'_>,
    request: WindowContentSizeRequest,
) -> Result<WindowContentSizeResult, &'static str> {
    if !matches!(envelope.body(), tauri::ipc::InvokeBody::Json(v) if v.as_object().is_some_and(|a| a.len() == 1 && a.get("request").is_some_and(serde_json::Value::is_object)))
    {
        return Err("unexpected sizing arguments");
    }
    let url = window.url().map_err(|_| "invalid window")?;
    let sizing = policy(window.label(), url.as_str()).ok_or("untrusted window")?;
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .ok_or("monitor unavailable")?;
    let scale = window.scale_factor().map_err(|_| "scale unavailable")?;
    let inner = window
        .inner_size()
        .map_err(|_| "size unavailable")?
        .to_logical::<f64>(scale);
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
    let result = sizing.resolve(
        request,
        inner.width,
        inner.height,
        work.height,
        top_offset,
        (outer.height - inner.height).max(0.0),
    )?;
    if result.width != inner.width || result.height != inner.height {
        window
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                result.width,
                result.height,
            )))
            .map_err(|_| "resize failed")?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        for raw in [r#"{"height":400,"label":"main"}"#, r#"{"height":"400"}"#] {
            assert!(serde_json::from_str::<WindowContentSizeRequest>(raw).is_err());
        }
    }
}
