[CmdletBinding()]
param([string]$SourceDir, [switch]$NoPath, [switch]$Uninstall)
if ($Uninstall -and $PSBoundParameters.ContainsKey('SourceDir')) { throw 'Cannot combine -Uninstall and -SourceDir' }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (($env:PROCESSOR_ARCHITEW6432 + $env:PROCESSOR_ARCHITECTURE) -notmatch '^AMD64') {
    throw 'Unsupported qbase managed platform'
}
$managed = Join-Path $env:LOCALAPPDATA 'Programs\qbase\managed'
# --- legacy preview/ compat (removable) ---
$legacy = Join-Path $env:LOCALAPPDATA 'qbase\preview'
$legacyReceipt = 'preview.json'
if (!$Uninstall -and (Get-Item -LiteralPath $legacy -Force -ErrorAction SilentlyContinue)) {
    throw '旧安装请使用 qbase update，重装前请运行 -Uninstall。'
}
function Add-CompatibleReceipt {
    if (!$managedLayout) {
        [IO.File]::Copy($index, (Join-Path $stage $legacyReceipt))
    }
}
# --- end compat ---

# BEGIN generated user PATH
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
# END generated user PATH
function Edit-UserPath($directory, $mode) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try { [void](Set-QbasePath $key $directory $mode) } finally { $key.Dispose() }
}
function Open-InstallLock($directory) {
    $file = "$directory.install.lock"
    $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Linked lock: $file" }
    return [IO.File]::Open($file, 'OpenOrCreate', 'ReadWrite', 'None')
}
function Assert-PlainPath($candidate) {
    $dir = [IO.DirectoryInfo]::new($candidate)
    while ($null -ne $dir) {
        try {
            if ([IO.File]::GetAttributes($dir.FullName) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Cannot verify data home through linked path: $dir"
            }
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {}
        $dir = $dir.Parent
    }
}
function Test-NodeSqlite($candidate) {
    # Windows PowerShell 5.1 treats native stderr as error records.
    $ErrorActionPreference = 'Continue'
    try {
        & $candidate -e "require('node:sqlite')" *> $null
        return $LASTEXITCODE -eq 0
    } catch { return $false }
}
function Remove-Installations {
    $data = if ($env:QBASE_DATA_HOME) { $env:QBASE_DATA_HOME.Trim() } else { Join-Path $env:LOCALAPPDATA 'qbase' }
    $roots = @($managed)
    if ($legacyForUninstall) { $roots += $legacyForUninstall }
    Assert-PlainPath $data
    foreach ($directory in $roots) { Assert-PlainPath $directory }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if ($node -and !(Test-NodeSqlite $node)) { $node = $null }
    $copy = $null
    try {
        if (!$node) {
            foreach ($directory in $roots) {
                if (!(Test-Path -LiteralPath $directory)) { continue }
                foreach ($version in Get-ChildItem -LiteralPath $directory -Directory -Filter 'release.*') {
                    $candidate = Join-Path $version.FullName 'node.exe'
                    Assert-PlainPath $candidate
                    if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and
                        ((Test-Path -LiteralPath (Join-Path $version.FullName 'release.json')) -or
                         (Test-Path -LiteralPath (Join-Path $version.FullName $legacyReceipt))) -and
                        (Test-NodeSqlite $candidate)) {
                        $node = $candidate
                        break
                    }
                }
                if ($node) { break }
                $runtimeRoot = Join-Path $directory 'runtime'
                Assert-PlainPath $runtimeRoot
                foreach ($runtime in Get-ChildItem -LiteralPath $runtimeRoot -Directory -Filter 'node.*' -ErrorAction SilentlyContinue) {
                    $hash = $runtime.Name.Substring(5)
                    if ($hash -cnotmatch '^[a-f0-9]{64}$') { continue }
                    Assert-PlainPath $runtime.FullName
                    $candidate = Join-Path $runtime.FullName 'node.exe'
                    Assert-PlainPath $candidate
                    if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-NodeSqlite $candidate)) {
                        $node = $candidate
                        break
                    }
                }
                if ($node) { break }
            }
            if (!$node) {
                $empty = foreach ($directory in $roots) {
                    if (!(Test-Path -LiteralPath $directory)) { continue }
                    if (![IO.Directory]::Exists($directory) -or [IO.Directory]::GetFileSystemEntries($directory).Length) {
                        throw '未找到支持 node:sqlite 的 Node.js，无法校验安装，请使用 Node 24 重试卸载。'
                    }
                    if ([IO.Path]::GetFullPath($data).TrimEnd('\') -ieq $directory) { throw 'Data home inside installation' }
                    $directory
                }
                foreach ($directory in $empty) { [IO.Directory]::Delete($directory) }
                return
            }
            # Windows cannot unlink a running executable.
            $copy = Join-Path ([IO.Path]::GetTempPath()) ("qbase-" + [guid]::NewGuid() + ".exe")
            [IO.File]::Copy($node, $copy)
            $node = $copy
        }
        $program = @'
// BEGIN generated uninstall
// Embedded by sync-site.mjs. Both outer installer locks must already be held.
const fs = require("node:fs");
const { join, basename, dirname, relative, resolve, sep, isAbsolute } = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const [managed, oldArg, oldReceipt, oldMarker] = process.argv.slice(2);
const old = oldArg && oldArg !== "-" ? oldArg : "";
const windows = process.platform === "win32";
const platform = process.platform + "-" + process.arch;
const external = windows ? null : join(process.env.HOME, ".local/bin/qbase");
const data = process.env.QBASE_DATA_HOME?.trim() || (windows ? join(process.env.LOCALAPPDATA, "qbase")
  : process.platform === "darwin" ? join(process.env.HOME, "Library/Application Support/qbase")
  : join(process.env.XDG_DATA_HOME?.trim() || join(process.env.HOME, ".local/share"), "qbase"));
const release = /^release\.[\w-]+$/;
const sha = /^[a-f0-9]{64}$/;
const dbName = "update.lock.sqlite";
const metadata = ["update-state.json", "gui-update-state.json", "v2-migrated.json", "launcher-migrated-v1", dbName];
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const label = value => typeof value === "string" && value.trim().length > 0;
const check = (condition, path) => {
  if (!condition) throw Error("Unsafe or unknown installation content: " + path);
};
function canonical(path) {
  path = resolve(path);
  if (stat(path)) return fs.realpathSync.native(path);
  check(dirname(path) !== path, path);
  return join(canonical(dirname(path)), basename(path));
}
function fileText(path, max = 1048576) {
  const info = stat(path);
  check(info?.isFile() && info.size <= max, path);
  return fs.readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}
function json(path) {
  return JSON.parse(fileText(path));
}
function windowsRunScript(nodeHash) {
  check(typeof nodeHash === "string" && sha.test(nodeHash), "invalid node hash");
  return '@"%~dp0..\\runtime\\node.' + nodeHash + '\\node.exe" "%~dp0cli.mjs" %*\r\n';
}
function digest(path) {
  check(stat(path)?.isFile(), path);
  const hash = createHash("sha256");
  const fd = fs.openSync(path, "r");
  try {
    const buf = Buffer.alloc(65536);
    let count;
    while ((count = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, count));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
function launcher(root, text, forward = false) {
  const name = /release\.[\w-]+(?="\nexec |\\node\.exe"|\\cli\.mjs"|\\run\.cmd"|\/cli\.mjs")/.exec(text)?.[0];
  if (windows) {
    if (name && text === '@"%~dp0..\\' + name + '\\node.exe" "%~dp0..\\' + name + '\\cli.mjs" %*\r\n') return name;
    if (name && text === '@"%~dp0..\\' + name + '\\run.cmd" %*\r\n') return name;
    const shared = /^@"%~dp0\.\.\\runtime\\node\.([a-f0-9]{64})\\node\.exe" "%~dp0\.\.\\(release\.[\w-]+)\\cli\.mjs" %\*\r\n$/.exec(text);
    return shared && name === shared[2] ? shared[2] : null;
  }
  const quote = path => path.replace(/["$`\\]/g, "\\$&");
  const marker = root === old ? oldMarker : "qbase-managed";
  for (const base of [quote(root), quote(canonical(root)), "$HOME/.local/share/qbase/" + basename(root)]) {
    if (forward && text === '#!/bin/sh\n# ' + marker + '-forwarder\nexec "' + base + '/bin/qbase" "$@"\n') return "forward";
    for (const tag of [oldMarker, "qbase-managed"]) {
      if (name && text === '#!/bin/sh\n# ' + tag + '\ndir="' + base + '/' + name + '"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n') return name;
      const shared = /^#!\/bin\/sh\n# qbase-managed\nroot="([^"]+)"\nexec "\$root\/runtime\/node\.([a-f0-9]{64})\/bin\/node" "\$root\/(release\.[\w-]+)\/cli\.mjs" "\$@"\n$/.exec(text);
      if (shared && shared[1] === base && shared[3] === name) return name;
    }
  }
  return null;
}
function entry(root, path, forward = false) {
  if (!stat(dirname(path))?.isDirectory()) return null;
  const info = stat(path);
  if (!info?.isFile() || info.size > 16384 || (!windows && (info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o755))) return null;
  return launcher(root, fs.readFileSync(path, "utf8"), forward);
}

// Directory names are derived only from the prefixes of permitted files.
function scan(root, locked) {
  if (!stat(root)) return null;
  check(stat(root).isDirectory(), root);
  const real = canonical(root);
  const inside = relative(real, canonical(data));
  if (!inside || (!inside.startsWith(".." + sep) && inside !== ".." && !isAbsolute(inside)))
    throw Error("Data home inside installation");
  const internal = join(root, windows ? "bin/qbase.cmd" : "bin/qbase");
  const entries = [];
  const receipts = new Map();
  let files = 0;
  function record(path, type) {
    const info = stat(path);
    check(type === "dir" ? info.isDirectory() : type === "link" ? info.isSymbolicLink() : info.isFile(), path);
    entries.push([path, type, info.dev, info.ino, type === "dir" ? null : info.size, type === "dir" ? null : info.mtimeMs, info.mode]);
    if (type !== "dir") files++;
  }
  function tree(dir, allowed, prefix = "") {
    record(dir, "dir");
    for (const name of fs.readdirSync(dir).sort()) {
      const part = prefix + name;
      const path = join(dir, name);
      if (allowed.has(part)) {
        if (!windows && /^git\/bin\/git-(upload|receive)-pack$/.test(part) && stat(path).isSymbolicLink()) {
          check(fs.readlinkSync(path) === "git" && stat(join(dir, "git"))?.isFile(), path);
          record(path, "link");
        } else record(path, "file");
      } else {
        check([...allowed].some(file => file.startsWith(part + "/")), path);
        tree(path, allowed, part + "/");
      }
    }
  }
  function inspectRelease(dir, name) {
    check(stat(dir).isDirectory(), dir);
    if (!fs.readdirSync(dir).length) return record(dir, "dir");
    const allowed = new Set([...payload, oldReceipt]);
    const current = join(dir, "release.json");
    const legacy = join(dir, oldReceipt);
    const v = json(stat(current) ? current : legacy);
    check(v.schema_version === 1 && label(v.version) && (v.channel === undefined || ["beta","stable","canary","preview"].includes(v.channel)), dir);
    if (stat(current) && stat(legacy)) check(isDeepStrictEqual(v, json(legacy)), legacy);
    const parts = ["node", "git", "cli"];
    for (const key of parts) {
      const value = v[platform + "-" + key];
      check(label(value) && sha.test(value), dir);
    }
    if (windows && stat(join(dir, "run.cmd"))) {
      const run = join(dir, "run.cmd");
      const info = stat(run);
      check(info.isFile() && info.size <= 4096 && fileText(run, 4096) === windowsRunScript(v[platform + "-node"]), run);
      allowed.add("run.cmd");
    }
    const install = join(dir, "install.json");
    if (stat(install)) {
      const id = json(install);
      check(id.schema_version === 1 && id.install_kind === "managed" &&
        (id.install_root === undefined || (label(id.install_root) && !relative(canonical(resolve(dir, id.install_root)), real))) &&
        (id.channel === undefined || v.channel === id.channel), install);
    }
    const previous = join(dir, "previous.cmd");
    if (windows && stat(previous)) {
      check(entry(root, previous), previous);
      allowed.add("previous.cmd");
    }
    const v2 = join(dir, "release-v2.json");
    const ui = join(dir, "ui");
    let plan;
    if (stat(v2) || stat(ui)) {
      const r = json(v2);
      check(r.schema_version === 2 && label(r.release_plan_id) && r.version === v.version && label(r.channel) &&
        r.channel === v.channel && sha.test(r.ui_archive_sha256) && label(r.ui_version) &&
        parts.every(key => r[key] === v[platform + "-" + key]), v2);
      plan = r.release_plan_id;
      check(stat(ui)?.isDirectory(), ui);
      const manifest = join(ui, "ui-manifest.json");
      check(digest(manifest) === r.ui_manifest_sha256, manifest);
      const bundle = json(manifest);
      check(bundle.schema_version === 1 && bundle.entry === "index.html" && bundle.ui_version === r.ui_version, manifest);
      allowed.add("ui/ui-manifest.json");
      for (const item of bundle.files) {
        const path = "ui/" + item.path;
        check(sha.test(item.sha256) && !allowed.has(path) && (item.path === "index.html" ||
          ["js", "css"].some(ext => item.path === "assets/" + item.sha256 + "." + ext)), manifest);
        if (item.path !== "index.html") check(stat(join(ui, "assets"))?.isDirectory(), ui);
        check(digest(join(dir, path)) === item.sha256, path);
        allowed.add(path);
      }
      check(allowed.has("ui/index.html"), manifest);
    }
    tree(dir, allowed);
    receipts.set(name, plan);
  }
  record(root, "dir");
  for (const name of fs.readdirSync(root).sort()) {
    const path = join(root, name);
    // A fresh zero-byte SQLite file gets a transient journal on BEGIN.
    // No sidecars were accepted on the first scan.
    if (locked && name === dbName + "-journal" && stat(path).isFile()) continue;
    if (release.test(name)) inspectRelease(path, name);
    else if (name === "bin") tree(path, new Set([basename(internal)]));
    else if (name === "runtime") {
      record(path, "dir");
      for (const part of fs.readdirSync(path).sort()) {
        const runtime = join(path, part);
        const node = /^node\.([a-f0-9]{64})$/.test(part);
        const git = /^git\.([a-f0-9]{64})$/.test(part);
        check(node || git, runtime);
        tree(runtime, new Set(node ? nodeParts : gitParts));
      }
    }
    else if (name === "cache") {
      record(path, "dir");
      for (const file of fs.readdirSync(path).sort()) {
        const archive = join(path, file);
        record(archive, "file");
        check(/^[a-f0-9]{64}\.(zip|tar\.gz)$/.test(file) && digest(archive) === file.slice(0, 64), archive);
      }
    } else {
      check(metadata.includes(name), path);
      record(path, "file");
      if (name === "launcher-migrated-v1") check(stat(path).size === 0, path);
    }
  }
  const direct = entry(root, internal);
  const outside = external && entry(root, external, true);
  if (stat(internal)) check(direct && receipts.has(direct), internal);
  if (outside && outside !== "forward") check(receipts.has(outside), external);
  if (outside) record(external, "file");
  // A failed first bootstrap may have opened only the update database.
  // It must still pass the exclusive writer and empty-schema checks below.
  const lockOnly = entries.length === 2 && entries[1][0] === join(root, dbName);
  check(!files || receipts.size > 0 || lockOnly, root);
  const marker = join(root, "v2-migrated.json");
  if (stat(marker)) {
    const m = json(marker);
    check(m.schema_version === 1 && label(m.release_plan_id) && receipts.get(m.release) === m.release_plan_id, marker);
  }
  for (const name of ["update-state.json", "gui-update-state.json"]) {
    const path = join(root, name);
    if (!stat(path)) continue;
    const tx = json(path);
    check(tx.schema_version === 1 && ["committed", "rolled_back"].includes(tx.state) && label(tx.transaction_id), path);
    if (name === "gui-update-state.json") check(label(tx.target_path) && label(tx.finished_at), path);
    else {
      const from = tx.from_release, to = tx.to_release;
      const active = basename(tx.state === "committed" ? to : from);
      check([from, to].every(dir => !relative(dirname(dir), real) && release.test(basename(dir))) &&
        from !== to && receipts.has(active) && (!direct || direct === active) &&
        [internal, external].some(file => file && !relative(canonical(file), canonical(tx.launcher_path))) &&
        typeof tx.daemon_was_running === "boolean" && label(tx.from_version) && label(tx.to_version) &&
        Number.isFinite(Date.parse(tx.started_at)) && (tx.state !== "committed" || Number.isFinite(Date.parse(tx.finished_at))) &&
        (tx.previous_launcher === undefined || launcher(root, tx.previous_launcher) === basename(from)) &&
        (tx.state !== "rolled_back" || !tx.daemon_was_running || (tx.previous_launcher && tx.old_daemon_restored === true)), path);
    }
  }
  return { root, entries, active: direct || (outside !== "forward" && outside) };
}

function stop(plans) {
  const runtime = join(data, "runtime");
  const info = join(runtime, "daemon.json");
  check(!stat(runtime) || stat(runtime).isDirectory(), runtime);
  check(!stat(info) || stat(info).isFile(), info);
  if (!stat(info)) return;
  const record = json(info);
  const { pid, install_id, release_id } = record;
  check(Number.isInteger(pid) && pid > 0 && pid <= 2147483647, info);
  const pathId = path => createHash("sha256").update(fs.realpathSync(path)).digest("hex");
  const installation = plans.find(({ root }) => pathId(root).slice(0, 12) === install_id);
  const owningRelease = plans.find(({ root, entries }) => entries.some(([path, type]) =>
    type === "dir" && dirname(path) === root && release.test(basename(path)) && pathId(path) === release_id));
  // A different installation may share this data home. Leave its runtime intact.
  if (!installation && !owningRelease && typeof install_id === "string" && /^[a-f0-9]{12}$/.test(install_id)
      && typeof release_id === "string" && sha.test(release_id)) return;
  if (installation?.active && installation === owningRelease) {
    check(isDeepStrictEqual(record, json(info)), info);
    const { root, active } = installation;
    const dir = join(root, active);
    let node = join(dir, windows ? "node.exe" : "bin/node");
    if (!stat(node)?.isFile()) {
      const receiptPath = stat(join(dir, "release.json")) ? join(dir, "release.json") : join(dir, oldReceipt);
      const hash = json(receiptPath)[platform + "-node"];
      if (sha.test(hash)) {
        const runtimeDir = join(root, "runtime");
        const sharedDir = join(runtimeDir, "node." + hash);
        const sharedNode = join(sharedDir, windows ? "node.exe" : "bin/node");
        if (stat(runtimeDir)?.isDirectory() && !stat(runtimeDir).isSymbolicLink() &&
            stat(sharedDir)?.isDirectory() && !stat(sharedDir).isSymbolicLink() &&
            stat(sharedNode)?.isFile() && !stat(sharedNode).isSymbolicLink()) node = sharedNode;
      }
    }
    const cli = join(dir, "cli.mjs");
    if (stat(node)?.isFile() && stat(cli)?.isFile())
      spawnSync(node, [cli, "daemon", "stop"], { timeout: 8000, killSignal: "SIGKILL", stdio: "ignore" });
  }
  if (stat(info)) {
    check(isDeepStrictEqual(record, json(info)), info);
    try { process.kill(pid, 0); throw Error(); }
    catch (error) {
      if (error.code !== "ESRCH") throw Error("Verify daemon PID before retrying: kill -TERM " + pid);
    }
    fs.unlinkSync(info);
  }
  const socket = join(runtime, "daemon.sock");
  if (!windows && stat(socket)?.isSocket()) fs.unlinkSync(socket);
}
function remove({ root, entries }, locks) {
  for (const [path, type, dev, ino, size, mtime, mode] of entries.reverse()) {
    for (let dir = dirname(path); dir === root || dir.startsWith(root + sep); dir = dirname(dir))
      check(stat(dir)?.isDirectory(), dir);
    if (path === join(root, dbName)) {
      locks.get(root).close();
      locks.delete(root);
    }
    const info = stat(path);
    check(info?.dev === dev && info.ino === ino && info.mode === mode, path);
    if (type === "dir") fs.rmdirSync(path);
    else {
      check(info.size === size && info.mtimeMs === mtime, path);
      fs.unlinkSync(path);
    }
  }
}
function uninstall() {
  const inspect = (locked = false) => [managed, old].filter(Boolean).map(root => scan(root, locked)).filter(Boolean);
  const plans = inspect();
  if (external && stat(external) && !plans.some(p => p.active))
    throw Error("Cannot confirm launcher ownership");
  const locks = new Map();
  try {
    for (const { root } of plans) {
      const file = join(root, dbName);
      if (!stat(file)) continue;
      try {
        const db = new (require("node:sqlite").DatabaseSync)(file);
        locks.set(root, db);
        db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
        check(!db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get(), file);
      } catch (error) {
        throw Error("Cannot verify SQLite update lock. Finish updates and retry with Node 24. " + error.message);
      }
    }
    check(isDeepStrictEqual(plans, inspect(true)), "installation changed during preflight");
    stop(plans);
    check(isDeepStrictEqual(plans, inspect(true)), "installation changed during shutdown");
    for (const plan of plans) {
      // Remove the database last. Windows requires closing it before unlink.
      const index = plan.entries.findIndex(([file]) => file === join(plan.root, dbName));
      if (index > 0) plan.entries.splice(1, 0, ...plan.entries.splice(index, 1));
      remove(plan, locks);
    }
  } finally {
    for (const lock of locks.values()) lock.close();
  }
}

const nodeParts = [
  "node.LICENSE",
  "node.exe"
];
const gitParts = [
  "git/LICENSE.txt",
  "git/bin/git.exe",
  "git/bin/git-receive-pack.exe",
  "git/bin/git-upload-pack.exe",
  "git/bin/busybox.exe",
  "git/bin/sh.exe",
  "git/bin/libiconv-2.dll",
  "git/bin/libintl-8.dll",
  "git/bin/libpcre2-8-0.dll",
  "git/bin/libz-1.dll",
  "git/ucrt64/share/licenses/brotli/LICENSE",
  "git/ucrt64/share/licenses/curl/LICENSE",
  "git/ucrt64/share/licenses/docx2txt-rs/COPYING",
  "git/ucrt64/share/licenses/expat/COPYING",
  "git/ucrt64/share/licenses/gettext-runtime/COPYING",
  "git/ucrt64/share/licenses/gettext-runtime/intl/COPYING.LIB",
  "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING",
  "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING.LIB",
  "git/ucrt64/share/licenses/libffi/LICENSE",
  "git/ucrt64/share/licenses/libgcc/COPYING.RUNTIME",
  "git/ucrt64/share/licenses/libgcc/COPYING3",
  "git/ucrt64/share/licenses/libiconv/COPYING",
  "git/ucrt64/share/licenses/libiconv/COPYING.LIB",
  "git/ucrt64/share/licenses/libiconv/libcharset/COPYING.LIB",
  "git/ucrt64/share/licenses/libiconv/README",
  "git/ucrt64/share/licenses/libpsl/COPYING",
  "git/ucrt64/share/licenses/libssh2/COPYING",
  "git/ucrt64/share/licenses/libstdc++/COPYING.RUNTIME",
  "git/ucrt64/share/licenses/libstdc++/COPYING3",
  "git/ucrt64/share/licenses/libtasn1/COPYING",
  "git/ucrt64/share/licenses/libtasn1/COPYING.LESSERv2",
  "git/ucrt64/share/licenses/libunistring/LICENSE",
  "git/ucrt64/share/licenses/libunistring/LICENSE.LIB",
  "git/ucrt64/share/licenses/libwinpthread/COPYING",
  "git/ucrt64/share/licenses/nghttp2/COPYING",
  "git/ucrt64/share/licenses/openssl/LICENSE",
  "git/ucrt64/share/licenses/pcre2/COPYING",
  "git/ucrt64/share/licenses/pcre2/LICENCE.md",
  "git/ucrt64/share/licenses/zlib/LICENSE",
  "git/ucrt64/share/licenses/zstd/LICENSE"
];
const payload = [
  "install.json",
  "release.json",
  "release-v2.json",
  "cli.mjs",
  "LICENSE",
  "yaml.LICENSE"
].concat(nodeParts, gitParts);
uninstall();
// END generated uninstall
'@
        $program | & $node --input-type=commonjs - $managed $legacyForUninstall $legacyReceipt 'unused'
        if ($LASTEXITCODE -ne 0) { throw '卸载校验失败，请等待更新结束，检查文件归属后重试。' }
    } finally {
        if ($copy) { [IO.File]::Delete($copy) }
    }
    foreach ($directory in $managed,$legacy) { Edit-UserPath (Join-Path $directory 'bin') 'off' }
    Write-Output '已卸载 qbase 程序，所有知识库与 backups/ 完整保留。如需重装，直接运行安装脚本。'
}

$root = $managed
[void][IO.Directory]::CreateDirectory((Split-Path $root))
$installLock = Open-InstallLock $managed
try {
if ($Uninstall) {
    $legacyLock = $null
    $legacyForUninstall = '-'
    if (Get-Item -LiteralPath $legacy -Force -ErrorAction SilentlyContinue) {
        $legacyLock = Open-InstallLock $legacy
        $legacyForUninstall = $legacy
    }
    $options = $env:NODE_OPTIONS
    $modules = $env:NODE_PATH
    try {
        $env:NODE_OPTIONS = $null
        $env:NODE_PATH = $null
        Remove-Installations
    } finally {
        $env:NODE_OPTIONS = $options
        $env:NODE_PATH = $modules
        if ($legacyLock) { $legacyLock.Dispose() }
    }
    return
}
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
    if (!$text) { throw 'Unmanaged qbase.cmd' }
    if ($text -cmatch '^@"%~dp0\.\.\\(release\.[a-zA-Z0-9_-]+)\\node\.exe" "%~dp0\.\.\\\1\\cli\.mjs" %\*\r\n\z') {
        $previousRelease = $Matches[1]
    } elseif ($text -cmatch '^@"%~dp0\.\.\\(release\.[a-zA-Z0-9_-]+)\\run\.cmd" %\*\r\n\z') {
        throw $blocked
    } else { throw 'Unmanaged qbase.cmd' }
}
if ($hasLauncher) {
    $old = Join-Path $root $previousRelease
    if ((Test-Path (Join-Path $old 'install.json')) -or !(Test-Path (Join-Path $old 'release.json'))) { throw $blocked }
    $usage = & (Join-Path $old 'node.exe') (Join-Path $old 'cli.mjs') --help
    if ($LASTEXITCODE -ne 0 -or (($usage -cmatch 'qbase update') -join ' ') -cne '  qbase update check [--json]') { throw $blocked }
} elseif ((Test-Path -LiteralPath (Join-Path $root 'update-state.json')) -or
          (Get-Item -LiteralPath (Join-Path $root 'v2-migrated.json') -Force -ErrorAction SilentlyContinue) -or
          (Get-Item -LiteralPath (Join-Path $root 'runtime') -Force -ErrorAction SilentlyContinue | Where-Object {
              ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
              ($_.PSIsContainer -and (Get-ChildItem -LiteralPath $_.FullName -Force | Select-Object -First 1)) -or !$_.PSIsContainer
          }) -or
          ((Test-Path -LiteralPath $root) -and (Get-ChildItem -LiteralPath $root -Directory -Force -Filter 'release.*'))) {
    throw '检测到残留受管安装，请先运行 -Uninstall 清理后再重装。'
}
$pending = Join-Path $bin "$release.tmp"
New-Item -ItemType Directory -Force -Path $stage,$bin,$cache | Out-Null

function Write-Step($Message) {
    Write-Host "[qbase] $Message"
}

function Get-ReleaseFile($Key, $Destination) {
    if ($SourceDir) {
        Copy-Item -LiteralPath (Join-Path $SourceDir $Key) -Destination $Destination
    } else {
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "https://dl-qbase.zgq.me/$Key" -OutFile $Destination
    }
}

function Invoke-MoveWithRetry([scriptblock]$Move) {
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        try {
            & $Move
            return
        } catch {
            $caught = $_
            $pending = [Collections.Generic.Queue[object]]::new()
            $seen = [Collections.Generic.HashSet[object]]::new()
            if ($caught.Exception) { $pending.Enqueue($caught.Exception) }
            if ($caught.ErrorRecord -and $caught.ErrorRecord.Exception) { $pending.Enqueue($caught.ErrorRecord.Exception) }
            $retryable = $false
            $deterministic = $false
            for ($depth = 0; $pending.Count -gt 0 -and $depth -lt 12; $depth++) {
                $item = $pending.Dequeue()
                if ($null -eq $item -or !$seen.Add($item)) { continue }
                if ($item -is [IO.FileNotFoundException] -or $item -is [IO.DirectoryNotFoundException] -or
                    $item -is [IO.PathTooLongException] -or $item -is [IO.DriveNotFoundException]) {
                    $deterministic = $true
                }
                if ($item -is [IO.IOException] -or $item -is [UnauthorizedAccessException]) { $retryable = $true }
                if ($item -is [Management.Automation.ErrorRecord] -and $item.Exception) { $pending.Enqueue($item.Exception) }
                if ($item -is [Exception] -and $item.InnerException) { $pending.Enqueue($item.InnerException) }
                if ($item -is [Management.Automation.ActionPreferenceStopException] -and $item.ErrorRecord -and $item.ErrorRecord.Exception) {
                    $pending.Enqueue($item.ErrorRecord.Exception)
                }
            }
            if (!$retryable -or $deterministic -or $attempt -eq 10) { throw }
            Start-Sleep -Milliseconds ([Math]::Min(70 * $attempt, 600))
        }
    }
}

$activated = $false
$runtimeTemps = [Collections.Generic.List[string]]::new()
$createdRuntimes = [Collections.Generic.List[string]]::new()
$createdRuntimeRoot = $false
try {
    Write-Step '1/6 检测平台 (win32-x64) 并获取 beta v2 清单...'
    $v2Path = Join-Path $stage 'v2.json'
    Get-ReleaseFile 'channels/v2/beta.json' $v2Path
    $manifest = [IO.File]::ReadAllText($v2Path, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
    if ($manifest.schema_version -ne 2 -or $manifest.channel -cne 'beta' -or
        $manifest.version -isnot [string] -or !$manifest.version.Trim() -or
        $manifest.release_plan_id -isnot [string] -or !$manifest.release_plan_id.Trim() -or
        (($manifest.published_at -isnot [string]) -and ($manifest.published_at -isnot [DateTime])) -or
        [string]::IsNullOrWhiteSpace([string]$manifest.published_at)) { throw 'Invalid beta manifest' }
    $platform = $manifest.components.platforms.'win32-x64'
    if (!$platform) { throw 'Missing win32-x64 components' }
    $refs = @{}
    foreach ($part in 'node','git','cli') {
        $ref = $platform.$part
        if (!$ref -or $ref.sha256 -isnot [string] -or $ref.sha256 -cnotmatch '^[a-f0-9]{64}$' -or
            $ref.format -cne 'zip' -or $ref.path -cne "blobs/$part/$($ref.sha256.Substring(0,2))/$($ref.sha256).zip" -or
            (($ref.size -isnot [long]) -and ($ref.size -isnot [int])) -or $ref.size -le 0 -or $ref.size -gt 96MB) { throw "Invalid $part reference" }
        $refs[$part] = $ref
    }
    $ui = $manifest.components.ui
    if (!$ui -or $ui.sha256 -isnot [string] -or $ui.sha256 -cnotmatch '^[a-f0-9]{64}$' -or
        $ui.format -cne 'tar.gz' -or $ui.path -cne "blobs/ui/$($ui.sha256.Substring(0,2))/$($ui.sha256).tar.gz" -or
        (($ui.size -isnot [long]) -and ($ui.size -isnot [int])) -or $ui.size -le 0 -or $ui.size -gt 34MB -or
        $ui.ui_version -isnot [string] -or !$ui.ui_version.Trim() -or $ui.ui_manifest_sha256 -isnot [string] -or
        $ui.ui_manifest_sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid UI reference' }
    $v1 = [ordered]@{ schema_version = 1; channel = 'beta'; version = $manifest.version }
    foreach ($part in 'node','git','cli') { $v1["win32-x64-$part"] = $refs[$part].sha256 }
    $v2Receipt = [ordered]@{ schema_version = 2; channel = 'beta'; version = $manifest.version; release_plan_id = $manifest.release_plan_id;
        ui_version = $ui.ui_version; ui_manifest_sha256 = $ui.ui_manifest_sha256; ui_archive_sha256 = $ui.sha256 }
    foreach ($part in 'node','git','cli') { $v2Receipt[$part] = $refs[$part].sha256 }
    [IO.File]::WriteAllText((Join-Path $stage 'release.json'), (($v1 | ConvertTo-Json) + "`n"), [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $stage 'release-v2.json'), (($v2Receipt | ConvertTo-Json) + "`n"), [Text.UTF8Encoding]::new($false))
    Remove-Item -LiteralPath $v2Path -Force
    $index = Join-Path $stage 'release.json'
    Write-Step "目标版本: qbase $($manifest.version)"

    $idx = 1
    foreach ($part in 'node','git','cli','ui') {
        $idx++
        $ref = if ($part -eq 'ui') { $ui } else { $refs[$part] }
        $hash = $ref.sha256
        if ($part -eq 'node') { $nodeHash = $hash } elseif ($part -eq 'git') { $gitHash = $hash }
        $shortHash = $hash.Substring(0, 12)
        $extension = if ($part -eq 'ui') { 'tar.gz' } else { 'zip' }
        $archive = Join-Path $cache "$hash.$extension"
        if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $hash) {
            Write-Step "$idx/6 下载组件 $part ($shortHash)..."
            $temporary = Join-Path $stage "download.$extension"
            Get-ReleaseFile $ref.path $temporary
            if ((Get-FileHash -LiteralPath $temporary).Hash -ne $hash) { throw "$part SHA-256 mismatch" }
            Invoke-MoveWithRetry { Move-Item -LiteralPath $temporary -Destination $archive -Force -ErrorAction Stop }
            Write-Step "$idx/6 校验 $part SHA-256 通过，正在解压..."
        } else {
            Write-Step "$idx/6 命中本地缓存 $part ($shortHash)，正在解压..."
        }
        if ($part -eq 'ui') {
            $uiDir = Join-Path $stage 'ui'
            [void][IO.Directory]::CreateDirectory($uiDir)
            & "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $uiDir
            if ($LASTEXITCODE -ne 0) { throw 'UI extraction failed' }
        } else { Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force }
    }
    if ((Get-FileHash -LiteralPath (Join-Path $stage 'ui\ui-manifest.json') -Algorithm SHA256).Hash -ine $ui.ui_manifest_sha256) { throw 'UI manifest SHA-256 mismatch' }
    $node = Join-Path $stage 'node.exe'
    $cli = Join-Path $stage 'cli.mjs'
    $actual = & $node $cli --version
    if ($LASTEXITCODE -ne 0 -or $actual -cne "qbase $($manifest.version)") { throw 'Version mismatch' }
    $ErrorActionPreference = 'Continue'
    try { $capsText = & $node $cli --distribution-capabilities 2>$null } catch { $capsText = $null }
    $ErrorActionPreference = 'Stop'
    try { $caps = ($capsText -join "`n") | ConvertFrom-Json -ErrorAction Stop } catch { $caps = $null }
    $managedLayout = $null -ne $caps -and $caps.managed_layout -ceq $true
    if (!$managedLayout) { Add-CompatibleReceipt }
    Write-Step '6/6 校验版本、UI 与离线初始化自检...'
    $oldData = $env:QBASE_DATA_HOME
    try {
        $env:QBASE_DATA_HOME = Join-Path $stage 'probe\data'
        & $node $cli init (Join-Path $stage 'probe\vault') --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Git smoke test failed' }
    } finally { $env:QBASE_DATA_HOME = $oldData }
    $ErrorActionPreference = 'Continue'
    try { $uiProbeText = & $node $cli --verify-ui 2>$null } catch { $uiProbeText = $null }
    $ErrorActionPreference = 'Stop'
    try { $uiProbe = ($uiProbeText -join "`n") | ConvertFrom-Json -ErrorAction Stop } catch { throw 'UI verification failed' }
    if ($LASTEXITCODE -ne 0 -or $uiProbe.ui_mode -cne 'full' -or $uiProbe.ui_version -cne $ui.ui_version) { throw 'UI verification failed' }
    Remove-Item -LiteralPath (Join-Path $stage 'probe') -Recurse -Force
    $installMeta = (@{ schema_version = 1; install_kind = 'managed'; channel = 'beta'; install_root = $root } | ConvertTo-Json) + "`n"
    [IO.File]::WriteAllText((Join-Path $stage 'install.json'), $installMeta, [Text.UTF8Encoding]::new($false))
    $sharedRuntime = $null -ne $caps -and $caps.shared_runtime_v1 -ceq $true -and $caps.managed_layout -ceq $true
    if ($sharedRuntime) {
        $runtimeRoot = Join-Path $root 'runtime'
        Assert-PlainPath $runtimeRoot
        if (!(Test-Path -LiteralPath $runtimeRoot)) { [void][IO.Directory]::CreateDirectory($runtimeRoot); $createdRuntimeRoot = $true }
        foreach ($part in 'node','git') {
            $hash = if ($part -eq 'node') { $nodeHash } else { $gitHash }
            $temporaryRuntime = Join-Path $runtimeRoot ".tmp-$part.$hash.$PID"
            [void][IO.Directory]::CreateDirectory($temporaryRuntime)
            $runtimeTemps.Add($temporaryRuntime)
            if ($part -eq 'node') {
                Invoke-MoveWithRetry { [IO.File]::Move((Join-Path $stage 'node.exe'), (Join-Path $temporaryRuntime 'node.exe')) }
                Invoke-MoveWithRetry { [IO.File]::Move((Join-Path $stage 'node.LICENSE'), (Join-Path $temporaryRuntime 'node.LICENSE')) }
                $runtimeExecutable = Join-Path $temporaryRuntime 'node.exe'
            } else {
                Invoke-MoveWithRetry { [IO.Directory]::Move((Join-Path $stage 'git'), (Join-Path $temporaryRuntime 'git')) }
                $runtimeExecutable = Join-Path $temporaryRuntime 'git\bin\git.exe'
            }
            if (!(Test-Path -LiteralPath $runtimeExecutable -PathType Leaf)) { throw "Invalid $part runtime" }
            $runtimeTarget = Join-Path $runtimeRoot "$part.$hash"
            if (Test-Path -LiteralPath $runtimeTarget) {
                Assert-PlainPath $runtimeTarget
                $expectedRuntimeFile = if ($part -eq 'node') { 'node.exe' } else { 'git\bin\git.exe' }
                $expectedRuntimePath = Join-Path $runtimeTarget $expectedRuntimeFile
                Assert-PlainPath $expectedRuntimePath
                if (!(Test-Path -LiteralPath $runtimeTarget -PathType Container) -or !(Test-Path -LiteralPath $expectedRuntimePath -PathType Leaf)) { throw "Invalid existing $part runtime" }
                Remove-Item -LiteralPath $temporaryRuntime -Recurse -Force
            } else {
                Invoke-MoveWithRetry { [IO.Directory]::Move($temporaryRuntime, $runtimeTarget) }
                $createdRuntimes.Add($runtimeTarget)
            }
        }
        $runContent = '@"%~dp0..\runtime\node.' + $nodeHash + '\node.exe" "%~dp0cli.mjs" %*' + "`r`n"
        [IO.File]::WriteAllText((Join-Path $stage 'run.cmd'), $runContent, [Text.UTF8Encoding]::new($false))
        if ((Test-Path -LiteralPath (Join-Path $stage 'node.exe')) -or (Test-Path -LiteralPath (Join-Path $stage 'git'))) { throw 'Shared runtime staging was not slimmed' }
        $runtimeNode = Join-Path $runtimeRoot "node.$nodeHash\node.exe"
        $sharedVersion = & $runtimeNode $cli --version
        if ($LASTEXITCODE -ne 0 -or $sharedVersion -cne $actual) { throw 'Shared runtime smoke test failed' }
        $pendingContent = '@"%~dp0..\' + $release + '\run.cmd" %*' + "`r`n"
        [IO.File]::WriteAllText($pending, $pendingContent, [Text.UTF8Encoding]::new($false))
    } else {
        # --- legacy embedded-runtime compat (removable) ---
        $pendingContent = '@"%~dp0..\' + $release + '\node.exe" "%~dp0..\' + $release + '\cli.mjs" %*' + "`r`n"
        [IO.File]::WriteAllText($pending, $pendingContent, [Text.UTF8Encoding]::new($false))
        # --- end embedded compat ---
    }
    if (Test-Path -LiteralPath $launcher) {
        if ((Get-Content -LiteralPath $launcher -Raw) -notlike '@"%~dp0..\release.*') { throw 'Unmanaged qbase.cmd' }
        Invoke-MoveWithRetry { [IO.File]::Replace($pending, $launcher, (Join-Path $stage 'previous.cmd')) }
    } else {
        Invoke-MoveWithRetry { [IO.File]::Move($pending, $launcher) }
    }
    $activated = $true
    $markerTemp = Join-Path $root ('.v2-migrated.' + [guid]::NewGuid().ToString('N'))
    $markerPath = Join-Path $root 'v2-migrated.json'
    $markerBackup = Join-Path $root ('.v2-migrated.backup.' + [guid]::NewGuid().ToString('N'))
    $marker = [ordered]@{ schema_version = 1; release_plan_id = $manifest.release_plan_id; release = $release }
    try {
        [IO.File]::WriteAllText($markerTemp, (($marker | ConvertTo-Json -Compress) + "`n"), [Text.UTF8Encoding]::new($false))
        Invoke-MoveWithRetry {
            if (Test-Path -LiteralPath $markerPath) {
                [IO.File]::Replace($markerTemp, $markerPath, $markerBackup)
            } else {
                [IO.File]::Move($markerTemp, $markerPath)
            }
        }
        if ([IO.File]::Exists($markerBackup)) { [IO.File]::Delete($markerBackup) }
    } finally {
        Remove-Item -LiteralPath $markerTemp,$markerBackup -Force -ErrorAction SilentlyContinue
    }
    if (!$NoPath) {
        Edit-UserPath $bin 'on'
        $env:Path = "$bin;$env:Path"
    }
    Write-Output "$actual installed: $launcher"
} finally {
    foreach ($temporaryRuntime in $runtimeTemps) { if (Test-Path -LiteralPath $temporaryRuntime) { Remove-Item -LiteralPath $temporaryRuntime -Recurse -Force } }
    if (!$activated) {
        foreach ($runtime in $createdRuntimes) { if (Test-Path -LiteralPath $runtime) { Remove-Item -LiteralPath $runtime -Recurse -Force } }
        if ($createdRuntimeRoot) { Remove-Item -LiteralPath $runtimeRoot -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
    if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending -Force }
}

} finally { $installLock.Dispose() }
