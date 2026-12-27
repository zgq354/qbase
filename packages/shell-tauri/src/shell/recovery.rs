pub(super) fn auxiliary_url(url: &str, path: &str) -> bool {
    ["tauri://localhost", "http://tauri.localhost"]
        .iter()
        .any(|origin| url.strip_prefix(origin) == Some(path))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Recovery {
    Retry,
    Repair,
    Website,
    OpenLogs,
}

pub(super) fn recovery(source: &str, url: &str) -> Option<Recovery> {
    match source {
        "/install.html" | "/retry.html" if auxiliary_url(url, "/open-logs") => {
            Some(Recovery::OpenLogs)
        }
        "/retry.html" | "/upgrade.html" | "/install.html" if auxiliary_url(url, "/wait.html") => {
            Some(Recovery::Retry)
        }
        "/retry.html" | "/upgrade.html" if auxiliary_url(url, "/install.html") => {
            Some(Recovery::Repair)
        }
        "/upgrade.html" if auxiliary_url(url, "/website.html") => Some(Recovery::Website),
        _ => None,
    }
}

#[test]
fn recovery_requires_allowed_source_and_exact_destination() {
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        for source in ["/retry.html", "/upgrade.html"] {
            assert_eq!(
                recovery(source, &format!("{origin}/wait.html")),
                Some(Recovery::Retry)
            );
            assert_eq!(
                recovery(source, &format!("{origin}/install.html")),
                Some(Recovery::Repair)
            );
            for suffix in ["?url=x", "#", "/"] {
                assert_eq!(
                    recovery(source, &format!("{origin}/install.html{suffix}")),
                    None
                );
            }
        }
        let website = format!("{origin}/website.html");
        assert_eq!(recovery("/upgrade.html", &website), Some(Recovery::Website));
        assert_eq!(recovery("/retry.html", &website), None);
        assert_eq!(
            recovery("/install.html", &format!("{origin}/wait.html")),
            Some(Recovery::Retry)
        );
        assert_eq!(
            recovery("/wait.html", &format!("{origin}/install.html")),
            None
        );
        assert_eq!(recovery("/main", &website), None);
        assert_eq!(recovery("/upgrade.html", "https://qbase.zgq.me/"), None);
    }
}

#[test]
fn auxiliary_navigation_requires_exact_url() {
    for url in [
        "tauri://localhost/wait.html",
        "http://tauri.localhost/wait.html",
    ] {
        assert!(auxiliary_url(url, "/wait.html"));
        for suffix in ["?x", "#x", "/extra"] {
            assert!(!auxiliary_url(&format!("{url}{suffix}"), "/wait.html"));
        }
    }
    for url in [
        "http://localhost/wait.html",
        "http://tauri.localhost:8080/wait.html",
        "tauri://user@localhost/wait.html",
    ] {
        assert!(!auxiliary_url(url, "/wait.html"));
    }
}

#[cfg(test)]
mod recovery_tests {
    use crate::shell::{session::*, windows::*, *};
    use crate::{
        daemon::client::{Issuer, Session},
        shell::lifecycle::Gate,
    };
    use serde_json::json;

    #[test]
    fn namesake_replacement_publishes_only_the_final_activation_policy() {
        struct Host {
            label: Option<&'static str>,
            policies: std::cell::RefCell<Vec<bool>>,
        }
        impl AuxiliaryHost for Host {
            fn discard_namesake(&mut self, label: &str) {
                assert_eq!(self.label.take(), Some(label));
            }
            fn sync_activation_policy(&self) {
                self.policies.borrow_mut().push(self.label.is_some());
            }
        }
        for success in [true, false] {
            let mut host = Host {
                label: Some("aux"),
                policies: Default::default(),
            };
            host.replace_aux("aux", |host| {
                assert!(host.label.is_none());
                assert!(host.policies.borrow().is_empty());
                if success {
                    host.label = Some("aux");
                }
            });
            assert_eq!(host.policies.into_inner(), vec![success]);
        }
    }

    #[test]
    fn delayed_wait_close_cannot_cancel_a_replacement() {
        let (control, rx) = Control::channel();
        let id = control.gate.generation();
        assert!(control.gate.activate_aux(id, 1, true));
        let callback = control.clone();
        let (ready, entered) = mpsc::channel();
        let (resume, resumed) = mpsc::channel();
        let close = thread::spawn(move || {
            ready.send(()).unwrap();
            resumed.recv().unwrap();
            callback.send(Event::Close(WindowTarget::Aux(1)));
        });
        entered.recv().unwrap();
        control.gate.retire_aux(1);
        control.gate.cancel();
        let next = control.gate.generation();
        assert!(control.gate.activate_aux(next, 2, false));
        resume.send(()).unwrap();
        close.join().unwrap();
        assert!(rx.try_recv().is_err());
        assert_eq!(control.gate.generation(), next);

        control.send(Event::Close(WindowTarget::Aux(2)));
        assert!(matches!(
            rx.try_recv(),
            Ok((_, Event::Close(WindowTarget::Aux(2))))
        ));
        assert_eq!(control.gate.generation(), next);
        assert!(control.gate.activate_aux(next, 3, true));
        control.send(Event::Close(WindowTarget::Aux(3)));
        control.send(Event::Close(WindowTarget::Aux(3)));
        assert_eq!(control.gate.generation(), next + 1);
        assert!(matches!(
            rx.try_recv(),
            Ok((_, Event::Close(WindowTarget::Aux(3))))
        ));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn wait_token_is_bound_to_the_attempt_even_before_retirement() {
        let gate = Gate::default();
        assert!(gate.activate_aux(0, 1, true));
        gate.cancel();
        assert!(!gate.activate_aux(0, 2, true));
        assert_eq!(gate.close_aux(1), Some(1));
        assert_eq!(gate.generation(), 1);
        assert!(gate.activate_aux(1, 3, true));
        assert!(gate.activate_aux(1, 4, true));
        gate.retire_aux(3);
        assert_eq!(gate.close_aux(3), None);
        assert_eq!(gate.close_aux(4), Some(2));
    }

    struct Host {
        control: Control,
        policy: KeepalivePolicy,
        menu: MenuMode,
        page: Option<String>,
        retired: Vec<Surface>,
        reverify: Vec<bool>,
    }

    impl UpgradeHost for Host {
        fn control(&self) -> &Control {
            &self.control
        }
        fn suspend_keepalive(&mut self) {
            self.policy
                .evaluate(Instant::now(), KeepaliveProbe::Incompatible, false);
        }
        fn install_menu(&mut self) {
            self.menu = self.control.mode();
        }
        fn retire(&mut self, surface: Surface, reverify: bool) {
            self.retired.push(surface);
            self.reverify.push(reverify);
        }
        fn show_page(&mut self, page: &str) {
            self.page = Some(page.into());
        }
    }

    fn host() -> Host {
        Host {
            control: Control::channel().0,
            policy: KeepalivePolicy::default(),
            menu: MenuMode::Normal,
            page: None,
            retired: vec![],
            reverify: vec![],
        }
    }

    fn rejected() -> anyhow::Result<serde_json::Value> {
        daemon::decode_response(json!({
            "id":"tray", "ok":false, "code":"UPGRADE_REQUIRED",
            "target":"shell", "error":"Update desktop"
        }))
    }

    #[test]
    fn discovery_replaces_wait_before_health_and_background_stays_silent() {
        for waiting in [true, false] {
            let mut shell = host();
            shell.page = waiting.then(|| "wait.html".into());
            shell.control.has_window.store(waiting, Ordering::SeqCst);
            let state = daemon::check_discovery(json!({"ipc_protocol_version": 2}), |_| {
                panic!("health must not run")
            })
            .unwrap();
            assert!(shell.accept_probe(state, false).is_none());
            assert_eq!(shell.menu, MenuMode::UpgradeRequired);
            assert_eq!(shell.page.as_deref(), waiting.then_some("upgrade.html"));
            assert_eq!(shell.reverify, [false, false]);
        }
    }

    #[test]
    fn issue_session_rejection_cancels_attempt_and_prevents_monitor_reconnect() {
        let mut shell = host();
        let attempt = shell.control.gate.generation();
        shell.policy.record_start_failure(Instant::now());
        let error = rejected().unwrap_err();
        assert_eq!(
            error.downcast_ref(),
            Some(&daemon::IpcError::UpgradeRequired {
                target: Some("shell".into()),
                message: "Update desktop".into()
            })
        );
        assert!(shell.accept_ipc(rejected(), true).is_none());
        assert_ne!(shell.control.gate.generation(), attempt);
        assert!(!shell.control.allows_connection());
        assert_eq!(shell.retired, [Surface::Main, Surface::Settings]);
        assert_eq!(shell.policy.next_wakeup(Instant::now()), None);
        assert_eq!(shell.page.as_deref(), Some("upgrade.html"));
        assert!(shell.control.exit_desktop_only(&Event::Quit));
    }

    #[test]
    fn tray_menu_rejection_invalidates_pending_install_and_both_generations() {
        let mut shell = host();
        let seq = shell.control.menu_apply_seq.load(Ordering::SeqCst);
        for id in ["old", "new"] {
            shell
                .control
                .tray_actions
                .lock()
                .unwrap()
                .replace([(id.into(), "action".into())].into());
        }
        assert!(shell.accept_ipc(rejected(), false).is_none());
        assert!(shell.control.menu_apply_seq.load(Ordering::SeqCst) > seq);
        let actions = shell.control.tray_actions.lock().unwrap();
        assert!(actions.resolve("old").is_none() && actions.resolve("new").is_none());
        assert_eq!(shell.menu, MenuMode::UpgradeRequired);
        assert_eq!(
            tray_menu::UPGRADE_ITEMS.map(|(_, text, enabled)| (text, enabled)),
            [
                ("版本不兼容，需升级", false),
                ("查看升级指引", true),
                ("仅退出桌面端", true)
            ]
        );
    }

    #[test]
    fn queued_open_survives_background_discovery_but_reconnect_does_not() {
        let (control, rx) = Control::channel();
        let mut shell = host();
        shell.control = control.clone();
        control.send(Event::Open(Surface::Main));
        control.send(Event::Reconnect(Surface::Main));
        let reason = daemon::negotiate_ipc_protocol(Some(2)).unwrap_err();
        assert!(shell.accept_probe(State::Unknown(reason), false).is_none());
        assert!(shell.page.is_none());
        let (id, open) = rx.try_recv().unwrap();
        assert_ne!(id, control.gate.generation());
        assert!(control.process_event(id, &open));
        let (id, reconnect) = rx.try_recv().unwrap();
        assert!(!control.process_event(id, &reconnect));
    }

    fn update_receipt(control: &Control) -> bool {
        let (tx, rx) = mpsc::channel();
        let mut closed = false;
        let exit = control.quit_for_update(tx, &mut [], false, || closed = true);
        let receipt = rx.try_recv().unwrap();
        assert_eq!(exit, receipt.revoked);
        assert_eq!(closed, receipt.revoked);
        receipt.revoked
    }

    #[test]
    fn only_uncertain_session_requests_block_update_exit() {
        let refused = json!({"id":"tray","ok":false,"code":"DAEMON_UNAVAILABLE"});
        for (browser, response, expected) in [
            (false, Ok(refused.to_string().into_bytes()), true),
            (
                false,
                Ok(br#"{"id":"tray","ok":true,"data":"#.to_vec()),
                false,
            ),
            (
                false,
                Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into()),
                false,
            ),
            (
                true,
                Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into()),
                true,
            ),
        ] {
            let (mut control, _) = Control::channel();
            control.probe_issuer = || Issuer::Running("test".into());
            assert!(daemon::issuance_response(response, browser, || {
                control.uncertain_issue("test");
            })
            .is_err());
            let (tx, rx) = mpsc::channel();
            assert_eq!(control.quit_for_update(tx, &mut [], false, || {}), expected);
            assert_eq!(rx.recv().unwrap().revoked, expected);
        }
    }

    fn test_session() -> Session {
        Session::missing_issuer("http://127.0.0.1:1".into())
    }

    fn failed_window_logout() -> Control {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("test".into());
        control.revoke_session = Arc::new(|_| false);
        let mut slot = WindowSlot {
            session: Some(test_session()),
            ..WindowSlot::default()
        };
        slot.destroy(&control);
        assert!(slot.session.is_none());
        assert_eq!(control.retirements.lock().unwrap().sessions.len(), 1);
        control
    }

    #[test]
    fn replacement_clears_failed_logout_and_lost_issue_reply() {
        let mut control = failed_window_logout();
        control.uncertain_issue("test");
        control.probe_issuer = || Issuer::Running("replacement".into());
        control.revoke_session = Arc::new(|_| panic!("never send a token to the replacement"));
        assert!(update_receipt(&control));
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn live_issuer_still_rejects_logout() {
        let control = failed_window_logout();
        assert!(!update_receipt(&control));
        assert!(!update_receipt(&control));
    }

    #[test]
    fn live_issuer_confirms_retry_after_transient_failure() {
        let mut control = failed_window_logout();
        control.revoke_session = Arc::new(|session| {
            assert_eq!(session.instance, "test");
            assert_eq!(session.token, "a".repeat(64));
            true
        });
        assert!(update_receipt(&control));
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn unknown_issuer_blocks_until_verified_gone() {
        let mut control = failed_window_logout();
        control.probe_issuer = || Issuer::Unknown;
        control.revoke_session = Arc::new(|_| panic!("issuer not verified"));
        assert!(!update_receipt(&control));
        control.probe_issuer = || Issuer::Gone;
        assert!(update_receipt(&control));
    }

    #[test]
    fn replacement_only_clears_the_previous_issuer() {
        let mut control = failed_window_logout();
        control.probe_issuer = || Issuer::Running("new".into());
        control.uncertain_issue("new");
        control.revoke_session = Arc::new(|_| panic!("issuer replaced"));
        control.logout(test_session());
        assert!(control.retirements.lock().unwrap().sessions.is_empty());
        assert!(!update_receipt(&control));
    }

    #[test]
    fn update_before_reconnect_skips_stale_window_and_retries_live_one() {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("new".into());
        control.revoke_session = Arc::new(|session| {
            assert_eq!(session.instance, "new");
            false
        });
        let mut live = test_session();
        live.instance = "new".into();
        let mut active = [Some(test_session()), Some(live)];
        let (tx, rx) = mpsc::channel();
        assert!(!control.quit_for_update(tx.clone(), &mut active, false, || panic!("still live")));
        assert!(!rx.recv().unwrap().revoked);
        assert!(active[0].is_none() && active[1].is_some());
        control.revoke_session = Arc::new(|_| true);
        assert!(control.quit_for_update(tx, &mut active, false, || {}));
        assert!(rx.recv().unwrap().revoked);
    }

    #[test]
    fn late_failure_cannot_restore_a_replaced_issuer() {
        let (mut control, _) = Control::channel();
        control.probe_issuer = || Issuer::Running("test".into());
        let (started, ready) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let wait = Mutex::new(wait);
        control.revoke_session = Arc::new(move |_| {
            started.send(()).unwrap();
            wait.lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(2))
                .unwrap();
            false
        });
        let job = control.retire_session(test_session(), true).unwrap();
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        control.probe_issuer = || Issuer::Running("new".into());
        assert!(update_receipt(&control));
        release.send(()).unwrap();
        job.join().unwrap();
        assert!(control.retirements.lock().unwrap().is_empty());
    }

    #[test]
    fn business_refusal_attempts_revocation_and_reports_only_confirmed_receipts() {
        for success in [true, false] {
            let mut shell = host();
            assert!(shell.accept_ipc(rejected(), false).is_none());
            assert_eq!(shell.reverify, [true, true]);
            let (tx, rx) = mpsc::channel();
            let rx = Mutex::new(rx);
            shell.control.probe_issuer = || Issuer::Running("test".into());
            shell.control.revoke_session = Arc::new(move |_| {
                rx.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(2))
                    .unwrap()
            });
            let job = shell
                .control
                .retire_session(test_session(), shell.reverify[0])
                .unwrap();
            assert!(!update_receipt(&shell.control));
            tx.send(success).unwrap();
            job.join().unwrap();
            shell.control.revoke_session = Arc::new(|_| false);
            assert_eq!(update_receipt(&shell.control), success);
        }
        let mut shell = host();
        shell.require_upgrade(false, false);
        shell.control.probe_issuer = || Issuer::Unknown;
        shell.control.revoke_session = Arc::new(|_| panic!("unverified issuer"));
        assert!(shell
            .control
            .retire_session(test_session(), false)
            .is_none());
        assert!(!update_receipt(&shell.control));
    }

    #[test]
    fn dropped_update_receiver_keeps_worker_alive() {
        let (control, _) = Control::channel();
        let (tx, rx) = mpsc::channel();
        drop(rx);
        assert!(!control.quit_for_update(tx, &mut [], false, || {}));
    }

    #[test]
    fn status_bypasses_worker_and_quit_for_update_cancels_active_attempt() {
        let (control, rx) = Control::channel();
        let mut shell = host();
        shell.control = control.clone();
        shell.require_upgrade(false, false);
        let (tx, replies) = mpsc::channel();
        control.remote(false, String::new(), tx.clone());
        assert!(replies.try_recv().unwrap().upgrading);
        let attempt = control.gate.generation();
        control.remote(true, "update".into(), tx);
        assert_ne!(control.gate.generation(), attempt);
        let (_, Event::QuitForUpdate(transaction_id, reply)) = rx.try_recv().unwrap() else {
            panic!("quit must be delivered immediately");
        };
        assert_eq!(transaction_id, "update");
        let mut closed = false;
        assert!(control.quit_for_update(reply, &mut [], false, || closed = true));
        assert!(closed && replies.try_recv().unwrap().revoked);
    }
}

#[test]
fn only_failure_pages_can_open_logs() {
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        let url = format!("{origin}/open-logs");
        for page in ["/install.html", "/retry.html"] {
            assert_eq!(recovery(page, &url), Some(Recovery::OpenLogs));
            for suffix in ["?path=x", "#x", "/"] {
                assert_eq!(recovery(page, &format!("{url}{suffix}")), None);
            }
            assert_eq!(recovery(page, "https://localhost/open-logs"), None);
        }
        for page in ["/wait.html", "/upgrade.html", "/"] {
            assert_eq!(recovery(page, &url), None);
        }
    }
}
