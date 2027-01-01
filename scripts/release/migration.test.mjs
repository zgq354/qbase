import { packSkill } from "./skill-bundle.mjs";
import { skillPackage } from "./fixtures/release-store.mjs";
import { packUi, reference } from "./ui.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { execFile, execFileSync as exec, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import base from "./fixtures/e608a4c.json" with { type: "json" };

const runAsync = promisify(execFile);
const execFileSync = (file, args, options) => exec(file, args, { timeout: 90000, ...options });
const win = process.platform === "win32";
const platform = process.platform + "-" + process.arch;
const ext = win ? "zip" : "tar.gz";
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const read = file => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
// PowerShell 7 runners can export a module path that hides Windows
// PowerShell 5.1's built-in Get-FileHash and Expand-Archive modules.
const testEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !["PSMODULEPATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "QBASE_CHANNEL", "QBASE_DATA_HOME"].includes(key.toUpperCase())));
const refs = ["c889898", "b69c2fd", "a98d963","48c5b86"];
const beta3 = "670b7b90fd1c98ce9a3b4761075ce4701e4a465a";
const beta4 = "d2750cf5d2852025621cdbdab59789a40679f714";
const frozenPreviewRef = "d21a38e";

test("beta cutover keeps preview receipts uninstallable while active identity is three-track only", () => {
  const seed = JSON.parse(readFileSync("scripts/release/fixtures/beta-seed.json", "utf8"));
  const identity = readFileSync("packages/runtime-node/src/distribution/install-identity.ts", "utf8");
  assert.match(identity, /channels = \["stable", "beta", "canary"\]/);
  assert.match(identity, /value === "stable" \|\| value === "beta" \|\| value === "canary"/);
  assert.equal(seed.version, "0.1.0-beta.2");
  assert.equal(seed.channel, "beta");
  for (const source of [readFileSync("site/install.sh", "utf8"), readFileSync("site/install.ps1", "utf8"), readFileSync("scripts/release/uninstall.cjs", "utf8")]) {
    assert.match(source, /\["beta","stable","canary","preview"\]/);
  }
  const uninstallRust = readFileSync("packages/shell-tauri/src/bootstrap/uninstall.rs", "utf8");
  assert.match(uninstallRust, /Some\("beta" \| "stable" \| "canary" \| "preview"\)/);
});

test("Windows installer move retry handles locked files and preserves terminal errors", t => {
  if (!win) return t.skip("PowerShell move behavior is exercised on windows-latest");
  const installer = readFileSync(resolve("site/install.ps1"), "utf8");
  const start = installer.indexOf("function Invoke-MoveWithRetry");
  const end = installer.indexOf("$activated = $false", start);
  assert.ok(start >= 0 && end > start, "installer retry function must be extractable");
  const helper = installer.slice(start, end);
  const powershell = resolve(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const optionalPwsh = spawnSync("where.exe", ["pwsh.exe"], { encoding: "utf8", env: testEnv });
  const executables = [powershell, ...(optionalPwsh.status === 0 ? [optionalPwsh.stdout.trim().split(/\r?\n/)[0]] : [])];
  for (const executable of executables) {
    const script = `${helper}
$ErrorActionPreference = 'Stop'
$base = Join-Path ([IO.Path]::GetTempPath()) ('qbase-retry-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($base)
try {
  $source = Join-Path $base 'locked-source.txt'; $destination = Join-Path $base 'locked-destination.txt'
  [IO.File]::WriteAllText($source, 'move payload')
  $held = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $ps = [powershell]::Create().AddScript('param($h) Start-Sleep -Milliseconds 350; $h.Dispose()').AddArgument($held)
  $handle = $ps.BeginInvoke()
  $script:lockedAttempts = 0
  try {
    Invoke-MoveWithRetry { $script:lockedAttempts++; [IO.File]::Move($source, $destination) }
  } finally {
    try { [void]$ps.EndInvoke($handle) } finally { $ps.Dispose(); $held.Dispose() }
  }
  if (!(Test-Path -LiteralPath $destination) -or $script:lockedAttempts -lt 2) { throw 'locked File.Move did not retry' }

  $moveSource = Join-Path $base 'move-item-source.txt'; $moveDestination = Join-Path $base 'move-item-destination.txt'
  [IO.File]::WriteAllText($moveSource, 'move-item payload')
  $held = [IO.File]::Open($moveSource, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $ps = [powershell]::Create().AddScript('param($h) Start-Sleep -Milliseconds 350; $h.Dispose()').AddArgument($held)
  $handle = $ps.BeginInvoke()
  $script:itemAttempts = 0
  try {
    Invoke-MoveWithRetry { $script:itemAttempts++; Move-Item -LiteralPath $moveSource -Destination $moveDestination -ErrorAction Stop }
  } finally {
    try { [void]$ps.EndInvoke($handle) } finally { $ps.Dispose(); $held.Dispose() }
  }
  if (!(Test-Path -LiteralPath $moveDestination) -or $script:itemAttempts -lt 2) { throw 'locked Move-Item did not retry' }

  $watch = [Diagnostics.Stopwatch]::StartNew(); $script:missingAttempts = 0
  try { Invoke-MoveWithRetry { $script:missingAttempts++; [IO.File]::Move((Join-Path $base 'missing'), (Join-Path $base 'never')) }; throw 'FileNotFoundException was accepted' }
  catch { if ($_.Exception -isnot [IO.FileNotFoundException] -and $_.Exception.InnerException -isnot [IO.FileNotFoundException]) { throw } }
  if ($script:missingAttempts -ne 1 -or $watch.ElapsedMilliseconds -gt 1000) { throw 'FileNotFoundException was retried' }

  $script:exhaustedAttempts = 0; $watch.Restart()
  try { Invoke-MoveWithRetry { $script:exhaustedAttempts++; throw [IO.IOException]::new('locked until exhausted') }; throw 'retry exhaustion was accepted' }
  catch { if ($_.Exception -isnot [IO.IOException] -or $_.Exception.Message -ne 'locked until exhausted') { throw } }
  if ($script:exhaustedAttempts -ne 10 -or $watch.ElapsedMilliseconds -lt 2500) { throw 'retry budget did not exhaust after ten attempts' }

  $marker = Join-Path $base 'v2-migrated.json'; $markerTemp = Join-Path $base 'marker-temp.json'; $markerBackup = Join-Path $base 'marker-backup.json'
  [IO.File]::WriteAllText($marker, 'old'); [IO.File]::WriteAllText($markerTemp, 'new'); $script:markerAttempts = 0
  Invoke-MoveWithRetry { $script:markerAttempts++; [IO.File]::Replace($markerTemp, $marker, $markerBackup) }
  try { throw [IO.IOException]::new('simulated backup cleanup failure') } catch { }
  if ($script:markerAttempts -ne 1 -or [IO.File]::ReadAllText($marker) -ne 'new') { throw 'marker cleanup retried a completed replacement' }
} finally { Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue }
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { encoding: "utf8", env: testEnv, timeout: 20000 });
    assert.equal(result.status, 0, `${executable} failed:\n${result.stdout}\n${result.stderr}`);
  }
});

async function bundle(ref, folder, { targetVersion, preload } = {}) {
  mkdirSync(folder, { recursive: true });
  if (ref !== "current") {
    const archive = join(folder, "source.tar");
    execFileSync("git", ["archive", "--format=tar", "-o", archive, ref, "packages", "tsconfig.base.json",
      ...(ref === beta4 ? ["skills/qbase-vault", "site/manifest.json", "site/skills/qbase-vault"] : [])]);
    execFileSync("tar", ["-xf", archive], { cwd: folder });
  }
  const version = targetVersion ?? (ref === beta4 ? "0.1.0-beta.4" :
    ref === beta3 ? "0.1.0-beta.3" : ref === "current" ? "0.1.0-beta.d1d" : ref === frozenPreviewRef ? "0.1.0-preview.d1d" : "0.1.0-preview." + ref);
  const source = ref === "current" ? process.cwd() : folder;
  await build({
    entryPoints: [join(source, "packages/runtime-node/src/cli.ts")],
    outfile: join(folder, "cli.mjs"), platform: "node", target: "node24", format: "esm", bundle: true, minify: true,
    alias: { "@qbase/core": join(source, "packages/core/src"), yaml: resolve("packages/runtime-node/node_modules/yaml") },
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' + (preload ? `import ${JSON.stringify(pathToFileURL(preload).href)};` : '') },
    define: { QBASE_BUNDLED: "true", QBASE_VERSION: JSON.stringify(version) },
  });
  return version;
}

test("historical updater migration, installer exclusion and live bidirectional channel changes", async t => {
  const root = realpathSync.native(mkdtempSync(join(win ? tmpdir() : "/tmp", "qb-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  await t.test("isolated migration fixtures", scope => migrate(scope, root));
});

async function migrate(t, root) {
  const objects = join(root, "objects");
  mkdirSync(objects);
  mkdirSync(join(root, "channels"));
  const platforms = new Set([platform, "win32-x64"]);
  for (const target of platforms) for (const part of ["node", "git"]) {
    const digest = base[target + "-" + part];
    const name = digest + (target === "win32-x64" ? ".zip" : ".tar.gz");
    const file = join(objects, name);
    const cache = resolve("build/preview/blobs", part, digest.slice(0, 2), name);
    if (existsSync(cache)) copyFileSync(cache, file);
    else execFileSync(win ? "curl.exe" : "curl", ["-fsS", "--connect-timeout", "10", "--max-time", "60", "--retry", "3", "https://dl-qbase.zgq.me/blobs/" + part + "/" + digest.slice(0, 2) + "/" + name, "-o", file], { timeout: 270000 });
    assert.equal(sha(file), digest);
  }
  const releases = {};
  async function buildRelease(ref, key = ref, options) {
    const dir = join(root, key);
    const version = await bundle(ref, dir, options);
    const archive = join(dir, "cli." + ext);
    execFileSync("tar", [win ? "-acf" : "-czf", archive, "cli.mjs"], { cwd: dir });
    const hash = sha(archive);
    copyFileSync(archive, join(objects, hash + "." + ext));
    releases[key] = { ...base, version, [platform + "-cli"]: hash };
  }
  for (const ref of [...refs, "8711f72", beta3, beta4, frozenPreviewRef, "current"]) await buildRelease(ref);
  const mock = join(root, "offline.mjs");
  writeFileSync(mock, `import {readFileSync,existsSync} from "node:fs";
    globalThis.fetch = async url => {
      if (url.includes("manifest.json")) return new Response(null, {status:503});
      if (url.includes("/channels/v2/") && !existsSync(new URL("." + new URL(url).pathname, import.meta.url))) return new Response(null,{status:404});
      return new Response(readFileSync(new URL("." + new URL(url).pathname, import.meta.url)));
    };`);
  function registerShutdown(scope, env) {
    const metadata = join(env.QBASE_DATA_HOME, "runtime/daemon.json");
    scope.after(async () => {
      // An update can replace both the original process and its installed CLI.
      if (existsSync(metadata)) {
        await runAsync(process.execPath, [join(root, "current/cli.mjs"), "daemon", "stop"], { env, timeout: 15000 });
      }
    });
  }

  async function startHistorical(scope, env, dir) {
    const runtime = join(env.QBASE_DATA_HOME, "runtime");
    if (!win) assert.ok(Buffer.byteLength(join(runtime, "daemon.sock")) <= 96);
    const metadata = join(runtime, "daemon.json");
    const node = join(dir, win ? "node.exe" : "bin/node");
    const args = ["--import", pathToFileURL(mock).href, join(dir, "cli.mjs"), "daemon"];
    registerShutdown(scope, env);
    const child = spawn(node, [...args, "start", "--foreground"], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.on("error", error => { stderr = error.message; });
    const closed = new Promise(resolve => child.once("close", resolve));
    scope.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill("SIGKILL");
        await Promise.race([closed, delay(3000, undefined, { ref: false })]);
      }
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
      if (existsSync(metadata)) {
        const info = read(metadata);
        assert.equal(info.pid, child.pid);
        // Historical status authenticates IPC health with the metadata token.
        const status = JSON.parse(execFileSync(node, [...args, "status", "--json"], { env, timeout: 5000 }));
        if (status.running && status.pid === child.pid && status.instance_id === info.instance_id) return;
      }
      await delay(50);
    }
    assert.fail(`Historical daemon failed readiness (exit=${child.exitCode}): ${stderr}`);
  }
  const publish = (ref, channel = "preview") => write(join(root, "channels", channel + ".json"), { ...releases[ref], channel });
  const installer = win ? "powershell.exe" : "sh";
  const args = win ? ["-NoProfile", "-File", resolve("site/install.ps1"), "-SourceDir", root, "-NoPath"] : [resolve("site/install.sh"), root];
  const historical = join(root, win ? "historical.ps1" : "historical.sh");
  writeFileSync(historical, execFileSync("git", ["show", "48c5b86:site/install." + (win ? "ps1" : "sh")]));
  function publishV2(refName = frozenPreviewRef, channel = "preview", skill) {
    // 冻结历史 CLI、本地服务与 Skill/状态基线，搭配当前 UI 测版本偏斜，未冻结历史 UI 构建。
    const ui = packUi();
    const refs = {};
    const store = (ref,bytes) => {
      const path = join(root,ref.path);
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,bytes);
    };
    store(ui.ref,ui.bytes);
    if (skill) store(skill.ref, skill.bytes);
    for (const part of ["node","git","cli"]) {
      const bytes = readFileSync(join(objects,releases[refName][platform+"-"+part]+"."+ext));
      refs[part] = reference(part,bytes,ext);
      store(refs[part],bytes);
    }
    const pointer = join(root,"channels/v2",channel+".json");
    mkdirSync(dirname(pointer),{recursive:true});
    write(pointer,{schema_version:2,channel,version:releases[refName].version,
      release_plan_id: skill ? "upgrade" : "first", published_at: new Date().toISOString(),
      components: { ui: ui.ref, platforms: { [platform]: refs }, skill: skill?.ref }});
    return pointer;
  }
  const historicalArgs = args.map(arg => arg.endsWith("install.sh") || arg.endsWith("install.ps1") ? historical : arg);
  await t.test("beta.3 ignores Skill-only plans and installs the public single file", () => {
    const home = join(root, "beta3");
    const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
    const managed = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
    const pointer = publishV2(beta3, "beta");
    execFileSync(installer, args, { env });
    const active = join(managed, readFileSync(join(managed, win ? "bin/qbase.cmd" : "bin/qbase"), "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0]);
    const remote = read(pointer);
    remote.release_plan_id = "skill-only";
    remote.components.skill = skillPackage(4).ref;
    write(pointer, remote);
    const offline = join(home, "offline.mjs");
    writeFileSync(offline, `import {readFileSync} from "node:fs";
      const files = ${JSON.stringify({
        "https://dl-qbase.zgq.me/channels/v2/beta.json": pointer,
        "https://qbase.zgq.me/manifest.json": resolve("site/manifest.json"),
        "https://qbase.zgq.me/skills/qbase-vault/SKILL.md": resolve("site/skills/qbase-vault/SKILL.md"),
      })};
      globalThis.fetch = async url => new Response(readFileSync(files[url]));`);
    const run = (...params) => execFileSync(process.execPath, ["--import", pathToFileURL(offline).href, join(active, "cli.mjs"), ...params], { env, encoding: "utf8" });
    const check = () => JSON.parse(run("update", "check", "--json"));
    const report = check();
    assert.equal(report.needsUpdate, false);
    assert.equal(report.skillSha256, sha("site/skills/qbase-vault/SKILL.md"));
    run("skill", "install", "--dir", join(home, "skills"));
    assert.deepEqual(readFileSync(join(home, "skills/qbase-vault/SKILL.md")), readFileSync("site/skills/qbase-vault/SKILL.md"));
    remote.version = "0.1.0-beta.4";
    write(pointer, remote);
    assert.equal(check().needsUpdate, true);
  });
  await t.test("frozen beta.3 upgrades in place with a live daemon, vault and v1 Skill receipts", scope =>
    upgradeBeta(scope, beta3, "0.1.0-beta.3", "0.1.0-beta.4"));
  await t.test("frozen beta.4 upgrades with a live daemon, seen versions and v1/v2 Skill receipts", scope =>
    upgradeBeta(scope, beta4, "0.1.0-beta.4", "0.1.0-beta.5"));

  async function upgradeBeta(scope, ref, from, version) {
    const home = join(root, ref === beta4 ? "b4" : "b3");
    const data = join(home, "data");
    const vault = join(home, "vault");
    const managed = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
    const launcher = join(managed, win ? "bin/qbase.cmd" : "bin/qbase");
    const active = () => join(managed, readFileSync(launcher, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0]);
    const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: data,
      CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), AGY_HOME: join(home, "agy"),
      PI_CODING_AGENT_DIR: join(home, "pi"), DSH_HOME: join(home, "dsh"), WORKBUDDY_HOME: join(home, "workbuddy") };
    // The public beta installer shipped after 670b7b9, whose scripts still select preview.
    const frozen = join(root, ref);
    const initialSkill = ref === beta4
      ? packSkill({ dir: join(frozen, "skills/qbase-vault"), channel: "beta", version: from })
      : undefined;
    publishV2(ref, "beta", initialSkill);
    execFileSync(installer, args, { env });
    const runtime = part => join(managed, "runtime", part + "." + base[platform + "-" + part]);
    const node = join(runtime("node"), win ? "node.exe" : "bin/node");
    const git = join(runtime("git"), "git/bin", win ? "git.exe" : "git");
    const runtimeState = () => [node, git].map(file => [statSync(file).ino, sha(file)]);
    const originalRuntime = runtimeState();
    const offline = join(root, "beta-offline.mjs");
    const siteRoot = ref === beta4 ? frozen : process.cwd();
    writeFileSync(offline, `import { readFileSync } from "node:fs";
      const site = ${JSON.stringify({
        "/manifest.json": join(siteRoot, "site/manifest.json"),
        "/skills/qbase-vault/SKILL.md": join(siteRoot, "site/skills/qbase-vault/SKILL.md"),
      })};
      globalThis.fetch = async url => {
        const { origin, pathname } = new URL(url);
        if (origin === "https://qbase.zgq.me" && site[pathname]) return new Response(readFileSync(site[pathname]));
        if (origin === "https://dl-qbase.zgq.me" && /^\\/(channels\\/v2|blobs)\\//.test(pathname))
          return new Response(readFileSync(new URL("." + pathname, import.meta.url)));
        throw Error("Unexpected offline URL: " + url);
      };`);
    env.NODE_OPTIONS = "--import=" + pathToFileURL(offline).href;
    const cli = (...params) => execFileSync(node, [join(active(), "cli.mjs"), ...params],
      { env, cwd: vault, encoding: "utf8" });
    const json = (...params) => JSON.parse(cli(...params, "--json"));
    mkdirSync(vault);
    assert.equal(cli("--version").trim(), "qbase " + from);
    cli("init", ".", "--name", "Migration");
    const note = join(vault, "inbox/upgrade.md");
    mkdirSync(dirname(note), { recursive: true });
    const body = Buffer.from("# Before upgrade\n\n保留笔记正文。\n");
    writeFileSync(note, body);
    assert.equal(json("snapshot", "save", "-m", "before-upgrade").backups[0].status, "synced");
    const history = json("snapshot", "log");
    assert.equal(history[0].message, "before-upgrade");
    const backups = join(data, "backups");
    const mirror = join(backups, readdirSync(backups)[0], "repo.git");
    const mirrorHead = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: mirror, env, encoding: "utf8" }).trim();
    const head = mirrorHead();
    assert.ok(head.startsWith(history[0].commit));
    const preferences = join(data, "preferences.json");
    write(preferences, { schema_version: 1, theme: "dark", autoCheckUpdates: true, preferredAiLauncher: "codex" });
    const config = join(vault, ".qbase/local/backup.yaml");
    const manifest = join(dirname(mirror), "backup-manifest.json");
    assert.equal(read(manifest).schema_version, 1);
    const preserved = [config, manifest, preferences];
    function install(target, baseDir, schema) {
      // beta.4 writes v2 even for site installs. Recreate inherited v1 receipts with the frozen beta.3 writer.
      const params = ["skill", "install", "--target", target];
      if (schema === 1 && ref === beta4) execFileSync(node, [join(root, beta3, "cli.mjs"), ...params], { env, cwd: vault });
      else cli(...params);
      const dir = join(baseDir, "skills/qbase-vault");
      const file = join(dir, "SKILL.md");
      const receipt = join(data, "skills", createHash("sha256").update(file).digest("hex"));
      if (schema === 1) {
        assert.equal(readFileSync(receipt, "utf8"), sha(file));
      } else {
        const record = read(receipt);
        assert.equal(record.schema_version, 2);
        assert.equal(record.skill_version, from);
        assert.equal(record.manifest_sha256, initialSkill.ref.manifest_sha256);
        for (const item of record.files) assert.equal(sha(join(dir, item.path)), item.sha256);
      }
      return { target, dir, file, receipt };
    }
    const clean = [install("codex", env.CODEX_HOME, 1)];
    const edited = [install("claude", env.CLAUDE_CONFIG_DIR, 1)];
    if (initialSkill) {
      clean.push(install("pi", env.PI_CODING_AGENT_DIR, 2));
      edited.push(install("dsh", env.DSH_HOME, 2));
    }
    for (const { file, receipt } of edited) {
      writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("\r\nlocal edit\r\n")]));
      preserved.push(file, receipt);
    }

    async function session(version) {
      const status = json("daemon", "status");
      assert.equal(status.running, true);
      assert.equal(status.channel, "beta");
      assert.equal(status.daemon_version, version);
      const { origin, hash } = new URL(cli("ui", "--no-open").trim());
      const exchange = await fetch(origin + "/v1/auth/exchange", {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket: hash.slice(8) }),
      });
      assert.equal(exchange.status, 200);
      const { session_token } = (await exchange.json()).data;
      const get = async path => {
        const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + session_token } });
        assert.equal(response.status, 200, path);
        return (await response.json()).data;
      };
      const health = await get("/v1/health");
      assert.equal(health.instance_id, status.instance_id);
      assert.equal(health.daemon_version, version);
      const vaults = await get("/v1/vaults");
      assert.equal(vaults.length, 1);
      assert.equal(vaults[0].status, "ready");
      assert.equal(vaults[0].name, "Migration");
      if (ref === beta4 && version === from) {
        const response = await fetch(origin + "/v1/update/version-notice", {
          method: "POST", headers: { Authorization: "Bearer " + session_token, "Content-Type": "application/json" },
          body: JSON.stringify({ guiVersion: from }),
        });
        assert.equal(response.status, 200);
        const seen = join(data, "runtime/seen-versions.json");
        assert.deepEqual(read(seen), { schema_version: 1, channel: "beta", service_version: from, gui_version: from, gui_channel: "beta" });
        preserved.push(seen);
      }
      return { status, vaults, get };
    }

    registerShutdown(scope, env);
    try {
      cli("daemon", "start");
      const before = await session(from);
      const unchanged = preserved.map(path => [path, readFileSync(path)]);
      const pending = clean.flatMap(({ file, receipt }) => [file, receipt]).map(path => [path, readFileSync(path)]);
      const dir = join(home, "package");
      mkdirSync(join(dir, "references"), { recursive: true });
      for (const name of ["SKILL.md", "skill.json"]) copyFileSync(join("skills/qbase-vault", name), join(dir, name));
      writeFileSync(join(dir, "references/upgrade.md"), "# Upgrade\n");
      const skill = packSkill({ dir, channel: "beta", version });
      // The updater drops NODE_OPTIONS. Import the offline transport in the new
      // entry point so the replacement daemon cannot contact the public channel.
      await buildRelease("current", "upgrade", { targetVersion: version, preload: offline });
      publishV2("upgrade", "beta", skill);
      const result = json("update");
      assert.equal(result.updated, true);
      assert.equal(result.daemonRestarted, true);
      const log = readFileSync(join(data, "runtime/logs/daemon.log"), "utf8");
      const stages = [...log.matchAll(/\[daemon\.update\] stage stage=(\d+)\/7/g)].map(match => Number(match[1]));
      assert.deepEqual([...new Set(stages)], [1, 2, 3, 4, 5, 6, 7]);
      assert.match(log, /\[daemon\.update\] stop stopped=true drained=true/);
      assert.equal(read(join(managed, "update-state.json")).state, "committed");
      assert.equal(sha(join(active(), "cli.mjs")), sha(join(root, "upgrade/cli.mjs")));
      const release = read(join(active(), "release.json"));
      for (const part of ["node", "git"]) assert.equal(release[platform + "-" + part], base[platform + "-" + part]);
      assert.deepEqual(runtimeState(), originalRuntime);
      assert.equal(cli("--version").trim(), "qbase " + version);
      const after = await session(version);
      for (const [path, bytes] of [...unchanged, ...pending]) assert.deepEqual(readFileSync(path), bytes, path);
      assert.equal(after.status.install_id, before.status.install_id);
      for (const key of ["pid", "release_id", "instance_id"]) assert.notEqual(after.status[key], before.status[key]);
      assert.deepEqual(after.vaults, before.vaults);
      assert.deepEqual(readFileSync(note), body);
      assert.deepEqual(json("snapshot", "log"), history);
      assert.equal(mirrorHead(), head);
      assert.deepEqual(execFileSync("git", ["show", "HEAD:inbox/upgrade.md"], { cwd: mirror, env }), body);

      const passive = await after.get("/v1/update/check?mode=passive");
      assert.deepEqual(Object.keys(passive).sort(), ["checkedAt", "report", "status"]);
      assert.equal(passive.status, "checked");
      assert.ok(passive.checkedAt);
      assert.equal(passive.report.skillUpdate.status, "update_available");
      assert.equal(passive.report.skillUpdate.latestVersion, version);
      assert.ok(passive.report.skillUpdate.outdatedClients.includes("codex"));
      const { results } = json("skill", "update", "--all");
      for (const copy of clean) {
        assert.equal(results.find(r => r.target === copy.target)?.status, "updated");
        const receipt = read(copy.receipt);
        assert.equal(receipt.schema_version, 2);
        assert.equal(receipt.skill_version, version);
        assert.equal(receipt.entry_sha256, skill.ref.entry_sha256);
        assert.equal(receipt.manifest_sha256, skill.ref.manifest_sha256);
        assert.deepEqual(receipt.files, JSON.parse(skill.manifestBytes).files);
        for (const file of receipt.files) assert.equal(sha(join(copy.dir, file.path)), file.sha256);
      }
      for (const copy of edited) {
        assert.equal(results.find(r => r.target === copy.target)?.status, "skipped");
        assert.ok(!existsSync(join(copy.dir, "references")));
      }
      for (const [path, bytes] of unchanged) assert.deepEqual(readFileSync(path), bytes, path);
    } finally {
      cli("daemon", "stop");
      assert.equal(json("daemon", "status").running, false);
    }
  }
  await t.test("current first install negotiates and removes a pure shared runtime layout", async scope => {
    const home = join(root, "shared-first-install");
    const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
    const managed = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
    const launcher = win ? join(managed, "bin/qbase.cmd") : join(home, ".local/bin/qbase");
    const internal = join(managed, "bin/qbase");
    publishV2("current", "beta");
    execFileSync(installer, args, { env });
    const migration = read(join(managed, "v2-migrated.json"));
    assert.equal(migration.release_plan_id, "first");
    const activeName = readFileSync(win ? launcher : internal, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0];
    const active = join(managed, activeName);
    const receipt = read(join(active, "release.json"));
    const v2Receipt = read(join(active, "release-v2.json"));
    assert.equal(v2Receipt.schema_version, 2);
    assert.equal(v2Receipt.release_plan_id, "first");
    assert.ok(existsSync(join(active, "ui/ui-manifest.json")));
    const node = win ? join(managed, "runtime", `node.${receipt[platform + "-node"]}`, "node.exe")
      : join(managed, "runtime", `node.${receipt[platform + "-node"]}`, "bin/node");
    const verifyUi = execFileSync(node, [join(active, "cli.mjs"), "--verify-ui"], { env, encoding: "utf8" });
    assert.equal(JSON.parse(verifyUi).ui_mode, "full");
    const nodeHash = receipt[platform + "-node"];
    const gitHash = receipt[platform + "-git"];
    assert.ok(existsSync(join(managed, "runtime", `node.${nodeHash}`)));
    assert.ok(existsSync(join(managed, "runtime", `git.${gitHash}`)));
    const capabilities = JSON.parse(execFileSync(node, [join(active, "cli.mjs"), "--distribution-capabilities"], { env, encoding: "utf8" }));
    assert.equal(capabilities.shared_runtime_v1, true);
    for (const path of [join(active, "bin/node"), join(active, "node.exe"), join(active, "git")]) assert.ok(!existsSync(path), path);
    if (win) {
      assert.ok(readFileSync(launcher).byteLength < 85);
      assert.equal(readFileSync(launcher, "utf8"), `@"%~dp0..\\${activeName}\\run.cmd" %*\r\n`);
      assert.equal(readFileSync(join(active, "run.cmd"), "utf8"),
        `@"%~dp0..\\runtime\\node.${nodeHash}\\node.exe" "%~dp0cli.mjs" %*\r\n`);
    } else {
      assert.equal(readFileSync(internal, "utf8"), `#!/bin/sh\n# qbase-managed\nroot="$HOME/.local/share/qbase/managed"\nexec "$root/runtime/node.${nodeHash}/bin/node" "$root/${activeName}/cli.mjs" "$@"\n`);
      assert.equal(readFileSync(launcher, "utf8"), '#!/bin/sh\n# qbase-managed-forwarder\nexec "$HOME/.local/share/qbase/managed/bin/qbase" "$@"\n');
    }
    const markerPath = join(managed, "v2-migrated.json");
    const markerBytes = readFileSync(markerPath);
    const rerun = spawnSync(installer, args, { env, encoding: "utf8" });
    assert.ifError(rerun.error);
    assert.notEqual(rerun.status, 0, rerun.stdout + rerun.stderr);
    assert.match(rerun.stderr, /Managed installation detected/);
    assert.deepEqual(readFileSync(markerPath), markerBytes);
    const removeArgs = win ? ["-NoProfile", "-File", resolve("site/install.ps1"), "-Uninstall"] : [resolve("site/install.sh"), "--uninstall"];
    let uninstallEnv = env;
    let uninstallInstaller = installer;
    if (win) {
      const systemRoot = process.env.SystemRoot || "C:\\Windows";
      uninstallEnv = { ...env, Path: join(systemRoot, "System32"), PATH: join(systemRoot, "System32") };
      uninstallInstaller = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    } else {
      const tools = join(home, "no-path-node");
      mkdirSync(tools);
      for (const command of ["uname", "perl", "dirname", "mkdir", "rm"]) {
        const source = process.env.PATH.split(":").map(path => join(path, command)).find(path => existsSync(path));
        assert.ok(source, `missing uninstall helper ${command}`);
        symlinkSync(source, join(tools, command));
      }
      uninstallEnv = { ...env, PATH: tools };
      uninstallInstaller = "/bin/sh";
    }
    const previewReceipt = { ...receipt, channel: "preview", version: "0.1.0-beta.2" };
    write(join(active, "release.json"), previewReceipt);
    write(join(active, "install.json"), { ...read(join(active, "install.json")), channel: "preview" });
    write(join(active, "release-v2.json"), { ...v2Receipt, channel: "preview", version: "0.1.0-beta.2" });
    execFileSync(uninstallInstaller, removeArgs, { env: uninstallEnv, timeout: 30000 });
    assert.ok(!existsSync(managed));
    execFileSync(installer, args, { env });
    const reinstalled = join(managed, readFileSync(win ? launcher : internal, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0]);
    assert.equal(read(join(reinstalled, "install.json")).channel, "beta");
    assert.equal(read(join(reinstalled, "release.json")).channel, "beta");
  });
  await t.test("beta cutover rejects in-place preview update, uninstalls cleanly, and switches beta <-> canary live", async scope => {
    const home = join(root, "beta-cutover");
    const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
    const managed = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
    const launcher = win ? join(managed, "bin/qbase.cmd") : join(home, ".local/bin/qbase");
    const internal = join(managed, "bin/qbase");
    const active = () => join(managed, readFileSync(win ? launcher : internal, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0]);
    const invoke = (dir, ...command) => {
      const receipt = read(join(dir, "release.json"));
      const node = join(managed, "runtime", `node.${receipt[platform + "-node"]}`, win ? "node.exe" : "bin/node");
      return execFileSync(node, ["--import", pathToFileURL(mock).href, join(dir, "cli.mjs"), ...command], {
        env, encoding: "utf8", stdio: "pipe", timeout: 90000,
      });
    };
    const cli = (...command) => invoke(active(), ...command);
    const keep = ["data/backups/snapshot", "data/runtime/registry.yaml", "vault/wiki/note.md",
      ".agents/skills/qbase-vault/SKILL.md", "data/preferences.json"].map(name => join(home, name));
    for (const file of keep) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "keep");
    }
    // 1) Install frozen v0.1.0-beta.2 (preview channel) via frozen d21a38e preview installer.
    const frozenPreviewInstaller = join(root, win ? "install-preview-frozen.ps1" : "install-preview-frozen.sh");
    writeFileSync(frozenPreviewInstaller, execFileSync("git", ["show", `${frozenPreviewRef}:site/install.${win ? "ps1" : "sh"}`]), { mode: 0o755 });
    const previewArgs = win ? ["-NoProfile", "-File", frozenPreviewInstaller, "-SourceDir", root, "-NoPath"] : [frozenPreviewInstaller, root];
    const previewPtr = publishV2(frozenPreviewRef, "preview");
    scope.after(() => rmSync(previewPtr, { force: true }));
    execFileSync(installer, previewArgs, { env });
    const oldActive = active();
    assert.equal(read(join(oldActive, "install.json")).channel, "preview");
    // 2) Old preview updater must reject the new beta three-track capability set instead of upgrading silently.
    publishV2("current", "preview");
    assert.throws(() => cli("update", "--json"), /update-capabilities|capability/);
    assert.equal(active(), oldActive);
    // 3) Clean uninstall removes preview-receipt managed root while preserving user data.
    const removeArgs = win ? ["-NoProfile", "-File", resolve("site/install.ps1"), "-Uninstall"] : [resolve("site/install.sh"), "--uninstall"];
    execFileSync(installer, removeArgs, { env, timeout: 30000 });
    assert.ok(!existsSync(managed));
    for (const file of keep) assert.equal(readFileSync(file, "utf8"), "keep");
    // 4) Install current CLI onto beta channel via current site installer and test live beta <-> canary switching.
    const betaPtr = publishV2("current", "beta");
    const canaryPtr = publishV2("current", "canary");
    scope.after(() => { rmSync(betaPtr, { force: true }); rmSync(canaryPtr, { force: true }); });
    execFileSync(installer, args, { env });
    assert.equal(read(join(active(), "install.json")).channel, "beta");
    assert.equal(read(join(active(), "release.json")).channel, "beta");
    assert.deepEqual(JSON.parse(cli("--update-capabilities")), ["stable", "beta", "canary"]);
    registerShutdown(scope, env);
    cli("daemon", "start");
    try {
      const status = () => JSON.parse(cli("daemon", "status", "--json"));
      let before = status();
      assert.equal(before.channel, "beta");
      for (const targetChannel of ["canary", "beta"]) {
        const previous = active();
        if (targetChannel === "beta") {
          publishV2("a98d963", "beta");
          assert.throws(() => cli("update", "--channel", "beta"), /update-capabilities|capability/);
          assert.equal(active(), previous);
          publishV2("current", "beta");
        }
        const res = JSON.parse(cli("update", "--channel", targetChannel, "--json"));
        assert.equal(res.updated, true);
        assert.equal(res.daemonRestarted, true);
        assert.equal(read(join(active(), "install.json")).channel, targetChannel);
        const after = status();
        assert.equal(after.channel, targetChannel);
        assert.equal(after.install_id, before.install_id);
        assert.notEqual(after.release_id, before.release_id);
        assert.notEqual(after.instance_id, before.instance_id);
        before = after;
      }
    } finally {
      cli("daemon", "stop");
    }
    execFileSync(installer, removeArgs, { env, timeout: 30000 });
    assert.ok(!existsSync(managed));
    for (const file of keep) assert.equal(readFileSync(file, "utf8"), "keep");
  });
  for (const currentInstaller of [false]) {
    await t.test(`48c5b86 via ${currentInstaller ? "current" : "historical"} installer upgrades twice with v2 online`, async scope => {
      const home = join(root, currentInstaller ? "pages" : "legacy");
      const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
      const managed = join(home, win ? (currentInstaller ? "Programs/qbase/managed" : "qbase/preview") : join(".local/share/qbase", currentInstaller ? "managed" : "preview"));
      const launcher = win ? join(managed, "bin/qbase.cmd") : join(home, ".local/bin/qbase");
      const run = (...command) => execFileSync(win ? "cmd.exe" : launcher,
        win ? ["/d", "/c", "call", launcher, ...command] : command,
        { env: { ...env, NODE_OPTIONS: "--import=" + pathToFileURL(mock).href }, encoding: "utf8", timeout: 90000 });
      publish("48c5b86");
      execFileSync(installer, historicalArgs, { env });
      if (!win) {
        assert.match(readFileSync(launcher, "utf8"), /^# qbase-preview$/m);
        assert.ok(!existsSync(join(managed, "bin/qbase")));
        const release = readFileSync(launcher, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0];
        await startHistorical(scope, env, join(managed, release));
        await runAsync(launcher, ["daemon", "stop"], { env, timeout: 15000 });
      }
      const pointer = publishV2(frozenPreviewRef, "preview");
      scope.after(() => rmSync(pointer, { force: true }));
      write(join(root, "channels/preview.json"), { ...releases[frozenPreviewRef], release_plan_id: "first" });
      const marker = join(managed, "v2-migrated.json");
      assert.equal(JSON.parse(run("update", "--json")).updated, true);
      assert.ok(!existsSync(marker));
      assert.equal(JSON.parse(run("update", "--json")).updated, true);
      assert.equal(read(marker).release_plan_id, "first");
      const active = join(managed, read(marker).release);
      assert.ok(existsSync(join(active, "release.json")));
      assert.equal(existsSync(join(active, "preview.json")), !currentInstaller);
      assert.equal(JSON.parse(run("--distribution-capabilities")).managed_layout, true);
      const reverse = publishV2("8711f72", "canary");
      scope.after(() => rmSync(reverse, { force: true }));
      if (currentInstaller && !win) {
        // Interrupt the actual updater after atomic rename, never synthesize the journal.
        const crash = join(root, "interrupt.mjs");
        writeFileSync(crash, `import fs from "node:fs/promises";
          import { syncBuiltinESMExports } from "node:module";
          const rename = fs.rename;
          fs.rename = async (from, to) => {
            await rename(from, to);
            if (process.env.STOP_AT === "swapping" && to.endsWith("/bin/qbase")) process.exit(86);
            if (process.env.STOP_AT === "verifying" && to.endsWith("/update-state.json") &&
                JSON.parse(await fs.readFile(to)).state === "verifying") process.exit(86);
          };
          syncBuiltinESMExports();`);
        const journal = join(managed, "update-state.json");
        registerShutdown(scope, env);
        for (const phase of ["verifying", "swapping"]) {
          if (phase === "verifying") run("daemon", "start");
          const interrupted = spawnSync(launcher, ["update", "--channel", "canary", "--json"], {
            env: { ...env, STOP_AT: phase, NODE_OPTIONS: "--import=" + pathToFileURL(mock).href + " --import=" + pathToFileURL(crash).href },
            encoding: "utf8", timeout: 90000,
          });
          assert.equal(interrupted.status, 86, interrupted.stderr);
          assert.equal(read(journal).state, phase);
          assert.match(read(journal).previous_launcher, /^# qbase-preview$/m);
          assert.equal(JSON.parse(run("--distribution-capabilities")).managed_layout, undefined);
          if (phase === "verifying") {
            assert.throws(() => run("update", "--json"), /Previous release restored/);
            assert.equal(read(journal).state, "rolled_back");
            assert.equal(JSON.parse(run("--distribution-capabilities")).managed_layout, true);
            assert.equal(JSON.parse(run("daemon", "status", "--json")).running, true);
            run("daemon", "stop");
          } else {
            assert.equal(JSON.parse(run("update", "--json")).updated, false);
            assert.equal(read(journal).state, "committed");
          }
        }
      } else {
        assert.equal(JSON.parse(run("update", "--channel", "canary", "--json")).updated, true);
      }
      const previous = join(managed, read(marker).release);
      assert.ok(existsSync(join(previous, "preview.json")));
      assert.equal(JSON.parse(run("--distribution-capabilities")).managed_layout, undefined);
      assert.equal(JSON.parse(run("--verify-ui")).ui_mode, "full");
      if (!win) assert.match(readFileSync(join(managed, "bin/qbase"), "utf8"), /^# qbase-preview$/m);
      assert.equal(JSON.parse(run("update", "check", "--json")).needsUpdate, false);
      registerShutdown(scope, env);
      run("daemon", "start");
      try {
        assert.equal(JSON.parse(run("daemon", "status", "--json")).running, true);
      } finally {
        run("daemon", "stop");
      }
      assert.equal(JSON.parse(run("update", "--channel", "preview", "--json")).updated, true);
      assert.equal(JSON.parse(run("--distribution-capabilities")).managed_layout, true);
      const foreign = join(managed, read(marker).release, "notes.md");
      writeFileSync(foreign, "private");
      const uninstall = win ? [...args.slice(0, 3), "-Uninstall"] : [args[0], "--uninstall"];
      assert.notEqual(spawnSync(installer, uninstall, { env }).status, 0);
      assert.equal(readFileSync(foreign, "utf8"), "private");
      rmSync(foreign);
      if (!win) assert.match(readFileSync(launcher, "utf8"), currentInstaller ? /^# qbase-managed-forwarder$/m : /^# qbase-preview-forwarder$/m);
      assert.equal(run("--version").trim(), "qbase " + releases[frozenPreviewRef].version);
      JSON.parse(run("vault", "list", "--json"));
      assert.equal(JSON.parse(run("--verify-ui")).ui_mode, "full");
      execFileSync(installer, uninstall, { env });
      assert.ok(!existsSync(launcher) && !existsSync(managed));
      rmSync(pointer);
    });
  }
  for (const ref of refs) {
    await t.test(`migration from ${ref}`, scope => migrateRef(scope, ref));
  }

  async function migrateRef(scope, ref) {
    const home = join(root, "home " + ref);
    const env = { ...testEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
    let managed = join(home, win ? "qbase/preview" : ".local/share/qbase/preview");
    let launcher = win ? join(managed, "bin/qbase.cmd") : join(home, ".local/bin/qbase");
    const active = () => join(managed, readFileSync(existsSync(join(managed, "bin/qbase")) ? join(managed, "bin/qbase") : launcher, "utf8").match(/release\.[a-zA-Z0-9_-]+/)[0]);
    const assertWindowsLauncher = () => {
      if (!win) return;
      const dir = active();
      const release = basename(dir);
      const receipt = existsSync(join(dir, "release.json")) ? join(dir, "release.json") : join(dir, "preview.json");
      const nodeHash = read(receipt)[platform + "-node"];
      const text = readFileSync(launcher, "utf8");
      const embedded = `@"%~dp0..\\${release}\\node.exe" "%~dp0..\\${release}\\cli.mjs" %*\r\n`;
      const shared = `@"%~dp0..\\${release}\\run.cmd" %*\r\n`;
      if (text === embedded) return;
      assert.equal(text, shared);
      assert.equal(readFileSync(join(dir, "run.cmd"), "utf8"),
        `@"%~dp0..\\runtime\\node.${nodeHash}\\node.exe" "%~dp0cli.mjs" %*\r\n`);
    };
    const invoke = (dir, ...command) => {
      let node = join(dir, win ? "node.exe" : "bin/node");
      if (!existsSync(node)) {
        const receipt = existsSync(join(dir, "release.json")) ? join(dir, "release.json") : join(dir, "preview.json");
        const hash = read(receipt)[platform + "-node"];
        if (/^[a-f0-9]{64}$/.test(hash)) node = join(dirname(dir), "runtime", `node.${hash}`, win ? "node.exe" : "bin/node");
      }
      return execFileSync(node, ["--import", pathToFileURL(mock).href, join(dir, "cli.mjs"), ...command], {
        env, encoding: "utf8", stdio: "pipe", timeout: 90000,
      });
    };
    const cli = (...command) => invoke(active(), ...command);
    const startBackground = () => {
      registerShutdown(scope, env);
      cli("daemon", "start");
    };
    publish(ref);
    execFileSync(installer, historicalArgs, { env });
    assertWindowsLauncher();
    const old = active();
    assert.match(cli("--version"), new RegExp(ref));
    if (ref === "48c5b86") assert.equal(read(join(old,"install.json")).channel,"preview");
    else if (ref !== "a98d963") rmSync(join(old, "install.json"));
    else write(join(old, "install.json"), { schema_version: 1, install_kind: "managed", install_root: managed });
    publish(frozenPreviewRef);
    if (ref === "c889898") {
      assert.match(spawnSync(installer, args, { env, encoding: "utf8" }).stderr, /-uninstall/i);
      execFileSync(installer, win ? [...args.slice(0, 3), "-Uninstall"] : [args[0], "--uninstall"], { env });
      assert.ok(!existsSync(managed));
      managed = join(home, win ? "Programs/qbase/managed" : ".local/share/qbase/managed");
      if (win) launcher = join(managed, "bin/qbase.cmd");
      const v2Pointer = publishV2("current", "beta");
      scope.after(() => rmSync(v2Pointer, { force: true }));
      execFileSync(installer, args, { env });
    } else {
      assert.match(spawnSync(installer, args, { env, encoding: "utf8", timeout: 30000 }).stderr, /qbase update/);
      if (ref === "48c5b86") await startHistorical(scope, env, old);
      else startBackground();
      if (ref === "b69c2fd") cli("daemon", "stop");
      // Keep the event loop free to reap the foreground PID while the updater waits for exit.
      const update = await runAsync(join(old, win ? "node.exe" : "bin/node"),
        ["--import", pathToFileURL(mock).href, join(old, "cli.mjs"), "update", "--json"], { env, timeout: 90000 });
      assert.equal(JSON.parse(update.stdout).updated, true);
      assert.equal(existsSync(join(active(), "install.json")), ref === "a98d963" || ref === "48c5b86");
    }
    assert.match(cli("--version"), ref === "c889898" ? /beta\.d1d/ : /preview\.d1d/);
    const report = JSON.parse(cli("update", "check", "--json"));
    assert.equal(report.needsUpdate, false, JSON.stringify(report));
    assert.match(spawnSync(installer, args, { env, encoding: "utf8", timeout: 30000 }).stderr, /qbase update/);
    if (ref === "48c5b86") {
      try {
        const bridge = active();
        assert.deepEqual(JSON.parse(cli("--distribution-capabilities")).manifest_versions,[1,2]);
        assert.equal(JSON.parse(cli("update","--json")).updated,false);
        if (!win) {
          assert.match(readFileSync(launcher,"utf8"), /# qbase-preview-forwarder/);
          const internal = join(managed,"bin/qbase");
          const legacy = readFileSync(internal);
          writeFileSync(launcher,legacy); // interrupted between Phase 1 writes
          assert.equal(JSON.parse(cli("update","--json")).updated,false);
          assert.match(readFileSync(launcher,"utf8"), /# qbase-preview-forwarder/);
          writeFileSync(internal,"corrupt");
          assert.throws(()=>invoke(bridge,"update"),/launcher/i);
          writeFileSync(internal,legacy);
        }
        const pointer = publishV2();
        assert.equal(JSON.parse(cli("update","--json")).updated,true);
        assert.notEqual(active(),bridge);
        assert.equal(JSON.parse(cli("--verify-ui")).ui_mode,"full");
        const first = active();
        rmSync(pointer);
        assert.throws(()=>invoke(bridge,"update","check"),/404/);
        publishV2();
        const file = join(first,"ui/ui-manifest.json");
        const manifest = read(file);
        const js = manifest.files.find(f=>f.path.endsWith(".js"));
        const asset = join(first,"ui",js.path);
        writeFileSync(asset,Buffer.concat([readFileSync(asset),Buffer.from(" ")]));
        js.size++;
        js.sha256 = sha(asset);
        write(file,manifest);
        assert.equal(JSON.parse(cli("update","check","--json")).needsUpdate,true);
        assert.equal(JSON.parse(cli("update","--json")).updated,true);
        assert.notEqual(active(),first);
        assert.equal(existsSync(first),true);
        assert.equal(existsSync(bridge),false);
        rmSync(pointer);
        assert.throws(()=>cli("update","check"),/404/);
      } finally { cli("daemon","stop"); }
      return;
    }
    if (ref === "c889898") {
      // Same-version component refresh: both check and update must notice a changed Git receipt.
      const path = join(active(), "release.json");
      const gitHash = "0".repeat(64);
      write(path, { ...read(path), [platform + "-git"]: gitHash });
      const v2Path = join(active(), "release-v2.json");
      write(v2Path, { ...read(v2Path), git: gitHash });
      const report = JSON.parse(cli("update", "check", "--json"));
      assert.equal(report.needsUpdate, true);
      assert.equal(report.components.git, "different");
      assert.equal(JSON.parse(cli("update", "--json")).updated, true);
      assert.equal(read(join(active(), "release.json"))[platform + "-git"], base[platform + "-git"]);
      const uninstall = win ? [...args.slice(0, 3), "-Uninstall"] : [args[0], "--uninstall"];
      const runInstaller = argv => spawnSync(installer, argv, { env, encoding: "utf8", timeout: 30000 });
      const remove = () => {
        const result = runInstaller(uninstall);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(!existsSync(launcher) && !existsSync(managed));
      };
      const runtime = join(env.QBASE_DATA_HOME, "runtime");
      startBackground();
      assert.ok(existsSync(join(runtime, "daemon.json")));
      const keep = ["data/backups/snapshot", "data/runtime/registry.yaml", "vault/wiki/note.md",
        ".agents/skills/qbase-vault/SKILL.md", "data/config", "data/preferences.json"].map(name => join(home, name));
      for (const file of keep) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "keep");
      }
      remove();
      assert.ok(!existsSync(join(runtime, "daemon.json")));
      mkdirSync(join(managed, "cache"), { recursive: true });
      execFileSync(installer, args, { env });
      assert.match(cli("--version"), /beta\.d1d/);

      if (win) {
        const alias = join(home, "redirect");
        const nested = join(managed, "data");
        const backup = join(nested, "backups", "snapshot");
        mkdirSync(dirname(backup), { recursive: true });
        writeFileSync(backup, "protected");
        symlinkSync(managed, alias, "junction");
        for (const data of [nested, alias, join(alias, "data")]) {
          const result = spawnSync(installer, uninstall, {
            env: { ...env, QBASE_DATA_HOME: data }, encoding: "utf8", timeout: 30000,
          });
          assert.match(result.stderr, /data home/i);
          assert.equal(readFileSync(backup, "utf8"), "protected");
          assert.ok(existsSync(launcher));
        }
        rmSync(alias);
        rmSync(nested, { recursive: true });
      }
      const original = readFileSync(launcher);
      if (!win) {
        // Desktop-first installs can coexist with an unrelated executable on PATH.
        const unrelated = '#!/bin/sh\ntouch "$HOME/external-invoked"\n';
        writeFileSync(launcher, unrelated);
        startBackground();
        const info = join(runtime, "daemon.json");
        assert.ok(existsSync(info));
        const result = runInstaller(uninstall);
        if (result.status !== 0) cli("daemon", "stop");
        assert.equal(result.status, 0, result.stderr);
        assert.ok(!existsSync(info) && !existsSync(managed));
        assert.ok(!existsSync(join(home, "external-invoked")));
        assert.equal(readFileSync(launcher, "utf8"), unrelated);
        // Without an internal launcher, both installation and legacy removal must refuse.
        assert.ok(runInstaller(args).status > 0);
      }
      writeFileSync(launcher, "custom");
      assert.ok(runInstaller(uninstall).status > 0);
      assert.equal(readFileSync(launcher, "utf8"), "custom");
      if (!win) {
        rmSync(launcher);
        const target = join(home, "target");
        writeFileSync(target, original);
        symlinkSync(target, launcher);
        assert.ok(runInstaller(uninstall).status > 0);
        assert.deepEqual(readFileSync(launcher), original);
        rmSync(launcher);
        execFileSync(installer, args, { env });
      }
      writeFileSync(launcher, original, { mode: 0o755 });
      rmSync(join(active(), "cli.mjs"));
      assert.match(runInstaller(args).stderr, /-uninstall/i);
      if (!win) {
        const info = join(runtime, "daemon.json");
        write(info, { pid: process.pid });
        const blocked = runInstaller(uninstall);
        assert.ok(blocked.status > 0);
        assert.match(blocked.stderr, new RegExp("kill -TERM " + process.pid));
        assert.ok(existsSync(launcher) && existsSync(active()));
        write(info, { pid: 2147483647 });
        symlinkSync(keep[0], join(runtime, "daemon.sock"));
        remove();
        assert.ok(!existsSync(info) && existsSync(join(runtime, "daemon.sock")));
        mkdirSync(join(managed, "release.orphan"), { recursive: true });
      } else {
        rmSync(launcher);
      }
      assert.match(runInstaller(args).stderr, /-uninstall/i);
      remove();
      mkdirSync(managed);
      write(join(managed, "update-state.json"), {});
      assert.match(runInstaller(args).stderr, /-uninstall/i);
      assert.notEqual(runInstaller(uninstall).status, 0);
      rmSync(join(managed, "update-state.json"));
      remove();
      execFileSync(installer, args, { env });
      assert.match(cli("--version"), /beta\.d1d/);
      for (const file of keep) assert.equal(readFileSync(file, "utf8"), "keep");
      return;
    }
    try {
      if (ref === "b69c2fd") startBackground();
      const status = () => JSON.parse(cli("daemon", "status", "--json"));
      let before = status();
      assert.equal(before.channel, "preview");
      for (const channel of ["canary", "preview"]) {
        const previous = active();
        if (channel === "preview") {
          publish("a98d963");
          assert.throws(() => cli("update", "--channel", channel), /update-capabilities|capability/);
          assert.equal(active(), previous);
          assert.equal(status().instance_id, before.instance_id);
        }
        publish(frozenPreviewRef, channel);
        const result = JSON.parse(cli("update", "--channel", channel, "--json"));
        assert.equal(result.daemonRestarted, true);
        assert.equal(read(join(active(), "install.json")).channel, channel);
        const after = status();
        assertWindowsLauncher();
        assert.equal(after.channel, channel);
        assert.equal(after.install_id, before.install_id);
        assert.notEqual(after.release_id, before.release_id);
        assert.notEqual(after.instance_id, before.instance_id);
        assert.throws(() => invoke(previous, "update"), /superseded/);
        before = after;
      }
    } finally {
      cli("daemon", "stop");
    }
  }

  // Reproduce the D1b portable archive layout with its actual bundle and Windows runtimes.
  const legacy = join(root, "zip-source");
  const parent = join(root, "extracted");
  const portable = join(parent, "portable");
  mkdirSync(legacy);
  mkdirSync(portable, { recursive: true });
  for (const part of ["node", "git"]) {
    const zip = join(objects, base["win32-x64-" + part] + ".zip");
    if (win) execFileSync("tar", ["-xf", zip], { cwd: legacy });
    else execFileSync("unzip", ["-q", zip], { cwd: legacy });
  }
  copyFileSync(join(root, "b69c2fd/cli.mjs"), join(legacy, "cli.mjs"));
  copyFileSync("LICENSE", join(legacy, "LICENSE"));
  copyFileSync("packages/runtime-node/node_modules/yaml/LICENSE", join(legacy, "yaml.LICENSE"));
  const receipt = { ...releases.b69c2fd };
  delete receipt["win32-x64-portable"];
  write(join(legacy, "preview.json"), receipt);
  writeFileSync(join(legacy, "qbase.cmd"), '@"%~dp0node.exe" "%~dp0cli.mjs" %*\r\n');
  const zip = join(root, "legacy.zip");
  if (win) {
    execFileSync("tar", ["-acf", zip, ...readdirSync(legacy)], { cwd: legacy });
    execFileSync("tar", ["-xf", zip], { cwd: portable });
  } else {
    execFileSync("python3", ["-m", "zipfile", "-c", zip, ...readdirSync(legacy)], { cwd: legacy });
    execFileSync("unzip", ["-q", zip], { cwd: portable });
  }
  const isolated = { ...testEnv, HOME: parent, USERPROFILE: parent, LOCALAPPDATA: parent, QBASE_DATA_HOME: join(root, "portable-data") };
  const run = arg => execFileSync(win ? join(portable, "node.exe") : process.execPath,
    ["--import", pathToFileURL(mock).href, join(portable, "cli.mjs"), arg], { env: isolated, encoding: "utf8", stdio: "pipe" });
  assert.match(run("--version"), /b69c2fd/);
  assert.match(run("--help"), /qbase update \[--json\]/);
  // Demonstrate the legacy parent-write hazard in a disposable extraction only.
  run("update");
  assert.ok(existsSync(join(parent, "cache")));
  assert.ok(readdirSync(parent).some(name => name.startsWith("release.")));
  for (const name of readdirSync(parent)) {
    if (name !== "portable") rmSync(join(parent, name), { force: true, recursive: true });
  }
  copyFileSync(join(root, "current/cli.mjs"), join(portable, "cli.mjs"));
  write(join(portable, "preview.json"), { ...receipt, channel: "beta" });
  const before = readdirSync(parent);
  assert.throws(() => run("update"), /portable installs/);
  write(join(portable, "install.json"), { schema_version: 1, install_kind: "portable", channel: "beta" });
  assert.throws(() => run("update"), /portable installs/);
  assert.equal(existsSync(isolated.QBASE_DATA_HOME), false);
  delete isolated.QBASE_DATA_HOME;
  isolated.XDG_DATA_HOME = parent;
  assert.throws(() => run("update"), /portable installs/);
  assert.deepEqual(readdirSync(parent), before);
}
