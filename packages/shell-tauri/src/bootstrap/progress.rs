use serde::Serialize;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Stage {
    Manifest,
    Download,
    Unpack,
    Verify,
    Publish,
}

#[derive(Clone, Copy, Serialize)]
pub struct InstallProgress {
    stage: Stage,
    downloaded_bytes: u64,
    total_bytes: u64,
    failed: bool,
}

impl InstallProgress {
    pub const REJECTED: Self = Self {
        stage: Stage::Manifest,
        downloaded_bytes: 0,
        total_bytes: 0,
        failed: true,
    };
}

pub(super) struct Progress<'a> {
    event: InstallProgress,
    sent: u64,
    last: Instant,
    now: &'a dyn Fn() -> Instant,
    send: &'a mut dyn FnMut(InstallProgress),
}

impl<'a> Progress<'a> {
    pub fn new(send: &'a mut dyn FnMut(InstallProgress)) -> Self {
        Self::with_clock(send, &Instant::now)
    }

    fn with_clock(send: &'a mut dyn FnMut(InstallProgress), now: &'a dyn Fn() -> Instant) -> Self {
        let event = InstallProgress {
            failed: false,
            ..InstallProgress::REJECTED
        };
        crate::platform::diagnostics::log("INFO", "install", "stage_start stage=Manifest");
        send(event);
        Self {
            event,
            sent: 0,
            last: now(),
            now,
            send,
        }
    }

    pub fn start_download(&mut self, total: u64) {
        self.event.total_bytes = total;
        self.stage(Stage::Download);
    }

    pub fn add_download_total(&mut self, extra: u64) {
        self.event.total_bytes = self.event.total_bytes.saturating_add(extra);
        self.event.stage = Stage::Download;
        self.emit();
    }

    pub fn stage(&mut self, stage: Stage) {
        self.done();
        crate::platform::diagnostics::log("INFO", "install", &format!("stage_start stage={stage:?}"));
        self.event.stage = stage;
        self.emit();
    }

    pub fn advance(&mut self, bytes: u64) {
        self.event.downloaded_bytes += bytes;
        if self.event.downloaded_bytes == self.event.total_bytes
            || self.event.downloaded_bytes - self.sent >= 128 * 1024
            || (self.now)().duration_since(self.last) >= Duration::from_millis(80)
        {
            self.emit();
        }
    }

    pub fn done(&self) {
        crate::platform::diagnostics::log(
            "INFO",
            "install",
            &format!(
                "stage_done stage={:?} bytes={}",
                self.event.stage, self.event.downloaded_bytes
            ),
        );
    }

    pub fn failed(&self, error: &anyhow::Error) {
        crate::platform::diagnostics::log(
            "ERROR",
            "install",
            &format!(
                "stage_failed stage={:?} code={} bytes={}",
                self.event.stage,
                crate::platform::diagnostics::reason(error),
                self.event.downloaded_bytes
            ),
        );
    }

    pub fn fail(&mut self) -> InstallProgress {
        self.event.failed = true;
        self.emit();
        self.event
    }

    fn emit(&mut self) {
        self.sent = self.event.downloaded_bytes;
        self.last = (self.now)();
        (self.send)(self.event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cumulative_download_flushes_on_bytes_time_and_completion() {
        let mut events = vec![];
        let mut record = |event| events.push(event);
        let start = Instant::now();
        let elapsed = std::cell::Cell::new(0);
        let now = || start + Duration::from_millis(elapsed.get());
        let mut p = Progress::with_clock(&mut record, &now);
        p.start_download(131080);
        p.advance(65536);
        p.advance(65536);
        elapsed.set(79);
        p.advance(2);
        elapsed.set(80);
        p.advance(1);
        p.advance(5);
        p.stage(Stage::Unpack);
        p.stage(Stage::Verify);
        p.stage(Stage::Publish);
        assert_eq!(
            events
                .iter()
                .map(|e| e.downloaded_bytes)
                .collect::<Vec<_>>(),
            [0, 0, 131072, 131075, 131080, 131080, 131080, 131080]
        );
        let mut stages = events.iter().map(|e| e.stage).collect::<Vec<_>>();
        stages.dedup();
        assert_eq!(
            stages,
            [
                Stage::Manifest,
                Stage::Download,
                Stage::Unpack,
                Stage::Verify,
                Stage::Publish
            ]
        );
    }

    #[test]
    fn failure_flushes_partial_download_without_advancing() {
        let mut events = vec![];
        let mut record = |event| events.push(event);
        let mut p = Progress::new(&mut record);
        p.start_download(500);
        p.advance(18);
        p.fail();
        let last = events.last().unwrap();
        assert!(last.failed);
        assert_eq!(
            (last.stage, last.downloaded_bytes, last.total_bytes),
            (Stage::Download, 18, 500)
        );
    }
}
