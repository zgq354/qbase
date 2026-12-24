use anyhow::{ensure, Context, Result};
use std::{
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};

fn run(script: &str, bin: &Path, mode: &str) -> Result<bool> {
    let powershell = PathBuf::from(std::env::var_os("SystemRoot").context("Windows")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    // Use stdin so PowerShell sees literal quotes in the native declaration.
    use std::{io::Write, process::Stdio};
    let mut child = Command::new(powershell)
        .creation_flags(0x08000000)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "& ([scriptblock]::Create([Console]::In.ReadToEnd()))",
        ])
        .env("QBASE_BIN", bin)
        .env("QBASE_MODE", mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    {
        let mut input = child.stdin.take().context("script input")?;
        input.write_all(include_bytes!("user-path.ps1"))?;
        input.write_all(script.as_bytes())?;
    }
    let output = child.wait_with_output()?;
    ensure!(output.status.success(), "user PATH operation failed");
    match std::str::from_utf8(&output.stdout)?.trim() {
        "1" => Ok(true),
        "0" => Ok(false),
        _ => anyhow::bail!("unexpected PATH status"),
    }
}

pub(super) fn edit(bin: &Path, enabled: Option<bool>) -> Result<bool> {
    run(
        r#"
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $env:QBASE_MODE -ne 'read')
    try { Set-QbasePath $key $env:QBASE_BIN $env:QBASE_MODE } finally { $key.Dispose() }
    "#,
        bin,
        match enabled {
            Some(true) => "on",
            Some(false) => "off",
            None => "read",
        },
    )
}

#[test]
fn raw_registry_kind_variables_and_separators_survive_toggles() -> Result<()> {
    ensure!(run(
        r#"
    function Send-QbaseEnvironmentChange { $script:sent++ }
    $script:sent = 0
    $name = 'Software\Qbase-test-' + [guid]::NewGuid()
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($name)
    try {
        foreach ($kind in [Microsoft.Win32.RegistryValueKind]::String,[Microsoft.Win32.RegistryValueKind]::ExpandString) {
            foreach ($raw in '', '%USERPROFILE%\bin;%LOCALAPPDATA%\apps;', 'C:\Tools;;') {
                $key.SetValue('Path',$raw,$kind)
                $base = $raw.TrimEnd(';')
                $expected = if ($base) { $base + ';C:\Qbase' } else { 'C:\Qbase' }
                foreach ($mode in 'on','on','off','off') {
                    $value = Set-QbasePath $key 'C:\Qbase' $mode
                    $after = Read-QbasePath $key
                    $want = if ($mode -eq 'on') { $expected } else { $base }
                    if ($after.Raw -cne $want -or $after.Kind -ne $kind) { throw 'Path changed' }
                }
            }
        }
        if ($script:sent -ne 12) { throw 'Broadcast count' }
        $key.SetValue('Path','C:\Qbase;C:\Tools;c:\qbase\;',[Microsoft.Win32.RegistryValueKind]::String)
        $null = Set-QbasePath $key 'C:\Qbase' 'on'
        if ((Read-QbasePath $key).Raw -cne 'C:\Qbase;C:\Tools') { throw 'Duplicate entry' }
        1
    } finally {
        $key.Dispose()
        [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($name)
    }
    "#,
        Path::new("unused"),
        "test"
    )?);
    Ok(())
}
