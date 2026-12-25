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

pub(super) struct Progress<'a> {
    event: InstallProgress,
    sent: u64,
    last: Instant,
    send: &'a mut dyn FnMut(InstallProgress),
}

impl<'a> Progress<'a> {
    pub fn new(send: &'a mut dyn FnMut(InstallProgress)) -> Self {
        let event = InstallProgress {
            stage: Stage::Manifest,
            downloaded_bytes: 0,
            total_bytes: 0,
            failed: false,
        };
        send(event);
        Self {
            event,
            sent: 0,
            last: Instant::now(),
            send,
        }
    }

    pub fn start_download(&mut self, total: u64) {
        self.event.total_bytes = total;
        self.stage(Stage::Download);
    }

    pub fn stage(&mut self, stage: Stage) {
        self.event.stage = stage;
        self.emit();
    }

    pub fn advance(&mut self, bytes: u64) {
        self.event.downloaded_bytes += bytes;
        if self.event.downloaded_bytes == self.event.total_bytes
            || self.event.downloaded_bytes - self.sent >= 128 * 1024
            || self.last.elapsed() >= Duration::from_millis(80)
        {
            self.emit();
        }
    }

    pub fn fail(&mut self) {
        self.event.failed = true;
        self.emit();
    }

    fn emit(&mut self) {
        self.sent = self.event.downloaded_bytes;
        self.last = Instant::now();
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
        let mut p = Progress::new(&mut record);
        p.start_download(131080);
        p.advance(65536);
        p.advance(65536);
        p.last -= Duration::from_millis(81);
        p.advance(3);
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
