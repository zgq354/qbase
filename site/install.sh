#!/bin/sh
set -eu
umask 077

step() {
  printf '[qbase] %s\n' "$1"
}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;;
  Darwin-arm64) platform=darwin-arm64 ;;
  *) echo 'Unsupported qbase managed platform' >&2; exit 1 ;;
esac
[ "$#" -le 1 ] || { echo 'Usage: install.sh [source_dir | --uninstall]' >&2; exit 2; }
source_dir=${1:-}
case "$source_dir" in
  --uninstall) ;;
  -*) echo "Unknown option: $source_dir" >&2; exit 2 ;;
esac
managed="$HOME/.local/share/qbase/managed"
marker=qbase-managed
# --- legacy preview/ compat (removable) ---
legacy="$HOME/.local/share/qbase/preview"
if [ -e "$legacy" ] || [ -L "$legacy" ]; then
  [ "$source_dir" = --uninstall ] || { echo '旧安装请使用 qbase update，重装前请运行 --uninstall。' >&2; exit 1; }
fi
prepare_launcher() {
  if [ "$managed_layout" != 1 ]; then
    cp "$manifest" "$stage/preview.json"
    marker=qbase-preview
    destination=$(perl -e '$p=shift; $p =~ s/([\\\x22\x24\x60])/\\$1/g; print $p' "$stage")
  fi
}
legacy_marker=qbase-preview
legacy_receipt=preview.json
# --- end compat ---
root=$managed
bin="$HOME/.local/bin"
mkdir -p "$(dirname "$root")"
[ ! -L "$root.install.lock" ] || exit 1
exec 9>>"$root.install.lock"
perl -e 'open my $fh, ">>&=", 9 or die; flock($fh, 6) or die "Installation lock busy\n"'
if [ "$source_dir" = --uninstall ]; then
  [ ! -L "$legacy.install.lock" ] || exit 1
  exec 8>>"$legacy.install.lock"
  perl -e 'open my $fh, ">>&=", 8 or die; flock($fh, 6) or die "Installation lock busy\n"'
  unset NODE_OPTIONS NODE_PATH
  node=$(command -v node || true)
  if [ -n "$node" ] && ! "$node" -e 'require("node:sqlite")' 2>/dev/null; then node=''; fi
  if [ -z "$node" ]; then
    for dir in "$managed" "$legacy"; do
      [ ! -L "$dir" ] && [ ! -L "$dir/bin" ] || exit 1
      for version in "$dir"/release.*; do
        [ ! -L "$version" ] && [ ! -L "$version/bin" ] && [ ! -L "$version/bin/node" ] || exit 1
        if [ -x "$version/bin/node" ] && { [ -f "$version/release.json" ] || [ -f "$version/$legacy_receipt" ]; }; then
          node="$version/bin/node"
          break 2
        fi
      done
      if [ -z "$node" ]; then
        runtime_root="$dir/runtime"
        [ ! -L "$runtime_root" ] || exit 1
        for runtime in "$runtime_root"/node.*; do
          [ -e "$runtime" ] || continue
          [ ! -L "$runtime" ] && [ -d "$runtime" ] || exit 1
          hash=${runtime##*/node.}
          case "$hash" in *[!0-9a-f]*|'') continue;; esac
          [ "${#hash}" -eq 64 ] || continue
          [ ! -L "$runtime/bin" ] && [ ! -L "$runtime/bin/node" ] || exit 1
          if [ -f "$runtime/bin/node" ] && [ -x "$runtime/bin/node" ]; then
            node="$runtime/bin/node"
            break
          fi
        done
      fi
      [ -n "$node" ] && break
    done
  fi
  if [ -z "$node" ]; then
    # No runtime remains. Only empty roots can be removed without reading receipts.
    perl -MCwd=abs_path -e '
      my @empty;
      for my $root (@ARGV) {
        die "Linked installation\n" if -l $root;
        next unless -e $root;
        opendir my $dir, $root or die "$root: $!";
        die "Node 24 required to verify this installation\n" if grep { !/^\.\.?\z/ } readdir $dir;
        my $data = $ENV{QBASE_DATA_HOME} // "";
        $data =~ s/^\s+|\s+$//g;
        die "Data home inside installation\n" if length $data && -d $data && abs_path($data) eq abs_path($root);
        push @empty, $root;
      }
      for my $root (@empty) { rmdir $root or die "$root: $!" }
    ' "$managed" "$legacy"
    exit 0
  fi
  "$node" --input-type=commonjs - "$managed" "$legacy" "$legacy_receipt" "$legacy_marker" <<'NODE'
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
  "bin/node"
];
const gitParts = [
  "git/COPYING",
  "git/bin/git",
  "git/bin/git-upload-pack",
  "git/bin/git-receive-pack"
];
if (process.platform === "linux") gitParts.push(...[
  "git/git.copyright",
  "git/libpcre2-8-0.copyright",
  "git/zlib1g.copyright",
  "git/lib/libpcre2-8.so.0",
  "git/lib/libz.so.1"
]);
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
NODE
  step '已卸载 qbase 程序，所有知识库与 backups/ 完整保留。如需重装，直接运行安装脚本。'
  exit 0
fi
[ ! -L "$root" ] && [ ! -L "$root/bin" ] || exit 1
internal="$root/bin/qbase"
owned() {
  perl -e '
    my ($path,$root,$external,$marker,$old)=@ARGV;
    my $name = $root =~ s{.*/}{}r;
    my $forward = $name eq "managed" ? $marker : $old;
    exit 1 if -l $path || !-f $path || (stat $path)[4]!=$< || ((stat $path)[2]&07777)!=0755 || -s $path>16384;
    open my $f,"<",$path or die;
    local $/; my $s=<$f>;
    $root =~ s/([\\\x22\x24\x60])/\\$1/g;
    for my $base ($root, "\$HOME/.local/share/qbase/$name") {
      exit 0 if $external && $s eq "#!/bin/sh\n# $forward-forwarder\nexec \"$base/bin/qbase\" \"\$\@\"\n";
      for my $tag ($marker,$old) {
        exit 0 if $s =~ /dir=".*\/(release\.[a-zA-Z0-9_-]+)"/ &&
          $s eq "#!/bin/sh\n# $tag\ndir=\"$base/$1\"\nexec \"\$dir/bin/node\" \"\$dir/cli.mjs\" \"\$\@\"\n";
      }
      exit 0 if $s =~ /\A#!\/bin\/sh\n# qbase-managed\nroot="\Q$base\E"\nexec "\$root\/runtime\/node\.[a-f0-9]{64}\/bin\/node" "\$root\/(release\.[a-zA-Z0-9_-]+)\/cli\.mjs" "\$\@"\n\z/;
    }
    exit 1;
  ' "$1" "$root" "$2" "$marker" "$legacy_marker"
}
active="$bin/qbase"
if [ -e "$internal" ] || [ -L "$internal" ]; then
  echo 'Managed installation detected. Use qbase update or --uninstall.' >&2
  exit 1
elif [ -L "$active" ] || { [ -e "$active" ] && ! owned "$active" 1; }; then
  echo "Refusing to modify an unmanaged $active" >&2
  exit 1
fi
if [ -e "$bin/qbase" ]; then
  # Only migrate known check-only clients. Never evaluate launcher contents.
  unset NODE_OPTIONS NODE_PATH
  name=$(sed -n 's|^dir=".*/\(release\.[a-zA-Z0-9_-]*\)"$|\1|p' "$bin/qbase")
  old="$root/$name"
  if [ -z "$name" ] || [ -e "$old/install.json" ] || [ ! -f "$old/release.json" ] ||
     ! { grep -Fxq "dir=\"$old\"" "$bin/qbase" || grep -Fxq "dir=\"\$HOME/.local/share/qbase/managed/$name\"" "$bin/qbase"; } ||
     ! help=$("$old/bin/node" "$old/cli.mjs" --help) ||
     [ "$(printf '%s\n' "$help" | grep 'qbase update')" != '  qbase update check [--json]' ]; then
    echo 'Managed installation detected. Use qbase update (stop legacy daemon first). To reinstall, run --uninstall first.' >&2
    exit 1
  fi
else
  runtime_root="$root/runtime"
  runtime_has_entries=0
  if [ -d "$runtime_root" ]; then
    for entry in "$runtime_root"/* "$runtime_root"/.[!.]* "$runtime_root"/..?*; do
      if [ -e "$entry" ] || [ -L "$entry" ]; then runtime_has_entries=1; break; fi
    done
  fi
  if [ -L "$runtime_root" ] || { [ -e "$runtime_root" ] && { [ ! -d "$runtime_root" ] || [ "$runtime_has_entries" = 1 ]; }; }; then
    echo '检测到残留受管安装，请先运行 --uninstall 清理后再重装。' >&2
    exit 1
  fi
  for item in "$root"/release.*; do
    if [ -e "$item" ] || [ -L "$item" ] || [ -e "$root/update-state.json" ] || [ -L "$root/update-state.json" ] ||
       [ -e "$root/v2-migrated.json" ] || [ -L "$root/v2-migrated.json" ]; then
      echo '检测到残留受管安装，请先运行 --uninstall 清理后再重装。' >&2
      exit 1
    fi
  done
fi
mkdir -p "$root/bin" "$root/cache" "$bin"
stage=$(mktemp -d "$root/release.XXXXXXXX")
launcher=''
runtime_temps=''
created_runtimes=''
created_runtime_root=''
created_internal=0
activated=0
trap 'rm -f "$launcher"; printf "%s\n" "$runtime_temps" | while IFS= read -r item; do [ -z "$item" ] || rm -rf "$item"; done; if [ "$activated" -ne 1 ]; then [ "$created_internal" -ne 1 ] || rm -f "$internal"; printf "%s\n" "$created_runtimes" | while IFS= read -r item; do [ -z "$item" ] || rm -rf "$item"; done; [ -z "$created_runtime_root" ] || rmdir "$created_runtime_root" 2>/dev/null || true; fi; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
  key=$1
  dest=$2
  show_progress=${3:-0}
  if [ -n "$source_dir" ]; then
    cp "$source_dir/$key" "$dest"
  elif [ "$show_progress" = "1" ] && [ -t 2 ]; then
    curl --proto '=https' -f --progress-bar --retry 2 --connect-timeout 15 -o "$dest" "https://dl-qbase.zgq.me/$key"
  else
    curl --proto '=https' -fsS --retry 2 --connect-timeout 15 -o "$dest" "https://dl-qbase.zgq.me/$key"
  fi
}

sha() {
  if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d ' ' -f 1
}

step "1/6 检测平台 ($platform) 并获取 beta v2 清单..."
v2="$stage/v2.json"
fetch channels/v2/beta.json "$v2" 0
projection="$stage/projection"
perl -MJSON::PP -e '
  use strict; use warnings; use B ();
  my ($file,$platform,$release,$receipt)=@ARGV;
  open my $fh,"<",$file or die "Cannot read v2 manifest\n"; local $/; my $m=decode_json(<$fh>);
  sub string { return 0 unless defined($_[0]) && !ref($_[0]); my $flags=B::svref_2object(\$_[0])->FLAGS; return !($flags & (B::SVp_IOK()|B::SVp_NOK())) }
  sub label { string($_[0]) && $_[0] =~ /\S/ && $_[0] !~ /[\x00-\x1f\x7f]/ }
  sub integer { return 0 unless defined($_[0]) && !ref($_[0]); my $flags=B::svref_2object(\$_[0])->FLAGS; return ($flags & B::SVp_IOK()) && $_[0] =~ /\A[1-9][0-9]*\z/ }
  sub refcheck { my ($r,$module,$format,$limit)=@_; die "Invalid $module reference\n" unless ref($r) eq "HASH" && string($r->{sha256}) && $r->{sha256}=~/\A[a-f0-9]{64}\z/ && string($r->{format}) && $r->{format} eq $format && string($r->{path}) && $r->{path} eq "blobs/$module/".substr($r->{sha256},0,2)."/$r->{sha256}.$format" && integer($r->{size}) && $r->{size}<=$limit; return $r }
  die "Invalid v2 manifest\n" unless integer($m->{schema_version}) && $m->{schema_version}==2 && string($m->{channel}) && $m->{channel} eq "beta" && label($m->{version}) && label($m->{release_plan_id}) && label($m->{published_at});
  my $p=$m->{components}{platforms}{$platform}; die "Missing platform\n" unless ref($p) eq "HASH";
  my (%v1,%v2); for my $part (qw(node git cli)) { my $r=refcheck($p->{$part},$part,"tar.gz",96*1024*1024); $v1{"$platform-$part"}=$r->{sha256}; $v2{$part}=$r->{sha256} }
  my $ui=refcheck($m->{components}{ui},"ui","tar.gz",34*1024*1024); die "Invalid UI metadata\n" unless label($m->{components}{ui}{ui_version}) && string($m->{components}{ui}{ui_manifest_sha256}) && $m->{components}{ui}{ui_manifest_sha256} =~ /\A[a-f0-9]{64}\z/;
  my $one={schema_version=>1,channel=>"beta",version=>$m->{version},%v1};
  my $two={schema_version=>2,channel=>"beta",version=>$m->{version},release_plan_id=>$m->{release_plan_id},ui_version=>$m->{components}{ui}{ui_version},ui_manifest_sha256=>$m->{components}{ui}{ui_manifest_sha256},ui_archive_sha256=>$ui->{sha256},%v2};
  for my $pair ([$release,$one],[$receipt,$two]) { open my $out,">",$pair->[0] or die $!; print {$out} JSON::PP->new->canonical->pretty->encode($pair->[1]); close $out or die $! }
  print join("\n",$m->{version},$m->{release_plan_id},(map {$p->{$_}{sha256}} qw(node git cli)),$ui->{sha256},$ui->{path},$m->{components}{ui}{ui_manifest_sha256},$m->{components}{ui}{ui_version}),"\n";
' "$v2" "$platform" "$stage/release.json" "$stage/release-v2.json" > "$projection"
version=$(sed -n '1p' "$projection"); plan_id=$(sed -n '2p' "$projection")
node_hash=$(sed -n '3p' "$projection"); git_hash=$(sed -n '4p' "$projection"); cli_hash=$(sed -n '5p' "$projection")
ui_hash=$(sed -n '6p' "$projection"); ui_path=$(sed -n '7p' "$projection"); ui_manifest_hash=$(sed -n '8p' "$projection"); ui_version=$(sed -n '9p' "$projection")
rm -f "$v2" "$projection"
manifest="$stage/release.json"
step "目标版本: qbase $version"

idx=1
for part in node git cli ui; do
  idx=$((idx + 1))
  case "$part" in node) hash=$node_hash ;; git) hash=$git_hash ;; cli) hash=$cli_hash ;; ui) hash=$ui_hash ;; esac
  if [ "$part" = ui ]; then rel=$ui_path; else rel="blobs/$part/$(printf '%s' "$hash" | cut -c1-2)/$hash.tar.gz"; fi
  short_hash=$(printf '%s' "$hash" | cut -c 1-12)
  archive="$root/cache/$hash.tar.gz"
  if [ ! -f "$archive" ] || [ "$(sha "$archive")" != "$hash" ]; then
    step "$idx/6 下载组件 $part ($short_hash)..."
    fetch "$rel" "$stage/download" 1
    [ "$(sha "$stage/download")" = "$hash" ] || { echo "$part SHA-256 mismatch" >&2; exit 1; }
    mv "$stage/download" "$archive"
    step "$idx/6 校验 $part SHA-256 通过，正在解压..."
  else
    step "$idx/6 命中本地缓存 $part ($short_hash)，正在解压..."
  fi
  if [ "$part" = ui ]; then mkdir -p "$stage/ui"; tar -xzf "$archive" -C "$stage/ui"; else tar -xzf "$archive" -C "$stage"; fi
done
[ "$(sha "$stage/ui/ui-manifest.json")" = "$ui_manifest_hash" ] || { echo 'UI manifest SHA-256 mismatch' >&2; exit 1; }

unset NODE_OPTIONS NODE_PATH
capabilities=''
if capabilities=$("$stage/bin/node" "$stage/cli.mjs" --distribution-capabilities 2>/dev/null); then :; fi
managed_layout=0
internal_launcher=0
shared_runtime=0
if [ -n "$capabilities" ]; then
  "$stage/bin/node" -e 'process.exit(JSON.parse(process.argv[1])?.managed_layout === true ? 0 : 1)' "$capabilities" 2>/dev/null && managed_layout=1 || true
  "$stage/bin/node" -e 'process.exit(JSON.parse(process.argv[1])?.internal_launcher === true ? 0 : 1)' "$capabilities" 2>/dev/null && internal_launcher=1 || true
  "$stage/bin/node" -e 'const c=JSON.parse(process.argv[1]);process.exit(c?.shared_runtime_v1 === true && c?.managed_layout === true ? 0 : 1)' "$capabilities" 2>/dev/null && shared_runtime=1 || true
fi
destination="\$HOME/.local/share/qbase/managed/${stage##*/}"
prepare_launcher

step "6/6 校验版本、UI 与离线初始化自检..."
actual=$("$stage/bin/node" "$stage/cli.mjs" --version)
[ "$actual" = "qbase $version" ] || { echo 'Version mismatch' >&2; exit 1; }
QBASE_DATA_HOME="$stage/probe/data" "$stage/bin/node" "$stage/cli.mjs" init "$stage/probe/vault" --json >/dev/null
ui_probe=$("$stage/bin/node" "$stage/cli.mjs" --verify-ui)
printf '%s' "$ui_probe" | "$stage/bin/node" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const v=JSON.parse(s);if(v.ui_mode!=="full"||v.ui_version!==process.argv[1])process.exit(1)})' "$ui_version"
rm -rf "$stage/probe"
"$stage/bin/node" -e 'process.stdout.write(JSON.stringify({schema_version:1,install_kind:"managed",channel:"beta",install_root:process.argv[1]},null,2)+"\n")' "$root" > "$stage/install.json"
dir=$stage
target=$bin
if [ "$internal_launcher" = 1 ]; then target="$root/bin"; fi
if [ "$shared_runtime" = 1 ]; then
  [ ! -L "$root/runtime" ] || { echo 'Unsafe runtime directory' >&2; exit 1; }
  if [ ! -e "$root/runtime" ]; then mkdir "$root/runtime"; created_runtime_root="$root/runtime"; fi
  install_runtime() {
    part=$1; hash=$2; file=$3
    tmp="$root/runtime/.tmp-$part.$hash.$$"
    mkdir "$tmp"
    runtime_temps="${runtime_temps}${runtime_temps:+
}$tmp"
    if [ "$part" = node ]; then mv "$stage/bin" "$tmp/bin"; mv "$stage/node.LICENSE" "$tmp/node.LICENSE"; expected_file="$tmp/bin/node"; else mv "$stage/git" "$tmp/git"; expected_file="$tmp/git/bin/git"; fi
    [ -x "$expected_file" ] || { echo "Invalid $part runtime" >&2; exit 1; }
    destination="$root/runtime/$part.$hash"
    if [ -e "$destination" ] || [ -L "$destination" ]; then
      [ ! -L "$destination" ] && [ -d "$destination" ] && [ ! -L "$destination/${file%/*}" ] && [ ! -L "$destination/$file" ] && [ -f "$destination/$file" ] && [ -x "$destination/$file" ] || { echo "Invalid existing $part runtime" >&2; exit 1; }
      rm -rf "$tmp"
    else
      created_runtimes="${created_runtimes}${created_runtimes:+
}$destination"
      mv "$tmp" "$destination"
    fi
  }
  install_runtime node "$node_hash" bin/node
  install_runtime git "$git_hash" git/bin/git
  [ ! -e "$stage/bin/node" ] && [ ! -e "$stage/git" ] || { echo 'Shared runtime staging was not slimmed' >&2; exit 1; }
  actual_shared=$("$root/runtime/node.$node_hash/bin/node" "$stage/cli.mjs" --version)
  [ "$actual_shared" = "$actual" ] || { echo 'Shared runtime smoke test failed' >&2; exit 1; }
  launcher=$(mktemp "$target/.qbase.XXXXXXXX")
  cat > "$launcher" <<EOF
#!/bin/sh
# qbase-managed
root="\$HOME/.local/share/qbase/managed"
exec "\$root/runtime/node.$node_hash/bin/node" "\$root/${stage##*/}/cli.mjs" "\$@"
EOF
else
  # --- legacy embedded-runtime compat (removable) ---
  launcher=$(mktemp "$target/.qbase.XXXXXXXX")
  cat > "$launcher" <<EOF
#!/bin/sh
# $marker
dir="$destination"
exec "\$dir/bin/node" "\$dir/cli.mjs" "\$@"
EOF
  # --- end embedded compat ---
fi
chmod 755 "$launcher"
if [ "$target" = "$root/bin" ]; then
  mv -f "$launcher" "$internal"
  created_internal=1
  launcher=$(mktemp "$bin/.qbase.XXXXXXXX")
  cat > "$launcher" <<'EOF'
#!/bin/sh
# qbase-managed-forwarder
exec "$HOME/.local/share/qbase/managed/bin/qbase" "$@"
EOF
  chmod 755 "$launcher"
fi
mv -f "$launcher" "$bin/qbase"
activated=1
release_name=${stage##*/}
stage=''
launcher=''
marker_tmp="$root/.v2-migrated.$$"
perl -MJSON::PP -e 'print JSON::PP->new->canonical->encode({schema_version=>1,release_plan_id=>$ARGV[0],release=>$ARGV[1]}),"\n"' "$plan_id" "$release_name" > "$marker_tmp" && mv -f "$marker_tmp" "$root/v2-migrated.json" || { rm -f "$marker_tmp"; exit 1; }
echo "$actual installed: $bin/qbase"
case ":$PATH:" in *":$bin:"*) ;; *) echo 'Add to PATH: export PATH="$HOME/.local/bin:$PATH"' ;; esac
