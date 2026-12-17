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
pub fn script(origin: &str, token: &str) -> String {
    format!(
        r#"if(window===window.top && location.href==="{origin}/" && performance.getEntriesByType("navigation")[0]?.type!=="reload"){{window.qbaseSession="{token}"}}"#
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn close_invalidates_pending_work() {
        let gate = Gate::default();
        let pending = gate.generation();
        gate.clone().cancel();
        assert_eq!(gate.run(pending, || panic!("late spawn")), None::<()>);
        assert_eq!(gate.run(gate.generation(), || 42), Some(42));
    }
}
