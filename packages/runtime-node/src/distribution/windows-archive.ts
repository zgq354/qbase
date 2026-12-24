import { execFile } from "node:child_process";
import { promisify } from "node:util";

export async function unzip(file: string, dir: string, module: string) {
  await promisify(execFile)(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($env:QBASE_ZIP)
try {
  $left=(@{node=192;git=128;cli=32;gui=128}[$env:QBASE_MODULE])*1MB
  $allowed=@{node='^(node\.exe|node\.LICENSE)$';git='^git(/|$)';cli='^(cli\.mjs|LICENSE|yaml\.LICENSE)$';gui='^qbase-tray\.exe$'}
  $seen=@{}
  if ($zip.Entries.Count -gt 4096) { throw 'too many ZIP entries' }
  foreach ($entry in $zip.Entries) {
    $name=$entry.FullName.TrimEnd('/')
    if ($name -cnotmatch $allowed[$env:QBASE_MODULE] -or $seen.ContainsKey($name) -or (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000) {throw 'invalid ZIP entry'}
    $seen[$name]=1
    foreach($part in $name.Split('/')){
      if ($part -notmatch '^[a-z0-9._+-]+$' -or $part.EndsWith('.') -or $part -match '^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)'){throw 'invalid ZIP path'}
    }
    if (!$entry.Name) { continue }
    if ($entry.Length -gt $left) { throw 'ZIP limit' }
    $target=Join-Path $env:QBASE_STAGE $name
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    $out=[IO.File]::Open($target,'CreateNew','Write','None')
    try {
      $src=$entry.Open()
      $buf=New-Object byte[] 65536
      while (($n=$src.Read($buf,0,$buf.Length)) -gt 0) {
        $left-=$n
        if ($left -lt 0) {throw 'ZIP limit'}
        $out.Write($buf,0,$n)
      }
      $src.Dispose()
      if ($out.Length -ne $entry.Length) {throw 'ZIP length'}
    } finally { $out.Dispose() }
  }
} finally { $zip.Dispose() }
`,
    ],
    {
      windowsHide: true,
      timeout: 120000,
      env: { ...process.env, QBASE_MODULE: module, QBASE_STAGE: dir, QBASE_ZIP: file },
    },
  );
}
