[CmdletBinding()]
param([string]$SourceDir, [switch]$NoPath, [switch]$Uninstall)
if ($Uninstall -and $PSBoundParameters.ContainsKey('SourceDir')) { throw 'Cannot combine -Uninstall and -SourceDir' }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (($env:PROCESSOR_ARCHITEW6432 + $env:PROCESSOR_ARCHITECTURE) -notmatch '^AMD64') {
    throw 'Unsupported qbase preview platform'
}
$root = Join-Path $env:LOCALAPPDATA 'qbase\preview'
[void][IO.Directory]::CreateDirectory((Split-Path $root))
$installLock = [IO.File]::Open("$root.install.lock", 'OpenOrCreate', 'ReadWrite', 'None')
try {
$bin = Join-Path $root 'bin'
$cache = Join-Path $root 'cache'
$release = 'release.' + [guid]::NewGuid().ToString('N').Substring(0,12)
$stage = Join-Path $root $release
$launcher = Join-Path $bin 'qbase.cmd'
foreach ($path in $root,$bin,$launcher) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Refusing linked path: $path" }
}
$hasLauncher = Test-Path -LiteralPath $launcher
$blocked = 'Managed installation detected. Use qbase update (stop legacy daemon first). To reinstall, run -Uninstall first.'
if ($hasLauncher) {
    $text = Get-Content -LiteralPath $launcher -Raw
    if (!$text -or $text -cnotmatch '^@"%~dp0\.\.\\(release\.[a-zA-Z0-9_-]+)\\node\.exe" "%~dp0\.\.\\\1\\cli\.mjs" %\*\r\n\z') { throw 'Unmanaged qbase.cmd' }
    $previousRelease = $Matches[1]
}
if ($Uninstall) {
    if (![string]::IsNullOrWhiteSpace($env:QBASE_DATA_HOME)) {
        $data = [IO.Path]::GetFullPath($env:QBASE_DATA_HOME.Trim())
        # GetFullPath is lexical. Refuse redirected ancestors on either side
        # before comparing paths, even when the final directory is absent.
        foreach ($candidate in $data,$root) {
            $dir = [IO.DirectoryInfo]::new($candidate)
            while ($null -ne $dir) {
                try {
                    $attributes = [IO.File]::GetAttributes($dir.FullName)
                    if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                        throw "Cannot verify data home through linked path: $dir"
                    }
                } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
                    # A missing component cannot contain existing data.
                }
                $dir = $dir.Parent
            }
        }
        if ("$data\".StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Data home inside preview' }
    }
    if ($hasLauncher) {
        try {
            $stop = Start-Process -FilePath $env:ComSpec -WorkingDirectory $bin -ArgumentList '/d /c .\qbase.cmd daemon stop' -NoNewWindow -PassThru
            if (!$stop.WaitForExit(8000)) { $stop.Kill() }
        } catch { Write-Warning "Could not stop daemon: $_" }
    }
    try {
        # Directory.Delete skips traversal into nested junctions on Windows PowerShell 5.1.
        if (Test-Path -LiteralPath $root) { [IO.Directory]::Delete($root, $true) }
    } catch { throw "Cannot remove preview. Stop the qbase daemon and retry -Uninstall. $_" }
    $userPath = [Environment]::GetEnvironmentVariable('Path','User')
    if ($userPath -and ($userPath.Split(';') -contains $bin)) {
        $remaining = @($userPath.Split(';') | Where-Object { $_ -ne $bin })
        [Environment]::SetEnvironmentVariable('Path', ($remaining -join ';'), 'User')
    }
    Write-Output '已卸载 qbase 程序，所有知识库与 backups/ 完整保留。如需重装，直接运行安装脚本。'
    return
}
if ($hasLauncher) {
    $old = Join-Path $root $previousRelease
    if ((Test-Path (Join-Path $old 'install.json')) -or !(Test-Path (Join-Path $old 'preview.json'))) { throw $blocked }
    $usage = & (Join-Path $old 'node.exe') (Join-Path $old 'cli.mjs') --help
    if ($LASTEXITCODE -ne 0 -or (($usage -cmatch 'qbase update') -join ' ') -cne '  qbase update check [--json]') { throw $blocked }
} elseif ((Test-Path -LiteralPath (Join-Path $root 'update-state.json')) -or
          ((Test-Path -LiteralPath $root) -and (Get-ChildItem -LiteralPath $root -Directory -Force -Filter 'release.*'))) {
    throw '检测到残留受管安装，请先运行 -Uninstall 清理后再重装。'
}
$pending = Join-Path $bin "$release.tmp"
New-Item -ItemType Directory -Force -Path $stage,$bin,$cache | Out-Null

function Write-Step($Message) {
    Write-Host "[qbase] $Message"
}

function Get-PreviewFile($Key, $Destination) {
    if ($SourceDir) {
        Copy-Item -LiteralPath (Join-Path $SourceDir $Key) -Destination $Destination
    } else {
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "https://dl-qbase.zgq.me/$Key" -OutFile $Destination
    }
}

$activated = $false
try {
    Write-Step '1/5 检测平台 (win32-x64) 并获取 preview 频道清单...'
    $index = Join-Path $stage 'preview.json'
    Get-PreviewFile 'channels/preview.json' $index
    $manifest = Get-Content -LiteralPath $index -Raw | ConvertFrom-Json
    if ($manifest.schema_version -ne 1 -or $manifest.channel -cne 'preview') { throw 'Invalid preview manifest' }
    Write-Step "目标版本: qbase $($manifest.version)"

    $idx = 1
    foreach ($part in 'node','git','cli') {
        $idx++
        $hash = $manifest."win32-x64-$part"
        if ($hash -isnot [string] -or $hash -cnotmatch '^[a-f0-9]{64}$') { throw "Invalid digest: $part" }
        $shortHash = $hash.Substring(0, 12)
        $archive = Join-Path $cache "$hash.zip"
        if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $hash) {
            Write-Step "$idx/5 下载组件 $part ($shortHash)..."
            $temporary = Join-Path $stage 'download.zip'
            Get-PreviewFile "objects/$hash.zip" $temporary
            if ((Get-FileHash -LiteralPath $temporary).Hash -ne $hash) { throw "$part SHA-256 mismatch" }
            Move-Item -LiteralPath $temporary -Destination $archive -Force
            Write-Step "$idx/5 校验 $part SHA-256 通过，正在解压..."
        } else {
            Write-Step "$idx/5 命中本地缓存 $part ($shortHash)，正在解压..."
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force
    }
    Write-Step '5/5 校验版本与离线初始化自检...'
    $node = Join-Path $stage 'node.exe'
    $cli = Join-Path $stage 'cli.mjs'
    $actual = & $node $cli --version
    if ($LASTEXITCODE -ne 0 -or $actual -cne "qbase $($manifest.version)") { throw 'Version mismatch' }
    $oldData = $env:QBASE_DATA_HOME
    try {
        $env:QBASE_DATA_HOME = Join-Path $stage 'probe\data'
        & $node $cli init (Join-Path $stage 'probe\vault') --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Git smoke test failed' }
    } finally { $env:QBASE_DATA_HOME = $oldData }
    Remove-Item -LiteralPath (Join-Path $stage 'probe') -Recurse -Force
    $installMeta = (@{ schema_version = 1; install_kind = 'managed'; channel = 'preview'; install_root = $root } | ConvertTo-Json) + "`n"
    [IO.File]::WriteAllText((Join-Path $stage 'install.json'), $installMeta, [Text.UTF8Encoding]::new($false))
    Set-Content -LiteralPath $pending -Encoding Ascii -Value "@`"%~dp0..\$release\node.exe`" `"%~dp0..\$release\cli.mjs`" %*"
    $swapped = $false
    for ($attempt = 1; $attempt -le 8; $attempt++) {
        try {
            if (Test-Path -LiteralPath $launcher) {
                if ((Get-Content -LiteralPath $launcher -Raw) -notlike '@"%~dp0..\release.*') { throw 'Unmanaged qbase.cmd' }
                [IO.File]::Replace($pending, $launcher, (Join-Path $stage 'previous.cmd'))
            } else {
                [IO.File]::Move($pending, $launcher)
            }
            $swapped = $true
            break
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -eq 8) { throw }
            Start-Sleep -Milliseconds ([Math]::Min(50 * $attempt, 400))
        }
    }
    if (!$swapped) { throw 'Failed to replace qbase.cmd' }
    $activated = $true
    if (!$NoPath) {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($userPath -split ';' -notcontains $bin) {
            [Environment]::SetEnvironmentVariable('Path', "$bin;$userPath", 'User')
        }
        $env:Path = "$bin;$env:Path"
    }
    Write-Output "$actual installed: $launcher"
} finally {
    if (!$activated) { Remove-Item -LiteralPath $stage -Recurse -Force }
    if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending -Force }
}

} finally { $installLock.Dispose() }
