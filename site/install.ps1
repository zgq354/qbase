param([string]$SourceDir, [switch]$NoPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (($env:PROCESSOR_ARCHITEW6432 + $env:PROCESSOR_ARCHITECTURE) -notmatch '^AMD64') {
    throw 'Unsupported qbase preview platform'
}
$root = Join-Path $env:LOCALAPPDATA 'qbase\preview'
$bin = Join-Path $root 'bin'
$cache = Join-Path $root 'cache'
$release = 'release.' + [guid]::NewGuid().ToString('N').Substring(0,12)
$stage = Join-Path $root $release
$launcher = Join-Path $bin 'qbase.cmd'
$pending = Join-Path $bin "$release.tmp"
New-Item -ItemType Directory -Force -Path $stage,$bin,$cache | Out-Null

function Get-PreviewFile($Key, $Destination) {
    if ($SourceDir) {
        Copy-Item -LiteralPath (Join-Path $SourceDir $Key) -Destination $Destination
    } else {
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "https://dl-qbase.zgq.me/$Key" -OutFile $Destination
    }
}

$activated = $false
try {
    $index = Join-Path $stage 'preview.json'
    Get-PreviewFile 'channels/preview.json' $index
    $manifest = Get-Content -LiteralPath $index -Raw | ConvertFrom-Json
    if ($manifest.schema_version -ne 1 -or $manifest.channel -cne 'preview') { throw 'Invalid preview manifest' }
    foreach ($part in 'node','git','cli') {
        $hash = $manifest."win32-x64-$part"
        if ($hash -isnot [string] -or $hash -cnotmatch '^[a-f0-9]{64}$') { throw "Invalid digest: $part" }
        $archive = Join-Path $cache "$hash.zip"
        if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $hash) {
            $temporary = Join-Path $stage 'download.zip'
            Get-PreviewFile "objects/$hash.zip" $temporary
            if ((Get-FileHash -LiteralPath $temporary).Hash -ne $hash) { throw "$part SHA-256 mismatch" }
            Move-Item -LiteralPath $temporary -Destination $archive -Force
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force
    }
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
    Set-Content -LiteralPath $pending -Encoding Ascii -Value "@`"%~dp0..\$release\node.exe`" `"%~dp0..\$release\cli.mjs`" %*"
    if (Test-Path -LiteralPath $launcher) {
        if ((Get-Content -LiteralPath $launcher -Raw) -notlike '@"%~dp0..\release.*') { throw 'Unmanaged qbase.cmd' }
        [IO.File]::Replace($pending, $launcher, (Join-Path $stage 'previous.cmd'))
    } else { [IO.File]::Move($pending, $launcher) }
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
