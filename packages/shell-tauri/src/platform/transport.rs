use anyhow::{ensure, Result};
use std::{io::Write, path::Path, time::Duration};

#[cfg(windows)]
fn powershell(key: &str, value: &str, input: &[u8]) -> Result<Vec<u8>> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::Instant,
    };
    let exe = Path::new(&std::env::var("SystemRoot")?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut child = Command::new(exe)
        .creation_flags(0x08000000)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("pipe.ps1"),
        ])
        .env_remove("QBASE_RECORD")
        .env(key, value)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if cfg!(test) {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .spawn()?;
    let mut stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || -> std::io::Result<Vec<u8>> {
        use std::io::Read;
        let mut buf = Vec::new();
        stdout.by_ref().take(1024 * 1024).read_to_end(&mut buf)?;
        Ok(buf)
    });
    {
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input)?;
    }
    let deadline = Instant::now() + Duration::from_secs(9);
    while child.try_wait()?.is_none() {
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            anyhow::bail!("pipe timeout")
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let status = child.wait()?;
    let out = reader
        .join()
        .map_err(|_| anyhow::anyhow!("pipe stdout reader panicked"))??;
    ensure!(status.success());
    Ok(out)
}

pub fn record(path: &Path) -> Result<Vec<u8>> {
    crate::platform::paths::private(path, false)?;
    #[cfg(windows)]
    return powershell("QBASE_RECORD", path.to_str().unwrap(), &[]);
    #[cfg(unix)]
    Ok(std::fs::read(path)?)
}

pub fn exchange(path: &str, input: &[u8]) -> Result<Vec<u8>> {
    #[cfg(windows)]
    return powershell("QBASE_PIPE", &path[9..], input);
    #[cfg(unix)]
    {
        use std::{
            io::{BufRead, BufReader, Read},
            os::unix::net::UnixStream,
        };
        crate::platform::paths::private(Path::new(path).parent().unwrap(), true)?;
        let mut stream = UnixStream::connect(path)?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        stream.set_read_timeout(Some(Duration::from_secs(7)))?;
        stream.write_all(input)?;
        let mut out = vec![];
        BufReader::new(stream.take(262144)).read_until(b'\n', &mut out)?;
        ensure!(out.ends_with(b"\n"));
        Ok(out)
    }
}

#[cfg(unix)]
pub fn dead(pid: u32) -> bool {
    unsafe {
        libc::kill(pid as i32, 0) == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
}
#[cfg(windows)]
pub fn dead(pid: u32) -> bool {
    use windows_sys::Win32::{Foundation::*, System::Threading::*};
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_INVALID_PARAMETER;
        }
        let done = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
        CloseHandle(handle);
        done
    }
}
