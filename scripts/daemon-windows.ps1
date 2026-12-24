# Disposable Windows CI runner only. Two standard users with random in-memory passwords.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a disposable GitHub-hosted Windows runner'
}
$root = Join-Path $env:PUBLIC ("qbase-" + [guid]::NewGuid().ToString("N"))
$accounts = @()
$owner = $null
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  foreach ($role in 'owner','peer') {
    $name = 'qb' + [guid]::NewGuid().ToString('N').Substring(0,12)
    $password = ConvertTo-SecureString ('Qb1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $user = New-LocalUser $name -Password $password
    $accounts += $user
    if (!(Get-LocalGroupMember Users | Where-Object SID -eq $user.SID)) { Add-LocalGroupMember -Group Users -Member $user }
    $cred = [pscredential]::new("$env:COMPUTERNAME\$name",$password)
    if ($role -eq 'owner') { $ownerCred = $cred } else { $peerCred = $cred }
  }
  $data = Join-Path $root 'data'
  New-Item -ItemType Directory -Path $data | Out-Null
  icacls $root /grant '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
  icacls $data /grant "$($accounts[0].Name):(OI)(CI)M" | Out-Null
  Copy-Item (Get-Command node.exe).Source "$root\node.exe"
  $node = "$root\node.exe"
  $env:QBASE_DATA_HOME = $data
  @'
import {startDaemonServer} from "./packages/runtime-node/dist/runtime/daemon.js";
import {writeFileSync} from "node:fs";
const daemon=await startDaemonServer();
writeFileSync("data/endpoint",daemon.info.ipc_path);
'@ | node node_modules/esbuild/bin/esbuild --sourcefile=owner.mjs --bundle --platform=node --format=esm '--banner:js=import{createRequire}from"node:module";const require=createRequire(import.meta.url);' "--outfile=$root/owner.mjs"
  if ($LASTEXITCODE) {throw 'bundle failed'}
  $owner = Start-Process $node -ArgumentList 'owner.mjs' -WorkingDirectory $root -Credential $ownerCred -PassThru -RedirectStandardError "$root\startup.log"
  $meta = "$data\endpoint"
  for ($i=0; $i -lt 300 -and !(Test-Path $meta) -and !$owner.HasExited; $i++) { Start-Sleep -Milliseconds 100 }
  if (!(Test-Path $meta)) { Get-Content "$root\startup.log"; throw 'daemon startup failed' }
  $pipe = Get-Content -Raw $meta
  @'
const fs = require("node:fs");
const net = require("node:net");
let denied = false;
try { fs.accessSync("data/runtime/daemon.json",fs.constants.R_OK) }
catch(e) { denied = e.code === "EACCES" || e.code === "EPERM" }
const socket = net.connect(process.argv[2]);
socket.once("connect",()=>process.exit(1));
socket.once("error",e=>process.exit(denied && ["EACCES","EPERM"].includes(e.code) ? 0 : 2));
setTimeout(()=>process.exit(3),3000);
'@ | Set-Content "$root\peer.cjs"
  $peer = Start-Process $node -ArgumentList "peer.cjs $pipe" -WorkingDirectory $root -Credential $peerCred -PassThru -Wait
  if ($peer.ExitCode -ne 0) {throw "cross-user denial not verified ($($peer.ExitCode))"}
  Write-Host 'Standard user denied both metadata read and named pipe connection'
} finally {
  if ($owner -and !$owner.HasExited) { $owner.Kill(); $owner.WaitForExit() }
  # The runtime ACL also excludes the runner. Remove it as its owner.
  if ($ownerCred -and (Test-Path "$root\node.exe")) {
    "require('node:fs').rmSync('data/runtime',{recursive:true,force:true})" | Set-Content "$root\cleanup.cjs"
    Start-Process $node -ArgumentList 'cleanup.cjs' -WorkingDirectory $root -Credential $ownerCred -Wait
  }
  foreach ($account in $accounts) { Remove-LocalUser -SID $account.SID }
  if (Test-Path $root) { Remove-Item -Recurse -Force -LiteralPath $root }
}
