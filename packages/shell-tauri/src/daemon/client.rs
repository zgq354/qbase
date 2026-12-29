use crate::capabilities::{self, parse_capabilities};
use crate::platform::{paths, transport};

use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{fs, thread::sleep, time::Duration};

pub const MAX_ACTION_ID_BYTES: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum IpcError {
    UpgradeRequired {
        target: Option<String>,
        message: String,
    },
    ProtocolIncompatible(String),
    Unavailable(String),
    Other {
        code: String,
        message: String,
    },
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UpgradeRequired { message, .. }
            | Self::ProtocolIncompatible(message)
            | Self::Unavailable(message)
            | Self::Other { message, .. } => f.write_str(message),
        }
    }
}
impl std::error::Error for IpcError {}

pub fn requires_upgrade(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<IpcError>(),
        Some(IpcError::UpgradeRequired { .. } | IpcError::ProtocolIncompatible(_))
    )
}

pub(crate) fn decode_response(mut response: Value) -> Result<Value> {
    ensure!(response["id"] == "tray" && response["ok"].is_boolean());
    if response["ok"] == true {
        return Ok(response["data"].take());
    }
    let code = response["code"].as_str().unwrap_or("IPC_FAILED");
    let message = response["error"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(code)
        .to_owned();
    Err(match code {
        "UPGRADE_REQUIRED" => IpcError::UpgradeRequired {
            target: response["target"].as_str().map(str::to_owned),
            message,
        },
        "PROTOCOL_INCOMPATIBLE" | "DAEMON_INCOMPATIBLE" | "IPC_PROTOCOL_INCOMPATIBLE" => {
            IpcError::ProtocolIncompatible(message)
        }
        "DAEMON_UNAVAILABLE" => IpcError::Unavailable(message),
        _ => IpcError::Other {
            code: code.to_owned(),
            message,
        },
    }
    .into())
}

fn decode_exchange(response: Result<Vec<u8>>) -> Result<Value> {
    decode_response(serde_json::from_slice(&response?)?)
}

// Only a decoded refusal proves the issuer did not create a session.
// A transport error may have lost the reply after the issuer committed.
pub(crate) fn issuance_response(
    response: Result<Vec<u8>>,
    browser: bool,
    unconfirmed: impl FnOnce(),
) -> Result<Value> {
    decode_exchange(response).inspect_err(|error| {
        if !browser && !error.is::<IpcError>() {
            unconfirmed();
        }
    })
}

pub const MIN_IPC_PROTOCOL_VERSION: u64 = 1;
pub const MAX_IPC_PROTOCOL_VERSION: u64 = 1;

#[derive(Debug, PartialEq, Eq)]
pub enum Unknown {
    Foreign,
    Draining,
    Incompatible(IpcError),
    IncompatibleProtocol {
        found: Option<u64>,
        min: u64,
        max: u64,
    },
    Unverified,
}
pub enum State {
    Absent,
    ConfirmedDead,
    Running(Daemon),
    Unknown(Unknown),
}

pub fn negotiate_ipc_protocol(version: Option<u64>) -> std::result::Result<(), Unknown> {
    match version {
        Some(v) if (MIN_IPC_PROTOCOL_VERSION..=MAX_IPC_PROTOCOL_VERSION).contains(&v) => Ok(()),
        found => Err(Unknown::IncompatibleProtocol {
            found,
            min: MIN_IPC_PROTOCOL_VERSION,
            max: MAX_IPC_PROTOCOL_VERSION,
        }),
    }
}

// Only discover() can establish absence under the instance lock or verify
// the replacement process through its authenticated health response.
#[derive(Debug, PartialEq, Eq)]
pub enum Issuer {
    Gone,
    Running(String),
    Unknown,
}

pub fn probe_issuer() -> Issuer {
    classify_issuer(probe())
}

fn classify_issuer(state: State) -> Issuer {
    match state {
        State::Absent | State::ConfirmedDead => Issuer::Gone,
        State::Running(d) => Issuer::Running(d.instance_id().to_owned()),
        State::Unknown(_) => Issuer::Unknown,
    }
}

impl State {
    pub fn incompatible(&self) -> bool {
        matches!(
            self,
            Self::Unknown(Unknown::Incompatible(_) | Unknown::IncompatibleProtocol { .. })
        )
    }

    pub fn startable(&self) -> bool {
        matches!(self, Self::Absent | Self::ConfirmedDead)
    }
}
pub struct Daemon(Value);
fn active(info: &Value) -> Result<()> {
    active_at(info, &paths::managed(), false)
}
fn active_at(info: &Value, root: &std::path::Path, allow_legacy_preview: bool) -> Result<()> {
    let release = if allow_legacy_preview {
        paths::retirement_launcher_at(root)?
    } else {
        paths::launcher_at(root)?
    };
    ensure!(
        info["install_id"] == release.install_id
            && info["release_id"] == release.release_id
            && info["channel"] == release.channel
    );
    Ok(())
}
fn capability(v: &Value) -> Result<(bool, bool)> {
    ensure!(parse_capabilities(v).is_some());
    if ["api_compat", "ui_version", "ui_mode", "max_scope"]
        .iter()
        .all(|k| v.get(*k).is_none())
    {
        return Ok((false, false));
    }
    ensure!(v["api_compat"] == 1);
    let full = v["ui_mode"] == "full" && v["ui_version"].as_str().is_some_and(|s| !s.is_empty());
    ensure!(full || (v["ui_mode"] == "probe" && v.get("ui_version") == Some(&Value::Null)));
    ensure!(v["max_scope"] == "read" || (full && v["max_scope"] == "read_write"));
    Ok((true, v["max_scope"] == "read_write"))
}
fn secret(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn matches_health(info: &Value, data: &Value) -> bool {
    data["draining"] == false
        && [
            "pid",
            "instance_id",
            "install_id",
            "release_id",
            "channel",
            "daemon_version",
            "ipc_protocol_version",
        ]
        .iter()
        .all(|&k| info[k] == data[k])
}
fn missing(path: &std::path::Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e.into()),
    }
}
pub fn probe() -> State {
    classify_discovery(discover(&paths::managed(), false))
}

fn classify_discovery(result: Result<State>) -> State {
    result.unwrap_or_else(|err| match err.downcast::<IpcError>() {
        Ok(error @ (IpcError::UpgradeRequired { .. } | IpcError::ProtocolIncompatible(_))) => {
            State::Unknown(Unknown::Incompatible(error))
        }
        _ => State::Unknown(Unknown::Unverified),
    })
}
pub(crate) fn stop_at(root: &std::path::Path) -> Result<()> {
    match discover(root, true)? {
        State::Running(service) => service.shutdown(),
        State::Absent | State::ConfirmedDead => Ok(()),
        State::Unknown(_) => anyhow::bail!("无法确认本地服务归属，请先停服"),
    }
}

fn discover(root: &std::path::Path, allow_legacy_preview: bool) -> Result<State> {
    let dir = paths::runtime()?;
    discover_in(root, &dir, allow_legacy_preview)
}

fn discover_in(
    root: &std::path::Path,
    dir: &std::path::Path,
    allow_legacy_preview: bool,
) -> Result<State> {
    let file = dir.join("daemon.json");
    let lock = || -> Result<rusqlite::Connection> {
        let path = dir.join("daemon.lock.sqlite");
        if !missing(&path)? {
            ensure!(fs::symlink_metadata(&path)?.is_file());
        }
        let db = rusqlite::Connection::open(path)?;
        db.busy_timeout(Duration::ZERO)?;
        db.execute_batch("BEGIN IMMEDIATE")?;
        Ok(db)
    };
    if missing(&file)? {
        let _guard = lock()?;
        ensure!(missing(&file)?);
        return Ok(State::Absent);
    }
    let bytes = transport::record(&file)?;
    let info: Value = serde_json::from_slice(&bytes)?;
    let endpoint = paths::endpoint(&dir)?;
    ensure!(info["ipc_path"] == endpoint.to_string_lossy().as_ref());
    let owner = paths::install_at(root)?;
    let id = info["install_id"].as_str().unwrap_or("");
    ensure!(id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    if owner.as_deref() != Some(id) {
        return Ok(State::Unknown(Unknown::Foreign));
    }
    check_discovery(info, |info| {
        for key in ["instance_id", "release_id", "daemon_version"] {
            ensure!(info[key].as_str().is_some_and(|s| !s.is_empty()));
        }
        ensure!(
            matches!(info["channel"].as_str(), Some("beta" | "stable" | "canary"))
                || (allow_legacy_preview && info["channel"].as_str() == Some("preview"))
        );
        ensure!(info["token"].as_str().is_some_and(secret));
        let pid = info["pid"].as_u64().unwrap_or(0);
        ensure!((1..=i32::MAX as u64).contains(&pid));
        if transport::dead(pid as u32) {
            let _guard = lock()?;
            ensure!(bytes == transport::record(&file)? && transport::dead(pid as u32));
            return Ok(State::ConfirmedDead);
        }
        active_at(&info, root, allow_legacy_preview)?;
        let mut daemon = Daemon(info);
        let health = daemon.call("health", json!({}))?;
        if let Err(reason) = negotiate_ipc_protocol(health["ipc_protocol_version"].as_u64()) {
            return Ok(State::Unknown(reason));
        }
        if health["draining"] == true {
            return Ok(State::Unknown(Unknown::Draining));
        }
        ensure!(matches_health(&daemon.0, &health));
        capability(&health)?;
        daemon.0["health"] = health;
        Ok(State::Running(daemon))
    })
}

pub(crate) fn check_discovery(
    info: Value,
    verify_peer: impl FnOnce(Value) -> Result<State>,
) -> Result<State> {
    if let Err(reason) = negotiate_ipc_protocol(info["ipc_protocol_version"].as_u64()) {
        return Ok(State::Unknown(reason));
    }
    verify_peer(info)
}
fn http() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(2))
        .build()
}
fn valid_origin(s: &str) -> bool {
    s.strip_prefix("http://127.0.0.1:")
        .and_then(|p| p.parse::<u16>().ok().map(|n| n > 0 && n.to_string() == p))
        == Some(true)
}
pub struct Session {
    pub origin: String,
    pub token: String,
    pub instance: String,
    pub scope: String,
    pub modern: bool,
    pub shell_hint: Option<&'static str>,
    owner: Daemon,
}
fn verified_issuance_session(
    previous: &Daemon,
    current: &State,
    session: &Session,
    data: &Value,
    browser: bool,
    modern: bool,
    writable: bool,
    expected_scope: &str,
) -> Option<Session> {
    let State::Running(daemon) = current else {
        return None;
    };
    let previous_mode = &previous.0["health"]["ui_mode"];
    let current_mode = &daemon.0["health"]["ui_mode"];
    let unchanged = current_mode == previous_mode;
    let downgraded = previous_mode == "full"
        && current_mode == "probe"
        && daemon.0["health"]["ui_version"].is_null()
        && session.scope == "read";
    if !unchanged && !downgraded {
        return None;
    }
    let expected_data_mode = if downgraded { current_mode } else { previous_mode };
    let expected_data_version = if downgraded {
        &daemon.0["health"]["ui_version"]
    } else {
        &previous.0["health"]["ui_version"]
    };
    let capability_matches = browser
        || (capability(data).ok() == Some((modern, writable && !downgraded))
            && data["ui_mode"] == *expected_data_mode
            && data["ui_version"] == *expected_data_version);
    let scope_matches = if downgraded {
        session.scope == "read"
    } else {
        session.scope == "read" || session.scope == expected_scope
    };
    let same_issuer = daemon.0["instance_id"] == session.instance
        && daemon.0["http_origin"] == session.origin
        && daemon.0["token"] == previous.0["token"]
        && daemon.0["pid"] == previous.0["pid"];
    (same_issuer && scope_matches && capability_matches).then(|| Session {
        origin: session.origin.clone(),
        token: session.token.clone(),
        instance: session.instance.clone(),
        scope: session.scope.clone(),
        shell_hint: session.shell_hint,
        modern: session.modern,
        owner: Daemon(daemon.0.clone()),
    })
}

fn shell_hint(data: &serde_json::Value) -> Option<&'static str> {
    match data["shell_hint"].as_str()? {
        "welcome" => Some("welcome"),
        "workspace" => Some("workspace"),
        _ => None,
    }
}

impl Session {
    #[cfg(test)]
    pub fn missing_issuer(origin: String) -> Self {
        Session {
            origin,
            token: "a".repeat(64),
            instance: "test".into(),
            scope: "read".into(),
            shell_hint: None,
            modern: false,
            owner: Daemon(json!({"ipc_path":r"\\.\pipe\qbase-absent-test"})),
        }
    }

    pub fn reachable(&self) -> bool {
        self.health(false)
    }
    fn health(&self, authenticated: bool) -> bool {
        let mut req = http().get(&format!("{}/v1/health", self.origin));
        if authenticated {
            req = req.set("Authorization", &format!("Bearer {}", self.token));
        }
        req.call()
            .ok()
            .filter(|r| r.status() == 200)
            .and_then(|r| r.into_json::<Value>().ok())
            .is_some_and(|v| {
                v["data"]["instance_id"] == self.instance
                    && (!authenticated || v["data"]["draining"] == false)
            })
    }
    pub fn revoke(&self) -> bool {
        // Recheck the issuing endpoint even if the active launcher has since changed.
        if let Ok(h) = self.owner.call("health", json!({})) {
            if matches_health(&self.owner.0, &h) && h["instance_id"] == self.instance {
                return self
                    .owner
                    .call(
                        "http.revoke_session",
                        json!({"expectedInstanceId":self.instance,"session_token":self.token}),
                    )
                    .is_ok_and(|v| v["revoked"] == true);
            }
        }
        false
    }
}
impl Daemon {
    #[cfg(test)]
    pub fn for_test_instance(id: &str) -> Self {
        Self(json!({"instance_id":id}))
    }

    pub fn instance_id(&self) -> &str {
        self.0["instance_id"].as_str().unwrap()
    }
    pub fn instance(&self) -> Value {
        self.0["instance_id"].clone()
    }
    pub fn capabilities(&self) -> Vec<String> {
        parse_capabilities(&self.0["health"]).unwrap_or_default()
    }
    pub fn supports_tray_menu(&self) -> bool {
        let caps = self.capabilities();
        caps.iter().any(|c| c == capabilities::TRAY_MENU)
            && caps.iter().any(|c| c == capabilities::TRAY_ACTION)
    }
    pub fn tray_menu(&self) -> Result<Value> {
        active(&self.0)?;
        let mut payload = json!({});
        for key in ["instance_id", "install_id", "release_id", "channel"] {
            payload[key] = self.0[key].clone();
        }
        let data = self.call(capabilities::TRAY_MENU, payload)?;
        ensure!(data["instance_id"] == self.0["instance_id"]);
        Ok(data)
    }
    pub fn tray_action(&self, action_id: &str) -> Result<()> {
        ensure!(
            !action_id.is_empty()
                && action_id.len() <= MAX_ACTION_ID_BYTES
                && action_id.bytes().all(|b| b > 0x1f && b != 0x7f)
        );
        active(&self.0)?;
        let mut payload = json!({ "action_id": action_id });
        for key in ["instance_id", "install_id", "release_id", "channel"] {
            payload[key] = self.0[key].clone();
        }
        let data = self.call(capabilities::TRAY_ACTION, payload)?;
        ensure!(data["instance_id"] == self.0["instance_id"] && data["opened"] == true);
        Ok(())
    }
    fn call(&self, op: &str, payload: Value) -> Result<Value> {
        decode_exchange(self.exchange(op, payload))
    }
    fn exchange(&self, op: &str, payload: Value) -> Result<Vec<u8>> {
        let mut input = serde_json::to_vec(
            &json!({"id":"tray","token":self.0["token"],"op":op,"payload":payload}),
        )?;
        input.push(b'\n');
        transport::exchange(self.0["ipc_path"].as_str().unwrap(), &input)
            .inspect_err(|_| crate::platform::diagnostics::log("WARN", "ipc", "exchange_failed"))
    }
    pub fn current(&self, s: &Session) -> bool {
        self.0["instance_id"] == s.instance
            && self.0["pid"] == s.owner.0["pid"]
            && self.0["token"] == s.owner.0["token"]
            && self.0["health"]["ui_mode"] == s.owner.0["health"]["ui_mode"]
            && (s.scope == "read" || self.0["health"]["max_scope"] == "read_write")
            && self.0["http_origin"] == s.origin
            && s.reachable()
            && s.health(true)
    }
    pub fn issue(&self, browser: bool, unconfirmed: impl Fn(Option<Session>)) -> Result<Session> {
        active(&self.0)?;
        let (modern, writable) = capability(&self.0["health"])?;
        let scope = if writable && !browser {
            "read_write"
        } else {
            "read"
        };
        let mut payload = json!({"scope":scope,"api_compat":1});
        for key in ["instance_id", "install_id", "release_id", "channel"] {
            payload[key] = self.0[key].clone()
        }
        let op = if browser {
            "http.issue_ticket"
        } else {
            "http.issue_session"
        };
        let data = issuance_response(self.exchange(op, payload), browser, || unconfirmed(None))?;
        let origin = data["origin"].as_str().unwrap_or("");
        let token = data[if browser { "ticket" } else { "session_token" }]
            .as_str()
            .unwrap_or("");
        if data["instance_id"] != self.0["instance_id"] || !valid_origin(origin) || !secret(token) {
            if !browser {
                unconfirmed(None);
            }
            anyhow::bail!("invalid issuance response");
        }
        let session = Session {
            origin: origin.into(),
            token: token.into(),
            instance: self.instance_id().into(),
            owner: Daemon(self.0.clone()),
            scope: data["scope"].as_str().unwrap_or("").into(),
            modern,
            shell_hint: shell_hint(&data),
        };
        let current = probe();
        if current.incompatible() {
            // The token exists but cannot be sent back to an unverified issuer.
            if !browser {
                unconfirmed(Some(session));
            }
            return Err(match current {
                State::Unknown(Unknown::Incompatible(error)) => error,
                _ => IpcError::ProtocolIncompatible("IPC version changed".into()),
            }
            .into());
        }
        let Some(session) = verified_issuance_session(
            self, &current, &session, &data, browser, modern, writable, scope,
        ) else {
            if !browser {
                unconfirmed(Some(session));
            }
            anyhow::bail!("session verification failed");
        };
        Ok(session)
    }
    pub(crate) fn shutdown(&self) -> Result<()> {
        let data = self.call(
            "shutdown",
            json!({"expectedInstanceId":self.0["instance_id"],"drainTimeoutMs":3000}),
        )?;
        ensure!(data["drained"] == true);
        for _ in 0..50 {
            if transport::dead(self.0["pid"].as_u64().unwrap() as u32) {
                return Ok(());
            }
            sleep(Duration::from_millis(100));
        }
        anyhow::bail!("still exiting")
    }
}
// A foreign or unverifiable process permits exiting the tray, but never
// authorizes maintenance of the current installation.
pub fn maintenance_target() -> Result<Option<Daemon>> {
    match probe() {
        State::Running(daemon) => Ok(Some(daemon)),
        State::Absent | State::ConfirmedDead => Ok(None),
        State::Unknown(_) => anyhow::bail!("cannot verify daemon ownership"),
    }
}

pub fn quit() -> bool {
    quit_state(probe())
}
fn quit_state(state: State) -> bool {
    match state {
        State::Running(d) => match d.shutdown() {
            Ok(()) => true,
            Err(e) => requires_upgrade(&e),
        },
        State::Unknown(reason) => matches!(
            reason,
            Unknown::Foreign | Unknown::Incompatible(_) | Unknown::IncompatibleProtocol { .. }
        ),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issuance_accepts_only_verified_full_to_probe_downgrade() {
        let daemon = |mode: &str, version: Value, max_scope: &str| {
            Daemon(json!({
                "instance_id":"issuer", "http_origin":"http://127.0.0.1:4400",
                "token":"b".repeat(64), "pid":42,
                "health":{"ui_mode":mode,"ui_version":version,"max_scope":max_scope,"api_compat":1,"capabilities":[]}
            }))
        };
        let response = |mode: &str, version: Value, max_scope: &str| json!({"ui_mode":mode,"ui_version":version,"max_scope":max_scope,"api_compat":1,"capabilities":[]});
        let verify =
            |previous: &Daemon, current: &Daemon, scope: &str, data: Value, writable: bool| {
                let session = Session {
                    origin: "http://127.0.0.1:4400".into(),
                    token: "a".repeat(64),
                    instance: "issuer".into(),
                    scope: scope.into(),
                    shell_hint: None,
                    modern: true,
                    owner: Daemon(previous.0.clone()),
                };
                let state = State::Running(Daemon(current.0.clone()));
                verified_issuance_session(
                    previous,
                    &state,
                    &session,
                    &data,
                    false,
                    true,
                    writable,
                    if writable { "read_write" } else { "read" },
                )
            };

        let full = daemon("full", json!("ui-v1"), "read_write");
        let probe = daemon("probe", Value::Null, "read");
        let session = verify(
            &full,
            &probe,
            "read",
            response("probe", Value::Null, "read"),
            true,
        )
        .expect("a verified read-only downgrade is accepted");
        assert_eq!(session.owner.0["health"]["ui_mode"], "probe");

        let upgraded = daemon("full", json!("ui-v1"), "read_write");
        assert!(verify(
            &probe,
            &upgraded,
            "read",
            response("full", json!("ui-v1"), "read"),
            false
        )
        .is_none());
        assert!(verify(
            &full,
            &probe,
            "read_write",
            response("probe", Value::Null, "read"),
            true
        )
        .is_none());

        let full_read = daemon("full", json!("ui-v1"), "read");
        let mismatched = response("probe", Value::Null, "read");
        assert!(verify(&full_read, &full_read, "read", mismatched, false).is_none());
    }

    #[test]
    fn session_hint_allowlist() {
        assert_eq!(shell_hint(&json!({})), None);
        assert_eq!(shell_hint(&json!({"shell_hint": "other"})), None);
        assert_eq!(shell_hint(&json!({"shell_hint": 1})), None);
        for hint in ["welcome", "workspace"] {
            assert_eq!(shell_hint(&json!({"shell_hint": hint})), Some(hint));
        }
    }
    #[test]
    fn health_upgrade_preserves_details_and_allows_desktop_exit() {
        let state = classify_discovery(check_discovery(json!({"ipc_protocol_version": 1}), |_| {
            decode_response(json!({"id":"tray", "ok":false, "code":"UPGRADE_REQUIRED",
                "error":"Update desktop", "target":"shell"}))?;
            panic!("health was rejected")
        }));
        assert!(matches!(&state, State::Unknown(Unknown::Incompatible(
            IpcError::UpgradeRequired { target: Some(target), message }
        )) if target == "shell" && message == "Update desktop"));
        assert!(state.incompatible());
        assert!(quit_state(state));
    }

    #[test]
    fn only_verified_discovery_resolves_the_issuer() {
        assert_eq!(classify_issuer(State::Absent), Issuer::Gone);
        assert_eq!(classify_issuer(State::ConfirmedDead), Issuer::Gone);
        let running = State::Running(Daemon(json!({"instance_id":"verified"})));
        assert_eq!(classify_issuer(running), Issuer::Running("verified".into()));
        for reason in [
            Unknown::Unverified,
            Unknown::Foreign,
            Unknown::Draining,
            negotiate_ipc_protocol(Some(2)).unwrap_err(),
            Unknown::Incompatible(IpcError::ProtocolIncompatible("unsupported".into())),
        ] {
            assert_eq!(classify_issuer(State::Unknown(reason)), Issuer::Unknown);
        }
    }

    #[test]
    fn incompatible_quit_never_requires_shutdown() {
        assert!(quit_state(State::Unknown(
            negotiate_ipc_protocol(Some(2)).unwrap_err()
        )));
        assert!(!quit_state(State::Unknown(Unknown::Unverified)));
    }

    #[test]
    fn strict_origin() {
        assert!(valid_origin("http://127.0.0.1:3333"));
        for p in ["0", "80/", "80@evil", "65536", "080", "80#x"] {
            assert!(!valid_origin(&format!("http://127.0.0.1:{p}")))
        }
    }
    #[test]
    fn health() {
        let v = json!({"pid":22,"instance_id":"a","release_id":"b","channel":"beta","install_id":"i","daemon_version":"v","ipc_protocol_version":1,"draining":false});
        assert!(matches_health(&v, &v));
        for key in v.as_object().unwrap().keys() {
            let mut bad = v.clone();
            bad[key] = Value::Null;
            assert!(!matches_health(&v, &bad));
        }
        assert!(!State::Unknown(Unknown::Unverified).startable());
        assert!(State::Absent.startable());
        assert!(State::ConfirmedDead.startable());
    }
    #[test]
    #[ignore = "invoked by tests/smoke.mjs in a disposable installation"]
    fn managed_cli() -> Result<()> {
        let root = std::env::var("QBASE_SMOKE")?;
        ensure!(paths::runtime()?.starts_with(dunce::canonicalize(root)?));
        ensure!(matches!(probe(), State::Absent));
        let release = paths::launcher()?;
        ensure!(release.release_id.len() == 64);
        let launcher = release.launcher_path;
        ensure!(launcher.starts_with(dunce::canonicalize(std::env::var("QBASE_SMOKE")?)?));
        let text = fs::read_to_string(&launcher)?;
        fs::write(&launcher, format!("{text}echo extra"))?;
        ensure!(paths::launcher().is_err());
        fs::write(&launcher, text)?;
        ensure!(paths::start(paths::launcher()?)?.wait()?.success());
        let State::Running(d) = probe() else {
            anyhow::bail!("missing healthy managed daemon")
        };
        // Verify declarative tray menu works over private IPC at 0 TCP ports before http.ensure.
        ensure!(d.0.get("http_origin").is_none());
        ensure!(d.supports_tray_menu());
        let raw_tray = d.tray_menu()?;
        let parsed_tray = crate::shell::tray_menu::parse_tray_menu(&raw_tray, 1)?;
        ensure!(!parsed_tray.revision.is_empty());
        ensure!(!parsed_tray.items.is_empty());
        ensure!(parsed_tray.items.iter().any(|n| matches!(
            n,
            crate::shell::tray_menu::SanitizedNode::Submenu { label, .. } if label == "其他知识库"
        )));
        ensure!(d.tray_action("act_0000000000000000").is_err());
        // Confirm tray.menu / tray.action still did not trigger http.ensure (0 TCP ports).
        let State::Running(still_zero_port) = probe() else {
            anyhow::bail!("daemon disappeared after tray ipc")
        };
        ensure!(still_zero_port.0.get("http_origin").is_none());
        let s = d.issue(false, |_| panic!("unconfirmed session"))?;
        ensure!(s.reachable() && s.modern && s.scope == "read_write");
        let page = http()
            .get(&format!("{}/", s.origin))
            .call()?
            .into_string()?;
        ensure!(page.contains("./assets/"));
        ensure!(d.issue(true, |_| unreachable!())?.reachable());
        let get = |path: &str| -> Result<Value> {
            Ok(http()
                .get(&format!("{}/v1/{path}", s.origin))
                .set("Authorization", &format!("Bearer {}", s.token))
                .call()?
                .into_json()?)
        };
        let list = get("vaults")?;
        let vaults = list["data"].as_array().unwrap();
        ensure!(vaults.len() == 2);
        for vault in vaults {
            let base = format!("vaults/{}", vault["vaultKey"].as_str().unwrap());
            let status = get(&format!("{base}/status"))?;
            ensure!(status["data"]["clean"] == false);
            ensure!(get(&format!("{base}/check"))?["ok"] == true);
            ensure!(get(&format!("{base}/backups"))?["ok"] == true);
            let post = |op: &str, id: &str| -> Result<Value> {
                Ok(http()
                    .post(&format!("{}/v1/{base}/{op}", s.origin))
                    // Git writes can outlast the two-second liveness probe on Windows.
                    .timeout(Duration::from_secs(60))
                    .set("Authorization", &format!("Bearer {}", s.token))
                    .send_json(
                        json!({"requestId":format!("{id}-{}",vault["vaultKey"].as_str().unwrap()),
                        "expectedVaultFingerprint":vault["vaultFingerprint"]}),
                    )?
                    .into_json()?)
            };
            ensure!(post("snapshot", "save")?["data"]["created"] == true);
            ensure!(get(&format!("{base}/snapshots?limit=20"))?["data"].is_array());
            ensure!(post("backup/sync", "sync")?["data"]["targets"].is_array());
        }
        let auth = || {
            http()
                .get(&format!("{}/v1/health", s.origin))
                .set("Authorization", &format!("Bearer {}", s.token))
                .call()
        };
        let State::Running(bound) = probe() else {
            anyhow::bail!("missing HTTP origin")
        };
        ensure!(bound.current(&s));
        ensure!(auth().is_ok());
        let client = d.issue(false, |_| panic!("unconfirmed session"))?;
        let (exit, wait) = std::sync::mpsc::channel();
        crate::daemon::control::start(
            move |quit, _, reply| {
                let _ = reply.send(crate::daemon::control::Response {
                    window: true,
                    revoked: !quit || client.revoke(),
                    upgrading: false,
                });
            },
            move || {
                let _ = exit.send(());
            },
        )?;
        let shell: Value =
            serde_json::from_slice(&transport::record(&paths::runtime()?.join("shell.json"))?)?;
        let send = |op: &str, payload: Value| -> Result<Value> {
            let mut bytes = serde_json::to_vec(
                &json!({"id":"smoke","op":op,"token":shell["token"],"payload":payload}),
            )?;
            bytes.push(b'\n');
            Ok(serde_json::from_slice(&transport::exchange(
                shell["ipc_path"].as_str().unwrap(),
                &bytes,
            )?)?)
        };
        let status = send("status", json!({}))?;
        ensure!(
            status["data"]["has_window"] == true
                && status["data"]["daemon_instance_id"] == d.instance()
        );
        let quit_reply = send(
            "quit_for_update",
            json!({"transaction_id":"smoke","expected_install_id":shell["install_id"],"expected_shell_instance_id":shell["shell_instance_id"]}),
        )?;
        ensure!(quit_reply["data"]["session_revoked"] == true);
        wait.recv_timeout(Duration::from_secs(5))?;
        ensure!(auth().is_ok());
        s.revoke();
        ensure!(matches!(auth(), Err(ureq::Error::Status(401, _))));
        ensure!(s.reachable() && !bound.current(&s));
        let manifest = release.release_dir.join("ui/ui-manifest.json");
        let saved_manifest = fs::read(&manifest)?;
        fs::write(&manifest, "{}")?;
        let State::Running(fallback) = probe() else {
            anyhow::bail!("missing probe")
        };
        let read = fallback.issue(false, |_| panic!("unconfirmed session"))?;
        ensure!(read.scope == "read" && read.modern);
        read.revoke();
        fs::write(&manifest, saved_manifest)?;
        let record = paths::runtime()?.join("daemon.json");
        let original = fs::read(&record)?;
        let mut modified: Value = serde_json::from_slice(&original)?;
        modified["install_id"] = json!("aaaaaaaaaaaa");
        fs::write(&record, serde_json::to_vec(&modified)?)?;
        ensure!(matches!(probe(), State::Unknown(Unknown::Foreign)));
        ensure!(maintenance_target().is_err());
        ensure!(quit() && s.reachable());
        modified["install_id"] = d.0["install_id"].clone();
        modified["ipc_path"] = json!("untrusted");
        fs::write(&record, serde_json::to_vec(&modified)?)?;
        ensure!(matches!(probe(), State::Unknown(Unknown::Unverified)));
        fs::write(&record, &original)?;
        ensure!(quit());
        fs::write(&record, &original)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&record, fs::Permissions::from_mode(0o600))?;
        }
        ensure!(matches!(probe(), State::ConfirmedDead));
        let managed = if cfg!(windows) {
            launcher.parent().unwrap().parent().unwrap().to_path_buf()
        } else {
            std::path::PathBuf::from(std::env::var("QBASE_SMOKE")?)
                .join(".local/share/qbase/managed")
        };
        fs::rename(&managed, managed.with_extension("removed"))?;
        ensure!(matches!(probe(), State::Unknown(Unknown::Foreign)));
        ensure!(quit());
        #[cfg(unix)]
        {
            use crate::bootstrap::maintenance;
            let home = dunce::canonicalize(std::env::var("QBASE_SMOKE")?)?;
            ensure!(home == dunce::canonicalize(std::env::home_dir().unwrap())?);
            ensure!(home.file_name().unwrap().to_string_lossy().starts_with("smoke-"));
            fs::rename(managed.with_extension("removed"), &managed)?;
            ensure!(maintenance::status(true, || Ok(()))?["state"] == "enabled");
            ensure!(maintenance::status(false, || Ok(()))?["state"] == "enabled");
            ensure!(paths::start(paths::launcher()?)?.wait()?.success());
            let current = maintenance_target()?.unwrap();
            let settings = current.issue(false, |_| panic!("missing session"))?;
            maintenance::guarded(&managed, || {
                ensure!(maintenance_target()?.unwrap().current(&settings));
                current.shutdown()
            })?;
            ensure!(paths::start(paths::launcher()?)?.wait()?.success());
            let restarted = maintenance_target()?.unwrap();
            ensure!(restarted.instance_id() != current.instance_id());
            ensure!(!restarted.current(&settings));
            maintenance::status(true, || Ok(()))?;
            let registry = paths::runtime()?.join("registry.yaml");
            let before = fs::read(&registry)?;
            // Move an actual initialized vault into the installation. Refusal
            // must precede revocation, shutdown and launcher deletion.
            let nested = managed.join("notes");
            fs::rename(home.join("notes"), &nested)?;
            ensure!(maintenance::uninstall(|| panic!("unexpected shutdown")).is_err());
            ensure!(fs::read_to_string(nested.join("change.md"))? == "smoke");
            ensure!(nested.join(".git/HEAD").is_file());
            ensure!(maintenance_target()?.unwrap().instance_id() == restarted.instance_id());
            fs::rename(nested, home.join("notes"))?;
            maintenance::uninstall(|| restarted.shutdown())?;
            ensure!(!managed.exists() && !home.join(".local/bin/qbase").exists());
            ensure!(fs::read(&registry)? == before);
            ensure!(fs::read_to_string(home.join("notes/change.md"))? == "smoke");
            ensure!(home.join("work/.git/HEAD").is_file());
        }
        Ok(())
    }
    #[test]
    fn legacy_and_scoped() {
        assert_eq!(capability(&json!({})).unwrap(), (false, false));
        assert!(capability(&json!({"api_compat":1})).is_err());
        assert_eq!(
            capability(
                &json!({"api_compat":1,"ui_mode":"full","ui_version":"1","max_scope":"read_write"})
            )
            .unwrap(),
            (true, true)
        );
    }
    #[test]
    fn shared_capability_vectors() {
        let vectors: Vec<Value> =
            serde_json::from_str(include_str!("../../tests/capability-vectors.json")).unwrap();
        for v in vectors {
            let entries = match v["repeat"].as_u64() {
                Some(n) => Value::Array(vec![v["entries"][0].clone(); n as usize]),
                None => v["entries"].clone(),
            };
            let envelope = json!({"capabilities": entries});
            let health = v.get("health").unwrap_or(&envelope);
            let valid = v["valid"].as_bool().unwrap();
            assert_eq!(capability(health).is_ok(), valid, "{v}");
            assert_eq!(parse_capabilities(health).is_some(), valid, "{v}");
        }
    }

    #[test]
    fn protocol_and_capability_negotiation() {
        assert_eq!(negotiate_ipc_protocol(Some(1)), Ok(()));
        assert_eq!(
            negotiate_ipc_protocol(Some(0)),
            Err(Unknown::IncompatibleProtocol {
                found: Some(0),
                min: 1,
                max: 1
            })
        );
        assert_eq!(
            negotiate_ipc_protocol(Some(2)),
            Err(Unknown::IncompatibleProtocol {
                found: Some(2),
                min: 1,
                max: 1
            })
        );
        assert_eq!(
            negotiate_ipc_protocol(None),
            Err(Unknown::IncompatibleProtocol {
                found: None,
                min: 1,
                max: 1
            })
        );
        assert!(parse_capabilities(&json!({})).unwrap().is_empty());
        assert_eq!(
            parse_capabilities(&json!({"capabilities": ["snapshot.save", "vault.summary"]})).unwrap(),
            vec!["snapshot.save".to_string(), "vault.summary".to_string()]
        );
        // Legacy daemon without tray capabilities gracefully degrades (supports_tray_menu == false).
        let legacy = Daemon(json!({"health": {"capabilities": ["snapshot.save", "vault.open"]}}));
        assert!(!legacy.supports_tray_menu());
        let partial = Daemon(json!({"health": {"capabilities": [capabilities::TRAY_MENU]}}));
        assert!(!partial.supports_tray_menu());
        let modern = Daemon(json!({"health": {"capabilities": [capabilities::TRAY_MENU, capabilities::TRAY_ACTION]}}));
        assert!(modern.supports_tray_menu());
    }
    #[cfg(unix)]
    #[test]
    fn revoke_rechecks_issuer_before_sending_session_token() -> Result<()> {
        use std::{
            io::{BufRead, BufReader, Write},
            os::unix::{fs::DirBuilderExt, net::UnixListener},
        };
        let dir = std::path::PathBuf::from(format!("revoke-{}", crate::platform::nonce()?));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let socket = dir.join("ipc");
        let listener = UnixListener::bind(&socket)?;
        let info = json!({"ipc_path": socket, "instance_id":"issuer", "ipc_protocol_version":1,
            "token":"ipc", "pid":42, "channel":"beta", "release_id":"r",
            "install_id":"i", "daemon_version":"v", "draining":false});
        let session = Session {
            origin: String::new(),
            token: "session".into(),
            instance: "issuer".into(),
            scope: "read".into(),
            shell_hint: None,
            modern: true,
            owner: Daemon(info.clone()),
        };
        let server = std::thread::spawn(move || -> Result<()> {
            for (op, data) in [
                ("health", info.clone()),
                ("http.revoke_session", json!({"revoked":true})),
                ("health", {
                    let mut changed = info;
                    changed["instance_id"] = json!("replacement");
                    changed
                }),
            ] {
                let (mut stream, _) = listener.accept()?;
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line)?;
                let req: Value = serde_json::from_str(&line)?;
                assert_eq!(req["op"], op);
                if op == "http.revoke_session" {
                    assert_eq!(
                        req["payload"],
                        json!({"session_token":"session","expectedInstanceId":"issuer"})
                    );
                } else {
                    assert_eq!(req["payload"], json!({}));
                }
                writeln!(stream, "{}", json!({"id":"tray","ok":true,"data":data}))?;
            }
            Ok(())
        });
        assert!(session.revoke());
        assert!(!session.revoke());
        server.join().unwrap()?;
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn logout_never_contacts_reused_port() -> Result<()> {
        let server = std::net::TcpListener::bind("127.0.0.1:0")?;
        let address = server.local_addr()?;
        assert!(!Session::missing_issuer(format!("http://{address}")).revoke());
        server.set_nonblocking(true)?;
        assert_eq!(
            server.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn shutdown_requires_drain_and_process_exit() -> Result<()> {
        use std::{
            io::{BufRead, BufReader, Write},
            os::unix::{fs::DirBuilderExt, net::UnixListener},
        };
        let base = std::env::temp_dir();
        let dir = base.join(format!("qb-{}", std::process::id()));
        let dir = if dir.as_os_str().len() > 92 {
            std::path::Path::new("/tmp").join(dir.file_name().unwrap())
        } else {
            dir
        };
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let socket = dir.join("ipc");
        let listener = UnixListener::bind(&socket)?;
        let server = std::thread::spawn(move || {
            for drained in [false, true] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = String::new();
                BufReader::new(&stream).read_line(&mut request).unwrap();
                let v: Value = serde_json::from_str(&request).unwrap();
                assert_eq!(v["op"], "shutdown");
                assert_eq!(
                    v["payload"],
                    json!({"expectedInstanceId":"first","drainTimeoutMs":3000})
                );
                writeln!(
                    stream,
                    "{}",
                    json!({"id":v["id"],"ok":true,"data":{"drained":drained}})
                )
                .unwrap();
            }
        });
        let d = Daemon(json!({"instance_id":"first","ipc_path":socket,"pid":std::process::id()}));
        assert!(d.shutdown().is_err());
        // A positive drain acknowledgement alone cannot authorize tray exit.
        assert!(d.shutdown().is_err());
        server.join().unwrap();
        fs::remove_file(socket)?;
        fs::remove_dir(dir)?;
        Ok(())
    }

    #[test]
    fn retirement_discovery_allows_legacy_preview_while_active_discovery_rejects_it() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "qbase-retire-legacy-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let root = dir.join("legacy-root");
        let runtime = dir.join("data/runtime");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&runtime)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(windows)]
        crate::platform::win_ipc::secure_private_dir(&runtime)?;
        let res = (|| -> Result<()> {
            let install_id =
                paths::install_at(&root)?.ok_or_else(|| anyhow::anyhow!("missing install id"))?;
            let endpoint = paths::endpoint(&runtime)?;
            let daemon = json!({
                "ipc_protocol_version": 1,
                "ipc_path": endpoint.to_string_lossy(),
                "install_id": install_id,
                "instance_id": "inst-old",
                "release_id": "a".repeat(64),
                "daemon_version": "0.1.0-beta.2",
                "channel": "preview",
                "token": "b".repeat(64),
                "pid": i32::MAX
            });
            let record = runtime.join("daemon.json");
            fs::write(&record, daemon.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&record, fs::Permissions::from_mode(0o600))?;
            }
            assert!(discover_in(&root, &runtime, false).is_err());
            assert!(matches!(
                discover_in(&root, &runtime, true)?,
                State::ConfirmedDead
            ));
            Ok(())
        })();
        fs::remove_dir_all(&dir)?;
        res
    }
}
