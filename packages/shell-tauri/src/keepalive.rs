use serde_json::Value;
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};

pub const KEEPALIVE_POLL_INTERVAL: Duration = Duration::from_secs(10);
pub const KEEPALIVE_BACKOFF_STEPS: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(45),
];
pub const KEEPALIVE_MAX_FAILURES: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeepaliveProbe {
    Running,
    Absent,
    ConfirmedDead,
    Draining,
    Foreign,
    Incompatible,
    Unverified,
    NoLauncher,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeepaliveAction {
    Idle,
    Yield,
    StartDaemon,
    CircuitTripped,
}

#[derive(Debug, Default)]
pub struct KeepalivePolicy {
    armed: bool,
    user_stopped: bool,
    consecutive_failures: u8,
    tripped: bool,
    next_attempt_at: Option<Instant>,
}

impl KeepalivePolicy {
    pub fn observe_running(&mut self) {
        self.armed = true;
        self.user_stopped = false;
        self.consecutive_failures = 0;
        self.tripped = false;
        self.next_attempt_at = None;
    }

    pub fn reset_breaker(&mut self) {
        self.consecutive_failures = 0;
        self.tripped = false;
        self.user_stopped = false;
        self.next_attempt_at = None;
    }

    pub fn is_tripped(&self) -> bool {
        self.tripped
    }

    pub fn is_user_stopped(&self) -> bool {
        self.user_stopped
    }

    pub fn consecutive_failures(&self) -> u8 {
        self.consecutive_failures
    }

    /// Evaluate the current Daemon state and update/drain yield signals.
    pub fn evaluate(
        &mut self,
        now: Instant,
        probe: KeepaliveProbe,
        update_busy: bool,
    ) -> KeepaliveAction {
        if probe == KeepaliveProbe::Running {
            self.observe_running();
            return KeepaliveAction::Idle;
        }
        // Mandatory Yield #1: update lock / non-terminal update state / draining daemon.
        // Never increment failure count or race qbase update.
        if update_busy || probe == KeepaliveProbe::Draining {
            return KeepaliveAction::Yield;
        }
        match probe {
            KeepaliveProbe::NoLauncher
            | KeepaliveProbe::Foreign
            | KeepaliveProbe::Incompatible
            | KeepaliveProbe::Unverified => KeepaliveAction::Idle,
            // Mandatory Yield #2: Running -> Absent means graceful `qbase daemon stop`
            // (which removes daemon.json before exiting). Never resurrect an explicitly stopped daemon.
            KeepaliveProbe::Absent => {
                if self.armed {
                    self.armed = false;
                    self.user_stopped = true;
                    return KeepaliveAction::Yield;
                }
                KeepaliveAction::Idle
            }
            // ConfirmedDead means daemon.json still exists with a dead PID (crash).
            KeepaliveProbe::ConfirmedDead => {
                if self.user_stopped {
                    return KeepaliveAction::Idle;
                }
                if self.tripped {
                    return KeepaliveAction::CircuitTripped;
                }
                if self.next_attempt_at.is_some_and(|t| now < t) {
                    return KeepaliveAction::Idle;
                }
                KeepaliveAction::StartDaemon
            }
            KeepaliveProbe::Running | KeepaliveProbe::Draining => unreachable!(),
        }
    }

    /// Record a failed keepalive start attempt. Returns true if the 3-strike breaker tripped.
    pub fn record_start_failure(&mut self, now: Instant) -> bool {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= KEEPALIVE_MAX_FAILURES {
            self.tripped = true;
            self.next_attempt_at = None;
            return true;
        }
        let idx = (self.consecutive_failures - 1) as usize;
        let delay = KEEPALIVE_BACKOFF_STEPS
            .get(idx)
            .copied()
            .unwrap_or(KEEPALIVE_BACKOFF_STEPS[KEEPALIVE_BACKOFF_STEPS.len() - 1]);
        self.next_attempt_at = Some(now + delay);
        false
    }
}

fn state_file_in_progress(path: &Path) -> bool {
    match fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
        Ok(bytes) => {
            let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
                return true;
            };
            !matches!(v["state"].as_str(), Some("committed" | "rolled_back"))
        }
    }
}

fn update_lock_busy(path: &Path) -> bool {
    if !path.try_exists().unwrap_or(true) {
        return false;
    }
    let Ok(db) = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    ) else {
        return true;
    };
    if db.busy_timeout(Duration::ZERO).is_err() {
        return true;
    }
    match db.execute_batch("BEGIN IMMEDIATE; ROLLBACK;") {
        Ok(()) => false,
        Err(rusqlite::Error::SqliteFailure(e, _))
            if e.code == rusqlite::ErrorCode::DatabaseBusy =>
        {
            true
        }
        Err(_) => true,
    }
}

/// Mandatory Yield #1 check: returns true if an update lock is held or either
/// `update-state.json` / `gui-update-state.json` is in a non-terminal state.
pub fn is_update_in_progress(preview_root: &Path) -> bool {
    state_file_in_progress(&preview_root.join("update-state.json"))
        || state_file_in_progress(&preview_root.join("gui-update-state.json"))
        || update_lock_busy(&preview_root.join("update.lock.sqlite"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_revive_uses_exponential_backoff_and_3_strike_breaker() {
        let mut policy = KeepalivePolicy::default();
        let t0 = Instant::now();
        policy.observe_running();

        // First crash detected -> start immediately
        assert_eq!(
            policy.evaluate(t0, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(!policy.record_start_failure(t0));
        assert_eq!(policy.consecutive_failures(), 1);
        assert!(!policy.is_tripped());

        // Within 5s backoff -> Idle
        assert_eq!(
            policy.evaluate(
                t0 + Duration::from_secs(4),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::Idle
        );
        // At 5s -> second attempt
        let t1 = t0 + Duration::from_secs(5);
        assert_eq!(
            policy.evaluate(t1, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(!policy.record_start_failure(t1));
        assert_eq!(policy.consecutive_failures(), 2);

        // Within 15s backoff -> Idle
        assert_eq!(
            policy.evaluate(
                t1 + Duration::from_secs(14),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::Idle
        );
        // At 15s -> third attempt
        let t2 = t1 + Duration::from_secs(15);
        assert_eq!(
            policy.evaluate(t2, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        // 3rd failure trips circuit breaker
        assert!(policy.record_start_failure(t2));
        assert!(policy.is_tripped());
        assert_eq!(
            policy.evaluate(
                t2 + Duration::from_secs(120),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::CircuitTripped
        );

        // User clicking Open / Reconnect resets breaker
        policy.reset_breaker();
        assert!(!policy.is_tripped());
        assert_eq!(policy.consecutive_failures(), 0);
        assert_eq!(
            policy.evaluate(
                t2 + Duration::from_secs(121),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::StartDaemon
        );
    }

    #[test]
    fn explicit_user_stop_yields_and_never_resurrects_until_running_again() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.observe_running();

        // Running -> Absent (graceful `qbase daemon stop`)
        assert_eq!(
            policy.evaluate(now, KeepaliveProbe::Absent, false),
            KeepaliveAction::Yield
        );
        assert!(policy.is_user_stopped());
        // Subsequent polls stay Idle and never resurrect
        assert_eq!(
            policy.evaluate(
                now + Duration::from_secs(60),
                KeepaliveProbe::Absent,
                false
            ),
            KeepaliveAction::Idle
        );

        // Once user starts Daemon again, crash keepalive re-arms
        assert_eq!(
            policy.evaluate(
                now + Duration::from_secs(70),
                KeepaliveProbe::Running,
                false
            ),
            KeepaliveAction::Idle
        );
        assert!(!policy.is_user_stopped());
        assert_eq!(
            policy.evaluate(
                now + Duration::from_secs(80),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::StartDaemon
        );
    }

    #[test]
    fn update_and_drain_yield_without_tripping_breaker() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.observe_running();

        for _ in 0..5 {
            assert_eq!(
                policy.evaluate(now, KeepaliveProbe::ConfirmedDead, true),
                KeepaliveAction::Yield
            );
            assert_eq!(
                policy.evaluate(now, KeepaliveProbe::Draining, false),
                KeepaliveAction::Yield
            );
        }
        assert_eq!(policy.consecutive_failures(), 0);
        assert!(!policy.is_tripped());
    }

    #[test]
    fn update_in_progress_detects_lock_and_non_terminal_states() {
        let dir = std::env::temp_dir().join(format!(
            "qbase-keepalive-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert!(!is_update_in_progress(&dir));

        // Terminal update-state.json -> not in progress
        fs::write(
            dir.join("update-state.json"),
            r#"{"schema_version":1,"state":"committed"}"#,
        )
        .unwrap();
        assert!(!is_update_in_progress(&dir));

        // Non-terminal update-state.json -> in progress
        fs::write(
            dir.join("update-state.json"),
            r#"{"schema_version":1,"state":"swapping"}"#,
        )
        .unwrap();
        assert!(is_update_in_progress(&dir));
        fs::remove_file(dir.join("update-state.json")).unwrap();

        // Non-terminal gui-update-state.json -> in progress
        fs::write(
            dir.join("gui-update-state.json"),
            r#"{"schema_version":1,"state":"verifying_new"}"#,
        )
        .unwrap();
        assert!(is_update_in_progress(&dir));
        fs::write(
            dir.join("gui-update-state.json"),
            r#"{"schema_version":1,"state":"rolled_back"}"#,
        )
        .unwrap();
        assert!(!is_update_in_progress(&dir));

        // Held SQLite update lock -> in progress
        let lock_path = dir.join("update.lock.sqlite");
        let holder = rusqlite::Connection::open(&lock_path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE;").unwrap();
        assert!(is_update_in_progress(&dir));
        holder.execute_batch("ROLLBACK;").unwrap();
        drop(holder);
        assert!(!is_update_in_progress(&dir));

        let _ = fs::remove_dir_all(&dir);
    }
}
