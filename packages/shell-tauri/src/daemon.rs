use crate::{paths, transport};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{fs, thread::sleep, time::Duration};

pub enum Unknown {
    Foreign,
    Unverified,
}
pub enum State {
    Absent,
    ConfirmedDead,
    Running(Daemon),
    Unknown(Unknown),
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
    discover().unwrap_or(State::Unknown(Unknown::Unverified))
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
    let owner = paths::install()?;
    let id = info["install_id"].as_str().unwrap_or("");
    ensure!(id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    if owner.as_deref() != Some(id) {
        return Ok(State::Unknown(Unknown::Foreign));
    }
    ensure!(info["ipc_protocol_version"] == 1);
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
        self.0["instance_id"] == s.instance
            && self.0["http_origin"] == s.origin
            && s.reachable()
            && s.health(true)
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
        State::Unknown(reason) => matches!(reason, Unknown::Foreign),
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
        assert!(!State::Unknown(Unknown::Unverified).startable());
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
        ensure!(launcher.starts_with(dunce::canonicalize(std::env::var("QBASE_SMOKE")?)?));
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
        let State::Running(bound) = probe() else {
            anyhow::bail!("missing HTTP origin")
        };
        ensure!(bound.current(&s));
        ensure!(auth().is_ok());
        s.logout();
        ensure!(matches!(auth(), Err(ureq::Error::Status(401, _))));
        ensure!(s.reachable() && !bound.current(&s));
        let record = paths::runtime()?.join("daemon.json");
        let original = fs::read(&record)?;
        let mut modified: Value = serde_json::from_slice(&original)?;
        modified["install_id"] = json!("aaaaaaaaaaaa");
        fs::write(&record, serde_json::to_vec(&modified)?)?;
        ensure!(matches!(probe(), State::Unknown(Unknown::Foreign)));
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
        let preview = if cfg!(windows) {
            launcher.parent().unwrap().parent().unwrap().to_path_buf()
        } else {
            std::path::PathBuf::from(std::env::var("QBASE_SMOKE")?)
                .join(".local/share/qbase/preview")
        };
        fs::rename(&preview, preview.with_extension("removed"))?;
        ensure!(matches!(probe(), State::Unknown(Unknown::Foreign)));
        ensure!(quit());
        Ok(())
    }
    #[test]
    fn logout_is_exact_and_never_redirects() -> Result<()> {
        use std::{
            io::{BufRead, BufReader, Read, Write},
            net::TcpListener,
        };
        let server = TcpListener::bind("127.0.0.1:0")?;
        let addr = server.local_addr()?;
        let worker = std::thread::spawn(move || {
            Session {
                origin: format!("http://{addr}"),
                token: "a".repeat(64),
                instance: "test".into(),
            }
            .logout()
        });
        let (stream, _) = server.accept()?;
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        let mut reader = BufReader::new(stream);
        let headers = reader
            .by_ref()
            .lines()
            .map(|line| line.unwrap().to_lowercase())
            .take_while(|line| !line.is_empty())
            .collect::<Vec<_>>();
        assert_eq!(headers[0], "post /v1/auth/logout http/1.1");
        assert!(headers.contains(&format!("host: {addr}")));
        assert!(headers.contains(&format!("authorization: bearer {}", "a".repeat(64))));
        assert!(headers.contains(&"content-type: application/json".to_owned()));
        let mut body = [0; 2];
        reader.read_exact(&mut body)?;
        assert_eq!(&body, b"{}");
        write!(reader.get_mut(),"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{addr}/escape\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
        drop(reader);
        worker.join().unwrap();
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
}
