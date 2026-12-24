#[cfg(unix)]
type Client = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Client = std::fs::File;
use crate::{bootstrap, daemon, paths};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::PathBuf,
    time::{Duration, Instant},
};

pub struct Response {
    pub window: bool,
    pub revoked: bool,
    pub upgrading: bool,
}
pub type Reply = std::sync::mpsc::Sender<Response>;
fn canonical() -> Result<PathBuf> {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        use objc2_app_kit::NSRunningApplication;
        let app = NSRunningApplication::currentApplication();
        let url = app
            .bundleURL()
            .ok_or_else(|| anyhow::anyhow!("missing application URL"))?;
        let path = url
            .path()
            .ok_or_else(|| anyhow::anyhow!("missing bundle path"))?;
        return Ok(dunce::canonicalize(path.to_string())?);
    }
    #[cfg(any(not(target_os = "macos"), test))]
    Ok(dunce::canonicalize(std::env::current_exe()?)?)
}
fn daemon_id() -> Value {
    match daemon::probe() {
        daemon::State::Running(d) => d.instance(),
        _ => Value::Null,
    }
}
const IO_TIMEOUT: Duration = Duration::from_secs(3);

enum Operation<'a> {
    #[cfg(windows)]
    Connect,
    Read(&'a mut [u8], Instant),
    Write(&'a [u8], Instant),
}

// A single deadline per direction also bounds clients that trickle bytes.
#[cfg(unix)]
fn transfer(stream: &mut Client, mut operation: Operation<'_>) -> io::Result<usize> {
    use std::io::Read;
    let deadline = match &operation {
        Operation::Read(_, deadline) | Operation::Write(_, deadline) => *deadline,
    };
    loop {
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let result = match &mut operation {
            Operation::Read(buf, _) => stream.read(buf),
            Operation::Write(buf, _) => stream.write(buf),
        };
        match result {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(10))
            }
            other => return other,
        }
    }
}

#[cfg(windows)]
fn pipe_error() -> io::Error {
    use windows_sys::Win32::Foundation::{
        ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED,
    };
    let error = io::Error::last_os_error();
    match error.raw_os_error().map(|code| code as u32) {
        Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED) => {
            io::ErrorKind::BrokenPipe.into()
        }
        _ => error,
    }
}

#[cfg(windows)]
fn transfer(stream: &mut Client, operation: Operation<'_>) -> io::Result<usize> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::{ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Storage::FileSystem::{ReadFile, WriteFile},
        System::{
            Pipes::ConnectNamedPipe,
            Threading::{CreateEventW, WaitForSingleObject, INFINITE},
            IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
        },
    };
    // Like Unix accept(), idle listening must not expire and trigger backoff.
    let deadline = match &operation {
        Operation::Connect => None,
        Operation::Read(_, deadline) | Operation::Write(_, deadline) => Some(*deadline),
    };
    if deadline.is_some_and(|end| Instant::now() >= end) {
        return Err(io::ErrorKind::TimedOut.into());
    }
    let handle = stream.as_raw_handle();
    // Each operation owns its manual-reset event. The caller keeps the buffer
    // borrowed until completion, including when cancellation races completion.
    unsafe {
        let event = CreateEventW(null(), 1, 0, null());
        if event.is_null() {
            return Err(io::Error::last_os_error());
        }
        let event = OwnedHandle::from_raw_handle(event);
        let mut state = OVERLAPPED {
            hEvent: event.as_raw_handle(),
            ..Default::default()
        };
        let pending = &raw mut state;
        let connecting = matches!(operation, Operation::Connect);
        let started = match operation {
            Operation::Connect => ConnectNamedPipe(handle, pending),
            Operation::Read(buf, _) => ReadFile(
                handle,
                buf.as_mut_ptr(),
                buf.len() as u32,
                null_mut(),
                pending,
            ),
            Operation::Write(buf, _) => {
                WriteFile(handle, buf.as_ptr(), buf.len() as u32, null_mut(), pending)
            }
        };
        let mut transferred = 0;
        if started == 0 {
            let error = pipe_error();
            match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_PIPE_CONNECTED) if connecting => return Ok(0),
                Some(ERROR_IO_PENDING) => (),
                _ => return Err(error),
            }
            let wait_ms = deadline.map_or(INFINITE, |end| {
                end.saturating_duration_since(Instant::now()).as_millis() as u32
            });
            let wait = WaitForSingleObject(event.as_raw_handle(), wait_ms);
            if wait != WAIT_OBJECT_0 {
                let error = if wait == WAIT_TIMEOUT {
                    io::Error::from(io::ErrorKind::TimedOut)
                } else {
                    io::Error::last_os_error()
                };
                // CancelIoEx only requests cancellation. Even ERROR_NOT_FOUND
                // can mean completion won the race. Drain before freeing state.
                CancelIoEx(handle, pending);
                GetOverlappedResult(handle, pending, &mut transferred, 1);
                return Err(error);
            }
        }
        if GetOverlappedResult(handle, pending, &mut transferred, 0) == 0 {
            return Err(pipe_error());
        }
        Ok(transferred as usize)
    }
}

fn read_request(stream: &mut Client, timeout: Duration) -> Result<Value> {
    #[cfg(unix)]
    stream.set_nonblocking(true)?;
    let deadline = Instant::now() + timeout;
    let mut buf = [0; 16384];
    let mut used = 0;
    while used < buf.len() {
        let n = transfer(stream, Operation::Read(&mut buf[used..], deadline))?;
        if n == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        if let Some(end) = buf[used..used + n].iter().position(|b| *b == b'\n') {
            return Ok(serde_json::from_slice(&buf[..used + end])?);
        }
        used += n;
    }
    anyhow::bail!("control request too large")
}

fn serve(
    mut stream: Client,
    record: &Value,
    request: &impl Fn(bool, Reply),
    exit: &impl Fn(),
) -> Result<()> {
    let req = read_request(&mut stream, IO_TIMEOUT)?;
    ensure!(req["token"] == record["token"] && req["id"].is_string());
    let quit = req["op"] == "quit_for_update";
    ensure!(quit || req["op"] == "status");
    if quit {
        let p = &req["payload"];
        ensure!(
            p["expected_install_id"] == record["install_id"]
                && p["expected_shell_instance_id"] == record["shell_instance_id"]
                && p["transaction_id"].as_str().is_some_and(|s| !s.is_empty())
        );
    }
    let (tx, rx) = std::sync::mpsc::channel();
    request(quit, tx);
    let Response {
        window,
        revoked,
        upgrading,
    } = rx.recv_timeout(Duration::from_secs(20))?;
    let data = if quit {
        json!({"had_window":window,"session_revoked":revoked})
    } else {
        let mut status = record.clone();
        for field in ["token", "ipc_path", "ipc_protocol_version"] {
            status.as_object_mut().unwrap().remove(field);
        }
        status["has_window"] = json!(window);
        // The worker publishes the identity only after a verified health reply.
        if upgrading {
            status["daemon_instance_id"] = Value::Null;
        }
        status
    };
    let result = write_reply(&mut stream, &json!({"ok":true,"data":data,"id":req["id"]}));
    // The worker already stopped after delivering an accepted quit to us.
    if quit && revoked {
        exit();
    }
    result
}

fn write_reply(stream: &mut Client, reply: &Value) -> Result<()> {
    // FlushFileBuffers would wait indefinitely for the peer to consume the reply.
    let mut response = serde_json::to_vec(reply)?;
    response.push(b'\n');
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut remaining = response.as_slice();
    while !remaining.is_empty() {
        let n = transfer(stream, Operation::Write(remaining, deadline))?;
        ensure!(n != 0, "control write stalled");
        remaining = &remaining[n..];
    }
    Ok(())
}
pub fn start(
    request: impl Fn(bool, Reply) + Send + 'static,
    exit: impl Fn() + Send + 'static,
) -> Result<()> {
    let dir = paths::runtime()?;
    let endpoint = paths::endpoint(&dir)?;
    let path = if endpoint.ends_with("daemon.sock") {
        dir.join("shell.sock")
    } else {
        PathBuf::from(
            endpoint
                .to_string_lossy()
                .replace("qbase-daemon-", "qbase-shell-"),
        )
    };
    #[cfg(unix)]
    let listener = {
        use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
        let parent = path.parent().unwrap();
        if !parent.try_exists()? {
            fs::DirBuilder::new().mode(0o700).create(parent)?;
        }
        paths::private(parent, true)?;
        if let Ok(m) = fs::symlink_metadata(&path) {
            ensure!(m.file_type().is_socket());
            ensure!(std::os::unix::net::UnixStream::connect(&path).is_err());
            fs::remove_file(&path)?;
        }
        let l = std::os::unix::net::UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        l
    };
    #[cfg(windows)]
    let security = secure(&dir)?;
    let record = json!({"ipc_protocol_version":1,"token":bootstrap::nonce()?,"shell_instance_id":bootstrap::nonce()?,
 "pid":std::process::id(),"install_id":paths::install()?.unwrap_or_default(),"ipc_path":path,
 "canonical_path":canonical()?,"gui_version":env!("CARGO_PKG_VERSION"),"daemon_instance_id":daemon_id()});
    publish(&record)?;
    RECORD
        .set(std::sync::Mutex::new(record))
        .map_err(|_| anyhow::anyhow!("control already running"))?;
    std::thread::spawn(move || {
        #[cfg(unix)]
        for client in listener.incoming().flatten() {
            let _ = serve(client, &snapshot(), &request, &exit);
        }
        #[cfg(windows)]
        {
            let initial = Duration::from_millis(25);
            let mut delay = initial;
            loop {
                match pipe(&path, &security) {
                    Ok(client) => {
                        delay = initial;
                        let _ = serve(client, &snapshot(), &request, &exit);
                    }
                    Err(_) => {
                        std::thread::sleep(delay);
                        delay = (delay * 2).min(Duration::from_secs(1));
                    }
                }
            }
        }
    });
    Ok(())
}

#[cfg(windows)]
fn secure(dir: &std::path::Path) -> Result<String> {
    use std::os::windows::process::CommandExt;
    let out=std::process::Command::new(PathBuf::from(std::env::var("SystemRoot")?).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
 .creation_flags(0x08000000).env("QBASE_DIR",dir).args(["-NoProfile","-NonInteractive","-Command",r#"
 $ErrorActionPreference='Stop'
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
 $acl=[IO.Directory]::GetAccessControl($env:QBASE_DIR)
 if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,'S-1-5-32-544')) {throw 'owner'}
 $acl.SetAccessRuleProtection($true,$false)
 foreach($r in $acl.Access){$acl.RemoveAccessRuleSpecific($r)}
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
 [IO.Directory]::SetAccessControl($env:QBASE_DIR,$acl)
 [Console]::Write($sid.Value)"#]).output()?;
    ensure!(out.status.success());
    Ok(String::from_utf8(out.stdout)?)
}
#[cfg(windows)]
fn pipe(path: &std::path::Path, sid: &str) -> Result<fs::File> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::{
        Foundation::*,
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX},
        System::Pipes::*,
    };
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let mut sd = std::ptr::null_mut();
    unsafe {
        ensure!(
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(&format!("D:P(A;;GA;;;{sid})")).as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut()
            ) != 0
        );
        let attrs = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let h = CreateNamedPipeW(
            wide(path.to_str().unwrap()).as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
            PIPE_REJECT_REMOTE_CLIENTS,
            1,
            16384,
            16384,
            3000,
            &attrs,
        );
        LocalFree(sd);
        ensure!(h != INVALID_HANDLE_VALUE);
        let mut f = fs::File::from_raw_handle(h);
        transfer(&mut f, Operation::Connect)?;
        Ok(f)
    }
}

// A Finder or Explorer launch cannot race the updater between placement and verification.
pub fn launch_allowed() -> Result<bool> {
    let root = paths::preview();
    let state = root.join("gui-update-state.json");
    if !state.try_exists()? {
        return Ok(true);
    }
    let tx: Value = serde_json::from_slice(&fs::read(state)?)?;
    if matches!(tx["state"].as_str(), Some("committed" | "rolled_back")) {
        return Ok(true);
    }
    let db = rusqlite::Connection::open_with_flags(
        root.join("update.lock.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    match db.execute_batch("BEGIN IMMEDIATE;ROLLBACK;") {
        Ok(()) => Ok(false),
        Err(rusqlite::Error::SqliteFailure(e, _))
            if e.code == rusqlite::ErrorCode::DatabaseBusy =>
        {
            Ok(std::env::var("QBASE_GUI_TRANSACTION")
                .is_ok_and(|id| !id.is_empty() && tx["transaction_id"] == id))
        }
        Err(e) => Err(e.into()),
    }
}

static RECORD: std::sync::OnceLock<std::sync::Mutex<Value>> = std::sync::OnceLock::new();
fn snapshot() -> Value {
    RECORD.get().unwrap().lock().unwrap().clone()
}
fn publish(record: &Value) -> Result<()> {
    let dir = paths::runtime()?;
    let temp = dir.join(bootstrap::nonce()?);
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.write(true).create_new(true).open(&temp)?;
    f.write_all(record.to_string().as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(temp, dir.join("shell.json"))?;
    Ok(())
}
pub fn connected(instance: Value) -> Result<()> {
    let Some(lock) = RECORD.get() else {
        return Ok(());
    };
    let mut current = lock.lock().unwrap();
    let install = paths::install()?.unwrap_or_default();
    if current["install_id"] != install || current["daemon_instance_id"] != instance {
        let mut next = current.clone();
        next["install_id"] = json!(install);
        next["daemon_instance_id"] = instance;
        publish(&next)?;
        *current = next;
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[test]
fn status_uses_cached_identity_without_discovery() -> Result<()> {
    use std::os::unix::net::UnixStream;
    let record = json!({"token":"test","daemon_instance_id":"verified-instance"});
    for upgrading in [false, true] {
        let (mut client, server) = UnixStream::pair()?;
        writeln!(
            client,
            "{}",
            json!({"token":"test","op":"status","id":"status"})
        )?;
        serve(
            server,
            &record,
            &|quit, reply| {
                assert!(!quit);
                reply
                    .send(Response {
                        window: false,
                        revoked: true,
                        upgrading,
                    })
                    .unwrap();
            },
            &|| panic!("status must never quit"),
        )?;
        let response: Value = serde_json::from_reader(client)?;
        assert_eq!(
            response["data"]["daemon_instance_id"],
            if upgrading {
                Value::Null
            } else {
                json!("verified-instance")
            }
        );
    }
    Ok(())
}

#[cfg(all(test, unix))]
fn pair() -> Result<(Client, Client)> {
    Ok(Client::pair()?)
}

#[cfg(all(test, windows))]
fn pair() -> Result<(Client, Client)> {
    let path = PathBuf::from(format!(r"\\.\pipe\qbase-test-{}", bootstrap::nonce()?));
    let server_path = path.clone();
    let server = std::thread::spawn(move || pipe(&server_path, "OW"));
    let deadline = Instant::now() + IO_TIMEOUT;
    loop {
        match fs::OpenOptions::new().read(true).write(true).open(&path) {
            Ok(client) => return Ok((client, server.join().unwrap()?)),
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Err(e) => return Err(e.into()),
        }
    }
}

#[cfg(all(test, windows))]
#[test]
fn idle_pipe_accepts_first_connection_after_io_timeout() -> Result<()> {
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

    let name = format!(r"\\.\pipe\qbase-idle-{}", bootstrap::nonce()?);
    let wide: Vec<_> = name.encode_utf16().chain(Some(0)).collect();
    let path = PathBuf::from(&name);
    let server = std::thread::spawn(move || pipe(&path, "OW"));
    // Wait for the listener to appear without connecting to it.
    let ready_by = Instant::now() + IO_TIMEOUT;
    while unsafe { WaitNamedPipeW(wide.as_ptr(), 1) } == 0 {
        ensure!(Instant::now() < ready_by, "pipe listener did not start");
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(IO_TIMEOUT + Duration::from_millis(250));
    let _client = fs::OpenOptions::new().read(true).write(true).open(name)?;
    server.join().unwrap()?;
    Ok(())
}

#[test]
fn accepted_quit_exits_even_if_client_disconnects_before_reply() -> Result<()> {
    let (mut client, server) = pair()?;
    let record = json!({"token":"test","install_id":"install","shell_instance_id":"shell"});
    let request = json!({"token":"test","op":"quit_for_update","id":"quit","payload":{
        "transaction_id":"update","expected_install_id":"install","expected_shell_instance_id":"shell"
    }});
    writeln!(client, "{request}")?;
    let client = std::cell::RefCell::new(Some(client));
    let exited = std::cell::Cell::new(false);
    let result = serve(
        server,
        &record,
        &|quit, reply| {
            assert!(quit);
            drop(client.borrow_mut().take());
            reply
                .send(Response {
                    window: true,
                    revoked: true,
                    upgrading: false,
                })
                .unwrap();
        },
        &|| exited.set(true),
    );
    assert!(result.is_err());
    assert!(exited.get());
    Ok(())
}

#[test]
fn stalled_and_disconnected_clients_do_not_block_status() -> Result<()> {
    let (mut client, mut server) = pair()?;
    client.write_all(b"{")?;
    let err = read_request(&mut server, Duration::from_millis(80)).unwrap_err();
    assert_eq!(
        err.downcast_ref::<io::Error>().map(io::Error::kind),
        Some(io::ErrorKind::TimedOut),
        "{err:?}"
    );
    drop((client, server));
    let (client, mut server) = pair()?;
    drop(client);
    let err = read_request(&mut server, IO_TIMEOUT).unwrap_err();
    assert!(
        matches!(
            err.downcast_ref::<io::Error>().map(io::Error::kind),
            Some(
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::ConnectionReset
            )
        ),
        "{err:?}"
    );
    drop(server);

    let (mut client, server) = pair()?;
    writeln!(
        client,
        "{}",
        json!({"token":"test","op":"status","id":"next"})
    )?;
    serve(
        server,
        &json!({"token":"test"}),
        &|quit, reply| {
            assert!(!quit);
            reply
                .send(Response {
                    window: true,
                    revoked: false,
                    upgrading: false,
                })
                .unwrap();
        },
        &|| panic!(),
    )?;
    use std::io::BufRead;
    let mut line = String::new();
    std::io::BufReader::new(client).read_line(&mut line)?;
    let response: Value = serde_json::from_str(&line)?;
    assert_eq!(response["id"], "next");
    assert_eq!(response["data"]["has_window"], true);
    Ok(())
}
