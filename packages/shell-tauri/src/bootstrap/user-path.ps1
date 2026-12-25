$ErrorActionPreference = 'Stop'

function Read-QbasePath($key) {
    $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = if ($null -eq $raw) { $null } else { $key.GetValueKind('Path') }
    if ($null -ne $kind -and $kind.ToString() -notin 'String','ExpandString') { throw 'Unexpected Path type' }
    return @{ Raw = $raw; Kind = $kind }
}

function Set-QbasePath($key, [string]$bin, [string]$mode) {
    if (!$bin -or $bin.Contains(';')) { throw 'Invalid bin' }
    $before = Read-QbasePath $key
    $found = $false
    $parts = foreach ($entry in ([string]$before.Raw).Split(';')) {
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        $candidate = $entry.Trim().Trim('"').TrimEnd('\')
        if ($before.Kind -eq 'ExpandString') {
            $candidate = [Environment]::ExpandEnvironmentVariables($candidate)
        }
        if ($candidate -ieq $bin) {
            if (!$found -and $mode -ne 'off') { $entry }
            $found = $true
        } else { $entry }
    }
    if ($mode -eq 'read') { return [int]$found }
    if ($mode -eq 'off' -and !$found) { return 0 }
    if ($mode -eq 'on' -and !$found) { $parts = @($parts | Where-Object { $_ }) + $bin }
    $next = $parts -join ';'
    if ($null -eq $next) { $next = '' }
    if ($next -cne $before.Raw) {
        $kind = if ($null -eq $before.Kind) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $before.Kind }
        $current = Read-QbasePath $key
        if ($before.Kind -ne $current.Kind -or $before.Raw -cne $current.Raw) { throw 'Path changed during edit' }
        $key.SetValue('Path', $next, $kind)
        $after = Read-QbasePath $key
        if ($kind -ne $after.Kind -or $next -cne $after.Raw) { throw 'Path verification failed' }
        Send-QbaseEnvironmentChange
    }
    return [int]($mode -eq 'on')
}

function Send-QbaseEnvironmentChange {
    if (!('Qbase.Native' -as [type])) {
        Add-Type -Namespace Qbase -Name Native -MemberDefinition '
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, UIntPtr w, string value,
            uint flags, uint timeout, out UIntPtr result);'
    }
    $result = [UIntPtr]::Zero
    [void][Qbase.Native]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
}
