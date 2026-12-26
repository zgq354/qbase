use anyhow::Result;
#[cfg(unix)]
use anyhow::ensure;
#[cfg(unix)]
use std::{io::Write, time::Duration};
use std::path::Path;

pub fn record(path: &Path) -> Result<Vec<u8>> {
    crate::platform::paths::private(path, false)?;
    #[cfg(windows)]
    return super::win_ipc::read_private_file(path);
    #[cfg(unix)]
    Ok(std::fs::read(path)?)
}

pub fn exchange(path: &str, input: &[u8]) -> Result<Vec<u8>> {
    #[cfg(windows)]
    {
        let name = path
            .strip_prefix(r"\\.\pipe\")
            .ok_or_else(|| anyhow::anyhow!("invalid pipe path"))?;
        return super::win_ipc::exchange_private_pipe(name, input);
    }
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
