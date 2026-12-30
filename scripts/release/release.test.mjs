import { readPublicSkill } from "./sync-skill-site.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import test from "node:test";
import { legacyStore, skillPackage } from "./fixtures/release-store.mjs";
import { validateSkillRef, publisher, readReleaseNotesFile, validateReleaseNotes, validateGuiInstallerRef, authorizePublish, checkGitPackage, packPortable, parsePublishArgs, parseShellArgs, remoteStore, resolveBase, validateManifest, resolveShellVersion, resolveCanaryVersion, resolvePublishVersion, assertFullGitHistory, readShellBaseVersion } from "./release.mjs";
import { reference, sha256 } from "./ui.mjs";

test("download page source data and generated public endpoints stay in sync", () => {
  const data = JSON.parse(readFileSync("docs/releases/downloads.json", "utf8"));
  assert.equal(data.schema_version, 1);
  assert.match(data.version, /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/);
  assert.equal(data.channel, "beta");
  for (const url of [data.release_url, data.checksums_url, data.manifest_url]) assert.match(url, /^https:\/\//);
  for (const platform of data.platforms) {
    assert.match(platform.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isInteger(platform.size_bytes) && platform.size_bytes > 0);
    assert.ok(platform.sources.length > 0);
    assert.equal(new Set(platform.sources.map(source => source.id)).size, platform.sources.length);
    assert.equal(new Set(platform.sources.map(source => source.url)).size, platform.sources.length);
    assert.equal(platform.sources.filter(source => source.primary === true).length, 1);
    for (const source of platform.sources) assert.match(source.url, /^https:\/\//);
  }
  const html = readFileSync("site/download.html", "utf8");
  const markdown = readFileSync("site/docs/download.md", "utf8");
  for (const platform of data.platforms) {
    const primary = platform.sources.find(source => source.primary);
    const backup = platform.sources.find(source => !source.primary);
    for (const content of [html, markdown]) {
      assert.ok(content.includes(primary.url));
      assert.ok(content.includes(backup.url));
      assert.ok(content.includes(platform.sha256));
    }
  }
  for (const content of [html, markdown]) {
    assert.match(content, /删除 ▾ → 保留 → 显示详细信息 → 仍然保留/);
    assert.match(content, /更多信息 → 仍要运行/);
  }
  for (const hint of ["macos", "windows", "linux"]) {
    assert.ok(html.includes(`data-os-hint="${hint}"`), `missing ${hint} OS tab on download page`);
  }
  assert.ok(readFileSync("site/assets/theme.js", "utf8").includes('=== "linux"'));
  assert.ok(readFileSync("site/download.html", "utf8").includes("/docs/download.md"));
  assert.ok(readFileSync("site/docs/download.md", "utf8").length > 0);
  const home = readFileSync("site/index.html", "utf8");
  assert.doesNotMatch(home, /\{\{/);
  assert.match(home, new RegExp(`<span class="brand-tag">${data.version.replaceAll(".", "\\.")}<\/span>`));
  assert.match(home, new RegExp(`当前状态（<code>${data.version.replaceAll(".", "\\.")}<\/code>）`));
  assert.match(home, new RegExp(`默认推荐 <code>${data.channel}<\/code> 轨`));
  assert.match(home, new RegExp(`（${data.version.replaceAll(".", "\\.")} · <a href="/index.md">`));
  const manifest = JSON.parse(readFileSync("site/manifest.json", "utf8"));
  assert.equal(manifest.version, data.version);
  assert.equal(manifest.channel, data.channel);
  assert.match(manifest.skill.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.ok(manifest.highlights.every(highlight => !highlight.includes("0.1-dev")));
  const skill = readFileSync("skills/qbase-vault/SKILL.md", "utf8");
  assert.match(skill, /^version: 0\.1\.0$/m);
  readPublicSkill(process.cwd(), { check: true });
  assert.match(skill, /全新空仓破冰态/);
  assert.match(skill, /无需在意目录结构/);
  assert.doesNotMatch(skill, /重新下载、校验并解压到新目录/);
  const onboarding = readFileSync("docs/onboarding.md", "utf8");
  assert.match(onboarding, /纯网页聊天 AI 兜底/);
  assert.match(onboarding, /支持本地目录的 AI 客户端/);
  const previewNotes = readReleaseNotesFile("docs/releases/beta-notes.json");
  assert.ok(previewNotes.summary.length > 0 && previewNotes.items.length > 0);
});
import { runPublishCli } from "./publish-cli.mjs";
import seedFixture from "./fixtures/e608a4c.json" with { type: "json" };
const manifest = { ...seedFixture, channel: "beta", version: "0.1.0-beta.2" };

test("channel flags and bootstrap never default a missing track to preview", async t => {
  for (const args of [[], ["--unknown"], ["--dry-run", "--publish"], ["--dry-run", "--dry-run"],
    ["--publish", "--channel"], ["--dry-run", "--channel", "invalid"], ["--publish", "--init-from", "--channel"],
    ["--publish", "--channel", "stable", "--channel", "beta"]]) {
    assert.throws(() => parsePublishArgs(args));
  }
  assert.equal(parsePublishArgs(["--dry-run", "--channel", "canary"]).channel, "canary");
  assert.equal(parsePublishArgs(["--dry-run", "--channel", "beta"]).channel, "beta");
  assert.equal(parseShellArgs([]).channel, "beta");
  assert.equal(parseShellArgs(["--channel", "canary"]).channel, "canary");
  assert.equal(parseShellArgs(["--channel", "beta"]).channel, "beta");
  for (const args of [["--unknown"], ["--channel"], ["--channel", "stable"], ["--channel", "canary", "--channel", "beta"]]) {
    assert.throws(() => parseShellArgs(args));
  }
  for (const key of Object.keys(manifest).filter(k => k.includes("-"))) {
    assert.throws(() => validateManifest({ ...manifest, [key]: "bad" }, "beta"), /digest/);
  }
  const missing = async () => new Response(null, { status: 404 });
  await assert.rejects(resolveBase("canary", undefined, missing), /canary.*404/);
  await assert.rejects(resolveBase("stable", undefined, async () => Response.json(manifest)), /Invalid/);
  mkdirSync("build", { recursive: true });
  const cwd = process.cwd();
  const dir = mkdtempSync(resolve("build/bootstrap-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  symlinkSync(join(cwd, "packages"), join(dir, "packages"), "junction");
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("init", "-q");
  writeFileSync("base.json", JSON.stringify(manifest));
  git("add", "base.json");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: reviewed base");
  assert.deepEqual(await resolveBase("stable", "base.json", missing), { ...manifest, channel: "stable" });
  for (const status of [200, 403, 500]) {
    await assert.rejects(resolveBase("stable", "base.json", async () => new Response(null, { status })), /Bootstrap/);
  }
  writeFileSync("base.json", "{}");
  await assert.rejects(resolveBase("stable", "base.json", missing), /Unreviewed/);
});

test("desktop shell resolver enforces channel versions and workflow build injection", () => {
  assert.equal(readShellBaseVersion("0.1.0-rc-1.2"), "0.1.0");
  assert.equal(resolveCanaryVersion("0.1.0", "191"), "0.1.0-canary.191");
  assert.equal(resolveShellVersion({ cargoVersion: "0.1.0", channel: "canary", commitCount: "12" }), "0.1.0-canary.12");
  assert.equal(resolveShellVersion({ cargoVersion: "0.1.0-beta.1", channel: "beta" }), "0.1.0-beta.1");
  assert.equal(resolveShellVersion({ cargoVersion: "0.1.0", channel: "beta", explicitVersion: "0.1.0-beta.2" }), "0.1.0-beta.2");
  assert.equal(resolveShellVersion({ cargoVersion: "0.1.0", channel: "stable" }), "0.1.0");
  for (const input of [
    ...["0", "", "2x", " 2", "2 ", "+build"].map(commitCount => ({ cargoVersion: "0.1.0", channel: "canary", commitCount })),
    { cargoVersion: "0.1.0", channel: "canary", commitCount: "2", explicitVersion: "0.1.0-canary.2" },
    { cargoVersion: "0.1.0", channel: "beta" },
    { cargoVersion: "0.1.0", channel: "beta", explicitVersion: "0.1.0-beta.0" },
    { cargoVersion: "0.1.0", channel: "beta", explicitVersion: "0.2.0-beta.1" },
    { cargoVersion: "0.1.0+build", channel: "stable" },
  ]) assert.throws(() => resolveShellVersion(input));
  assert.deepEqual(parseShellArgs(["--channel", "beta", "--version", "0.1.0-beta.4"]), { channel: "beta", version: "0.1.0-beta.4" });
  assert.throws(() => parseShellArgs(["--channel", "canary", "--version", "0.1.0"]), /Canary/);
  assert.doesNotThrow(() => assertFullGitHistory("false"));
  assert.throws(() => assertFullGitHistory("true"), /shallow repository/);
  const cli = readFileSync("scripts/release/resolve-shell-version.mjs", "utf8");
  assert.match(cli, /--is-shallow-repository/);
  assert.match(cli, /assertFullGitHistory\(shallow\)/);
  for (const file of ["release-macos-shell", "release-windows-shell", "ci"]) {
    const source = readFileSync(`.github/workflows/${file}.yml`, "utf8");
    assert.match(source, /fetch-depth: 0|resolve-shell-version\.mjs/);
    assert.match(source, /QBASE_GUI_VERSION|QBASE_GUI_VERSION =/);
    assert.match(source, /--config/);
  }
  const macos = readFileSync(".github/workflows/release-macos-shell.yml", "utf8");
  assert.match(macos, /inputs:\s+[\s\S]*?version:/);
  assert.match(macos, /PlistBuddy/);
  assert.match(readFileSync(".github/workflows/release-windows-shell.yml", "utf8"), /ProductVersion/);
  const publish = readFileSync("scripts/release/publish-shell.mjs", "utf8");
  assert.match(publish, /resolveShellVersion/);
  assert.match(publish, /gui_version !== expectedVersion/);
  assert.match(macos, /dmg_sha256: \$\{\{ steps\.sign\.outputs\.dmg_sha256 \}\}/);
  assert.match(macos, /QBASE_DMG_SHA256: \$\{\{ needs\.sign\.outputs\.dmg_sha256 \}\}/);
  assert.match(macos, /qbase-\$\{QBASE_GUI_VERSION\}-arm64\.dmg/);
  assert.match(publish, /codesign[\s\S]*?--strict[\s\S]*?dmgPath/);
  assert.match(publish, /stapler[\s\S]*?validate[\s\S]*?dmgPath/);
  assert.match(readFileSync(".github/workflows/release-windows-shell.yml", "utf8"), /qbase-setup-\$guiVersion\.exe/);
  assert.match(readFileSync("scripts/release/publish-windows-installer.mjs", "utf8"), /qbase-setup-\$\{expectedVersion\}\.exe/);
  assert.match(publish, /assertFullGitHistory\(execFileSync\("git", \["rev-parse", "--is-shallow-repository"\]/);
  const publishCli = readFileSync("scripts/release/publish-cli.mjs", "utf8");
  assert.match(publishCli, /assertFullGitHistory/);
  assert.match(publishCli, /resolveCanaryVersion/);
  assert.match(readFileSync(".github/workflows/release-canary.yml", "utf8"), /deploy-canary-cli:[\s\S]*?uses: actions\/checkout@v7\s+with:\s+fetch-depth: 0/);
  assert.match(readFileSync(".github/workflows/ci.yml", "utf8"), /0\.1\.0-canary\.42/);
});

test("GUI installer refs enforce platform paths and bounded unique mirrors", () => {
  const make = (platform = "darwin-arm64") => {
    const gui_version = "0.1.0-beta.1";
    const format = platform === "darwin-arm64" ? "dmg" : "exe";
    const path = platform === "darwin-arm64"
      ? `installers/beta/darwin-arm64/qbase-${gui_version}-arm64.dmg`
      : `installers/beta/win32-x64/qbase-setup-${gui_version}.exe`;
    return { gui_version, format, sha256: "a".repeat(64), size: 123, path, url: `https://dl-qbase.zgq.me/${path}` };
  };
  const ref = make();
  assert.equal(validateGuiInstallerRef("darwin-arm64", "beta", ref), ref);
  assert.doesNotThrow(() => validateGuiInstallerRef("win32-x64", "beta", make("win32-x64")));
  for (const broken of [
    { ...ref, path: ref.path.replace("0.1.0-beta.1", "0.1.0-beta.2") },
    { ...ref, gui_version: "../bad" }, { ...ref, size: 96 * 1024 ** 2 + 1 },
    { ...ref, sha256: "A".repeat(64) },
  ]) assert.throws(() => validateGuiInstallerRef("darwin-arm64", "beta", broken));
  const mirrors = [{ id: "mirror-one", label: "备用下载", url: "https://mirror.example/qbase.dmg" }];
  assert.doesNotThrow(() => validateGuiInstallerRef("darwin-arm64", "beta", { ...ref, mirrors }));
  for (const invalid of [
    [{ ...mirrors[0], id: "Mirror" }], [{ ...mirrors[0], label: "\ud800" }],
    [{ ...mirrors[0], url: "https://user:pass@mirror.example/a" }],
    [{ ...mirrors[0], url: "https://mirror.example/../a" }],
    [mirrors[0], { ...mirrors[0], id: "two" }],
    [mirrors[0], { id: "two", label: "other", url: ref.url }],
  ]) assert.throws(() => validateGuiInstallerRef("darwin-arm64", "beta", { ...ref, mirrors: invalid }));
  assert.throws(() => validateGuiInstallerRef("darwin-arm64", "beta", { ...ref,
    mirrors: Array.from({ length: 9 }, (_, i) => ({ id: `mirror-${i}`, label: "Mirror", url: `https://m${i}.example/a` })) }));
});

test("v2 manifest serialization is capped before writing the channel pointer", async () => {
  const { objects, v1 } = legacyStore();
  const writer = await publisher({
    read: key => objects.get(key) ?? null,
    write: (key, bytes) => objects.set(key, bytes),
  }, "beta");
  await assert.rejects(
    writer.commit({ ...v1, version: "v".repeat(1024 * 1024) }, new Map(), { gitOnly: true }),
    /v2 manifest exceeds 1 MiB/,
  );
  assert.deepEqual(JSON.parse(objects.get("channels/v2/beta.json")), writer.active.v2);
});

test("CLI publish versions are channel scoped and match the package base", () => {
  assert.deepEqual(parsePublishArgs(["--publish", "--channel", "beta", "--version", "0.1.0-beta.1"]), {
    channel: "beta", publish: true, initFrom: undefined, rollback: undefined, version: "0.1.0-beta.1",
  });
  assert.equal(resolvePublishVersion("0.1.0", "beta", "abc1234", "0.1.0-beta.2"), "0.1.0-beta.2");
  assert.equal(resolvePublishVersion("0.1.0", "stable", "abc1234", "0.1.0"), "0.1.0");
  assert.throws(() => resolvePublishVersion("0.1.0", "beta", "abc1234"), /explicit numeric/);
  for (const value of ["0.1.0-beta.0", "0.1.0-beta.1+meta"]) {
    assert.throws(() => parsePublishArgs(["--publish", "--channel", "beta", "--version", value]));
  }
  assert.throws(() => parsePublishArgs(["--publish", "--channel", "canary", "--version", "0.1.0"]), /Canary/);
  assert.throws(() => parsePublishArgs(["--publish", "--channel", "beta", "--rollback", "plan", "--version", "0.1.0-beta.1"]), /--rollback/);
  assert.throws(() => parsePublishArgs(["--publish", "--channel", "beta", "--rollback", "plan", "--init-from", "scripts/release/fixtures/beta-seed.json"]), /--rollback/);
  assert.throws(() => parsePublishArgs(["--publish", "--channel", "stable", "--version", "0.1.0-beta.1"]));
  assert.throws(() => resolvePublishVersion("0.1.0", "beta", "abc", "0.2.0-beta.1"), /match base/);
});

test("release workflow channel locks scope only R2 publish jobs and notes are validated", () => {
  const workflow = name => readFileSync(`.github/workflows/${name}.yml`, "utf8");
  const targets = [
    ["release-canary", "deploy-canary-cli", "dl-qbase-canary-channel"],
    ["release-beta", "deploy-beta-cli", "dl-qbase-beta-channel"],
    ["release-macos-shell", "publish", "dl-qbase-"],
    ["release-windows-shell", "publish", "dl-qbase-"],
  ];
  for (const [name, job, group] of targets) {
    const source = workflow(name);
    assert.doesNotMatch(source, /^concurrency:/m, `${name} has workflow level concurrency`);
    const match = new RegExp(`^  ${job}:\\n`, "m").exec(source);
    assert.ok(match, `${name} is missing job ${job}`);
    const start = match.index;
    const nextJob = source.slice(start + 5).search(/\n  [A-Za-z0-9_-]+:\n/);
    const end = nextJob < 0 ? -1 : start + 5 + nextJob;
    const section = source.slice(start, end < 0 ? undefined : end);
    assert.match(section, /concurrency:/);
    assert.match(section, new RegExp(group));
    assert.match(section, /cancel-in-progress: false/);
  }
  const macos = workflow("release-macos-shell");
  const sign = macos.slice(macos.indexOf("  sign:"), macos.indexOf("\n  publish:"));
  const publish = macos.slice(macos.indexOf("  publish:"));
  assert.match(sign, /environment: macos-signing/);
  assert.doesNotMatch(sign, /CLOUDFLARE_API_TOKEN|publish-shell\.mjs/);
  assert.match(sign, /gui_sha256: \$\{\{ steps\.sign\.outputs\.gui_sha256 \}\}/);
  assert.match(publish, /needs: sign/);
  assert.match(publish, /runs-on: macos-15/);
  assert.match(publish, /actions\/download-artifact@[\s\S]*?qbase-macos-arm64/);
  assert.match(publish, /publish-shell\.mjs/);
  assert.match(publish, /QBASE_GUI_SHA256: \$\{\{ needs\.sign\.outputs\.gui_sha256 \}\}/);

  for (const name of ["release-beta", "release-macos-shell", "release-windows-shell"]) {
    const source = workflow(name);
    assert.match(source, /notes_file:/);
    assert.match(source, /notes_file must be an existing docs\/releases\/\*\.json relative path/);
    assert.match(source, /--notes-file/);
  }
  const preview = workflow("release-beta");
  assert.match(preview, /version:[\s\S]*?可选发布版本，例如 0\.1\.0-beta\.1/);
  assert.match(preview, /cannot be combined with rollback_plan_id/);
  assert.match(preview, /--version "\$RELEASE_VERSION"/);

  const installer = readFileSync("site/install.ps1", "utf8");
  const retryStart = installer.indexOf("function Invoke-MoveWithRetry");
  const shared = installer.slice(retryStart, installer.indexOf("$runContent =", retryStart));
  const afterRetry = installer.slice(retryStart);
  assert.match(shared, /function Invoke-MoveWithRetry/);
  assert.ok(retryStart > 0 && retryStart < installer.indexOf("Move-Item -LiteralPath $temporary -Destination $archive"));
  assert.match(shared, /for \(\$attempt = 1; \$attempt -le 10; \$attempt\+\+\)/);
  assert.match(shared, /\[IO\.FileNotFoundException\].*\[IO\.DirectoryNotFoundException\]/s);
  assert.match(shared, /\[IO\.PathTooLongException\].*\[IO\.DriveNotFoundException\]/s);
  assert.match(shared, /ActionPreferenceStopException[\s\S]*ErrorRecord\.Exception/);
  assert.match(shared, /\[Math\]::Min\(70 \* \$attempt, 600\)/);
  assert.match(installer, /published_at -isnot \[DateTime\]/);
  assert.equal((installer.match(/--distribution-capabilities/g) ?? []).length, 1);
  assert.ok(installer.indexOf("--distribution-capabilities") < installer.indexOf("init (Join-Path $stage 'probe\\vault')"));
  assert.ok(installer.indexOf("if (!$managedLayout) { Add-CompatibleReceipt }") < installer.indexOf("init (Join-Path $stage 'probe\\vault')"));
  assert.doesNotMatch(installer.slice(installer.indexOf("function Add-CompatibleReceipt"), installer.indexOf("# --- end compat ---")), /--distribution-capabilities/);
  assert.equal((shared.match(/Invoke-MoveWithRetry \{ \[IO\.File\]::Move/g) ?? []).length, 2);
  assert.match(shared, /Invoke-MoveWithRetry \{ \[IO\.Directory\]::Move\(\(Join-Path \$stage 'git'\)/);
  assert.match(shared, /Invoke-MoveWithRetry \{ \[IO\.Directory\]::Move/);
  assert.match(shared, /Invoke-MoveWithRetry \{ Move-Item -LiteralPath \$temporary -Destination \$archive -Force -ErrorAction Stop \}/);
  assert.match(afterRetry, /\[IO\.File\]::Replace\(\$pending, \$launcher/);
  assert.ok(afterRetry.indexOf("$createdRuntimes.Add($runtimeTarget)") > afterRetry.indexOf("Invoke-MoveWithRetry { [IO.Directory]::Move($temporaryRuntime, $runtimeTarget) }"));
  const markerMove = afterRetry.indexOf("Invoke-MoveWithRetry {", afterRetry.indexOf("$markerTemp ="));
  const markerCleanup = afterRetry.indexOf("[IO.File]::Delete($markerBackup)", markerMove);
  assert.ok(markerMove >= 0 && markerCleanup > markerMove);
  assert.ok(afterRetry.slice(markerMove, markerCleanup).includes("[IO.File]::Replace"));
  assert.doesNotMatch(afterRetry.slice(markerMove, markerCleanup), /Delete\(\$markerBackup\)/);

  const unixInstaller = readFileSync("site/install.sh", "utf8");
  const activation = unixInstaller.indexOf('mv -f "$launcher" "$bin/qbase"');
  const stageClear = unixInstaller.indexOf("stage=''", activation);
  const markerWrite = unixInstaller.indexOf('> "$marker_tmp"', activation);
  assert.ok(activation >= 0 && stageClear > activation && markerWrite > stageClear);
  const capabilityProbe = unixInstaller.indexOf("--distribution-capabilities");
  assert.ok(capabilityProbe > 0 && capabilityProbe < unixInstaller.indexOf("init \"$stage/probe/vault\""));
  assert.ok(unixInstaller.indexOf("cp \"$manifest\" \"$stage/preview.json\"") < unixInstaller.indexOf("init \"$stage/probe/vault\""));
  assert.ok(unixInstaller.indexOf("unset NODE_OPTIONS NODE_PATH") < capabilityProbe);
  const defaultDestinationText = 'destination="\\$HOME/.local/share/qbase/managed/${stage##*/}"';
  const defaultDestination = unixInstaller.indexOf(defaultDestinationText);
  const prepareLauncher = unixInstaller.indexOf("prepare_launcher", capabilityProbe);
  assert.ok(defaultDestination >= 0 && defaultDestination < prepareLauncher);
  assert.equal(unixInstaller.split(defaultDestinationText).length - 1, 1);
});

test("workflows isolate preview (manual) and canary (main push) and reject unauthorized publish sources", t => {
  const workflow = file => readFileSync(".github/workflows/" + file + ".yml", "utf8");
  assert.match(workflow("ci"), /pull_request:\s+branches:\s+- main\s+- desktop-v0/);
  for (const file of ["release-macos-native", "release-beta"]) {
    assert.match(workflow(file), /if: github.ref == 'refs\/heads\/main'/);
    assert.match(workflow(file), /dl-qbase-beta-channel/);
  }
  assert.doesNotMatch(workflow("release-beta"), /^\s*push:/m);
  assert.match(workflow("release-beta"), /workflow_dispatch:/);
  assert.match(workflow("release-beta"), /publish-cli.mjs --publish --channel beta/);

  const canary = workflow("release-canary");
  assert.match(canary, /if: github.ref == 'refs\/heads\/main'/);
  assert.match(canary, /group:\s+dl-qbase-canary-channel/);
  assert.match(canary, /^\s*push:/m);
  assert.match(canary, /workflow_dispatch:/);
  assert.match(canary, /publish-cli.mjs --publish --channel canary/);
  assert.match(canary, /--init-from "\$INIT_FROM"/);

  const macosShell = workflow("release-macos-shell");
  assert.match(macosShell, /if: github.ref == 'refs\/heads\/desktop-v0' \|\| github.ref == 'refs\/heads\/main'/);
  assert.match(macosShell, /^\s*push:\s*\n\s*branches:\s*\n\s*-\s*main/m);
  assert.match(macosShell, /workflow_dispatch:/);
  assert.match(macosShell, /dl-qbase-canary-channel/);
  assert.match(macosShell, /format\('dl-qbase-\{0\}-channel', inputs\.channel\)/);
  assert.match(macosShell, /publish-shell\.mjs "\$\{PUBLISH_ARGS\[@\]\}"/);
  assert.match(macosShell, /if \[ -n "\$EXPLICIT_VERSION" \]/);
  assert.match(workflow("release-windows-shell"), /TARGET_CHANNEL: \$\{\{ github\.event_name == 'push' && 'canary' \|\| inputs\.channel \}\}/);
  assert.match(workflow("release-windows-shell"), /format\('dl-qbase-\{0\}-channel', inputs\.channel\)/);
  assert.match(workflow("release-windows-shell"), /publish:\s+needs: build[\s\S]*runs-on: ubuntu-latest[\s\S]*publish-windows-installer\.mjs/);
  assert.match(workflow("release-windows-shell"), /\$channel = \$env:TARGET_CHANNEL/);
  const publishShell = readFileSync("scripts/release/publish-shell.mjs", "utf8");
  assert.match(publishShell, /'=anchor apple generic and certificate leaf\[subject\.OU\] = "/);
  assert.match(publishShell, /execFileSync\("lipo", \[join\(app, "Contents\/MacOS\/qbase"\), "-verify_arch", "arm64"\]\)/);

  for (const [file, args] of [
    ["publish-shell", ["--channel", "canary"]],
    ["publish-shell", ["--channel", "beta"]],
    ["publish-cli", ["--publish"]],
    ["stage", ["--publish-reviewed-beta"]],
    ["sign-macos-git", ["--publish"]],
  ]) {
    const child = spawnSync(process.execPath, ["scripts/release/" + file + ".mjs", ...args], {
      encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/desktop-v0" },
    });
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Unauthorized publish source/);
  }
  for (const channel of ["stable", "canary", "beta"]) {
    assert.throws(() => authorizePublish("cli", channel, {}), /Unauthorized/);
  }

  mkdirSync("build", { recursive: true });
  const cwd = process.cwd();
  const dir = mkdtempSync(resolve("build/auth-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q");
  writeFileSync("README.md", "ok\n");
  git("add", "README.md");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: clean head");
  const head = git("rev-parse", "HEAD");
  const baseEnv = (wf, event) => ({
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "zgq354/qbase",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `zgq354/qbase/.github/workflows/${wf}.yml@refs/heads/main`,
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: head,
  });
  authorizePublish("cli", "beta", baseEnv("release-beta", "workflow_dispatch"));
  authorizePublish("cli", "canary", baseEnv("release-canary", "push"));
  authorizePublish("cli", "canary", baseEnv("release-canary", "workflow_dispatch"));
  authorizePublish("shell", "canary", baseEnv("release-macos-shell", "push"));
  authorizePublish("shell", "canary", baseEnv("release-macos-shell", "workflow_dispatch"));
  authorizePublish("shell", "beta", baseEnv("release-macos-shell", "workflow_dispatch"));
  authorizePublish("windows-installer", "canary", baseEnv("release-windows-shell", "push"));
  authorizePublish("windows-installer", "canary", baseEnv("release-windows-shell", "workflow_dispatch"));
  authorizePublish("windows-installer", "beta", baseEnv("release-windows-shell", "workflow_dispatch"));
  assert.throws(() => authorizePublish("cli", "beta", baseEnv("release-beta", "push")), /Unauthorized/);
  assert.throws(() => authorizePublish("cli", "canary", baseEnv("release-beta", "workflow_dispatch")), /Unauthorized/);
  assert.throws(() => authorizePublish("cli", "beta", baseEnv("release-canary", "push")), /Unauthorized/);
  assert.throws(() => authorizePublish("shell", "beta", baseEnv("release-macos-shell", "push")), /Unauthorized.*event=push/);
  assert.throws(() => authorizePublish("windows-installer", "beta", baseEnv("release-windows-shell", "push")), /Unauthorized.*event=push/);
  assert.throws(() => authorizePublish("windows-installer", "canary", baseEnv("release-canary", "push")), /Unauthorized.*workflow_ref=/);
  assert.throws(() => authorizePublish("shell", "canary", baseEnv("release-canary", "push")), /Unauthorized.*workflow_ref=/);
  assert.throws(() => authorizePublish("shell", "stable", baseEnv("release-macos-shell", "workflow_dispatch")), /Unauthorized.*channel=shell:stable/);
  assert.throws(() => authorizePublish("cli", "stable", baseEnv("release-beta", "workflow_dispatch")), /Unauthorized/);
  writeFileSync("README.md", "dirty\n");
  assert.throws(() => authorizePublish("shell", "canary", baseEnv("release-macos-shell", "push")), /Unauthorized.*dirty=\[M README\.md\]/);
  writeFileSync("README.md", "ok\n");
});

test("portable ZIP includes install.json and rejects kind, channel and self-reference corruption", t => {
  mkdirSync("build", { recursive: true });
  const dir = mkdtempSync(resolve("build/zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["node.exe", "node.LICENSE", "cli.mjs", "LICENSE", "yaml.LICENSE", "git/LICENSE.txt",
    ...["git.exe", "git-receive-pack.exe", "git-upload-pack.exe", "busybox.exe", "sh.exe", "libiconv-2.dll",
      "libintl-8.dll", "libpcre2-8-0.dll", "libz-1.dll"].map(name => "git/bin/" + name)];
  mkdirSync(join(dir, "git/bin"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), file);
  const zip = join(dir, "portable.zip");
  packPortable(dir, manifest, zip);
  const check = () => checkGitPackage("win32-x64", zip, true, manifest);
  check();
  const install = join(dir, "install.json");
  const valid = JSON.parse(readFileSync(install));
  for (const change of [{ install_kind: "managed" }, { channel: "stable" }, {}]) {
    writeFileSync(install, JSON.stringify({ ...valid, ...change }));
    if (!Object.keys(change).length) writeFileSync(join(dir, "release.json"), JSON.stringify(manifest));
    execFileSync("python3", ["-m", "zipfile", "-c", zip, ...files, "install.json", "release.json", "qbase.cmd"], { cwd: dir });
    assert.throws(check, /Invalid portable metadata/);
  }
});

test("new releases omit Windows portable while historical plans retain rollback support", async () => {
  const { objects, v1 } = legacyStore();
  const legacy = { ...v1, "win32-x64-portable": "f".repeat(64) };
  const store = { read: key => objects.get(key) ?? null, write: (key, bytes) => objects.set(key, bytes) };
  validateManifest(legacy, "beta");
  assert.throws(() => validateManifest({ ...legacy, "win32-x64-portable": "bad" }, "beta"), /digest/);
  const imported = await publisher(store, "beta");
  assert.equal(imported.active.release_plan_id, "fixture-plan");
  const migrated = await imported.commit(null, new Map(), { rollback: "fixture-plan" });
  assert.equal("v1" in migrated, false);
  const first = await (await publisher(store, "beta")).commit(legacy, new Map(), { gitOnly: true });
  assert.equal(first.v2.components.platforms["win32-x64"].portable, undefined);
  assert.equal([...objects.keys()].some(key => key.startsWith("objects/")), false);
  assert.equal(objects.has("channels/beta.json"), false);
  const next = { ...legacy, version: "0.1.0-beta.3" };
  delete next["win32-x64-portable"];
  const published = await (await publisher(store, "beta")).commit(next, new Map(), { gitOnly: true });
  assert.equal(published.v2.components.platforms["win32-x64"].portable, undefined);
  const rolledBack = await (await publisher(store, "beta")).commit(null, new Map(), { rollback: first.release_plan_id });
  assert.equal(rolledBack.v2.components.platforms["win32-x64"].portable, undefined);
});

test("CLI publisher builds real archives and commits their v2 manifest", async t => {
  const { objects } = legacyStore();
  const dir = mkdtempSync(join(tmpdir(), "qbase-publish-cli-test-"));
  const entryPoint = join(dir, "cli.js");
  writeFileSync(entryPoint, "console.log('publish cli regression fixture');\n");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const plan = await runPublishCli({ argv: ["--dry-run", "--channel", "beta"], entryPoint, version: "0.1.0-beta.3",
    store: { read: async key => objects.get(key) ?? null, write: async (key, bytes) => objects.set(key, bytes) } });
  const platforms = plan.v2.components.platforms;
  const unixCli = platforms["linux-x64"].cli;
  const macCli = platforms["darwin-arm64"].cli;
  const winCli = platforms["win32-x64"].cli;
  assert.deepEqual(macCli, unixCli);
  assert.equal(unixCli.format, "tar.gz");
  assert.match(unixCli.path, /^blobs\/cli\/[a-f0-9]{2}\/[a-f0-9]{64}\.tar\.gz$/);
  assert.ok(objects.has(unixCli.path));
  assert.equal(sha256(objects.get(unixCli.path)), unixCli.sha256);
  assert.equal(winCli.format, "zip");
  assert.match(winCli.path, /^blobs\/cli\/[a-f0-9]{2}\/[a-f0-9]{64}\.zip$/);
  assert.ok(objects.has(winCli.path));
  assert.equal(platforms["win32-x64"].portable, undefined);
  assert.equal(sha256(objects.get(winCli.path)), winCli.sha256);
  assert.ok(objects.has(`channels/history/beta/${plan.release_plan_id}.json`));
  assert.ok(objects.has("channels/v2/beta.json"));
});

test("CLI rollback keeps its work directory until the async commit settles", async t => {
  const { objects } = legacyStore();
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "qbase-publish-cli-rollback-test-"));
  const savedEnv = Object.fromEntries(["GITHUB_ACTIONS", "GITHUB_REPOSITORY", "GITHUB_REF", "GITHUB_WORKFLOW_REF", "GITHUB_EVENT_NAME", "GITHUB_SHA"]
    .map(key => [key, process.env[key]]));
  t.after(() => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", dir);
  writeFileSync(join(dir, "README.md"), "rollback auth fixture\n");
  git("-C", dir, "add", "README.md");
  git("-C", dir, "-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: rollback auth fixture");
  process.chdir(dir);
  Object.assign(process.env, {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "zgq354/qbase",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "zgq354/qbase/.github/workflows/release-beta.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: git("rev-parse", "HEAD"),
  });

  let delayedReadSettled = false;
  let historyReads = 0;
  const plan = await runPublishCli({ argv: ["--publish", "--channel", "beta", "--rollback", "fixture-plan"],
    store: {
      read: async key => {
        if (key === "channels/history/beta/fixture-plan.json" && ++historyReads === 2) {
          const workDir = readdirSync(tmpdir()).find(name => name.startsWith("qbase-release-cli-"));
          assert.ok(workDir, "rollback work directory exists while commit reads its plan");
          await new Promise(resolve => setTimeout(resolve, 10));
          assert.equal(existsSync(join(tmpdir(), workDir)), true, "rollback work directory remains until the delayed read settles");
          delayedReadSettled = true;
        }
        return objects.get(key) ?? null;
      },
      write: async (key, bytes) => objects.set(key, bytes),
    } });
  assert.equal(delayedReadSettled, true);
  assert.equal(plan.rollback_of, "fixture-plan");
});

test("bootstrap writer can initialize before generated blobs are supplied to commit", async t => {
  const cwd = process.cwd();
  const seedBytes = readFileSync("scripts/release/fixtures/beta-seed.json");
  const seed = JSON.parse(seedBytes.toString("utf8"));
  const dir = mkdtempSync(join(tmpdir(), "qbase-bootstrap-beta-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  symlinkSync(join(cwd, "packages"), join(dir, "packages"), "junction");
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("init", "-q");
  mkdirSync("scripts/release/fixtures", { recursive: true });
  writeFileSync("scripts/release/fixtures/beta-seed.json", seedBytes);
  git("add", "scripts/release/fixtures/beta-seed.json");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: seed beta");

  // 1) Bootstrap when all component blobs are newly supplied at commit time.
  const stored = new Map();
  const store = { read: key => stored.get(key) ?? null, write: (key, bytes) => stored.set(key, bytes) };
  const writer = await publisher(store, "beta", "scripts/release/fixtures/beta-seed.json");
  assert.equal(stored.size, 0);
  const next = { ...seed, version: "0.1.0-beta.3" };
  const files = new Map();
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    const extension = platform === "win32-x64" ? "zip" : "tar.gz";
    for (const part of ["node", "git", "cli"]) {
      const bytes = Buffer.from(`bootstrap ${platform} ${part}`);
      const digest = sha256(bytes);
      next[`${platform}-${part}`] = digest;
      files.set(`blobs/${part}/${digest.slice(0, 2)}/${digest}.${extension}`, bytes);
    }
  }
  const plan = await writer.commit(next, files);
  assert.equal(plan.init_from, "scripts/release/fixtures/beta-seed.json");
  assert.equal(JSON.parse(stored.get("channels/v2/beta.json")).release_plan_id, plan.release_plan_id);
  assert.equal([...stored.keys()].some(key => key.startsWith("objects/")), false);

  // 2) Real R2 bootstrap path: reuse the 6 existing Node/Git blobs from seed and supply only fresh CLI blobs + UI.
  const reusedSeed = { ...seed, version: "0.1.0-beta.3" };
  const reusedStored = new Map();
  const existingWrites = [];
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    const extension = platform === "win32-x64" ? "zip" : "tar.gz";
    for (const part of ["node", "git"]) {
      const bytes = Buffer.from(`existing r2 ${platform} ${part}`);
      const digest = sha256(bytes);
      reusedSeed[`${platform}-${part}`] = digest;
      reusedStored.set(`blobs/${part}/${digest.slice(0, 2)}/${digest}.${extension}`, bytes);
    }
  }
  writeFileSync("scripts/release/fixtures/beta-seed-existing.json", JSON.stringify(reusedSeed, null, 2) + "\n");
  git("add", "scripts/release/fixtures/beta-seed-existing.json");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: seed beta existing blobs");
  const reusedStore = {
    read: key => reusedStored.get(key) ?? null,
    write: (key, bytes) => { existingWrites.push(key); reusedStored.set(key, bytes); },
  };
  const reusedWriter = await publisher(reusedStore, "beta", "scripts/release/fixtures/beta-seed-existing.json");
  const cliOnlyFiles = new Map();
  const cliOnlyNext = { ...reusedSeed, version: "0.1.0-beta.3" };
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    const extension = platform === "win32-x64" ? "zip" : "tar.gz";
    const bytes = Buffer.from(`fresh cli ${platform}`);
    const digest = sha256(bytes);
    cliOnlyNext[`${platform}-cli`] = digest;
    cliOnlyFiles.set(`blobs/cli/${digest.slice(0, 2)}/${digest}.${extension}`, bytes);
  }
  const reusedPlan = await reusedWriter.commit(cliOnlyNext, cliOnlyFiles);
  assert.equal(reusedPlan.init_from, "scripts/release/fixtures/beta-seed-existing.json");
  assert.equal(existingWrites.some(key => key.startsWith("blobs/node/") || key.startsWith("blobs/git/")), false,
    "reused immutable Node/Git blobs must not be re-uploaded");
  assert.equal(JSON.parse(reusedStored.get("channels/v2/beta.json")).version, "0.1.0-beta.3");
});

test("beta seed projects all six existing Node and Git blobs from beta.2", () => {
  const fixture = JSON.parse(readFileSync("scripts/release/fixtures/beta-seed.json", "utf8"));
  assert.equal(fixture.channel, "beta");
  assert.equal(fixture.version, "0.1.0-beta.2");
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    for (const part of ["node", "git"]) assert.equal(fixture[`${platform}-${part}`], seedFixture[`${platform}-${part}`]);
  }
});

test("publisher rejects init-from when the destination beta pointer already exists", async () => {
  const store = { read: async key => key === "channels/v2/beta.json" ? Buffer.from("{}") : null, write() { assert.fail("must not write"); } };
  await assert.rejects(publisher(store, "beta", "scripts/release/fixtures/beta-seed.json"), /target channel already exists/);
});

test("site installers use v2 blobs and validate full UI on first install", () => {
  const unix = readFileSync(resolve("site/install.sh"), "utf8");
  const windows = readFileSync(resolve("site/install.ps1"), "utf8");
  for (const source of [unix, windows]) {
    assert.match(source, /channels\/v2\/beta\.json/);
    assert.doesNotMatch(source, /channels\/v2\/preview\.json/);
    assert.match(source, /blobs\//);
    assert.match(source, /ui[\\/]ui-manifest\.json/);
    assert.match(source, /--verify-ui/);
    assert.match(source, /release-v2\.json/);
    assert.match(source, /v2-migrated\.json/);
  }
  assert.match(windows, /\[IO\.File\]::ReadAllText\(\$v2Path,\s*\[Text\.UTF8Encoding\]::new\(\$false\)\)\s*\|\s*ConvertFrom-Json/);
  assert.doesNotMatch(windows, /Get-Content\s+-LiteralPath\s+\$v2Path/);
  assert.match(windows, /\$legacyForUninstall\s*=\s*'-'/);
  assert.match(windows, /const old = oldArg && oldArg !== "-" \? oldArg : "";/);
});

test("remoteStore originRead reads R2 via wrangler, distinguishes missing keys, and cleans temp files", async t => {
  mkdirSync("build", { recursive: true });
  const dir = mkdtempSync(resolve("build/remote-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const store = remoteStore(dir, {
    originRead: true,
    run(cmd, args) {
      calls.push([cmd, args]);
      const key = args[3];
      const file = args[6];
      if (key === "dl-qbase/channels/v2/beta.json") {
        writeFileSync(file, '{"ok":true}\n');
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "dl-qbase/channels/missing.json") {
        return { status: 1, stdout: "", stderr: "✘ [ERROR] The specified key does not exist." };
      }
      if (key === "dl-qbase/blobs/node/40/404deadbeef.tar.gz") {
        return { status: 1, stdout: "", stderr: `✘ [ERROR] Authentication error for ${key}` };
      }
      if (key === "dl-qbase/channels/oversize.json") {
        writeFileSync(file, Buffer.alloc(2 * 1024 ** 2 + 1));
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: null, error: new Error("spawn wrangler ENOENT"), stdout: "", stderr: "" };
    },
  });

  assert.equal((await store.read("channels/v2/beta.json")).toString("utf8"), '{"ok":true}\n');
  assert.equal(calls[0][0], "wrangler");
  assert.deepEqual(calls[0][1].slice(0, 6), ["r2", "object", "get", "dl-qbase/channels/v2/beta.json", "--remote", "--file"]);
  assert.equal(await store.read("channels/missing.json"), null);
  await assert.rejects(store.read("blobs/node/40/404deadbeef.tar.gz"), /Authentication error/);
  await assert.rejects(store.read("channels/oversize.json"), /Release conflict: channels\/oversize\.json/);
  await assert.rejects(store.read("channels/enoent.json"), /spawn wrangler ENOENT/);
  assert.deepEqual(readdirSync(dir), []);
});

test("preview requires a valid Apple Team ID before publishing except for rollback", () => {
  const workflow = readFileSync(".github/workflows/release-beta.yml", "utf8");
  assert.match(workflow, /QBASE_TEAM_ID: \$\{\{ vars.QBASE_TEAM_ID \}\}/);
  const gate = workflow.match(/run: \|\n([\s\S]*?)(?=\n +npm i -g wrangler)/);
  assert.ok(gate);
  for (const [team, rollback, status] of [
    ["", "", 1], ["abc1234567", "", 1], ["ABC123456", "", 1], ["ABC12345678", "", 1],
    ["ABC1234567", "", 0], ["", "previous", 0], ["invalid", "previous", 0],
  ]) {
    const result = spawnSync("bash", ["-e", "-c", gate[1]], {
      env: { ...process.env, QBASE_TEAM_ID: team, ROLLBACK_PLAN_ID: rollback }, timeout: 5000,
    });
    assert.equal(result.status, status, JSON.stringify({ team, rollback }));
  }
});

test("release notes reject malformed fields and only link to official HTTPS destinations", () => {
  const notes = { summary: "文".repeat(280), items: Array(20).fill("😀".repeat(240)), url: "https://github.com:443/zgq354/qbase/releases" };
  assert.deepEqual(validateReleaseNotes(notes), { ...notes, url: "https://github.com/zgq354/qbase/releases" });
  assert.deepEqual(validateReleaseNotes({ summary: " 更新 " }), { summary: "更新" });
  for (const input of [null, [], {}, { extra: true, ...notes }, { summary: 1 }, { summary: "a\n" },
    { summary: "文".repeat(281) }, { items: [] }, { items: [" "] }, { items: [1] },
    { items: ["x".repeat(241)] }, { items: Array(21).fill("x") }]) {
    assert.throws(() => validateReleaseNotes(input), /Invalid release notes/);
  }
  for (const url of ["javascript:alert(1)", "http://qbase.zgq.me", "https://github.com/zgq354/qbase/../other",
    "https://user@qbase.zgq.me", "https://qbase.zgq.me:444", "https://qbase.zgq.me.evil.org",
    "https://qbase.zgq.me/" + "文".repeat(171), "https://qbase.zgq.me/\x7f"]) {
    assert.throws(() => validateReleaseNotes({ ...notes, url }), /Invalid release notes/);
  }
});

test("0.1.0-beta.1 release notes file matches the approved public copy", () => {
  assert.deepEqual(readReleaseNotesFile("docs/releases/0.1.0-beta.1.json"), {
    summary: "qbase 首个包含 macOS 与 Windows 桌面端的内测版本。",
    items: [
      "桌面端与本地工作台：支持 macOS（Apple Silicon）与 Windows（x64）轻量托盘应用，提供开机自启、托盘快捷切换、统一偏好与按需释放窗口内存。",
      "零命令行管理知识库：支持界面新建与接入本地目录，内置快照保存、历史版本查看与自动本地备份。",
      "Obsidian 与 AI 助手接入：支持从跟踪列表打开 Obsidian 仓库，并统一管理 Codex / Antigravity / WorkBuddy / Claude Code 等工具的 qbase-vault Skill。",
      "本地服务、更新与排障：在设置页集中管理服务状态、定时自动检查更新、重启/修复/安全卸载（可选清理 Skill）与诊断日志目录。",
      "平台说明：macOS 提供已签名公证的 .dmg 安装包；Windows 安装包暂未签发代码签名，浏览器下载拦截点「删除 ▾ → 保留 → 仍然保留」，首次运行弹窗点「更多信息 → 仍要运行」，可对照 Release 中 SHA256SUMS.txt 核验。",
    ],
    url: "https://github.com/zgq354/qbase/releases/tag/v0.1.0-beta.1",
  });
});

test("both publishers accept one optional notes file", () => {
  for (const parse of [parseShellArgs, args => parsePublishArgs(["--publish", ...args])]) {
    assert.equal(parse(["--notes-file", "notes.json", "--channel", "beta"]).notesFile, "notes.json");
    assert.throws(() => parse(["--notes-file"]));
    assert.throws(() => parse(["--notes-file", "a", "--notes-file", "b"]));
  }
});

test("git-only preserves notes, normal publication clears them and rollback restores validated history", async () => {
  const { objects, v1 } = legacyStore();
  const open = () => publisher({
    read: key => objects.get(key) ?? null,
    write: (key, bytes) => objects.set(key, bytes),
  }, "beta");
  const releaseNotes = { summary: "本地服务更新" };
  const writer = await open();
  await assert.rejects(writer.commit(v1, new Map(), { releaseNotes: null }), /Invalid release notes/);
  await assert.rejects(writer.commit(v1, new Map(), { gui: { ref: { release_notes: {} } } }), /Invalid release notes/);
  const first = await writer.commit(v1, new Map(), { releaseNotes });
  const second = await (await open()).commit(v1, new Map(), { gitOnly: true });
  assert.deepEqual(second.v2.release_notes, releaseNotes);
  const third = await (await open()).commit(v1);
  assert.ok(!("release_notes" in third.v2));
  const rollback = first.release_plan_id;
  assert.deepEqual((await (await open()).commit(null, new Map(), { rollback })).v2.release_notes, releaseNotes);
  first.v2.release_notes = { url: "https://example.org" };
  objects.set("channels/history/beta/" + rollback + ".json", Buffer.from(JSON.stringify(first)));
  await assert.rejects((await open()).commit(null, new Map(), { rollback }), /Invalid release notes/);
});

test("windows gui_installer publishes independent shell versions, survives CLI updates, and rolls back cleanly", async t => {
  const work = mkdtempSync(join(tmpdir(), "qbase-win-installer-test-"));
  const { objects, v1 } = legacyStore();
  const open = () => publisher({
    read: key => objects.get(key) ?? null,
    write: (key, bytes) => objects.set(key, bytes),
  }, "beta");
  const saved = new Map();
  const setEnv = (key, value) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  t.after(() => {
    for (const [k, val] of saved) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
    rmSync(work, { recursive: true, force: true });
  });
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) setEnv(key, undefined);
  const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8", timeout: 10000 }).trim();
  git("init", "-q");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "test: windows installer release");
  const skill = skillPackage();
  await (await open()).commit(null, new Map(), { skill });
  for (const [key, value] of Object.entries({
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "zgq354/qbase",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "zgq354/qbase/.github/workflows/release-windows-shell.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: git("rev-parse", "HEAD"),
  })) setEnv(key, value);

  const installerBytes = Buffer.from("MZ-fake-nsis-installer");
  const installerHash = sha256(installerBytes);
  const guiVersion = "0.1.0-beta.2";
  const path = `installers/beta/win32-x64/qbase-setup-${guiVersion}.exe`;
  const ref = {
    gui_version: guiVersion,
    format: "exe",
    sha256: installerHash,
    size: installerBytes.length,
    path,
    url: `https://dl-qbase.zgq.me/${path}`,
    release_notes: { summary: "Windows 桌面端更新" },
  };
  const cwd = process.cwd();
  process.chdir(work);
  let published;
  try {
    await assert.rejects(
      (await open()).commit(v1, new Map(), { gitOnly: true, guiInstaller: { ref, bytes: Buffer.from("tampered") } }),
      /GUI installer metadata/,
    );
    setEnv("GITHUB_WORKFLOW_REF", "zgq354/qbase/.github/workflows/release-macos-shell.yml@refs/heads/main");
    const bytes = Buffer.from("macOS GUI");
    const gui = { bytes, ref: { ...reference("gui", bytes, "zip"), gui_version: guiVersion } };
    const shell = await (await open()).commit(v1, new Map(), { gitOnly: true, gui });
    assert.deepEqual(shell.v2.components.skill, skill.ref);
    setEnv("GITHUB_WORKFLOW_REF", "zgq354/qbase/.github/workflows/release-windows-shell.yml@refs/heads/main");
    published = await (await open()).commit(v1, new Map(), { gitOnly: true, guiInstaller: { ref, bytes: installerBytes } });
    await (await open()).commit(v1, new Map(), { gitOnly: true, guiInstaller: { ref, bytes: installerBytes } });
    const differentBytes = Buffer.from("different installer bytes");
    const differentRef = { ...ref, sha256: sha256(differentBytes), size: differentBytes.length };
    await assert.rejects((await open()).commit(v1, new Map(), { gitOnly: true, guiInstaller: { ref: differentRef, bytes: differentBytes } }), /Refusing to overwrite existing installer/);
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(published.v2.components.skill, skill.ref);
  assert.deepEqual(published.v2.components.platforms["win32-x64"].gui_installer, ref);
  assert.equal(published.v2.components.platforms["win32-x64"].gui, undefined);
  const afterCli = await (await open()).commit(v1);
  assert.deepEqual(afterCli.v2.components.platforms["win32-x64"].gui_installer, ref);
  const rolledBack = await (await open()).commit(null, new Map(), { rollback: published.release_plan_id });
  assert.deepEqual(rolledBack.v2.components.platforms["win32-x64"].gui_installer, ref);
});

test("published notes contain only Unicode scalar values and round-trippable URLs", () => {
  for (const value of ["\ud800", "\udfff"]) {
    for (const input of [{ summary: value }, { items: [value] }, { url: "https://qbase.zgq.me/" + value }]) {
      assert.throws(() => validateReleaseNotes(input), /Invalid release notes/);
    }
  }
  const notes = { summary: "😀".repeat(280), items: ["😀".repeat(240)] };
  assert.deepEqual(validateReleaseNotes(notes), notes);
  assert.throws(() => validateReleaseNotes({ ...notes, items: ["😀".repeat(241)] }));
  const base = "https://qbase.zgq.me/";
  assert.equal(validateReleaseNotes({ url: base + "文" }).url, base + "%E6%96%87");
  for (const count of [55, 100]) assert.throws(() => validateReleaseNotes({ url: base + "文".repeat(count) }));
});

test("notes files require UTF-8 and cannot override rollback history", t => {
  assert.throws(() => parsePublishArgs(["--publish", "--rollback", "id", "--notes-file", "notes.json"]), /--rollback/);
  const dir = mkdtempSync(join(tmpdir(), "qbase-notes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "notes.json");
  writeFileSync(file, Buffer.concat([Buffer.from('{"summary":"'), Buffer.from([0xff]), Buffer.from('"}')]));
  assert.throws(() => readReleaseNotesFile(file), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
  writeFileSync(file, '{"summary":" 更新 "}');
  assert.deepEqual(readReleaseNotesFile(file), { summary: "更新" });
});

test("standalone uninstallers embed the shell payload lists and raw Windows PATH editor", () => {
  const rust = readFileSync("packages/shell-tauri/src/bootstrap/uninstall.rs", "utf8");
  const scripts = ["sh", "ps1"].map(ext => readFileSync("site/install." + ext, "utf8").replaceAll("\r\n", "\n"));
  const shared = readFileSync("scripts/release/uninstall.cjs", "utf8").trim();
  for (const script of scripts) assert.ok(script.includes(shared));
  for (const [index, target] of ["unix", "windows"].entries()) {
    for (const part of ["NODE_PARTS", "GIT_PARTS"]) {
      const parts = rust.split("#[cfg(" + target + ")]\nconst " + part)[1].split("];")[0];
      for (const [, name] of parts.matchAll(/"([^"]+)"/g)) assert.ok(scripts[index].includes(JSON.stringify(name)), name);
    }
  }
  assert.ok(scripts[1].includes(readFileSync("packages/shell-tauri/src/bootstrap/user-path.ps1", "utf8").trim()));
});

test("first-install scripts negotiate shared runtime and guard runtime leftovers", () => {
  const shell = readFileSync("site/install.sh", "utf8");
  const powershell = readFileSync("site/install.ps1", "utf8");
  assert.match(shell, /shared_runtime_v1 === true && c\?\.managed_layout === true/);
  assert.match(shell, /# --- legacy embedded-runtime compat \(removable\) ---/);
  assert.match(shell, /runtime\/node\.\$node_hash\/bin\/node/);
  assert.match(powershell, /shared_runtime_v1 -ceq \$true -and \$caps\.managed_layout -ceq \$true/);
  assert.match(powershell, /# --- legacy embedded-runtime compat \(removable\) ---/);
  assert.ok(powershell.includes("'@\"%~dp0..\\runtime\\node.' + $nodeHash + '\\node.exe\" \"%~dp0cli.mjs\" %*'"));
  assert.match(powershell, /%~dp0\.\.\\release\.\*'/);
});

test("dual-root removal validates all content, transactions and SQLite writers before deleting either tree", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const win = process.platform === "win32";
  const home = mkdtempSync(join(tmpdir(), "qbase-uninstall-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const parent = join(home, win ? "Programs/qbase" : ".local/share/qbase");
  const oldParent = join(home, win ? "qbase" : ".local/share/qbase");
  const current = join(parent, "managed"), old = join(oldParent, "preview");
  const roots = [current, old];
  const env = { ...process.env, HOME: home, LOCALAPPDATA: home, USERPROFILE: home, QBASE_DATA_HOME: join(home, "data") };
  const remove = () => spawnSync(win ? "powershell.exe" : "sh", win
    ? ["-NoProfile", "-File", "site/install.ps1", "-Uninstall"]
    : ["site/install.sh", "--uninstall"], { env, timeout: 15000, encoding: "utf8" });
  const receipts = roots.map((root, index) => {
    const dir = join(root, "release.active");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, index ? "preview.json" : "release.json");
    writeFileSync(file, JSON.stringify(manifest));
    return file;
  });
  const refuse = () => {
    const result = remove();
    assert.ok(result.status > 0, result.stderr);
    for (const file of receipts) assert.deepEqual(JSON.parse(readFileSync(file)), manifest);
  };
  for (const [name, contents] of [
    ["cache", "private"], ["bin", "private"], ["release.active/ui", "private"],
    ["release.active/previous.cmd", "custom"], ["release.active/release-v2.json", "{}"],
    ["v2-migrated.json", "{}"], ["update-state.json", '{"schema_version":1,"state":"swapping"}'],
    ["gui-update-state.json", '{"schema_version":1,"state":"verifying"}'],
  ]) {
    const path = join(old, name);
    writeFileSync(path, contents);
    refuse();
    assert.equal(readFileSync(path, "utf8"), contents);
    rmSync(path);
  }
  mkdirSync(join(old, "cache"));
  const archive = join(old, "cache", "a".repeat(64) + ".tar.gz");
  writeFileSync(archive, "not an archive");
  refuse();
  rmSync(archive);
  const db = new DatabaseSync(join(old, "update.lock.sqlite"));
  try {
    db.exec("CREATE TABLE probe(id); DROP TABLE probe; BEGIN IMMEDIATE");
    refuse();
  } finally { db.close(); }
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  for (const root of roots) assert.ok(!existsSync(root));
});

test("Windows uninstall falls back to bundled Node when PATH Node rejects the SQLite probe", { skip: process.platform !== "win32" }, t => {
  const home = mkdtempSync(join(tmpdir(), "qbase-node-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Programs/qbase/managed");
  const release = join(root, "release.active");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "release.json"), JSON.stringify(manifest));
  // whoami.exe rejects -e and exits nonzero, like Node without node:sqlite.
  copyFileSync(join(process.env.SystemRoot, "System32/whoami.exe"), join(home, "node.exe"));
  const env = { ...process.env, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "data") };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path");
  env[pathKey] = home + ";" + env[pathKey];
  const remove = () => spawnSync("powershell.exe", ["-NoProfile", "-File", "site/install.ps1", "-Uninstall"],
    { env, timeout: 15000, encoding: "utf8" });
  const blocked = remove();
  assert.match(blocked.stderr, /node:sqlite/);
  assert.ok(existsSync(root));
  copyFileSync(process.execPath, join(release, "node.exe"));
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(root));
});

test("Windows uninstall without a legacy root preserves sibling GUI files and creates no preview lock", { skip: process.platform !== "win32" }, t => {
  const home = mkdtempSync(join(tmpdir(), "qbase-split-uninstall-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const installRoot = join(home, "Programs/qbase");
  mkdirSync(installRoot, { recursive: true });
  const app = join(installRoot, "qbase.exe");
  const uninstaller = join(installRoot, "uninstall.exe");
  writeFileSync(app, "desktop binary sentinel");
  writeFileSync(uninstaller, "uninstaller sentinel");
  const env = { ...process.env, LOCALAPPDATA: home, QBASE_DATA_HOME: join(home, "qbase") };
  const result = spawnSync("powershell.exe", ["-NoProfile", "-File", "site/install.ps1", "-Uninstall"],
    { env, timeout: 15000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(app, "utf8"), "desktop binary sentinel");
  assert.equal(readFileSync(uninstaller, "utf8"), "uninstaller sentinel");
  assert.equal(existsSync(join(home, "qbase/preview.install.lock")), false);
});

test("an interrupted bootstrap with only an idle SQLite lock can retire alongside an old root", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const home = mkdtempSync(join(tmpdir(), "qbase-residue-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const win = process.platform === "win32";
  const parent = join(home, win ? "Programs/qbase" : ".local/share/qbase");
  const oldParent = join(home, win ? "qbase" : ".local/share/qbase");
  const current = join(parent, "managed");
  const old = join(oldParent, "preview");
  mkdirSync(current, { recursive: true });
  mkdirSync(join(old, "release.old"), { recursive: true });
  const receipt = join(old, "release.old/preview.json");
  writeFileSync(receipt, JSON.stringify(manifest));
  const dbFile = join(current, "update.lock.sqlite");
  const remove = () => spawnSync(win ? "powershell.exe" : "sh", win
    ? ["-NoProfile", "-File", "site/install.ps1", "-Uninstall"]
    : ["site/install.sh", "--uninstall"], {
    env: { ...process.env, HOME: home, LOCALAPPDATA: home, USERPROFILE: home, QBASE_DATA_HOME: join(home, "data") },
    timeout: 15000, encoding: "utf8",
  });
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("CREATE TABLE personal(id)");
    assert.ok(remove().status > 0);
    db.exec("DROP TABLE personal; BEGIN IMMEDIATE");
    assert.ok(remove().status > 0);
    assert.ok(existsSync(dbFile) && existsSync(receipt));
  } finally { db.close(); }
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(current) && !existsSync(old));
});

test("uninstall compares the journal launcher through a symlinked share directory", { skip: process.platform === "win32" }, t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "qbase-share-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "storage/qbase/managed");
  const active = join(root, "release.active");
  mkdirSync(active, { recursive: true });
  mkdirSync(join(root, "bin"));
  mkdirSync(join(home, ".local"));
  symlinkSync(join(home, "storage"), join(home, ".local/share"));
  writeFileSync(join(active, "release.json"), JSON.stringify(manifest));
  const launcher = join(root, "bin/qbase");
  writeFileSync(launcher, '#!/bin/sh\n# qbase-managed\ndir="$HOME/.local/share/qbase/managed/release.active"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n', { mode: 0o755 });
  chmodSync(launcher, 0o755);
  const tx = {
    schema_version: 1, transaction_id: "tx", state: "committed", daemon_was_running: false,
    from_release: join(root, "release.previous"), to_release: active, launcher_path: launcher,
    from_version: "old", to_version: manifest.version, started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
  };
  const journal = join(root, "update-state.json");
  const remove = () => spawnSync("sh", ["site/install.sh", "--uninstall"], {
    env: { ...process.env, HOME: home, QBASE_DATA_HOME: join(home, "data") }, timeout: 15000, encoding: "utf8",
  });
  writeFileSync(journal, JSON.stringify({ ...tx, launcher_path: join(home, "unrelated") }));
  assert.ok(remove().status > 0);
  assert.ok(existsSync(launcher));
  writeFileSync(journal, JSON.stringify(tx));
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(root) && existsSync(join(home, ".local/share")));
});

test("uninstall preserves a live foreign daemon sharing the data home", { skip: process.platform === "win32" }, async t => {
  const home = realpathSync(mkdtempSync("/tmp/qb-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, ".local/share/qbase/managed");
  const active = join(root, "release.active");
  mkdirSync(join(active, "bin"), { recursive: true });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(active, "release.json"), JSON.stringify(manifest));
  const launcher = join(root, "bin/qbase");
  writeFileSync(launcher, '#!/bin/sh\n# qbase-managed\ndir="$HOME/.local/share/qbase/managed/release.active"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n');
  chmodSync(launcher, 0o755);
  const node = join(active, "bin/node");
  writeFileSync(node, '#!/bin/sh\ntouch "$HOME/stop-called"\n');
  chmodSync(node, 0o755);
  writeFileSync(join(active, "cli.mjs"), "");
  const data = join(home, "data");
  const runtime = join(data, "runtime");
  mkdirSync(runtime, { recursive: true });
  const info = join(runtime, "daemon.json");
  const record = JSON.stringify({ pid: process.pid, install_id: "a".repeat(12), release_id: "b".repeat(64) });
  writeFileSync(info, record);
  const socket = join(runtime, "daemon.sock");
  const server = createServer().listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  const result = spawnSync("sh", ["site/install.sh", "--uninstall"], {
    env: { ...process.env, HOME: home, QBASE_DATA_HOME: data }, timeout: 15000, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(root) && !existsSync(join(home, "stop-called")));
  assert.equal(readFileSync(info, "utf8"), record);
  assert.ok(existsSync(socket));
});

test("Skill references require canonical channel versions, metadata and bounded text", () => {
  const { ref } = skillPackage();
  for (const channel of ["beta", "canary", "stable"]) {
    const valid = skillPackage(1, channel).ref;
    validateSkillRef({ ...valid, size: 2097152, summary: "文".repeat(280), requires_capabilities: ["vault.read_file.v1"] }, channel);
    for (const field of ["skill_version", "min_cli_version"]) {
      for (const bad of ["01.2.3", "1.2.3-beta.01", "1.2.3-canary.0", "0.1.0+test", [valid[field]],
        channel === "beta" ? "0.1.0-canary.1" : "0.1.0-beta.1"]) {
        assert.throws(() => validateSkillRef({ ...valid, [field]: bad }, channel), /Skill/);
      }
    }
  }
  for (const field of Object.keys(ref)) assert.throws(() => validateSkillRef({ ...ref, [field]: undefined }, "beta"), /Skill/);
  for (const [field, values] of Object.entries({
    name: ["other"], protocol: ["qbase/v1"], format: ["zip"], size: [0, -1, 0.5, 2097153, "1"],
    path: [ref.path.replace("skill", "ui"), ref.path.replace(/\/..\//, "/../"), ref.path + ".zip"],
    sha256: [ref.sha256.toUpperCase()], entry_sha256: ["a".repeat(63)], manifest_sha256: [[ref.sha256]],
    summary: [null, " ", "a\nb", "a\u007f", "\ud800", "x".repeat(281)],
    requires_capabilities: ["bad", [1], ["a..b"], ["../bad"]],
  })) for (const value of values) assert.throws(() => validateSkillRef({ ...ref, [field]: value }, "beta"), /Skill/);
});

function skillStore() {
  const { objects, v1, one } = legacyStore();
  const open = () => publisher({
    read: key => objects.get(key) ?? null,
    write: (key, bytes) => objects.set(key, bytes),
  }, "beta");
  const commit = async (options, next = null) => (await open()).commit(next, new Map(), options);
  return { objects, v1, one, open, commit };
}

test("Skill-only commits preserve active components without UI builds; full rollback follows history", async t => {
  const { commit, open, v1 } = skillStore();
  const work = mkdtempSync(join(tmpdir(), "qbase-skill-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const first = skillPackage(), second = skillPackage(2);
  const cwd = process.cwd();
  async function independent(options, expected) {
    const before = (await open()).active.v2;
    process.chdir(work);
    try {
      const plan = await commit(options);
      assert.notEqual(plan.release_plan_id, before.release_plan_id);
      assert.deepEqual(plan.v2, { ...before, release_plan_id: plan.release_plan_id, published_at: plan.v2.published_at,
        components: { ...before.components, skill: expected } });
      assert.deepEqual((await open()).active, plan);
      return plan.release_plan_id;
    } finally { process.chdir(cwd); }
  }
  const id = await independent({ skill: first }, first.ref);
  const next = { ...v1, version: "0.1.0-beta.7" };
  const cli = await commit({}, next);
  assert.deepEqual(cli.v2.components.skill, first.ref);
  for (const options of [{ gitOnly: true }, { stagedUi: cli.v2.components.ui, releaseNotes: { summary: "新版" } }]) {
    assert.deepEqual((await commit(options, next)).v2.components.skill, first.ref);
  }
  const newer = await independent({ skill: second }, second.ref);
  await independent({ skillRollback: id }, first.ref);
  await assert.rejects(commit({ skillRollback: "fixture-plan" }), /Missing historical Skill/);
  assert.deepEqual((await commit({ rollback: newer })).v2.components.skill, second.ref);
  assert.deepEqual((await commit({ rollback: id })).v2.components.skill, first.ref);
  assert.ok(!("skill" in (await commit({ rollback: "fixture-plan" })).v2.components));
});

test("Skill failures block active loads and history rollback before the pointer changes", async () => {
  const { objects, one, open, commit } = skillStore();
  const skill = skillPackage();
  await assert.rejects(commit({ skill: { ...skill, bytes: Buffer.from("invalid") } }), /Skill archive/);
  const plan = await commit({ skill });
  const active = objects.get(one);
  await commit({ rollback: "fixture-plan" });
  const clean = objects.get(one);
  for (const bytes of [null, Buffer.from("short"), Buffer.alloc(skill.bytes.length)]) {
    objects.set(skill.ref.path, bytes);
    objects.set(one, active);
    await assert.rejects(open(), /blobs\/skill/);
    objects.set(one, clean);
    await assert.rejects(commit({ rollback: plan.release_plan_id }), /blobs\/skill/);
    assert.deepEqual(objects.get(one), clean);
  }
  objects.set(skill.ref.path, skill.bytes);
  plan.v2.components.skill.protocol = "other";
  objects.set(`channels/history/beta/${plan.release_plan_id}.json`, Buffer.from(JSON.stringify(plan)));
  await assert.rejects(commit({ rollback: plan.release_plan_id }), /Skill metadata/);
});
