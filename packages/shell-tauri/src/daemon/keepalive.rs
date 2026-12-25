use serde_json::Value;
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};

pub const KEEPALIVE_POLL_INTERVAL: Duration = Duration::from_secs(10);
/// Three retry backoff delays (5s -> 15s -> 45s) before the circuit breaker trips on the 4th failure.
pub const KEEPALIVE_BACKOFF_STEPS: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(45),
];
/// Consecutive healthy duration required before clearing previous failure history.
pub const KEEPALIVE_STABLE_WINDOW: Duration = Duration::from_secs(30);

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
    pending_boot: bool,
    user_stopped: bool,
    in_recovery_probation: bool,
    consecutive_failures: u8,
    tripped: bool,
    next_attempt_at: Option<Instant>,
    running_since: Option<Instant>,
}

impl KeepalivePolicy {
    /// Request a deferred background cold start (e.g. when `--background` yielded to an update).
    pub fn request_background_boot(&mut self) {
        if !self.user_stopped {
            self.pending_boot = true;
        }
    }

    pub fn observe_running(&mut self, now: Instant) {
        self.armed = true;
        self.pending_boot = false;
        self.user_stopped = false;
        // Consume any expired retry deadline immediately so the worker never busy-spins.
        self.next_attempt_at = None;
        let since = *self.running_since.get_or_insert(now);
        if now.saturating_duration_since(since) >= KEEPALIVE_STABLE_WINDOW {
            self.consecutive_failures = 0;
            self.tripped = false;
            self.in_recovery_probation = false;
        }
    }

    pub fn reset_breaker(&mut self) {
        self.consecutive_failures = 0;
        self.tripped = false;
        self.user_stopped = false;
        self.in_recovery_probation = false;
        self.next_attempt_at = None;
        self.running_since = None;
    }

    #[cfg(test)]
    pub fn is_tripped(&self) -> bool {
        self.tripped
    }

    pub fn is_user_stopped(&self) -> bool {
        self.user_stopped
    }

    pub fn has_pending_boot(&self) -> bool {
        self.pending_boot
    }

    #[cfg(test)]
    pub fn consecutive_failures(&self) -> u8 {
        self.consecutive_failures
    }

    /// Return how long the worker should wait before waking for the next retry deadline.
    pub fn next_wakeup(&self, now: Instant) -> Option<Duration> {
        if self.tripped || self.user_stopped {
            return None;
        }
        let target = self.next_attempt_at?;
        Some(target.saturating_duration_since(now))
    }

    // A deferred poll must never leave the worker waiting on a past deadline.
    pub fn consume_expired(&mut self, now: Instant) -> bool {
        self.next_attempt_at
            .take_if(|deadline| *deadline <= now)
            .is_some()
    }

    /// Evaluate the current Daemon state and update/drain yield signals.
    pub fn evaluate(
        &mut self,
        now: Instant,
        probe: KeepaliveProbe,
        update_busy: bool,
    ) -> KeepaliveAction {
        self.consume_expired(now);
        if probe == KeepaliveProbe::Incompatible {
            self.next_attempt_at = None;
            self.pending_boot = false;
        }
        // Mandatory Yield #1: update lock / non-terminal update state / draining daemon.
        // Never increment failure count, never trip breaker, and preserve pending_boot.
        if update_busy || probe == KeepaliveProbe::Draining {
            crate::platform::diagnostics::log("INFO", "keepalive", "yield_update_or_drain");
            self.running_since = None;
            return KeepaliveAction::Yield;
        }
        if probe == KeepaliveProbe::Running {
            self.observe_running(now);
            return KeepaliveAction::Idle;
        }
        self.running_since = None;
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
                    self.pending_boot = false;
                    self.user_stopped = true;
                    crate::platform::diagnostics::log("INFO", "keepalive", "explicit_stop");
                    self.in_recovery_probation = false;
                    self.next_attempt_at = None;
                    return KeepaliveAction::Yield;
                }
                if self.pending_boot && !self.user_stopped {
                    if self.tripped {
                        self.next_attempt_at = None;
                        return KeepaliveAction::CircuitTripped;
                    }
                    if self.next_attempt_at.is_some_and(|t| now < t) {
                        return KeepaliveAction::Idle;
                    }
                    self.next_attempt_at = None;
                    return KeepaliveAction::StartDaemon;
                }
                KeepaliveAction::Idle
            }
            // ConfirmedDead means daemon.json still exists with a dead PID (crash).
            KeepaliveProbe::ConfirmedDead => {
                crate::platform::diagnostics::log("INFO", "keepalive", "crash_confirmed");
                if self.user_stopped {
                    self.next_attempt_at = None;
                    return KeepaliveAction::Idle;
                }
                // A daemon revived by keepalive that crashes again before surviving the
                // 30s stable window counts as a recovery failure and triggers backoff/breaker.
                if self.in_recovery_probation {
                    self.in_recovery_probation = false;
                    if self.record_start_failure(now) {
                        return KeepaliveAction::CircuitTripped;
                    }
                    return KeepaliveAction::Idle;
                }
                if self.tripped {
                    self.next_attempt_at = None;
                    return KeepaliveAction::CircuitTripped;
                }
                if self.next_attempt_at.is_some_and(|t| now < t) {
                    return KeepaliveAction::Idle;
                }
                self.next_attempt_at = None;
                KeepaliveAction::StartDaemon
            }
            KeepaliveProbe::Running | KeepaliveProbe::Draining => unreachable!(),
        }
    }

    pub fn record_spawn(&mut self) {
        self.in_recovery_probation = true;
    }

    /// Record a failed keepalive start attempt.
    /// Schedules 5s -> 15s -> 45s retries; trips the circuit breaker after all 3 retries fail (4th failure).
    pub fn record_start_failure(&mut self, now: Instant) -> bool {
        self.running_since = None;
        self.in_recovery_probation = false;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        let retry_idx = (self.consecutive_failures - 1) as usize;
        if let Some(&delay) = KEEPALIVE_BACKOFF_STEPS.get(retry_idx) {
            self.next_attempt_at = Some(now + delay);
            crate::platform::diagnostics::log(
                "INFO",
                "keepalive",
                &format!("backoff seconds={}", delay.as_secs()),
            );
            false
        } else {
            self.tripped = true;
            crate::platform::diagnostics::log("INFO", "keepalive", "circuit_tripped");
            self.pending_boot = false;
            self.next_attempt_at = None;
            true
        }
    }
}

/// Decide whether the automatic window monitor should reconnect a stale window immediately,
/// yield to an explicit user stop, or wait for crash recovery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AutoReconnectDecision {
    ReconnectNow,
    YieldUserStopped,
    WaitForRecovery,
}

pub fn decide_auto_reconnect(
    policy: &mut KeepalivePolicy,
    now: Instant,
    probe: KeepaliveProbe,
    update_busy: bool,
) -> AutoReconnectDecision {
    policy.consume_expired(now);
    if update_busy || probe == KeepaliveProbe::Draining {
        return AutoReconnectDecision::WaitForRecovery;
    }
    match probe {
        KeepaliveProbe::Running => AutoReconnectDecision::ReconnectNow,
        KeepaliveProbe::Absent => {
            let action = policy.evaluate(now, KeepaliveProbe::Absent, false);
            if action == KeepaliveAction::Yield || policy.is_user_stopped() {
                AutoReconnectDecision::YieldUserStopped
            } else {
                AutoReconnectDecision::WaitForRecovery
            }
        }
        _ => AutoReconnectDecision::WaitForRecovery,
    }
}

pub(crate) fn state_file_in_progress(path: &Path) -> bool {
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
pub fn is_update_in_progress(managed_root: &Path) -> bool {
    state_file_in_progress(&managed_root.join("update-state.json"))
        || state_file_in_progress(&managed_root.join("gui-update-state.json"))
        || update_lock_busy(&managed_root.join("update.lock.sqlite"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deferred_probes_consume_due_retries_but_preserve_future_backoff() {
        for (probe, busy) in [
            (KeepaliveProbe::Draining, false),
            (KeepaliveProbe::Foreign, false),
            (KeepaliveProbe::NoLauncher, false),
            (KeepaliveProbe::Unverified, false),
            (KeepaliveProbe::ConfirmedDead, true),
        ] {
            let mut policy = KeepalivePolicy::default();
            let now = Instant::now();
            policy.record_start_failure(now);
            policy.evaluate(now, probe, busy);
            assert_eq!(policy.next_wakeup(now), Some(KEEPALIVE_BACKOFF_STEPS[0]));
            let due = now + KEEPALIVE_BACKOFF_STEPS[0];
            policy.evaluate(due, probe, busy);
            assert_eq!(
                policy.next_wakeup(due),
                None,
                "{probe:?}, update_busy={busy}"
            );
            assert_eq!(policy.consecutive_failures(), 1);
        }
    }

    #[test]
    fn incompatible_consumes_expired_retry() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.record_start_failure(now);
        let due = now + KEEPALIVE_BACKOFF_STEPS[0];
        assert_eq!(policy.next_wakeup(due), Some(Duration::ZERO));
        policy.evaluate(due, KeepaliveProbe::Incompatible, false);
        assert_eq!(policy.next_wakeup(due), None);
    }

    #[test]
    fn crash_revive_exercises_5s_15s_45s_backoff_before_tripping_breaker() {
        let mut policy = KeepalivePolicy::default();
        let t0 = Instant::now();
        policy.observe_running(t0);

        // Initial crash attempt -> fails -> schedules 5s backoff
        assert_eq!(
            policy.evaluate(t0, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(!policy.record_start_failure(t0));
        assert_eq!(policy.next_wakeup(t0), Some(Duration::from_secs(5)));
        assert_eq!(
            policy.evaluate(t0 + Duration::from_secs(4), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::Idle
        );

        // Retry #1 at +5s -> fails -> schedules 15s backoff
        let t1 = t0 + Duration::from_secs(5);
        assert_eq!(
            policy.evaluate(t1, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(!policy.record_start_failure(t1));
        assert_eq!(policy.next_wakeup(t1), Some(Duration::from_secs(15)));

        // Retry #2 at +15s -> fails -> schedules 45s backoff
        let t2 = t1 + Duration::from_secs(15);
        assert_eq!(
            policy.evaluate(t2, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(!policy.record_start_failure(t2));
        assert_eq!(policy.next_wakeup(t2), Some(Duration::from_secs(45)));
        assert_eq!(
            policy.evaluate(t2 + Duration::from_secs(44), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::Idle
        );

        // Retry #3 at +45s -> fails -> trips circuit breaker
        let t3 = t2 + Duration::from_secs(45);
        assert_eq!(
            policy.evaluate(t3, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert!(policy.record_start_failure(t3));
        assert!(policy.is_tripped());
        assert_eq!(
            policy.evaluate(t3 + Duration::from_secs(120), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::CircuitTripped
        );

        // Explicit user Open / Reconnect resets breaker
        policy.reset_breaker();
        assert!(!policy.is_tripped());
        assert_eq!(policy.consecutive_failures(), 0);
        assert_eq!(
            policy.evaluate(t3 + Duration::from_secs(121), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
    }

    #[test]
    fn update_before_spawn_does_not_consume_retry() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.observe_running(now);
        for _ in 0..2 {
            assert_eq!(
                policy.evaluate(now, KeepaliveProbe::ConfirmedDead, false),
                KeepaliveAction::StartDaemon
            );
            // Final update check vetoes the spawn.
            assert_eq!(policy.consecutive_failures(), 0);
        }
    }

    #[test]
    fn short_lived_restart_counts_as_failure_and_trips_breaker_while_consuming_wakeup() {
        let mut policy = KeepalivePolicy::default();
        let t0 = Instant::now();
        policy.observe_running(t0);

        // Crash #0 -> StartDaemon consumes next_attempt_at before spawn
        assert_eq!(
            policy.evaluate(t0, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert_eq!(policy.next_wakeup(t0), None);

        // Daemon briefly comes up (< 30s stable window), then crashes again -> counts failure #1 (5s backoff)
        policy.record_spawn();
        policy.observe_running(t0 + Duration::from_secs(2));
        assert_eq!(policy.next_wakeup(t0 + Duration::from_secs(2)), None);
        assert_eq!(
            policy.evaluate(t0 + Duration::from_secs(5), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::Idle
        );
        assert_eq!(policy.consecutive_failures(), 1);
        assert_eq!(
            policy.next_wakeup(t0 + Duration::from_secs(5)),
            Some(Duration::from_secs(5))
        );

        // Retry #1 at +5s -> StartDaemon consumes wakeup immediately (no busy-spin!)
        let t1 = t0 + Duration::from_secs(10);
        assert_eq!(
            policy.evaluate(t1, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        assert_eq!(policy.next_wakeup(t1), None);
        // Short-lived again -> failure #2 (15s backoff)
        policy.record_spawn();
        policy.observe_running(t1 + Duration::from_secs(1));
        assert_eq!(
            policy.evaluate(t1 + Duration::from_secs(3), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::Idle
        );
        assert_eq!(policy.consecutive_failures(), 2);

        // Retry #2 at +15s -> short-lived again -> failure #3 (45s backoff)
        let t2 = t1 + Duration::from_secs(18);
        assert_eq!(
            policy.evaluate(t2, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        policy.record_spawn();
        policy.observe_running(t2 + Duration::from_secs(1));
        assert_eq!(
            policy.evaluate(t2 + Duration::from_secs(3), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::Idle
        );
        assert_eq!(policy.consecutive_failures(), 3);

        // Retry #3 at +45s -> short-lived again -> failure #4 trips circuit breaker!
        let t3 = t2 + Duration::from_secs(48);
        assert_eq!(
            policy.evaluate(t3, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        policy.record_spawn();
        policy.observe_running(t3 + Duration::from_secs(1));
        assert_eq!(
            policy.evaluate(t3 + Duration::from_secs(3), KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::CircuitTripped
        );
        assert!(policy.is_tripped());
        assert_eq!(policy.next_wakeup(t3 + Duration::from_secs(3)), None);

        // Reset and verify stable >= 30s clears probation & failure count
        policy.reset_breaker();
        let t4 = t3 + Duration::from_secs(10);
        assert_eq!(
            policy.evaluate(t4, KeepaliveProbe::ConfirmedDead, false),
            KeepaliveAction::StartDaemon
        );
        policy.record_spawn();
        policy.observe_running(t4 + Duration::from_secs(1));
        policy.observe_running(t4 + Duration::from_secs(1) + KEEPALIVE_STABLE_WINDOW);
        assert_eq!(policy.consecutive_failures(), 0);
        // Crash after stable window starts fresh without immediate failure penalty
        assert_eq!(
            policy.evaluate(
                t4 + Duration::from_secs(2) + KEEPALIVE_STABLE_WINDOW,
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::StartDaemon
        );
    }

    #[test]
    fn explicit_user_stop_with_windows_open_yields_and_never_resurrects() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.observe_running(now);

        // Window monitor observes Running -> Absent (graceful `qbase daemon stop`)
        assert_eq!(
            decide_auto_reconnect(&mut policy, now, KeepaliveProbe::Absent, false),
            AutoReconnectDecision::YieldUserStopped
        );
        assert!(policy.is_user_stopped());
        assert_eq!(
            policy.evaluate(now + Duration::from_secs(30), KeepaliveProbe::Absent, false),
            KeepaliveAction::Idle
        );

        // Once daemon is independently observed Running again, window reconnects and keepalive re-arms
        assert_eq!(
            decide_auto_reconnect(
                &mut policy,
                now + Duration::from_secs(40),
                KeepaliveProbe::Running,
                false
            ),
            AutoReconnectDecision::ReconnectNow
        );
        assert_eq!(
            policy.evaluate(now + Duration::from_secs(40), KeepaliveProbe::Running, false),
            KeepaliveAction::Idle
        );
        assert!(!policy.is_user_stopped());
        assert_eq!(
            policy.evaluate(
                now + Duration::from_secs(50),
                KeepaliveProbe::ConfirmedDead,
                false
            ),
            KeepaliveAction::StartDaemon
        );
    }

    #[test]
    fn pending_background_boot_survives_update_yield_and_starts_after_update() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.request_background_boot();
        assert!(policy.has_pending_boot());

        // While update is in progress -> Yield, pending_boot preserved
        assert_eq!(
            policy.evaluate(now, KeepaliveProbe::Absent, true),
            KeepaliveAction::Yield
        );
        assert!(policy.has_pending_boot());

        // Once update finishes -> Absent triggers StartDaemon
        assert_eq!(
            policy.evaluate(now + Duration::from_secs(10), KeepaliveProbe::Absent, false),
            KeepaliveAction::StartDaemon
        );

        // Once Running -> pending_boot cleared
        assert_eq!(
            policy.evaluate(now + Duration::from_secs(12), KeepaliveProbe::Running, false),
            KeepaliveAction::Idle
        );
        assert!(!policy.has_pending_boot());
    }

    #[test]
    fn update_and_drain_yield_without_tripping_breaker() {
        let mut policy = KeepalivePolicy::default();
        let now = Instant::now();
        policy.observe_running(now);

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

        fs::write(
            dir.join("update-state.json"),
            r#"{"schema_version":1,"state":"committed"}"#,
        )
        .unwrap();
        assert!(!is_update_in_progress(&dir));

        fs::write(
            dir.join("update-state.json"),
            r#"{"schema_version":1,"state":"swapping"}"#,
        )
        .unwrap();
        assert!(is_update_in_progress(&dir));
        fs::remove_file(dir.join("update-state.json")).unwrap();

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
