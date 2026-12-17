use crate::{paths, transport};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{fs, thread::sleep, time::Duration};

pub enum State {
    Absent,
    ConfirmedDead,
    Running(Daemon),
    Unknown,
}
impl State {
    pub fn startable(&self) -> bool {
        matches!(self, Self::Absent | Self::ConfirmedDead)
    }
}
pub struct Daemon(Value);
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
    discover().unwrap_or(State::Unknown)
}
fn discover() -> Result<State> {
    let dir = paths::runtime()?;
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
    ensure!(info["install_id"] == paths::install()? && info["ipc_protocol_version"] == 1);
    for key in ["instance_id", "release_id", "daemon_version"] {
        ensure!(info[key].as_str().is_some_and(|s| !s.is_empty()));
    }
    ensure!(matches!(
        info["channel"].as_str(),
        Some("preview" | "stable" | "canary")
    ));
    ensure!(info["token"].as_str().is_some_and(secret));
    let pid = info["pid"].as_u64().unwrap_or(0);
    ensure!((1..=i32::MAX as u64).contains(&pid));
    if transport::dead(pid as u32) {
        let _guard = lock()?;
        ensure!(bytes == transport::record(&file)? && transport::dead(pid as u32));
        return Ok(State::ConfirmedDead);
    }
    let daemon = Daemon(info);
    let health = daemon.call("health", json!({}))?;
    ensure!(matches_health(&daemon.0, &health));
    Ok(State::Running(daemon))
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
}
impl Session {
    pub fn reachable(&self) -> bool {
        http()
            .get(&format!("{}/v1/health", self.origin))
            .call()
            .ok()
            .filter(|r| r.status() == 200)
            .and_then(|r| r.into_json::<Value>().ok())
            .is_some_and(|v| v["data"]["instance_id"] == self.instance)
    }
    pub fn logout(&self) {
        let _ = http()
            .post(&format!("{}/v1/auth/logout", self.origin))
            .set("Host", &self.origin[7..])
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Content-Type", "application/json")
            .send_bytes(b"{}");
    }
}
impl Daemon {
    fn call(&self, op: &str, payload: Value) -> Result<Value> {
        let mut input = serde_json::to_vec(
            &json!({"id":"tray","token":self.0["token"],"op":op,"payload":payload}),
        )?;
        input.push(b'\n');
        let mut response: Value = serde_json::from_slice(&transport::exchange(
            self.0["ipc_path"].as_str().unwrap(),
            &input,
        )?)?;
        ensure!(response["id"] == "tray" && response["ok"] == true);
        Ok(response["data"].take())
    }
    pub fn current(&self, s: &Session) -> bool {
        self.0["instance_id"] == s.instance && self.0["http_origin"] == s.origin && s.reachable()
    }
    pub fn issue(&self, browser: bool) -> Result<Session> {
        let mut payload = json!({"scope":"read"});
        for key in ["instance_id", "install_id", "release_id", "channel"] {
            payload[key] = self.0[key].clone()
        }
        let data = self.call(
            if browser {
                "http.issue_ticket"
            } else {
                "http.issue_session"
            },
            payload,
        )?;
        ensure!(data["instance_id"] == self.0["instance_id"] && data["scope"] == "read");
        let origin = data["origin"].as_str().unwrap_or("");
        let token = data[if browser { "ticket" } else { "session_token" }]
            .as_str()
            .unwrap_or("");
        ensure!(valid_origin(origin) && secret(token));
        Ok(Session {
            origin: origin.into(),
            token: token.into(),
            instance: self.0["instance_id"].as_str().unwrap().into(),
        })
    }
    fn shutdown(&self) -> Result<()> {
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
pub fn quit() -> bool {
    match probe() {
        State::Running(d) => d.shutdown().is_ok(),
        State::Unknown => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_origin() {
        assert!(valid_origin("http://127.0.0.1:3333"));
        for p in ["0", "80/", "80@evil", "65536", "080", "80#x"] {
            assert!(!valid_origin(&format!("http://127.0.0.1:{p}")))
        }
    }
    #[test]
    fn health() {
        let v = json!({"pid":22,"instance_id":"a","release_id":"b","channel":"preview","install_id":"i","daemon_version":"v","ipc_protocol_version":1,"draining":false});
        assert!(matches_health(&v, &v));
        for key in v.as_object().unwrap().keys() {
            let mut bad = v.clone();
            bad[key] = Value::Null;
            assert!(!matches_health(&v, &bad));
        }
        assert!(!State::Unknown.startable());
        assert!(State::Absent.startable());
        assert!(State::ConfirmedDead.startable());
    }
    #[test]
    #[ignore = "invoked by smoke.mjs in a disposable installation"]
    fn managed_cli() -> Result<()> {
        let root = std::env::var("QBASE_SMOKE")?;
        ensure!(paths::runtime()?.starts_with(dunce::canonicalize(root)?));
        ensure!(matches!(probe(), State::Absent));
        let launcher = paths::launcher()?;
        let text = fs::read_to_string(&launcher)?;
        fs::write(&launcher, format!("{text}echo extra"))?;
        ensure!(paths::launcher().is_err());
        fs::write(&launcher, text)?;
        ensure!(paths::start(paths::launcher()?)?.wait()?.success());
        let State::Running(d) = probe() else {
            anyhow::bail!("missing healthy managed daemon")
        };
        let s = d.issue(false)?;
        ensure!(s.reachable());
        ensure!(d.issue(true)?.reachable());
        let auth = || {
            http()
                .get(&format!("{}/v1/health", s.origin))
                .set("Authorization", &format!("Bearer {}", s.token))
                .call()
        };
        ensure!(auth().is_ok());
        s.logout();
        ensure!(matches!(auth(), Err(ureq::Error::Status(401, _))));
        ensure!(quit());
        Ok(())
    }
}
