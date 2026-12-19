use std::sync::{Arc, Mutex};
#[derive(Clone, Default)]
pub struct Gate(Arc<Mutex<u64>>);
impl Gate {
    pub fn generation(&self) -> u64 {
        *self.0.lock().unwrap()
    }
    pub fn cancel(&self) {
        *self.0.lock().unwrap() += 1;
    }
    pub fn run<T>(&self, id: u64, action: impl FnOnce() -> T) -> Option<T> {
        let current = self.0.lock().unwrap();
        if *current == id {
            Some(action())
        } else {
            None
        }
    }
}
pub fn script(origin: &str, token: &str, scope: &str, surface: &str, modern: bool) -> String {
    let grant = if modern {
        serde_json::json!({"token":token,"scope":scope,"surface":surface,"gui_update":crate::bootstrap::hint()})
    } else {
        serde_json::json!(token)
    };
    format!(
        r#"if(window===window.top && location.href==="{origin}/" && performance.getEntriesByType("navigation")[0]?.type!=="reload"){{window.qbaseSession={grant}}}"#
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn injection_is_scoped_and_legacy_safe() {
        for modern in [false, true] {
            for surface in ["main", "settings"] {
                let js = script("http://127.0.0.1:1", "secret", "read", surface, modern);
                assert!(js.contains("window===window.top"));
                assert!(js.contains(r#"location.href==="http://127.0.0.1:1/""#));
                assert!(js.contains(r#"type!=="reload""#));
                assert_eq!(js.contains(r#"qbaseSession="secret""#), !modern);
                assert_eq!(js.contains(r#""scope":"read""#), modern);
                assert_eq!(js.contains(r#""token":"secret""#), modern);
                assert_eq!(js.contains(&format!(r#""surface":"{surface}""#)), modern);
            }
        }
    }
    #[test]
    fn close_invalidates_pending_work() {
        let gate = Gate::default();
        let pending = gate.generation();
        gate.clone().cancel();
        assert_eq!(gate.run(pending, || panic!("late spawn")), None::<()>);
        assert_eq!(gate.run(gate.generation(), || 42), Some(42));
    }
}
