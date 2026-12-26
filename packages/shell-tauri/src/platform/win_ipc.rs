//! Windows-only private file, pipe and ACL operations for the tray process.

use anyhow::{ensure, Result};
use std::{
    ffi::c_void,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_PIPE_BUSY, ERROR_SUCCESS, GENERIC_READ,
        GENERIC_WRITE, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetSecurityInfo, SetSecurityInfo, SE_FILE_OBJECT, SE_KERNEL_OBJECT,
    },
    Security::{
        GetAce, GetAclInformation, GetTokenInformation, ACCESS_ALLOWED_ACE, ACL_SIZE_INFORMATION,
        DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, ReadFile, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_OVERLAPPED, FILE_READ_DATA, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL, SECURITY_IDENTIFICATION,
        SECURITY_SQOS_PRESENT, WRITE_DAC,
    },
    System::{
        Pipes::WaitNamedPipeW,
        SystemServices::ACCESS_ALLOWED_ACE_TYPE,
        Threading::{
            CreateEventW, GetCurrentProcess, OpenProcessToken, ResetEvent, WaitForSingleObject,
        },
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
    },
};

const MAX_FILE: usize = 1024 * 1024;
const MAX_REPLY: usize = 262_144;

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() && self.0 != (-1isize as HANDLE) {
                CloseHandle(self.0);
            }
        }
    }
}
struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                windows_sys::Win32::Foundation::LocalFree(self.0);
            }
        }
    }
}
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}
fn path_wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}
fn last_error(context: &str) -> anyhow::Error {
    anyhow::anyhow!("{context}: {}", std::io::Error::last_os_error())
}
fn sid_string(sid: *mut c_void) -> Result<String> {
    let mut text = ptr::null_mut();
    ensure!(
        unsafe { ConvertSidToStringSidW(sid, &mut text) } != 0,
        "ConvertSidToStringSidW failed"
    );
    let text = Local(text.cast());
    let mut len = 0;
    unsafe {
        while *text.0.cast::<u16>().add(len) != 0 {
            len += 1;
        }
    }
    Ok(String::from_utf16(unsafe {
        std::slice::from_raw_parts(text.0.cast::<u16>(), len)
    })?)
}

struct UserSid {
    bytes: Vec<u8>,
    text: String,
}
fn current_user_sid() -> Result<UserSid> {
    let mut token = ptr::null_mut();
    ensure!(
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } != 0,
        "OpenProcessToken failed"
    );
    let token = Handle(token);
    let mut needed = 0;
    unsafe {
        GetTokenInformation(
            token.0,
            windows_sys::Win32::Security::TokenUser,
            ptr::null_mut(),
            0,
            &mut needed,
        );
    }
    ensure!(
        needed >= std::mem::size_of::<TOKEN_USER>() as u32,
        "invalid token user size"
    );
    let word_count = (needed as usize).div_ceil(std::mem::size_of::<usize>());
    let mut buffer = vec![0usize; word_count];
    ensure!(
        unsafe {
            GetTokenInformation(
                token.0,
                windows_sys::Win32::Security::TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        } != 0,
        "GetTokenInformation failed"
    );
    let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
    let sid = user.User.Sid;
    let sid_len = unsafe { windows_sys::Win32::Security::GetLengthSid(sid) } as usize;
    let bytes = unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), sid_len) }.to_vec();
    let text = sid_string(sid)?;
    Ok(UserSid { bytes, text })
}

fn assert_private_handle(handle: HANDLE, object_type: i32, user: &UserSid) -> Result<()> {
    let mut owner = ptr::null_mut();
    let mut dacl = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            object_type,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    ensure!(status == ERROR_SUCCESS, "GetSecurityInfo failed ({status})");
    let descriptor = Local(descriptor.cast());
    ensure!(!owner.is_null() && !dacl.is_null(), "missing owner or DACL");
    let admin_w = wide("S-1-5-32-544");
    let mut admin = ptr::null_mut();
    ensure!(
        unsafe { ConvertStringSidToSidW(admin_w.as_ptr(), &mut admin) } != 0,
        "ConvertStringSidToSidW failed"
    );
    let admin = Local(admin.cast());
    let owner_ok = unsafe {
        windows_sys::Win32::Security::EqualSid(owner, user.bytes.as_ptr().cast_mut().cast()) != 0
            || windows_sys::Win32::Security::EqualSid(owner, admin.0) != 0
    };
    ensure!(owner_ok, "object owner is not trusted");
    let mut info = ACL_SIZE_INFORMATION::default();
    ensure!(
        unsafe {
            GetAclInformation(
                dacl,
                (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                windows_sys::Win32::Security::AclSizeInformation,
            )
        } != 0,
        "GetAclInformation failed"
    );
    let mut allowed = 0;
    for index in 0..info.AceCount {
        let mut raw = ptr::null_mut();
        ensure!(
            unsafe { GetAce(dacl, index, &mut raw) } != 0,
            "GetAce failed"
        );
        let header = unsafe { &*raw.cast::<windows_sys::Win32::Security::ACE_HEADER>() };
        ensure!(
            header.AceType as u32 == ACCESS_ALLOWED_ACE_TYPE,
            "unexpected ACL entry"
        );
        allowed += 1;
        let ace = unsafe { &*raw.cast::<ACCESS_ALLOWED_ACE>() };
        let ace_sid = unsafe {
            raw.cast::<u8>()
                .add(std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart))
                .cast()
        };
        ensure!(
            unsafe {
                windows_sys::Win32::Security::EqualSid(
                    ace_sid,
                    user.bytes.as_ptr().cast_mut().cast(),
                )
            } != 0,
            "ACL grants access to another SID"
        );
        let _ = ace;
    }
    ensure!(allowed == 1, "ACL must contain exactly one allow ACE");
    drop(descriptor);
    Ok(())
}

pub(crate) fn read_private_file(path: &Path) -> Result<Vec<u8>> {
    let user = current_user_sid()?;
    let name = path_wide(path);
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            FILE_READ_DATA | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    ensure!(
        !raw.is_null() && raw != (-1isize as HANDLE),
        "{}",
        last_error("open private file")
    );
    let handle = Handle(raw);
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    ensure!(
        unsafe { GetFileInformationByHandle(handle.0, &mut info) } != 0,
        "GetFileInformationByHandle failed"
    );
    ensure!(
        info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) == 0,
        "private record is not a plain file"
    );
    assert_private_handle(handle.0, SE_FILE_OBJECT, &user)?;
    let mut out = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let mut count = 0;
        let ok = unsafe {
            ReadFile(
                handle.0,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                &mut count,
                ptr::null_mut(),
            )
        };
        ensure!(ok != 0, "{}", last_error("read private file"));
        if count == 0 {
            break;
        }
        ensure!(
            out.len() + count as usize <= MAX_FILE,
            "private record exceeds size limit"
        );
        out.extend_from_slice(&buffer[..count as usize]);
    }
    Ok(out)
}

enum IoBuffer<'a> {
    Read(&'a mut [u8]),
    Write(&'a [u8]),
}

fn transfer(handle: HANDLE, event: HANDLE, data: IoBuffer<'_>, timeout: Duration) -> Result<usize> {
    ensure!(
        unsafe { ResetEvent(event) } != 0,
        "{}",
        last_error("ResetEvent")
    );
    let mut overlapped = OVERLAPPED {
        hEvent: event,
        ..Default::default()
    };
    let mut count = 0;
    let started = match data {
        IoBuffer::Write(bytes) => unsafe {
            windows_sys::Win32::Storage::FileSystem::WriteFile(
                handle,
                bytes.as_ptr(),
                bytes.len() as u32,
                ptr::null_mut(),
                &mut overlapped,
            )
        },
        IoBuffer::Read(bytes) => unsafe {
            ReadFile(
                handle,
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                ptr::null_mut(),
                &mut overlapped,
            )
        },
    };
    if started != 0 {
        ensure!(
            unsafe { GetOverlappedResult(handle, &overlapped, &mut count, 0) } != 0,
            "GetOverlappedResult failed"
        );
        return Ok(count as usize);
    }
    let err = unsafe { GetLastError() };
    ensure!(err == ERROR_IO_PENDING, "I/O start failed ({err})");
    let wait =
        unsafe { WaitForSingleObject(event, timeout.as_millis().min(u32::MAX as u128) as u32) };
    if wait != WAIT_OBJECT_0 {
        unsafe {
            CancelIoEx(handle, &overlapped);
            GetOverlappedResult(handle, &overlapped, &mut count, 1);
        }
        anyhow::bail!(if wait == WAIT_TIMEOUT {
            "pipe I/O timed out"
        } else {
            "pipe I/O wait failed"
        });
    }
    ensure!(
        unsafe { GetOverlappedResult(handle, &overlapped, &mut count, 0) } != 0,
        "{}",
        last_error("GetOverlappedResult")
    );
    Ok(count as usize)
}

pub(crate) fn exchange_private_pipe(pipe_name: &str, input: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        !pipe_name.is_empty()
            && !pipe_name
                .chars()
                .any(|c| c == '\\' || c == '/' || c == '\0'),
        "invalid pipe name"
    );
    ensure!(input.ends_with(b"\n"), "pipe request must end in newline");
    ensure!(input.len() <= MAX_REPLY, "pipe request exceeds size limit");
    let path = format!(r"\\.\pipe\{pipe_name}");
    let name = wide(&path);
    let deadline = Instant::now() + Duration::from_millis(1500);
    let raw = loop {
        let h = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                ptr::null_mut(),
            )
        };
        if !h.is_null() && h != (-1isize as HANDLE) {
            break h;
        }
        let err = unsafe { GetLastError() };
        ensure!(
            err == ERROR_PIPE_BUSY,
            "{}",
            last_error("connect named pipe")
        );
        ensure!(Instant::now() < deadline, "named pipe connection timed out");
        let left = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .max(1) as u32;
        if unsafe { WaitNamedPipeW(name.as_ptr(), left) } == 0 {
            let wait_error = unsafe { GetLastError() };
            ensure!(Instant::now() < deadline, "named pipe connection timed out");
            if wait_error == windows_sys::Win32::Foundation::ERROR_SEM_TIMEOUT {
                continue;
            }
            anyhow::bail!("WaitNamedPipeW failed ({wait_error})");
        }
    };
    let handle = Handle(raw);
    let user = current_user_sid()?;
    assert_private_handle(handle.0, SE_KERNEL_OBJECT, &user)?;
    let event_raw = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    ensure!(!event_raw.is_null(), "{}", last_error("CreateEventW"));
    let event = Handle(event_raw);
    let write_deadline = Instant::now() + Duration::from_secs(2);
    let mut sent = 0;
    while sent < input.len() {
        let left = write_deadline.saturating_duration_since(Instant::now());
        ensure!(!left.is_zero(), "pipe write timed out");
        let n = transfer(handle.0, event.0, IoBuffer::Write(&input[sent..]), left)?;
        ensure!(n > 0, "pipe write stalled");
        sent += n;
    }
    let deadline = Instant::now() + Duration::from_secs(7);
    let mut out = Vec::new();
    let mut buffer = [0u8; 4096];
    while out.len() <= MAX_REPLY {
        let left = deadline.saturating_duration_since(Instant::now());
        ensure!(!left.is_zero(), "pipe response timed out");
        let n = transfer(handle.0, event.0, IoBuffer::Read(&mut buffer), left)?;
        ensure!(n != 0, "pipe response ended before newline");
        if let Some(end) = buffer[..n].iter().position(|byte| *byte == b'\n') {
            ensure!(
                out.len() + end + 1 <= MAX_REPLY,
                "pipe response exceeds size limit"
            );
            out.extend_from_slice(&buffer[..=end]);
            return Ok(out);
        }
        ensure!(
            out.len() + n <= MAX_REPLY,
            "pipe response exceeds size limit"
        );
        out.extend_from_slice(&buffer[..n]);
    }
    anyhow::bail!("pipe response exceeds size limit")
}

pub(crate) fn secure_private_dir(dir: &Path) -> Result<String> {
    let user = current_user_sid()?;
    let name = path_wide(dir);
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    ensure!(
        !raw.is_null() && raw != (-1isize as HANDLE),
        "{}",
        last_error("open control directory")
    );
    let handle = Handle(raw);
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    ensure!(
        unsafe { GetFileInformationByHandle(handle.0, &mut info) } != 0,
        "GetFileInformationByHandle failed"
    );
    ensure!(
        info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
            && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "control path is not a plain directory"
    );
    let mut owner = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle.0,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    ensure!(status == ERROR_SUCCESS, "GetSecurityInfo failed ({status})");
    let descriptor = Local(descriptor.cast());
    let admin_w = wide("S-1-5-32-544");
    let mut admin = ptr::null_mut();
    ensure!(
        unsafe { ConvertStringSidToSidW(admin_w.as_ptr(), &mut admin) } != 0,
        "ConvertStringSidToSidW failed"
    );
    let admin = Local(admin.cast());
    ensure!(
        !owner.is_null()
            && unsafe {
                windows_sys::Win32::Security::EqualSid(owner, user.bytes.as_ptr().cast_mut().cast())
                    != 0
                    || windows_sys::Win32::Security::EqualSid(owner, admin.0) != 0
            },
        "control directory owner is not trusted"
    );
    let sddl = wide(&format!("D:P(A;OICI;FA;;;{})", user.text));
    let mut sd = ptr::null_mut();
    ensure!(
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut sd,
                ptr::null_mut(),
            )
        } != 0,
        "ConvertStringSecurityDescriptorToSecurityDescriptorW failed"
    );
    let sd = Local(sd.cast());
    let mut dacl = ptr::null_mut();
    let mut dacl_present = 0;
    let mut dacl_defaulted = 0;
    ensure!(
        unsafe {
            windows_sys::Win32::Security::GetSecurityDescriptorDacl(
                sd.0.cast(),
                &mut dacl_present,
                &mut dacl,
                &mut dacl_defaulted,
            )
        } != 0
            && dacl_present != 0
            && !dacl.is_null(),
        "GetSecurityDescriptorDacl failed"
    );
    let status = unsafe {
        SetSecurityInfo(
            handle.0,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION
                | windows_sys::Win32::Security::PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            dacl,
            ptr::null_mut(),
        )
    };
    ensure!(status == ERROR_SUCCESS, "SetSecurityInfo failed ({status})");
    assert_private_handle(handle.0, SE_FILE_OBJECT, &user)?;
    drop(descriptor);
    Ok(user.text)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{
        fs,
        io::{Read, Write},
        os::windows::io::{AsRawHandle, FromRawHandle},
        sync::mpsc,
    };
    use windows_sys::Win32::{
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{
            FlushFileBuffers, FILE_SHARE_READ, FILE_SHARE_WRITE, PIPE_ACCESS_DUPLEX,
        },
        System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
        },
    };

    fn unique(label: &str) -> String {
        format!(
            "qbase-test-{label}-{}-{}",
            std::process::id(),
            crate::platform::nonce().unwrap()
        )
    }
    fn set_dacl(handle: HANDLE, sddl: &str) {
        let descriptor_text = wide(sddl);
        let mut descriptor = ptr::null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    descriptor_text.as_ptr(),
                    1,
                    &mut descriptor,
                    ptr::null_mut(),
                )
            },
            0
        );
        let descriptor = Local(descriptor.cast());
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl = ptr::null_mut();
        assert_ne!(
            unsafe {
                windows_sys::Win32::Security::GetSecurityDescriptorDacl(
                    descriptor.0.cast(),
                    &mut present,
                    &mut dacl,
                    &mut defaulted,
                )
            },
            0
        );
        assert_eq!(
            unsafe {
                SetSecurityInfo(
                    handle,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION
                        | windows_sys::Win32::Security::PROTECTED_DACL_SECURITY_INFORMATION,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    dacl,
                    ptr::null_mut(),
                )
            },
            ERROR_SUCCESS
        );
    }
    fn start_pipe(
        name: &str,
        sddl: &str,
        reply: Option<Vec<u8>>,
    ) -> (mpsc::Receiver<()>, std::thread::JoinHandle<()>) {
        let name = format!(r"\\.\pipe\{name}");
        let wide_name = wide(&name);
        let text = wide(sddl);
        let mut descriptor = ptr::null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    1,
                    &mut descriptor,
                    ptr::null_mut(),
                )
            },
            0
        );
        let descriptor = Local(descriptor.cast());
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        let pipe = unsafe {
            CreateNamedPipeW(
                wide_name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                &mut attributes,
            )
        };
        assert!(!pipe.is_null() && pipe != (-1isize as HANDLE));
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || unsafe {
            let _ = tx.send(());
            let connected = ConnectNamedPipe(pipe, ptr::null_mut()) != 0
                || GetLastError() == windows_sys::Win32::Foundation::ERROR_PIPE_CONNECTED;
            if connected {
                let mut file = std::fs::File::from_raw_handle(pipe);
                let mut request = Vec::new();
                let mut byte = [0u8; 1];
                while file.read(&mut byte).unwrap_or(0) == 1 {
                    request.push(byte[0]);
                    if byte[0] == b'\n' {
                        break;
                    }
                }
                if let Some(bytes) = reply {
                    let _ = file.write_all(&bytes);
                    let _ = FlushFileBuffers(file.as_raw_handle());
                } else if !request.is_empty() {
                    std::thread::sleep(Duration::from_secs(8));
                }
            } else {
                CloseHandle(pipe);
            }
        });
        (rx, thread)
    }

    #[test]
    fn private_file_acl_is_checked_on_open_handle() -> Result<()> {
        let dir = std::env::temp_dir().join(unique("dir"));
        fs::create_dir(&dir)?;
        secure_private_dir(&dir)?;
        let path = dir.join("record.json");
        fs::write(&path, br#"{"ok":true}"#)?;
        assert_eq!(read_private_file(&path)?, br#"{"ok":true}"#);
        let raw = unsafe {
            CreateFileW(
                path_wide(&path).as_ptr(),
                READ_CONTROL | WRITE_DAC,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        assert!(!raw.is_null() && raw != (-1isize as HANDLE));
        set_dacl(raw, "D:P(A;;FA;;;WD)");
        unsafe {
            CloseHandle(raw);
        }
        assert!(read_private_file(&path).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn named_pipe_checks_acl_then_exchanges_utf8_and_times_out() -> Result<()> {
        let sid = current_user_sid()?.text;
        let body = "{\"message\":\"你好世界\"}\n".as_bytes().to_vec();
        let request = "{\"request\":\"中文\"}\n".as_bytes();
        let name = unique("private");
        let (ready, server) = start_pipe(&name, &format!("D:P(A;;GA;;;{sid})"), Some(body.clone()));
        let _ = ready.recv_timeout(Duration::from_secs(1));
        assert_eq!(exchange_private_pipe(&name, request)?, body);
        server.join().unwrap();

        let everyone = unique("everyone");
        let (ready, server) = start_pipe(&everyone, "D:P(A;;GA;;;WD)", None);
        let _ = ready.recv_timeout(Duration::from_secs(1));
        assert!(exchange_private_pipe(&everyone, request).is_err());
        server.join().unwrap();

        let stalled = unique("stalled");
        let (ready, server) = start_pipe(&stalled, &format!("D:P(A;;GA;;;{sid})"), None);
        let _ = ready.recv_timeout(Duration::from_secs(1));
        assert!(exchange_private_pipe(&stalled, request).is_err());
        server.join().unwrap();
        Ok(())
    }
}
