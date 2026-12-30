import { skillChannel } from "../tests/skill-channel-fixture.js";
import { runSelfUpdate } from "../runtime/updates.js";
import { installSkill, uninstallSkill, SkillLocalChangesError, SkillTargetLinkedError } from "../integrations/skill-installation.js";
import { forwarder, launcherFor } from "./managed-launcher.js";
import {stageUi} from "../http/ui-fixture.js";
import {fingerprint} from "../http/http-business.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, readlink, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { requestHttp, startDaemonServer, stopDaemon, type DaemonInfo, type StartDaemonBackgroundOptions } from "../runtime/daemon.js";
import {
  acquireUpdateLock,
  checkUpdates,
  DaemonDrainFailedError,
  PortableInstallUnsupportedError,
  renameWithRetry,
  SelfUpdateRollbackError,
  testRelease,
  UpdateLockBusyError,
  type UpdateTransactionState,
} from "./distribution.js";
import { installIntegrationSkill, uninstallIntegrationSkill } from "../integrations/integrations.js";
import { formatInstallMetadata, resolveInstallIdentity } from "./install-identity.js";

test("testRelease uses one strict self-test process and cleanly falls back for old CLIs", async context => {
  if (process.platform === "win32") return context.skip("The staged executable fixture uses a POSIX script");
  const root = await mkdtemp(join(tmpdir(), "qbase-test-release-"));
  context.after(async () => rm(root, { recursive: true, force: true }));
  const expected = "1.2.3-preview.test";
  const receipt = Buffer.from('{"schema_version":1,"version":"1.2.3-preview.test"}');
  const makeRelease = async (name: string, mode: "valid" | "wrong-version" | "missing-ui" | "missing-vault" | "legacy") => {
    const dir = join(root, name);
    const bin = join(dir, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(dir, "cli.mjs"), "// fixture\n");
    const calls = join(dir, "calls.txt");
    if (mode !== "legacy") await writeFile(join(dir, "release-v2.json"), "{}\n");
    const payload = {
      schema_version: 1,
      version: mode === "wrong-version" ? "qbase wrong" : `qbase ${expected}`,
      update_capabilities: ["stable", "beta", "canary"],
      distribution_capabilities: {
        schema_version: 1, manifest_versions: [1, 2], internal_launcher: true, managed_layout: true,
      },
      ...(mode !== "missing-ui" && mode !== "legacy" ? { ui: { ui_mode: "full" } } : {}),
      init_ok: true,
    };
    const script = mode === "legacy"
      ? `#!/bin/sh
echo "$2" >> '${calls}'
if [ "$2" = "--self-test" ]; then exit 1; fi
if [ "$2" = "--version" ]; then echo 'qbase ${expected}'; exit 0; fi
if [ "$2" = "--update-capabilities" ]; then echo '["stable","beta","canary"]'; exit 0; fi
if [ "$2" = "--distribution-capabilities" ]; then echo '{"schema_version":1,"manifest_versions":[1,2],"internal_launcher":true,"managed_layout":true}'; exit 0; fi
if [ "$2" = "init" ]; then mkdir -p "$3/.qbase"; echo '{}'; exit 0; fi
exit 1
`
      : `#!/bin/sh
echo "$2" >> '${calls}'
if [ "$2" = "--self-test" ]; then
  ${mode === "missing-vault" ? ":" : 'mkdir -p "$4/.qbase"'}
  echo '${JSON.stringify(payload)}'
  exit 0
fi
exit 1
`;
    const nodePath = join(bin, "node");
    await writeFile(nodePath, script, { mode: 0o755 });
    await chmod(nodePath, 0o755);
    return { dir, calls };
  };

  const valid = await makeRelease("valid", "valid");
  assert.equal(await testRelease(valid.dir, expected, receipt), true);
  assert.equal((await readFile(valid.calls, "utf8")).trim(), "--self-test");
  assert.deepEqual(await readFile(join(valid.dir, "release.json")), receipt);

  for (const mode of ["wrong-version", "missing-ui", "missing-vault"] as const) {
    const invalid = await makeRelease(mode, mode);
    await assert.rejects(testRelease(invalid.dir, expected, receipt));
    assert.equal((await readFile(invalid.calls, "utf8")).trim(), "--self-test", `${mode} must fail without legacy probes`);
  }

  const legacy = await makeRelease("legacy", "legacy");
  assert.equal(await testRelease(legacy.dir, expected), true);
  assert.deepEqual((await readFile(legacy.calls, "utf8")).trim().split("\n"), [
    "--self-test", "--version", "--update-capabilities", "--distribution-capabilities", "init",
  ]);
});

test("CLI single-process self-test reports capabilities and initializes a probe vault", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-self-test-cli-"));
  context.after(async () => rm(root, { recursive: true, force: true }));
  const vault = join(root, "vault");
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const result = execFileSync(process.execPath, [cli, "--self-test", "--probe-vault", vault], {
    encoding: "utf8", env: { ...process.env, QBASE_DATA_HOME: join(root, "data") },
  });
  const payload = JSON.parse(result);
  assert.equal(payload.schema_version, 1);
  assert.match(payload.version, /^qbase /);
  assert.deepEqual(payload.update_capabilities, ["stable", "beta", "canary"]);
  assert.deepEqual(payload.distribution_capabilities, {
    schema_version: 1, manifest_versions: [1, 2], ui_bundle: true, internal_launcher: true, managed_layout: true, shared_runtime_v1: true, gui_swap: true,
  });
  assert.equal(payload.init_ok, true);
  assert.ok(existsSync(join(vault, ".qbase")));
});

test("Skill installs verify bytes, skip unchanged files and preserve local edits", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-skill-"));
  const env = process.env;
  process.env = {
    ...env,
    QBASE_DATA_HOME: root,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(process.env.CODEX_HOME!);
  const file = join(root, "codex", "skills", "qbase-vault", "SKILL.md");
  const url = "https://qbase.zgq.me/skills/qbase-vault/SKILL.md";
  let text = "first";
  let corrupt = false;
  let downloads = 0;
  context.mock.method(globalThis, "fetch", async (path: string) => {
    if (path.includes("/channels/v2/")) return Response.json(skillChannel());
    const sha256 = createHash("sha256").update(text).digest("hex");
    if (path === url) {
      downloads++;
      return new Response(corrupt ? "wrong" : text);
    }
    if (path === "https://dl-qbase.zgq.me/channels/beta.json") {
      const keys = ["cli", "git", "node"].map(name => [`${process.platform}-${process.arch}-${name}`, sha256]);
      return Response.json({ schema_version: 1, channel: "beta", version: "0.1.0", ...Object.fromEntries(keys) });
    }
    assert.equal(path, "https://qbase.zgq.me/manifest.json");
    return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url, sha256 } });
  });
  await installSkill([]);
  await installSkill(["--target", "codex"]);
  assert.equal(downloads, 1);
  const initialCheck = await checkUpdates();
  assert.equal(initialCheck.components["skill:codex"], "current");
  assert.deepEqual(initialCheck.outdatedSkills, []);
  const assertUnsafe = async () => {
    const report = await checkUpdates();
    assert.equal(report.components["skill:codex"], "unavailable");
    assert.deepEqual(report.outdatedSkills, []);
  };
  await writeFile(file, Buffer.alloc(256 * 1024 + 1));
  await assertUnsafe();
  await rm(file);
  await mkdir(file);
  await assertUnsafe();
  await rm(file, { recursive: true });
  if (process.platform !== "win32") {
    const external = join(root, "external");
    await writeFile(external, text);
    await symlink(external, file);
    await assertUnsafe();
    await rm(file);
  }
  await writeFile(file, text);
  text = "next";
  corrupt = true;
  await assert.rejects(installSkill([]), /SHA-256 mismatch/);
  assert.equal(await readFile(file, "utf8"), "first");
  corrupt = false;
  await installSkill([]);
  assert.equal(await readFile(file, "utf8"), "next");
  await writeFile(file, "custom");
  await assert.rejects(installSkill([]), /Local changes/);
  await installSkill(["--dir", join(root, "claude", "skills")]);
  await installSkill(["--target", "agy"]);
  await installSkill(["--target", "pi"]);
  await installSkill(["--target", "dsh"]);
  if (!process.stdin.isTTY) await assert.rejects(installSkill([]), /Specify/);
  const { components, outdatedSkills } = await checkUpdates();
  assert.equal(components.cli, "unknown");
  assert.equal(components["skill:claude"], "current");
  assert.equal(components["skill:agy"], "current");
  assert.equal(components["skill:pi"], "current");
  assert.equal(components["skill:dsh"], "current");
  assert.equal(components["skill:codex"], "different");
  assert.deepEqual(outdatedSkills, ["codex"]);
  await assert.rejects(uninstallSkill(["--unknown"]), /Usage/);
  if (!process.stdin.isTTY) await assert.rejects(uninstallSkill([]), /Specify/);
  await assert.rejects(uninstallSkill(["--target", "codex"]), SkillLocalChangesError);
  assert.equal(await readFile(file, "utf8"), "custom");
  await uninstallSkill(["--force", "--target", "codex"]);
  assert.equal(existsSync(join(root, "codex", "skills", "qbase-vault")), false);

  const dir = join(root, "pi", "skills", "qbase-vault");
  const extra = join(dir, "notes.md");
  await writeFile(extra, "keep");
  assert.match(await uninstallSkill(["--target", "pi"]), /^Uninstalled:/);
  assert.equal(await readFile(extra, "utf8"), "keep");
  const piFile = join(dir, "SKILL.md");
  assert.equal(existsSync(piFile), false);
  await writeFile(piFile, "unmanaged");
  await assert.rejects(uninstallSkill(["--target", "pi"]), SkillLocalChangesError);
  await assert.rejects(uninstallSkill(["--dir", join(root, "pi", "skills"), "--force"]), SkillLocalChangesError);
  assert.equal(await readFile(piFile, "utf8"), "unmanaged");
  await rm(piFile);
  if (process.platform !== "win32") {
    await symlink(extra, piFile);
    await assert.rejects(uninstallSkill(["--target", "pi", "--force"]), SkillTargetLinkedError);
    assert.equal(await readFile(piFile, "utf8"), "keep");
  }

  const stale = join(root, "agy", "skills", "qbase-vault", "SKILL.md");
  const receipt = join(root, "skills", createHash("sha256").update(stale).digest("hex"));
  assert.ok(existsSync(receipt));
  await rm(stale);
  for (let i = 0; i < 2; i++) assert.equal(await uninstallSkill(["--target", "agy"]), `Not installed: ${stale}`);
  assert.equal(existsSync(receipt), false);
  assert.equal(existsSync(join(root, "agy", "skills", "qbase-vault")), false);
  if (process.platform !== "win32") await rm(piFile);
  await context.test("custom Claude home isolates both operations from the managed default", async () => {
    const custom = join(root, "custom-claude");
    const options = { clientHomes: { claude: custom } };
    const relative = join("skills", "qbase-vault", "SKILL.md");
    const defaultFile = join(root, "claude", relative);
    const customFile = join(custom, relative);
    text = "custom release";
    await installIntegrationSkill("claude", options);
    assert.equal(await readFile(defaultFile, "utf8"), "next");
    assert.equal(await readFile(customFile, "utf8"), text);
    const status = await uninstallIntegrationSkill("claude", options);
    assert.equal(status.clients.find(c => c.target === "claude")?.skillInstalled, false);
    assert.equal(existsSync(customFile), false);
    assert.equal(await readFile(defaultFile, "utf8"), "next");
  });
  await uninstallSkill(["--target", "claude"]);
  const last = join(root, "dsh", "skills", "qbase-vault");
  assert.equal(await uninstallSkill([]), `Uninstalled: ${join(last, "SKILL.md")}`);
  assert.equal(existsSync(last), false);
});

test("qbase update reuses cached runtimes, verifies SHA-256, smoke-tests, and swaps launcher atomically", async context => {
  if (process.platform === "win32") return; // tar-based unit fixture runs on Unix; Windows uses Expand-Archive
  const root = await mkdtemp(join(tmpdir(), "qbase-self-update-"));
  const originalHome = process.env.HOME;
  process.env.HOME = root;
  assert.equal(homedir(), root);
  const prevEnv = process.env;
  process.env = {
    ...prevEnv,
    QBASE_DATA_HOME: join(root, "data"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = prevEnv;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(root, { recursive: true, force: true });
  });

  const platform = `${process.platform}-${process.arch}`;
  const managedRoot = join(root, "managed");
  const oldRelease = join(managedRoot, "release.old123456789");
  const cacheDir = join(managedRoot, "cache");
  const binDir = join(root, "bin");
  const launcherPath = join(binDir, "qbase");
  await mkdir(oldRelease, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  // Rejects non-managed install (no release.json)
  await assert.rejects(
    runSelfUpdate({ installDir: join(root, "source-checkout"), launcherPath }),
    /managed installs/,
  );

  // Build synthetic tar.gz archives for node, git, and cli v2
  const packTar = async (files: Record<string, { content: string; mode?: number }>) => {
    const dir = await mkdtemp(join(root, "pack-"));
    for (const [rel, spec] of Object.entries(files)) {
      const target = join(dir, rel);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, spec.content, "utf8");
      if (spec.mode) await chmod(target, spec.mode);
    }
    const tarFile = join(root, `arc-${Math.random().toString(16).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", tarFile, "."], { cwd: dir });
    const bytes = await readFile(tarFile);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return { bytes, sha };
  };

  const fakeNodeScript = `#!/bin/sh
if [ "$2" = "--version" ]; then echo "qbase 0.1.0-preview.newsha1"; exit 0; fi
if [ "$2" = "--update-capabilities" ]; then echo '["stable","beta","canary"]'; exit 0; fi
if [ "$2" = "init" ]; then echo '{"ok":true}'; exit 0; fi
exit 1
`;
  const nodeArc = await packTar({ "bin/node": { content: fakeNodeScript, mode: 0o755 } });
  const gitArc = await packTar({ "git/COPYING": { content: "GPL-2\n" } });
  const cliArc = await packTar({ "cli.mjs": { content: "// updated cli\n" } });

  // Pre-seed cache with node & git so update should only download cli
  await writeFile(join(cacheDir, `${nodeArc.sha}.tar.gz`), nodeArc.bytes);
  await writeFile(join(cacheDir, `${gitArc.sha}.tar.gz`), gitArc.bytes);

  const oldManifest = {
    schema_version: 1,
    channel: "beta",
    version: "0.1.0-preview.oldsha0",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: "0".repeat(64),
  };
  const newManifest = {
    schema_version: 1,
    channel: "beta",
    version: "0.1.0-preview.newsha1",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: cliArc.sha,
  };
  await writeFile(join(oldRelease, "release.json"), JSON.stringify(oldManifest));
  await writeFile(launcherPath, `#!/bin/sh\n# qbase-managed\ndir="${oldRelease}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`, { mode: 0o755 });

  let corruptCli = true;
  let serveOld = false;
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/channels/v2/")) return new Response(null,{status:404});
    if (url === "https://dl-qbase.zgq.me/channels/beta.json") {
      return Response.json(serveOld ? oldManifest : newManifest);
    }
    if (url === `https://dl-qbase.zgq.me/objects/${cliArc.sha}.tar.gz`) {
      return new Response(corruptCli ? Buffer.from("corrupted") : cliArc.bytes);
    }
    if (url === "https://qbase.zgq.me/manifest.json") {
      return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md", sha256: "a".repeat(64) } });
    }
    return new Response("not found", { status: 404 });
  });

  // 1. Corrupt CLI download fails safely and keeps old launcher intact
  await assert.rejects(runSelfUpdate({ installDir: oldRelease, launcherPath }), /cli SHA-256 mismatch/);
  assert.ok((await readFile(launcherPath, "utf8")).includes(oldRelease));

  // 2. Already up-to-date short-circuits cleanly
  serveOld = true;
  const noop = await runSelfUpdate({ installDir: oldRelease, launcherPath });
  assert.equal(noop.updated, false);

  // 3. Valid update downloads only cli, reuses cached node/git, and swaps launcher atomically
  serveOld = false;
  corruptCli = false;
  const res = await runSelfUpdate({ installDir: oldRelease, launcherPath });
  assert.equal(res.updated, true);
  assert.equal(res.fromVersion, "0.1.0-preview.oldsha0");
  assert.equal(res.toVersion, "0.1.0-preview.newsha1");
  assert.deepEqual(res.downloaded, ["cli"]);
  assert.deepEqual(res.cached, ["node", "git"]);
  const nextLauncher = await readFile(launcherPath, "utf8");
  assert.ok(nextLauncher.includes("# qbase-preview"));
  assert.ok(!nextLauncher.includes(oldRelease));
  assert.ok(existsSync(oldRelease), "previous known-good release directory must be retained");

  const external = join(root, ".local/bin/qbase");
  await mkdir(join(root, ".local/bin"), { recursive: true });
  for (const conflict of ["script", "symlink", "permissions", "legacy"]) {
    const managed = join(root, conflict, "managed");
    await mkdir(join(managed, "cache"), { recursive: true });
    for (const archive of [nodeArc, gitArc]) await writeFile(join(managed, "cache", archive.sha + ".tar.gz"), archive.bytes);
    const dir = join(managed, "release.old");
    await mkdir(dir, { recursive: true });
    await mkdir(join(managed, "bin"));
    await writeFile(join(dir, "release.json"), JSON.stringify(oldManifest));
    const internal = join(managed, "bin/qbase");
    await writeFile(internal, launcherFor(dir), { mode: 0o755 });
    const content = conflict === "permissions" || conflict === "legacy" ? launcherFor(dir) : "#!/bin/sh\necho personal\n";
    if (conflict === "symlink") await symlink(internal, external);
    else await writeFile(external, content, { mode: conflict === "permissions" ? 0o700 : 0o755 });
    const before = await lstat(external);
    assert.equal((await runSelfUpdate({ installDir: dir })).updated, true);
    assert.ok(!(await readFile(internal, "utf8")).includes(dir));
    if (conflict === "legacy") {
      assert.equal(await readFile(external, "utf8"), forwarder);
      continue;
    }
    const after = await lstat(external);
    assert.deepEqual([after.ino, after.mode], [before.ino, before.mode]);
    if (conflict === "symlink") assert.equal(await readlink(external), internal);
    else assert.equal(await readFile(external, "utf8"), content);
    await rm(external);
  }
});

test("managed updates stage CLI before Node, reuse shared runtimes, collect old hashes, and downgrade safely", async context => {
  if (process.platform === "win32") return context.skip("The synthetic archives use POSIX launchers");
  const home = await mkdtemp(join(tmpdir(), "qbase-shared-update-"));
  const previousNode = process.env.QBASE_TEST_NODE;
  process.env.QBASE_TEST_NODE = process.execPath;
  context.after(async () => {
    if (previousNode === undefined) delete process.env.QBASE_TEST_NODE;
    else process.env.QBASE_TEST_NODE = previousNode;
    await rm(home, { recursive: true, force: true });
  });

  const platform = `${process.platform}-${process.arch}`;
  const managedRoot = join(home, "managed");
  const oldRelease = join(managedRoot, "release.old");
  const cache = join(managedRoot, "cache");
  const launcherPath = join(managedRoot, "bin/qbase");
  await mkdir(oldRelease, { recursive: true });
  await mkdir(cache, { recursive: true });
  await mkdir(join(managedRoot, "bin"), { recursive: true });

  const archive = async (files: Record<string, string>, links: Record<string, string> = {}) => {
    const source = await mkdtemp(join(home, "archive-src-"));
    for (const [path, content] of Object.entries(files)) {
      const target = join(source, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      if (path === "bin/node" || path === "git/bin/git") await chmod(target, 0o755);
    }
    for (const [path, target] of Object.entries(links)) {
      const link = join(source, path);
      await mkdir(dirname(link), { recursive: true });
      await symlink(target, link);
    }
    const file = join(home, `archive-${Math.random().toString(16).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", file, "."], { cwd: source });
    const bytes = await readFile(file);
    const sha = createHash("sha256").update(bytes).digest("hex");
    await rm(source, { recursive: true, force: true });
    return { bytes, sha };
  };
  const nodeArchive = async (revision: string) => archive({
    "bin/node": `#!/bin/sh\n# ${revision}\nexec "$QBASE_TEST_NODE" "$@"\n`,
    "node.LICENSE": "node license\n",
  });
  const realArchive = async (files: Record<string, string>, links: Record<string, string> = {}) => archive(files, links);
  const capability = (shared: boolean) => ({
    schema_version: 1, manifest_versions: [1, 2], ui_bundle: true, internal_launcher: true,
    managed_layout: shared, shared_runtime_v1: shared, gui_swap: true,
  });
  const cliArchive = async (version: string, shared: boolean) => realArchive({
    "cli.mjs": `import { mkdirSync } from "node:fs";\nconst [cmd, , vault] = process.argv.slice(2);\n` +
      `const dist = ${JSON.stringify(capability(shared))};\n` +
      `if (cmd === "--distribution-capabilities") console.log(JSON.stringify(dist));\n` +
      `else if (cmd === "--self-test") { mkdirSync(vault + "/.qbase", { recursive: true }); console.log(JSON.stringify({ schema_version: 1, version: ${JSON.stringify(`qbase ${version}`)}, update_capabilities: ["stable", "beta", "canary"], distribution_capabilities: dist, init_ok: true })); }\n` +
      `else if (cmd === "--version") console.log(${JSON.stringify(`qbase ${version}`)});\n` +
      `else if (cmd === "--update-capabilities") console.log('["stable","beta","canary"]');\n` +
      `else if (cmd === "init") console.log('{}');\n` +
      `else process.exit(1);\n`,
  });
  const legacyCliArchive = async (version: string) => realArchive({
    "cli.mjs": `const cmd = process.argv[2];\nif (cmd === "--version") console.log(${JSON.stringify(`qbase ${version}`)});\n` +
      `else if (cmd === "--update-capabilities") console.log('["stable","beta","canary"]');\n` +
      `else if (cmd === "--distribution-capabilities" || cmd === "--self-test") process.exit(1);\n` +
      `else if (cmd === "init") console.log('{}');\nelse process.exit(1);\n`,
  });
  const git = await realArchive({
    "git/COPYING": "GPL\n",
    "git/bin/git": "#!/bin/sh\nexit 0\n",
  }, { "git/bin/git-upload-pack": "git", "git/bin/git-receive-pack": "git" });
  const node1 = await nodeArchive("node-one");
  let cli = await cliArchive("0.1.0-preview.shared01", true);
  const archives = new Map<string, Buffer>([[git.sha, git.bytes], [node1.sha, node1.bytes], [cli.sha, cli.bytes]]);
  const oldReceipt = {
    schema_version: 1, channel: "beta", version: "0.1.0-preview.old0001",
    [`${platform}-node`]: "1".repeat(64), [`${platform}-git`]: "2".repeat(64), [`${platform}-cli`]: "3".repeat(64),
  };
  await writeFile(join(oldRelease, "release.json"), JSON.stringify(oldReceipt));
  await writeFile(join(oldRelease, "install.json"), formatInstallMetadata("managed", managedRoot, "beta"));
  await writeFile(launcherPath, launcherFor(oldRelease), { mode: 0o755 });
  let manifest = {
    schema_version: 1, channel: "beta", version: "0.1.0-preview.shared01",
    [`${platform}-node`]: node1.sha, [`${platform}-git`]: git.sha, [`${platform}-cli`]: cli.sha,
  };
  context.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/channels/v2/")) return new Response(null, { status: 404 });
    if (url === "https://dl-qbase.zgq.me/channels/beta.json") return Response.json(manifest);
    const match = /\/objects\/([a-f0-9]{64})\.tar\.gz$/.exec(url);
    if (match) return new Response(new Uint8Array(archives.get(match[1]!) ?? new Uint8Array()), { status: archives.has(match[1]!) ? 200 : 404 });
    if (url === "https://qbase.zgq.me/manifest.json") return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md", sha256: "a".repeat(64) } });
    return new Response("not found", { status: 404 });
  });

  const first = await runSelfUpdate({ installDir: oldRelease, launcherPath });
  let state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  let active = state.to_release;
  assert.equal(first.updated, true);
  assert.equal(existsSync(join(active, "bin/node")), false);
  assert.equal(existsSync(join(active, "git")), false);
  assert.ok(existsSync(join(managedRoot, `runtime/node.${node1.sha}/bin/node`)));
  assert.ok(existsSync(join(managedRoot, `runtime/git.${git.sha}/git/bin/git`)));
  assert.equal(await readFile(launcherPath, "utf8"), launcherFor(active, true, node1.sha));

  const oldIdentity = resolveInstallIdentity(active);
  let runningInfo: DaemonInfo | undefined = {
    pid: 99999, instance_id: "shared-rollback-instance", install_id: oldIdentity.installId,
    release_id: oldIdentity.releaseId, channel: oldIdentity.channel, daemon_version: "0.1.0-preview.shared01",
    ipc_protocol_version: 1, capabilities: [], ipc_path: "/tmp/fake.sock", token: "tok", started_at: new Date().toISOString(),
  };
  cli = await cliArchive("0.1.0-preview.shared-fail", true);
  archives.set(cli.sha, cli.bytes);
  manifest = { ...manifest, version: "0.1.0-preview.shared-fail", [`${platform}-cli`]: cli.sha };
  await assert.rejects(runSelfUpdate({
    installDir: active,
    launcherPath,
    getDaemonStatus: async () => runningInfo
      ? { state: "running", running: true, info: runningInfo }
      : { state: "absent", running: false },
    stopDaemon: async () => {
      runningInfo = undefined;
      return { stopped: true, wasRunning: true, drained: true };
    },
    startDaemon: async options => {
      if (options.cliEntryPath !== join(active, "cli.mjs")) throw Error("new shared daemon failed startup");
      runningInfo = {
        pid: 99999, instance_id: "shared-rollback-instance", install_id: oldIdentity.installId,
        release_id: oldIdentity.releaseId, channel: oldIdentity.channel, daemon_version: "0.1.0-preview.shared01",
        ipc_protocol_version: 1, capabilities: [], ipc_path: "/tmp/fake.sock", token: "tok", started_at: new Date().toISOString(),
      };
      return runningInfo;
    },
  }), (error: unknown) => error instanceof SelfUpdateRollbackError);
  assert.equal(await readFile(launcherPath, "utf8"), launcherFor(active, true, node1.sha));
  state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  assert.equal(state.state, "rolled_back");

  await rm(join(cache, `${node1.sha}.tar.gz`));
  await rm(join(cache, `${git.sha}.tar.gz`));
  cli = await cliArchive("0.1.0-preview.shared02", true);
  archives.set(cli.sha, cli.bytes);
  manifest = { ...manifest, version: "0.1.0-preview.shared02", [`${platform}-cli`]: cli.sha };
  const reused = await runSelfUpdate({ installDir: active, launcherPath });
  assert.deepEqual(reused.downloaded, ["cli"]);
  assert.ok(reused.cached.includes("node") && reused.cached.includes("git"));

  state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  active = state.to_release;
  const node2 = await nodeArchive("node-two");
  cli = await cliArchive("0.1.0-preview.shared03", true);
  archives.set(node2.sha, node2.bytes);
  archives.set(cli.sha, cli.bytes);
  manifest = { ...manifest, version: "0.1.0-preview.shared03", [`${platform}-node`]: node2.sha, [`${platform}-cli`]: cli.sha };
  await runSelfUpdate({ installDir: active, launcherPath });
  assert.ok(existsSync(join(managedRoot, `runtime/node.${node1.sha}`)), "rollback release keeps the old Node runtime");
  state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  active = state.to_release;
  const staleTemp = join(managedRoot, "runtime", `.tmp-node.${node1.sha}.deadbeef`);
  const unknownTemp = join(managedRoot, "runtime", `.tmp-node.${node1.sha}.unknown`);
  const nodeSource = join(managedRoot, `runtime/node.${node1.sha}/bin/node`);
  const nodeLicense = join(managedRoot, `runtime/node.${node1.sha}/node.LICENSE`);
  for (const temporary of [staleTemp, unknownTemp]) {
    await mkdir(join(temporary, "bin"), { recursive: true });
    await writeFile(join(temporary, "bin/node"), await readFile(nodeSource));
    await chmod(join(temporary, "bin/node"), 0o755);
    await writeFile(join(temporary, "node.LICENSE"), await readFile(nodeLicense));
  }
  await writeFile(join(unknownTemp, "extra.txt"), "preserve unknown payload");
  cli = await cliArchive("0.1.0-preview.shared04", true);
  archives.set(cli.sha, cli.bytes);
  manifest = { ...manifest, version: "0.1.0-preview.shared04", [`${platform}-cli`]: cli.sha };
  await runSelfUpdate({ installDir: active, launcherPath });
  assert.equal(existsSync(join(managedRoot, `runtime/node.${node1.sha}`)), false);
  assert.equal(existsSync(staleTemp), false);
  assert.equal(await readFile(join(unknownTemp, "extra.txt"), "utf8"), "preserve unknown payload");

  state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  active = state.to_release;
  await writeFile(join(cache, `${git.sha}.tar.gz`), git.bytes);
  cli = await legacyCliArchive("0.1.0-preview.legacy05");
  archives.set(cli.sha, cli.bytes);
  manifest = { ...manifest, version: "0.1.0-preview.legacy05", [`${platform}-cli`]: cli.sha };
  await runSelfUpdate({ installDir: active, launcherPath });
  state = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  active = state.to_release;
  assert.equal(state.previous_launcher, undefined);
  assert.ok(existsSync(join(active, "bin/node")));
  assert.ok(existsSync(join(active, "git/COPYING")));
  assert.equal(await readFile(launcherPath, "utf8"), launcherFor(active, false));
});

test("D1c install identity distinguishes managed, portable (explicit & legacy), and source installs", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-install-id-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. Source checkout (no release.json, no install.json)
  const sourceDir = join(root, "source");
  await mkdir(sourceDir, { recursive: true });
  assert.equal(resolveInstallIdentity(sourceDir).kind, "source");

  // 2. Explicit portable install.json
  const portableExplicit = join(root, "portable-explicit");
  await mkdir(portableExplicit, { recursive: true });
  await writeFile(join(portableExplicit, "release.json"), JSON.stringify({ schema_version: 1, channel: "beta", version: "0.1.0" }));
  await writeFile(join(portableExplicit, "install.json"), formatInstallMetadata("portable"));
  assert.equal(resolveInstallIdentity(portableExplicit).kind, "portable");
  await assert.rejects(
    runSelfUpdate({ installDir: portableExplicit, launcherPath: join(root, "unused-launcher") }),
    (err: unknown) => err instanceof PortableInstallUnsupportedError && err.code === "PORTABLE_INSTALL_UNSUPPORTED",
  );
  // Must not pollute parent directory with cache/ or release.*
  const parentEntries = await readdir(root);
  assert.ok(!parentEntries.includes("cache"), "portable rejection must not create cache/ in parent");
  assert.ok(!parentEntries.some((entry) => entry.startsWith("release.")), "portable rejection must not create release.* in parent");

  // 3. Legacy Windows portable ZIP (release.json + qbase.cmd in same dir, no install.json)
  const portableLegacy = join(root, "release.misnamed-portable");
  await mkdir(portableLegacy, { recursive: true });
  await writeFile(join(portableLegacy, "release.json"), JSON.stringify({ schema_version: 1, channel: "beta", version: "0.1.0" }));
  await writeFile(join(portableLegacy, "qbase.cmd"), '@"%~dp0node.exe" "%~dp0cli.mjs" %*\r\n');
  assert.equal(resolveInstallIdentity(portableLegacy).kind, "portable");
  await assert.rejects(
    runSelfUpdate({ installDir: portableLegacy, launcherPath: join(root, "unused-launcher") }),
    (err: unknown) => err instanceof PortableInstallUnsupportedError && err.code === "PORTABLE_INSTALL_UNSUPPORTED",
  );

  // 4. Legacy portable directory without release.* naming
  const portableDirName = join(root, "qbase-win-portable");
  await mkdir(portableDirName, { recursive: true });
  await writeFile(join(portableDirName, "release.json"), JSON.stringify({ schema_version: 1, channel: "beta", version: "0.1.0" }));
  assert.equal(resolveInstallIdentity(portableDirName).kind, "portable");

  // 5. Managed installs (legacy & explicit with UTF-8 BOM) share one installId across consecutive releases
  const managedRoot = join(root, "managed-preview");
  const relA = join(managedRoot, "release.aaa111222333");
  const relB = join(managedRoot, "release.bbb444555666");
  await mkdir(relA, { recursive: true });
  await mkdir(relB, { recursive: true });
  await writeFile(join(relA, "release.json"), JSON.stringify({ schema_version: 1, channel: "beta", version: "0.1.0" }));
  await writeFile(join(relB, "release.json"), JSON.stringify({ schema_version: 1, channel: "beta", version: "0.1.1" }));
  await writeFile(join(relB, "install.json"), `\uFEFF${formatInstallMetadata("managed", managedRoot)}`);

  const idA = resolveInstallIdentity(relA);
  const idB = resolveInstallIdentity(relB);
  assert.equal(idA.kind, "managed");
  assert.equal(idB.kind, "managed");
  assert.equal(idA.installId, idB.installId);
  assert.notEqual(idA.legacyInstallId, idB.legacyInstallId);
});

test("D1c install-level update lock serializes concurrent updates and renameWithRetry tolerates transient EBUSY", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-update-lock-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. OS-released SQLite update lock rejects concurrent acquisition
  const lock1 = await acquireUpdateLock(root);
  await assert.rejects(
    acquireUpdateLock(root),
    (err: unknown) => err instanceof UpdateLockBusyError && err.code === "UPDATE_LOCK_BUSY",
  );
  lock1.release();

  const lock2 = await acquireUpdateLock(root);
  lock2.release();

  // 2. renameWithRetry retries transient EBUSY / EPERM / EACCES and succeeds
  const src = join(root, "launcher.tmp");
  const dst = join(root, "qbase.cmd");
  await writeFile(dst, "old-launcher");
  await writeFile(src, "new-launcher");

  let attempts = 0;
  const transientCodes = ["EBUSY", "EPERM", "EACCES"];
  await renameWithRetry(src, dst, {
    retryDelayMs: 5,
    maxAttempts: 6,
    renameFile: async (from, to) => {
      attempts += 1;
      if (attempts <= transientCodes.length) {
        const err = new Error(`locked ${attempts}`) as NodeJS.ErrnoException;
        err.code = transientCodes[attempts - 1];
        throw err;
      }
      const { rename } = await import("node:fs/promises");
      await rename(from, to);
    },
  });
  assert.equal(attempts, 4);
  assert.equal(await readFile(dst, "utf8"), "new-launcher");

  // 3. Exhausted EBUSY keeps old launcher untouched
  const src2 = join(root, "launcher2.tmp");
  await writeFile(src2, "never-applied");
  await assert.rejects(
    renameWithRetry(src2, dst, {
      retryDelayMs: 2,
      maxAttempts: 3,
      renameFile: async () => {
        const err = new Error("still busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      },
    }),
    /still busy/,
  );
  assert.equal(await readFile(dst, "utf8"), "new-launcher");
});

test("D1c 7-step daemon drain, foreign daemon isolation, drain failure abort, and post-swap rollback", async context => {
  if (process.platform === "win32") return; // tar-based fixture runs on Unix
  const localFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), "qbase-d1c-state-"));
  const prevEnv = process.env;
  process.env = {
    ...prevEnv,
    QBASE_DATA_HOME: join(root, "data"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = prevEnv;
    await rm(root, { recursive: true, force: true });
  });

  const platform = `${process.platform}-${process.arch}`;
  const managedRoot = join(root, "managed");
  const oldRelease = join(managedRoot, "release.old111222333");
  const cacheDir = join(managedRoot, "cache");
  const binDir = join(root, "bin");
  const launcherPath = join(binDir, "qbase");
  await mkdir(oldRelease, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const packTar = async (files: Record<string, { content: string; mode?: number }>) => {
    const dir = await mkdtemp(join(root, "pack-"));
    for (const [rel, spec] of Object.entries(files)) {
      const target = join(dir, rel);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, spec.content, "utf8");
      if (spec.mode) await chmod(target, spec.mode);
    }
    const tarFile = join(root, `arc-${Math.random().toString(16).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", tarFile, "."], { cwd: dir });
    const bytes = await readFile(tarFile);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return { bytes, sha };
  };

  const fakeNodeScript = `#!/bin/sh\nif [ "$2" = "--version" ]; then echo "qbase 0.2.0-preview.newsha2"; exit 0; fi\nif [ "$2" = "--update-capabilities" ]; then echo '["stable","beta","canary"]'; exit 0; fi\nif [ "$2" = "init" ]; then echo '{"ok":true}'; exit 0; fi\nexit 1\n`;
  const nodeArc = await packTar({ "bin/node": { content: fakeNodeScript, mode: 0o755 } });
  const gitArc = await packTar({ "git/COPYING": { content: "GPL-2\n" } });
  const cliArc = await packTar({ "cli.mjs": { content: "// updated cli v2\n" } });

  await writeFile(join(cacheDir, `${nodeArc.sha}.tar.gz`), nodeArc.bytes);
  await writeFile(join(cacheDir, `${gitArc.sha}.tar.gz`), gitArc.bytes);

  const oldManifest = {
    schema_version: 1,
    channel: "beta",
    version: "0.2.0-preview.oldsha1",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: "1".repeat(64),
  };
  const newManifest = {
    schema_version: 1,
    channel: "beta",
    version: "0.2.0-preview.newsha2",
    [`${platform}-node`]: nodeArc.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: cliArc.sha,
  };
  await writeFile(join(oldRelease, "release.json"), JSON.stringify(oldManifest));
  await writeFile(join(oldRelease, "install.json"), formatInstallMetadata("managed", managedRoot));
  const oldLauncherText = `#!/bin/sh\n# qbase-managed\ndir="${oldRelease}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`;
  await writeFile(launcherPath, oldLauncherText, { mode: 0o755 });

  await mkdir(join(oldRelease, "bin"));
  await writeFile(join(oldRelease, "bin/node"), fakeNodeScript.replace(newManifest.version, oldManifest.version), { mode: 0o755 });
  const identity = resolveInstallIdentity(oldRelease);
  const statePath = join(managedRoot, "update-state.json");
  const readState = async () => JSON.parse(await readFile(statePath, "utf8")) as UpdateTransactionState;
  const reset = async () => {
    await writeFile(launcherPath, oldLauncherText);
    await rm(statePath);
  };

  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/channels/v2/")) return new Response(null,{status:404});
    if (url === "https://dl-qbase.zgq.me/channels/beta.json") return Response.json(newManifest);
    if (url === `https://dl-qbase.zgq.me/objects/${cliArc.sha}.tar.gz`) return new Response(cliArc.bytes);
    if (url === "https://qbase.zgq.me/manifest.json") {
      return Response.json({ schema_version: 1, skill: { name: "qbase-vault", url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md", sha256: "a".repeat(64) } });
    }
    return new Response("not found", { status: 404 });
  });

  const makeDaemonInfo = (overrides: Partial<DaemonInfo>): DaemonInfo => ({
    pid: 99999,
    release_id: identity.releaseId, channel: identity.channel,
    instance_id: "inst-1",
    install_id: identity.installId,
    daemon_version: "0.2.0-preview.oldsha1",
    ipc_protocol_version: 1,
    capabilities: [],
    ipc_path: "/tmp/fake.sock",
    token: "tok",
    started_at: new Date().toISOString(),
    ...overrides,
  });

  // Scenario A: Concurrent update blocked by install-level update lock
  const heldLock = await acquireUpdateLock(managedRoot);
  await assert.rejects(
    runSelfUpdate({ installDir: oldRelease, launcherPath }),
    (err: unknown) => err instanceof UpdateLockBusyError && err.code === "UPDATE_LOCK_BUSY",
  );
  heldLock.release();

  // Scenario B: Owned daemon fails to drain -> aborts cleanly without swapping launcher
  let stopCalls = 0;
  let startCalls: StartDaemonBackgroundOptions[] = [];
  // Use a real locked HTTP write and IPC stop. Only the managed release receipt is synthetic.
  const { runInit, runSnapshotStatus } = await import("../vault/commands.js");
  const { registerVault } = await import("../runtime/runtime-registry.js");
  const { getActiveCommandContext } = await import("../vault/vault-lock.js");
  const vault = join(root, "live");
  await runInit(vault, { skipBackup: true });
  const { entry } = await registerVault(vault);
  await writeFile(join(vault, "pending.md"), "pending");
  const locked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const live = await startDaemonServer({uiReleaseDir:await stageUi(root),
    onBeforeExec: async () => {
      assert.ok(getActiveCommandContext()?.lockHeld);
      locked.resolve();
      await resume.promise;
    },
  });
  try {
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write",1);
    const write = localFetch(origin + "/v1/vaults/" + entry!.vaultKey + "/snapshot", {
      method: "POST",
      headers: { Authorization: "Bearer " + session_token, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "during-update",expectedVaultFingerprint:await fingerprint(entry!.path) }),
    });
    await Promise.race([
      locked.promise,
      write.then(() => {
        throw Error("Write never reached lock");
      }),
    ]);
    try {
      await assert.rejects(
        runSelfUpdate({
          installDir: oldRelease,
          launcherPath,
          drainTimeoutMs: 50,
          getDaemonStatus: async () => ({
            state: "running",
            running: true,
            info: makeDaemonInfo({ instance_id: live.info.instance_id }),
          }),
          stopDaemon: async (timeout, expected) => {
            assert.equal(expected, live.info.instance_id);
            assert.equal((await readState()).previous_launcher, launcherFor(oldRelease, false));
            assert.equal((await readState()).state, "swapping");
            stopCalls++;
            const status = await stopDaemon(timeout, expected);
            assert.equal(status.drained, false);
            return status;
          },
          startDaemon: async (opts) => {
            startCalls.push(opts);
            return makeDaemonInfo({ daemon_version: newManifest.version });
          },
        }),
        (err: unknown) => err instanceof DaemonDrainFailedError && err.code === "DAEMON_DRAIN_FAILED",
      );
      await assert.rejects(startDaemonServer(), /already running/);
    } finally {
      resume.resolve();
      assert.equal((await write).status, 200);
    }
  } finally {
    resume.resolve();
    await live.close();
  }
  assert.ok((await runSnapshotStatus(vault)).clean);
  assert.equal(stopCalls, 1);
  assert.equal(startCalls.length, 0);
  assert.equal(await readFile(launcherPath, "utf8"), oldLauncherText);
  const dirsAfterDrainFail = (await readdir(managedRoot)).filter((d) => d.startsWith("release."));
  assert.equal(dirsAfterDrainFail.length, 2);

  // Scenario C: Post-swap new daemon health check failure -> rolls back launcher & restarts old daemon
  stopCalls = 0;
  startCalls = [];
  let runningInfo: DaemonInfo | undefined = makeDaemonInfo({});
  await assert.rejects(
    runSelfUpdate({
      installDir: oldRelease,
      launcherPath,
      getDaemonStatus: async () => (runningInfo ? { state: "running", running: true, info: runningInfo } : { state: "absent", running: false }),
      stopDaemon: async () => {
        stopCalls += 1;
        runningInfo = undefined;
        return { stopped: true, wasRunning: true, drained: true };
      },
      startDaemon: async (opts) => {
        startCalls.push(opts);
        if (opts.cliEntryPath?.includes("release.old111222333")) {
          runningInfo = makeDaemonInfo({ daemon_version: oldManifest.version });
          return runningInfo;
        }
        throw new Error("new daemon crashed on startup");
      },
    }),
    (err: unknown) =>
      err instanceof SelfUpdateRollbackError &&
      err.code === "UPDATE_ROLLED_BACK" &&
      err.oldDaemonRestored === true,
  );
  assert.equal(stopCalls, 1);
  assert.equal(startCalls.length, 2, "should attempt new daemon then restart old daemon");
  assert.ok(!startCalls[0]!.cliEntryPath?.includes("release.old111222333"));
  assert.ok(startCalls[1]!.cliEntryPath?.includes("release.old111222333"));
  assert.equal(await readFile(launcherPath, "utf8"), oldLauncherText, "launcher must be restored verbatim");
  const rolledBackState = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  assert.equal(rolledBackState.state, "rolled_back");
  assert.match(rolledBackState.error ?? "", /new daemon crashed on startup/);
  for (const dir of (await readdir(managedRoot)).filter(d => d.startsWith("release.") && d !== "release.old111222333")) {
    await rm(join(managedRoot, dir), { recursive: true });
  }

  // Scenario C2: Rollback when partially started new daemon refuses to stop -> preserves stageDir & requires manual recovery
  stopCalls = 0;
  startCalls = [];
  runningInfo = makeDaemonInfo({ install_id: identity.installId });
  await assert.rejects(
    runSelfUpdate({
      installDir: oldRelease,
      launcherPath,
      getDaemonStatus: async () => (runningInfo ? { state: "running", running: true, info: runningInfo } : { state: "absent", running: false }),
      stopDaemon: async () => {
        stopCalls += 1;
        if (stopCalls === 1) {
          runningInfo = undefined;
          return { stopped: true, wasRunning: true, drained: true };
        }
        // Second stop (trying to stop failed new daemon) fails to drain
        return { stopped: false, wasRunning: true, drained: false };
      },
      startDaemon: async (opts) => {
        startCalls.push(opts);
        // Simulate new daemon starting with wrong version so verification fails while process stays alive
        runningInfo = makeDaemonInfo({ daemon_version: "0.2.0-preview.wrong", install_id: identity.installId });
        return runningInfo;
      },
    }),
    /Manual recovery required/,
  );
  assert.equal(stopCalls, 1);
  assert.equal(startCalls.length, 1, "must not start old daemon while new daemon is still alive");
  assert.equal((await readState()).state, "recovery_required");
  assert.ok((await readFile(launcherPath, "utf8")).includes((await readState()).to_release));
  await reset();
  const dirsAfterStuckNewDaemon = (await readdir(managedRoot)).filter((d) => d.startsWith("release."));
  assert.equal(dirsAfterStuckNewDaemon.length, 2, "stageDir must be preserved while its daemon is still alive");
  // Clean up the preserved failed stageDir before continuing to Scenario C3
  for (const dir of dirsAfterStuckNewDaemon) {
    if (dir !== "release.old111222333") {
      await rm(join(managedRoot, dir), { recursive: true, force: true });
    }
  }

  // Scenario C3: Spawned new daemon times out without confirming exit (childExited=false) -> preserves stageDir & requires manual recovery
  stopCalls = 0;
  startCalls = [];
  runningInfo = makeDaemonInfo({ install_id: identity.installId });
  await assert.rejects(
    runSelfUpdate({
      installDir: oldRelease,
      launcherPath,
      getDaemonStatus: async () => (runningInfo ? { state: "running", running: true, info: runningInfo } : { state: "absent", running: false }),
      stopDaemon: async () => {
        stopCalls += 1;
        runningInfo = undefined;
        return { stopped: true, wasRunning: true, drained: true };
      },
      startDaemon: async (opts) => {
        startCalls.push(opts);
        const err = new Error("Timed out waiting for qbase daemon to become ready") as Error & { childExited?: boolean };
        err.childExited = false;
        throw err;
      },
    }),
    /Manual recovery required/,
  );
  assert.equal(startCalls.length, 1, "must not start old daemon while spawned child exit is unconfirmed");
  assert.equal((await readState()).state, "recovery_required");
  assert.ok((await readFile(launcherPath, "utf8")).includes((await readState()).to_release));
  await reset();
  const dirsAfterUnconfirmedExit = (await readdir(managedRoot)).filter((d) => d.startsWith("release."));
  assert.equal(dirsAfterUnconfirmedExit.length, 2, "stageDir must be preserved when spawned child exit is unconfirmed");
  for (const dir of dirsAfterUnconfirmedExit) {
    if (dir !== "release.old111222333") {
      await rm(join(managedRoot, dir), { recursive: true, force: true });
    }
  }

  // Scenario D: Foreign daemon (different install_id) is NOT stopped or hijacked
  stopCalls = 0;
  startCalls = [];
  await assert.rejects(runSelfUpdate({
    installDir: oldRelease,
    launcherPath,
    getDaemonStatus: async () => ({
      state: "running", running: true,
      info: makeDaemonInfo({ install_id: "ffffffffffff" }),
    }),
    stopDaemon: async () => {
      stopCalls += 1;
      return { stopped: true, wasRunning: true, drained: true };
    },
    startDaemon: async (opts) => {
      startCalls.push(opts);
      return makeDaemonInfo({ daemon_version: newManifest.version });
    },
  }), /identity conflict/);
  assert.equal(stopCalls, 0, "foreign daemon must never be stopped");
  assert.equal(startCalls.length, 0, "foreign daemon must never be restarted");

  // Reset launcher back to oldRelease for Scenario E
  await writeFile(launcherPath, oldLauncherText, { mode: 0o755 });

  // Scenario E: Owned daemon happy path -> drained, swapped, restarted & verified, committed
  stopCalls = 0;
  startCalls = [];
  runningInfo = makeDaemonInfo({ install_id: identity.installId });
  const okRes = await runSelfUpdate({
    installDir: oldRelease,
    launcherPath,
    getDaemonStatus: async () => (runningInfo ? { state: "running", running: true, info: runningInfo } : { state: "absent", running: false }),
    stopDaemon: async () => {
      stopCalls += 1;
      runningInfo = undefined;
      return { stopped: true, wasRunning: true, drained: true };
    },
    startDaemon: async (opts) => {
      startCalls.push(opts);
      runningInfo = makeDaemonInfo({ daemon_version: newManifest.version, release_id: opts.updateReleaseId!, instance_id: "new" });
      return runningInfo;
    },
  });
  assert.equal(okRes.updated, true);
  assert.equal(okRes.daemonRestarted, true);
  assert.equal(stopCalls, 1);
  assert.equal(startCalls.length, 1);
  const committedState = JSON.parse(await readFile(join(managedRoot, "update-state.json"), "utf8")) as UpdateTransactionState;
  assert.equal(committedState.state, "committed");
  assert.ok(existsSync(join(committedState.to_release, "install.json")));
  assert.equal(resolveInstallIdentity(committedState.to_release).kind, "managed");
  assert.equal(resolveInstallIdentity(committedState.to_release).installId, identity.installId);
  assert.ok(existsSync(oldRelease), "previous known-good release directory must be retained");
  const next = committedState.to_release;
  const nextLauncher = await readFile(launcherPath, "utf8");
  const newInfo = makeDaemonInfo({ daemon_version: newManifest.version, release_id: resolveInstallIdentity(next).releaseId });
  const oldInfo = makeDaemonInfo({});
  const cases = [
    { label: "before swap without daemon", was: false, terminal: "rolled_back" },
    { label: "after swap without daemon", was: false, swapped: true, terminal: "committed" },
    { label: "old healthy", live: oldInfo, terminal: "rolled_back" },
    { label: "old dead", restart: true, terminal: "rolled_back" },
    { label: "intentional stop after confirmed D1d rollback", terminalRecord: true, restored: true, terminal: "rolled_back" },
    { label: "legacy unconfirmed", legacy: true, restart: true, terminal: "rolled_back" },
    { label: "legacy stale confirmation", legacy: true, restored: true, restart: true, terminal: "rolled_back" },
    { label: "legacy restart failed", legacy: true, restart: true, fail: true, terminal: "recovery_required" },
    { label: "new healthy", swapped: true, live: newInfo, terminal: "committed" },
    { label: "new dead", swapped: true, restart: true, terminal: "rolled_back" },
    { label: "legacy reconstruct", swapped: true, legacy: true, restart: true, terminal: "rolled_back" },
    { label: "new dead and old restart failed", swapped: true, restart: true, fail: true, terminal: "recovery_required" },
    { label: "old draining", unknown: true, terminal: "recovery_required" },
    { label: "conflicting identity", swapped: true, live: oldInfo, terminal: "recovery_required" },
    { label: "child still alive", swapped: true, child_pid: process.pid, terminal: "recovery_required" },
    { label: "invalid legacy receipt", legacy: true, swapped: true, corrupt: true, terminal: "recovery_required" },
    { label: "preview lacks rollback capability", swapped: true, incapable: true, terminal: "recovery_required" },
  ];
  for (const scenario of cases) {
    await context.test(scenario.label, async t => {
      const active = scenario.swapped ? next : oldRelease;
      const before = scenario.swapped ? nextLauncher : oldLauncherText;
      await writeFile(launcherPath, before);
      await writeFile(join(oldRelease, "release.json"), JSON.stringify(scenario.corrupt ? {} : oldManifest));
      if (scenario.incapable) {
        await writeFile(join(oldRelease, "bin/node"), fakeNodeScript.replace(newManifest.version, oldManifest.version).replace("canary", "legacy"));
      }
      await writeFile(statePath, JSON.stringify({
        ...committedState, state: scenario.terminalRecord || (scenario.legacy && !scenario.swapped) ? "rolled_back" : "swapping",
        previous_launcher: scenario.legacy ? undefined : oldLauncherText, old_daemon_restored: scenario.restored,
        daemon_was_running: scenario.was ?? true, child_pid: scenario.child_pid,
      }));
      let live = scenario.live;
      let starts = 0;
      let network = 0;
      t.mock.method(globalThis, "fetch", async () => {
        network++;
        assert.equal((await readState()).state, scenario.terminal);
        await assert.rejects(acquireUpdateLock(managedRoot), UpdateLockBusyError);
        throw new Error("network after recovery");
      });
      const rollback = scenario.swapped && scenario.restart;
      const blocked = scenario.terminal === "recovery_required";
      await assert.rejects(runSelfUpdate({
        installDir: active, launcherPath,
        getDaemonStatus: async () => scenario.unknown ? { state: "unknown", running: false } :
          live ? { state: "running", running: true, info: live } : { state: "confirmedDead", running: false },
        startDaemon: async opts => {
          starts++;
          assert.equal(opts.cliEntryPath, join(oldRelease, "cli.mjs"));
          if (scenario.fail) throw new Error("restart failed");
          live = oldInfo;
          return live;
        },
      }), blocked ? /Manual recovery/ : rollback ? /Previous release restored/ : /network after recovery/);
      assert.equal(network, blocked || rollback ? 0 : 1);
      assert.equal(starts, scenario.restart ? 1 : 0);
      assert.equal((await readState()).state, scenario.terminal);
      // Without a snapshot, reconstruct the template the old target actually understands.
      const rollbackText = scenario.legacy ? launcherFor(oldRelease, false) : oldLauncherText;
      assert.equal(await readFile(launcherPath, "utf8"), rollback ? rollbackText : before);
    });
  }

});

test("channel precedence, digest changes, corrupt metadata and independent Skill failure", async t => {
  const dir = await mkdtemp(join(tmpdir(), "qbase-route-"));
  const env = process.env;
  process.env = { ...env, QBASE_CHANNEL: "stable" };
  t.after(async () => {
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });
  const platform = process.platform + "-" + process.arch;
  const hashes = Object.fromEntries(["git", "node", "cli"].map(part => [platform + "-" + part, "1".repeat(64)]));
  const original = { schema_version: 1, version: "sha", ...hashes };
  const receipt = join(dir, "release.json");
  await writeFile(receipt, JSON.stringify(original));
  const meta = join(dir, "install.json");
  await writeFile(meta, formatInstallMetadata("managed"));
  let calls = 0;
  let wrong = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/channels/v2/")) return new Response(null,{status:404});
    calls++;
    if (url.endsWith("/manifest.json")) throw new Error("offline");
    const channel = url.match(/channels\/(stable|beta|canary)\.json$/)?.[1];
    assert.ok(channel);
    return Response.json({ ...original, ...hashes, channel: wrong ? "canary" : channel });
  });
  const check = (channel?: string) => checkUpdates({ installDir: dir, ...(channel !== undefined && { channel }) });
  for (const name of ["", "Preview", "../preview", "preview ", "invalid"]) await assert.rejects(check(name), /Invalid channel/);
  assert.equal(calls, 0);
  const stable = await check();
  assert.equal(stable.channelSource, "QBASE_CHANNEL");
  assert.equal(stable.currentChannel, "beta");
  assert.equal(stable.targetChannel, "stable");
  assert.equal(stable.needsUpdate, true);
  assert.equal(stable.components.skill, "unavailable");
  assert.equal((await check("beta")).needsUpdate, false);
  for (const key of Object.keys(hashes)) {
    hashes[key] = "2".repeat(64);
    assert.equal((await check("beta")).needsUpdate, true);
    hashes[key] = "1".repeat(64);
  }
  wrong = true;
  await assert.rejects(check("beta"), /Invalid channel manifest/);
  calls = 0;
  await writeFile(meta, formatInstallMetadata("managed", dir, "stable"));
  await writeFile(receipt, JSON.stringify({ ...original, channel: "canary" }));
  await assert.rejects(check(), /channel mismatch/);
  await writeFile(receipt, JSON.stringify({ ...original, channel: null }));
  await assert.rejects(check(), /Invalid channel/);
  assert.equal(calls, 0);
});

test("runSelfUpdate prunes stale release dirs and unreferenced cache archives safely", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-prune-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const windowsHost = process.platform === "win32";
  if (windowsHost) {
    process.env.LOCALAPPDATA = root;
    process.env.QBASE_DATA_HOME = join(root, "qbase");
  } else {
    process.env.QBASE_DATA_HOME = root;
  }
  t.after(async () => {
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    await rm(root, { recursive: true, force: true });
  });

  const managedRoot = windowsHost ? join(root, "Programs/qbase/managed") : join(root, "managed");
  const cacheDir = join(managedRoot, "cache");
  const activeRelease = join(managedRoot, "release.active111111");
  const prevRelease = join(managedRoot, "release.prev22222222");
  const staleRelease = join(managedRoot, "release.stale3333333");
  const runningRelease = join(managedRoot, "release.live44444444");
  const launcherPath = join(root, process.platform === "win32" ? "qbase.cmd" : "qbase");

  await mkdir(cacheDir, { recursive: true });
  for (const dir of [activeRelease, prevRelease, staleRelease, runningRelease]) {
    await mkdir(dir, { recursive: true });
  }

  const platform = `${process.platform}-${process.arch}`;
  const ext = process.platform === "win32" ? "zip" : "tar.gz";
  const activeHash = "a".repeat(64);
  const prevHash = "b".repeat(64);
  const staleHash = "c".repeat(64);
  const uiHash = "d".repeat(64);

  const makeManifest = (version: string, hash: string) => ({
    schema_version: 1,
    channel: "beta",
    version,
    [`${platform}-node`]: hash,
    [`${platform}-git`]: hash,
    [`${platform}-cli`]: hash,
  });

  const activeManifest = makeManifest("0.1.0-preview.active", activeHash);
  await writeFile(join(activeRelease, "release.json"), JSON.stringify(activeManifest));
  await writeFile(join(activeRelease, "install.json"), formatInstallMetadata("managed", managedRoot, "beta"));
  await writeFile(join(prevRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.prev", prevHash)));
  await writeFile(join(prevRelease, "release-v2.json"), JSON.stringify({
    schema_version: 2,
    channel: "beta",
    version: "0.1.0-preview.prev",
    release_plan_id: "plan-prev",
    ui_version: "0.1.0",
    ui_manifest_sha256: "e".repeat(64),
    ui_archive_sha256: uiHash,
    node: prevHash,
    git: prevHash,
    cli: prevHash,
  }));
  const previousUi = join(prevRelease, "ui");
  await mkdir(previousUi);
  const previousHtml = Buffer.from("<!doctype html><title>previous</title>");
  await writeFile(join(previousUi, "index.html"), previousHtml);
  const previousUiManifest = Buffer.from(JSON.stringify({
    schema_version: 1, entry: "index.html", ui_version: "0.1.0", files: [{ path: "index.html", sha256: createHash("sha256").update(previousHtml).digest("hex") }],
  }));
  await writeFile(join(previousUi, "ui-manifest.json"), previousUiManifest);
  const previousReceipt = JSON.parse(await readFile(join(prevRelease, "release-v2.json"), "utf8"));
  previousReceipt.ui_manifest_sha256 = createHash("sha256").update(previousUiManifest).digest("hex");
  await writeFile(join(prevRelease, "release-v2.json"), JSON.stringify(previousReceipt));
  await writeFile(join(staleRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.stale", staleHash)));
  if (process.platform !== "win32") {
    await mkdir(join(staleRelease, "git", "bin"), { recursive: true });
    await writeFile(join(staleRelease, "git", "bin", "git"), "git executable");
    await symlink("git", join(staleRelease, "git", "bin", "git-upload-pack"));
  } else {
    await writeFile(join(staleRelease, "previous.cmd"), '@"%~dp0..\\release.prev22222222\\node.exe" "%~dp0..\\release.prev22222222\\cli.mjs" %*\r\n');
  }
  await writeFile(join(runningRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.live", staleHash)));

  const launcherBody = process.platform === "win32"
    ? `@"${join(activeRelease, "node.exe")}" "${join(activeRelease, "cli.mjs")}" %*\r\n`
    : `#!/bin/sh\n# qbase-managed\ndir="${activeRelease}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`;
  await writeFile(launcherPath, launcherBody, { mode: 0o755 });

  await writeFile(join(managedRoot, "update-state.json"), JSON.stringify({
    schema_version: 1,
    transaction_id: "tx-1",
    state: "committed",
    from_version: "0.1.0-preview.prev",
    to_version: "0.1.0-preview.active",
    from_release: prevRelease,
    to_release: activeRelease,
    launcher_path: launcherPath,
    previous_launcher: launcherFor(prevRelease),
    daemon_was_running: false,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
  }));

  await writeFile(join(cacheDir, `${activeHash}.${ext}`), "active");
  await writeFile(join(cacheDir, `${prevHash}.${ext}`), "prev");
  await writeFile(join(cacheDir, `${staleHash}.${ext}`), "stale");
  await writeFile(join(cacheDir, `${uiHash}.tar.gz`), "ui");
  await writeFile(join(cacheDir, "keep-non-hash.txt"), "user");
  const staleRuntime = join(managedRoot, "runtime", `node.${"f".repeat(64)}`);
  await mkdir(process.platform === "win32" ? staleRuntime : join(staleRuntime, "bin"), { recursive: true });
  await writeFile(join(staleRuntime, process.platform === "win32" ? "node.exe" : "bin/node"), "unused node");
  await writeFile(join(staleRuntime, "node.LICENSE"), "license");
  const staleGitRuntime = join(managedRoot, "runtime", `git.${"e".repeat(64)}`);
  if (process.platform === "win32") {
    await mkdir(join(staleGitRuntime, "git", "bin"), { recursive: true });
    await writeFile(join(staleGitRuntime, "git", "bin", "git.exe"), "unused git");
    await writeFile(join(staleGitRuntime, "git", "LICENSE.txt"), "license");
  } else {
    await mkdir(join(staleGitRuntime, "git", "bin"), { recursive: true });
    await writeFile(join(staleGitRuntime, "git", "bin", "git"), "unused git");
    await writeFile(join(staleGitRuntime, "git", "COPYING"), "license");
    await symlink("git", join(staleGitRuntime, "git", "bin", "git-upload-pack"));
  }

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/channels/v2/")) return new Response(null, { status: 404 });
    if (url.endsWith("/manifest.json")) return new Response(null, { status: 404 });
    return Response.json(activeManifest);
  });

  const update = () => runSelfUpdate({
    installDir: activeRelease, launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  const statePath = join(managedRoot, "update-state.json");
  const saved = await readFile(statePath, "utf8");
  if (process.platform !== "win32") {
    const internal = join(managedRoot, "bin/qbase");
    await mkdir(join(managedRoot, "bin"), { recursive: true });
    await writeFile(internal, launcherBody, { mode: 0o755 });
    const retry = () => runSelfUpdate({
      installDir: activeRelease, launcherPath: internal,
      getDaemonStatus: async () => ({ state: "unknown", running: false }),
    });
    const legacy = {
      ...JSON.parse(saved), launcher_path: join(homedir(), ".local/bin/qbase"),
      from_release: activeRelease, to_release: prevRelease, previous_launcher: launcherBody,
      daemon_was_running: true,
    };
    for (const state of ["swapping", "verifying", "recovery_required", "rolled_back"]) {
      await writeFile(statePath, JSON.stringify({ ...legacy, state }));
      await assert.rejects(retry(), /Invalid update-state/);
    }
    await writeFile(statePath, JSON.stringify({ ...legacy, state: "rolled_back", old_daemon_restored: true }));
    assert.equal((await retry()).updated, false);
  }
  for (const invalid of [
    { from_release: undefined }, { from_release: staleRelease }, { to_release: staleRelease },
    { finished_at: 123 }, { finished_at: undefined }, { schema_version: 2 }, { launcher_path: "unrelated" },
  ]) {
    await writeFile(statePath, JSON.stringify({ ...JSON.parse(saved), ...invalid }));
    await assert.rejects(update(), /Invalid update-state/);
    assert.ok(existsSync(prevRelease));
    assert.ok(existsSync(staleRelease));
  }
  await writeFile(statePath, saved);
  if (process.platform !== "win32") {
    const external = join(root, "outside");
    await mkdir(external);
    const sentinel = join(external, staleHash + "." + ext);
    await writeFile(sentinel, "preserve");
    await rename(cacheDir, cacheDir + ".saved");
    await symlink(external, cacheDir);
    await assert.rejects(update(), /Linked/);
    assert.equal(await readFile(sentinel, "utf8"), "preserve");
    await rm(cacheDir);
    await rename(cacheDir + ".saved", cacheDir);
  }

  // 1. Unknown daemon state must abort pruning completely
  const resUnknown = await runSelfUpdate({
    installDir: activeRelease,
    launcherPath,
    getDaemonStatus: async () => ({ state: "unknown", running: false }),
  });
  assert.equal(resUnknown.updated, false);
  assert.ok(existsSync(staleRelease), "unknown daemon state must not prune stale release");
  assert.ok(existsSync(join(cacheDir, `${staleHash}.${ext}`)), "unknown daemon state must not prune cache");

  // 2. Running daemon pins its own release even outside {active, prev}; stale release is pruned
  const liveId = resolveInstallIdentity(runningRelease);
  const resRunning = await runSelfUpdate({
    installDir: activeRelease,
    launcherPath,
    getDaemonStatus: async () => ({
      state: "running",
      running: true,
      info: {
        pid: process.pid,
        instance_id: "live-1",
        install_id: liveId.installId,
        release_id: liveId.releaseId,
        channel: "beta",
        daemon_version: "0.1.0-preview.live",
        ipc_protocol_version: 1,
        capabilities: [],
        ipc_path: "/tmp/unused",
        token: "tok",
        started_at: new Date().toISOString(),
      },
    }),
  });
  assert.equal(resRunning.updated, false);
  assert.ok(existsSync(activeRelease));
  assert.ok(existsSync(prevRelease));
  assert.ok(existsSync(runningRelease), "running daemon release must be preserved");
  assert.ok(!existsSync(staleRelease), "unreferenced stale release must be pruned");
  assert.equal(existsSync(staleRuntime), false, "unreferenced shared Node runtime is pruned after recursive validation");
  assert.equal(existsSync(staleGitRuntime), false, "unreferenced shared Git runtime is pruned after recursive validation");
  assert.ok(existsSync(join(cacheDir, `${staleHash}.${ext}`)), "cache referenced by surviving runningRelease must stay");

  // 3. Once daemon is absent, runningRelease and its now-unreferenced cache archive are pruned
  const resAbsent = await runSelfUpdate({
    installDir: activeRelease,
    launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  assert.equal(resAbsent.updated, false);
  assert.ok(existsSync(activeRelease));
  assert.ok(existsSync(prevRelease));
  assert.ok(!existsSync(runningRelease));
  assert.ok(existsSync(join(cacheDir, `${activeHash}.${ext}`)));
  assert.ok(existsSync(join(cacheDir, `${prevHash}.${ext}`)));
  assert.ok(existsSync(join(cacheDir, `${uiHash}.tar.gz`)));
  assert.ok(existsSync(join(cacheDir, "keep-non-hash.txt")));
  assert.ok(!existsSync(join(cacheDir, `${staleHash}.${ext}`)), "unreferenced cache archive must be pruned");

  const personalRelease = join(managedRoot, "release.personal");
  const nestedRelease = join(managedRoot, "release.nested");
  const uiOnlyRelease = join(managedRoot, "release.ui-only");
  const invalidInstallRelease = join(managedRoot, "release.invalid-install");
  const runtimeRoot = join(managedRoot, "runtime");
  await mkdir(personalRelease);
  await writeFile(join(personalRelease, "secret.txt"), "user data");
  await mkdir(join(nestedRelease, "ui"), { recursive: true });
  await writeFile(join(nestedRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.nested", staleHash)));
  await writeFile(join(nestedRelease, "ui", "user-note.md"), "keep me");
  await mkdir(join(uiOnlyRelease, "ui"), { recursive: true });
  await writeFile(join(uiOnlyRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.ui-only", staleHash)));
  await writeFile(join(uiOnlyRelease, "ui", "index.html"), "unreceipted ui");
  await mkdir(invalidInstallRelease);
  await writeFile(join(invalidInstallRelease, "release.json"), JSON.stringify(makeManifest("0.1.0-preview.invalid-install", staleHash)));
  await writeFile(join(invalidInstallRelease, "install.json"), JSON.stringify({ schema_version: 2, install_kind: "managed" }));
  await mkdir(join(runtimeRoot, `node.${staleHash}`), { recursive: true });
  await writeFile(join(runtimeRoot, `node.${staleHash}`, "unexpected.txt"), "keep runtime");
  await writeFile(join(cacheDir, `${staleHash}.${ext}`), "keep cache");
  await update();
  assert.equal(await readFile(join(personalRelease, "secret.txt"), "utf8"), "user data", "release without a receipt is retained");
  assert.equal(await readFile(join(nestedRelease, "ui", "user-note.md"), "utf8"), "keep me", "unknown nested release payload is retained");
  assert.ok(existsSync(uiOnlyRelease), "a UI directory without a v2 receipt is retained");
  assert.ok(existsSync(invalidInstallRelease), "install metadata requires schema_version 1");
  assert.equal(await readFile(join(runtimeRoot, `node.${staleHash}`, "unexpected.txt"), "utf8"), "keep runtime", "unsafe release blocks runtime pruning");
  assert.equal(await readFile(join(cacheDir, `${staleHash}.${ext}`), "utf8"), "keep cache", "unsafe release blocks cache pruning");
  await rm(personalRelease, { recursive: true, force: true });
  await update();
  assert.equal(await readFile(join(runtimeRoot, `node.${staleHash}`, "unexpected.txt"), "utf8"), "keep runtime", "unknown nested file alone blocks runtime pruning");
  assert.equal(await readFile(join(cacheDir, `${staleHash}.${ext}`), "utf8"), "keep cache", "unknown nested file alone blocks cache pruning");

  for (const [overlap, marker] of [
    [join(managedRoot, "release.data"), join(managedRoot, "release.data", "sentinel")],
    [join(runtimeRoot, `node.${staleHash}`, "sub"), join(runtimeRoot, `node.${staleHash}`, "sub", "sentinel")],
    [join(cacheDir, "nested-data"), join(cacheDir, "nested-data", "sentinel")],
  ] as const) {
    await mkdir(overlap, { recursive: true });
    await writeFile(marker, "preserve");
    process.env.QBASE_DATA_HOME = overlap;
    await update();
    assert.equal(await readFile(marker, "utf8"), "preserve", `overlapping data home stays intact: ${basename(overlap)}`);
  }
  process.env.QBASE_DATA_HOME = root;

  // 4. Corrupt JSON or unreadable receipt (EISDIR) on a surviving release must not fail update and must skip cache pruning
  await writeFile(join(prevRelease, "release.json"), "{corrupt-json");
  await writeFile(join(cacheDir, `${staleHash}.${ext}`), "stale-corrupt");
  const resCorrupt = await runSelfUpdate({
    installDir: activeRelease,
    launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  assert.equal(resCorrupt.updated, false);
  assert.ok(existsSync(join(cacheDir, `${staleHash}.${ext}`)), "corrupt receipt JSON must conservatively skip cache pruning");

  await rm(join(prevRelease, "release.json"), { force: true });
  await mkdir(join(prevRelease, "release.json"), { recursive: true });
  const resUnreadable = await runSelfUpdate({
    installDir: activeRelease,
    launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  assert.equal(resUnreadable.updated, false);
  assert.ok(existsSync(join(cacheDir, `${staleHash}.${ext}`)), "unreadable receipt must conservatively skip cache pruning");
});

test("CLI qbase update check prints skill sync hint and exposes outdatedSkills in JSON", async context => {
  const root = await mkdtemp(join(tmpdir(), "qbase-update-check-cli-"));
  context.after(() => rm(root, { recursive: true, force: true }));

  const codexSkill = join(root, "codex", "skills", "qbase-vault", "SKILL.md");
  const claudeSkill = join(root, "claude", "skills", "qbase-vault", "SKILL.md");
  await mkdir(join(root, "codex", "skills", "qbase-vault"), { recursive: true });
  await mkdir(join(root, "claude", "skills", "qbase-vault"), { recursive: true });

  const latestSkillText = "latest-skill-body";
  const latestSkillHash = createHash("sha256").update(latestSkillText).digest("hex");
  await writeFile(codexSkill, "outdated-skill-body", "utf8");
  await writeFile(claudeSkill, latestSkillText, "utf8");

  const preloadPath = join(root, "mock-fetch.mjs");
  const platform = `${process.platform}-${process.arch}`;
  const dummyHash = "a".repeat(64);
  await writeFile(
    preloadPath,
    `globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/channels/v2/")) return Response.json(${JSON.stringify(skillChannel())});
  if (target === "https://dl-qbase.zgq.me/channels/beta.json") {
    return Response.json({
      schema_version: 1,
      channel: "beta",
      version: "0.1.0",
      "${platform}-node": "${dummyHash}",
      "${platform}-git": "${dummyHash}",
      "${platform}-cli": "${dummyHash}",
    });
  }
  if (target === "https://qbase.zgq.me/manifest.json") {
    return Response.json({
      schema_version: 1,
      skill: {
        name: "qbase-vault",
        url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md",
        sha256: "${latestSkillHash}",
      },
    });
  }
  throw new Error("Unexpected fetch: " + target);
};
`,
    "utf8",
  );

  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", pathToFileURL(preloadPath).href, join(import.meta.dirname, "../cli.js"), ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        QBASE_DATA_HOME: join(root, "data"),
        CODEX_HOME: join(root, "codex"),
        CLAUDE_CONFIG_DIR: join(root, "claude"),
        AGY_HOME: join(root, "agy"),
        PI_CODING_AGENT_DIR: join(root, "pi"),
        DSH_HOME: join(root, "dsh"),
        WORKBUDDY_HOME: join(root, "workbuddy"),
      },
    });

  // 1. Outdated codex skill -> text output includes sync hint, JSON includes outdatedSkills: ["codex"]
  const textOutdated = runCli("update", "check");
  assert.equal(textOutdated.status, 0, textOutdated.stderr + textOutdated.stdout);
  assert.match(textOutdated.stdout, /skill:codex: different/);
  assert.match(textOutdated.stdout, /skill:claude: current/);
  assert.ok(
    textOutdated.stdout.includes("Skill updates available for: codex. Run `qbase skill install --target <name>` to sync."),
    `Expected skill hint in output:\n${textOutdated.stdout}`,
  );

  const jsonOutdated = runCli("update", "check", "--json");
  assert.equal(jsonOutdated.status, 0, jsonOutdated.stderr + jsonOutdated.stdout);
  const parsedOutdated = JSON.parse(jsonOutdated.stdout);
  assert.deepEqual(parsedOutdated.outdatedSkills, ["codex"]);
  assert.equal(parsedOutdated.components["skill:codex"], "different");
  assert.equal(parsedOutdated.components["skill:claude"], "current");

  // 2. All skills up to date -> text output omits sync hint, JSON has outdatedSkills: []
  await writeFile(codexSkill, latestSkillText, "utf8");
  const textCurrent = runCli("update", "check");
  assert.equal(textCurrent.status, 0, textCurrent.stderr + textCurrent.stdout);
  assert.match(textCurrent.stdout, /skill:codex: current/);
  assert.ok(
    !textCurrent.stdout.includes("Skill updates available for:"),
    `Did not expect skill hint when all skills are current:\n${textCurrent.stdout}`,
  );

  const jsonCurrent = runCli("update", "check", "--json");
  assert.equal(jsonCurrent.status, 0, jsonCurrent.stderr + jsonCurrent.stdout);
  const parsedCurrent = JSON.parse(jsonCurrent.stdout);
  assert.deepEqual(parsedCurrent.outdatedSkills, []);
});

test("v2 qbase update reports UI download progress and reuses cached UI archive on subsequent updates", async context => {
  if (process.platform === "win32") return; // tar-based unit fixture runs on Unix
  const root = await mkdtemp(join(tmpdir(), "qbase-v2-ui-progress-"));
  const prevEnv = process.env;
  process.env = {
    ...prevEnv,
    QBASE_DATA_HOME: join(root, "data"),
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    AGY_HOME: join(root, "agy"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    DSH_HOME: join(root, "dsh"),
    WORKBUDDY_HOME: join(root, "workbuddy"),
  };
  context.after(async () => {
    process.env = prevEnv;
    await rm(root, { recursive: true, force: true });
  });

  const platform = `${process.platform}-${process.arch}`;
  const managedRoot = join(root, "managed");
  const oldRelease = join(managedRoot, "release.old123456789");
  const cacheDir = join(managedRoot, "cache");
  const binDir = join(root, "bin");
  const launcherPath = join(binDir, "qbase");
  await mkdir(oldRelease, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const packTar = async (files: Record<string, { content: string; mode?: number }>) => {
    const dir = await mkdtemp(join(root, "pack-"));
    for (const [rel, spec] of Object.entries(files)) {
      const target = join(dir, rel);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, spec.content, "utf8");
      if (spec.mode) await chmod(target, spec.mode);
    }
    const tarFile = join(root, `arc-${Math.random().toString(16).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", tarFile, "."], { cwd: dir });
    const bytes = await readFile(tarFile);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return { bytes, sha, size: bytes.length };
  };

  // Pack real built packages/ui/dist into a valid strict-ustar v2 UI tar.gz archive
  const uiDistDir = join(import.meta.dirname, "../../../ui/dist");
  const uiManifestBytes = await readFile(join(uiDistDir, "ui-manifest.json"));
  const uiManifest = JSON.parse(uiManifestBytes.toString("utf8")) as {
    ui_version: string;
    files: Array<{ path: string }>;
  };
  const uiManifestSha = createHash("sha256").update(uiManifestBytes).digest("hex");
  const ustarChunks: Buffer[] = [];
  for (const rel of ["ui-manifest.json", ...uiManifest.files.map((f) => f.path)].sort()) {
    const content = await readFile(join(uiDistDir, rel));
    const header = Buffer.alloc(512);
    header.write(rel);
    header.write("0000644", 100);
    header.write("0000000", 108);
    header.write("0000000", 116);
    header.write(content.length.toString(8).padStart(11, "0"), 124);
    header.write("00000000000", 136);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\x0000", 257);
    header.write(
      header
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, "0") + "\0 ",
      148,
    );
    ustarChunks.push(header, content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) ustarChunks.push(Buffer.alloc(pad));
  }
  ustarChunks.push(Buffer.alloc(1024));
  const uiBytes = gzipSync(Buffer.concat(ustarChunks));
  const uiArc = {
    bytes: uiBytes,
    sha: createHash("sha256").update(uiBytes).digest("hex"),
    size: uiBytes.length,
  };

  const makeNodeScript = (ver: string) =>
    `#!/bin/sh
if [ "$2" = "--version" ]; then echo "qbase ${ver}"; exit 0; fi
if [ "$2" = "--update-capabilities" ]; then echo '["stable","beta","canary"]'; exit 0; fi
if [ "$2" = "--distribution-capabilities" ]; then echo '{"schema_version":1,"manifest_versions":[1,2],"ui_bundle":true,"internal_launcher":true,"gui_swap":true}'; exit 0; fi
if [ "$2" = "--verify-ui" ]; then echo '{"ui_mode":"full"}'; exit 0; fi
if [ "$2" = "init" ]; then echo '{"ok":true}'; exit 0; fi
exit 1
`;
  const nodeArc1 = await packTar({ "bin/node": { content: makeNodeScript("0.1.0-preview.v2a"), mode: 0o755 } });
  const nodeArc2 = await packTar({ "bin/node": { content: makeNodeScript("0.1.0-preview.v2b"), mode: 0o755 } });
  const gitArc = await packTar({ "git/COPYING": { content: "GPL-2\n" } });
  const cliArc1 = await packTar({ "cli.mjs": { content: "// cli v2a\n" } });
  const cliArc2 = await packTar({ "cli.mjs": { content: "// cli v2b\n" } });

  await writeFile(join(cacheDir, `${nodeArc1.sha}.tar.gz`), nodeArc1.bytes);
  await writeFile(join(cacheDir, `${gitArc.sha}.tar.gz`), gitArc.bytes);
  await writeFile(join(cacheDir, `${cliArc1.sha}.tar.gz`), cliArc1.bytes);

  const oldManifest = {
    schema_version: 1,
    channel: "beta",
    version: "0.1.0-preview.old0",
    [`${platform}-node`]: nodeArc1.sha,
    [`${platform}-git`]: gitArc.sha,
    [`${platform}-cli`]: "0".repeat(64),
  };
  await writeFile(join(oldRelease, "release.json"), JSON.stringify(oldManifest));
  await writeFile(
    launcherPath,
    `#!/bin/sh\n# qbase-managed\ndir="${oldRelease}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`,
    { mode: 0o755 },
  );

  const ref = (mod: string, arc: { sha: string; size: number }) => ({
    sha256: arc.sha,
    size: arc.size,
    format: "tar.gz",
    path: `blobs/${mod}/${arc.sha.slice(0, 2)}/${arc.sha}.tar.gz`,
  });

  const makeV2Manifest = (ver: string, planId: string, nodeArc: typeof nodeArc1, cliArc: typeof cliArc1) => ({
    schema_version: 2,
    release_plan_id: planId,
    channel: "beta",
    version: ver,
    published_at: "2026-12-20T00:00:00.000Z",
    components: {
      ui: {
        ...ref("ui", uiArc),
        ui_version: uiManifest.ui_version,
        ui_manifest_sha256: uiManifestSha,
      },
      platforms: {
        [platform]: {
          node: ref("node", nodeArc),
          git: ref("git", gitArc),
          cli: ref("cli", cliArc),
        },
      },
    },
  });

  let currentV2 = makeV2Manifest("0.1.0-preview.v2a", "plan-v2a", nodeArc1, cliArc1);
  const { project } = await import("./manifest-v2.js");
  const notes = { summary: "更新", items: ["修复"], url: "https://qbase.zgq.me/changelog.md" };
  const readNotes = (release_notes: unknown) => project({ ...currentV2, release_notes }, "beta", platform).releaseNotes;
  assert.equal(project(currentV2, "beta", platform).releaseNotes, undefined);
  assert.deepEqual(readNotes(notes), notes);
  assert.deepEqual(readNotes({ ...notes, url: "https://evil.org", items: [false] }), { summary: "更新" });
  assert.equal(readNotes({ url: "javascript:alert(1)" }), undefined);
  Object.assign(currentV2, { release_notes: 42 });
  let uiFetches = 0;
  const uiPath = `blobs/ui/${uiArc.sha.slice(0, 2)}/${uiArc.sha}.tar.gz`;
  const node2Path = ref("node", nodeArc2).path;
  const cli2Path = ref("cli", cliArc2).path;
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://dl-qbase.zgq.me/channels/v2/beta.json") {
      return Response.json(currentV2);
    }
    if (url === `https://dl-qbase.zgq.me/${uiPath}`) {
      uiFetches++;
      return new Response(uiArc.bytes);
    }
    if (url === `https://dl-qbase.zgq.me/${node2Path}`) {
      return new Response(nodeArc2.bytes);
    }
    if (url === `https://dl-qbase.zgq.me/${cli2Path}`) {
      return new Response(cliArc2.bytes);
    }
    if (url === "https://qbase.zgq.me/manifest.json") {
      return new Response(null, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  });

  // 1. First v2 update: UI is not cached yet -> must report download & verify progress and download once
  const steps1: string[] = [];
  const res1 = await runSelfUpdate({
    installDir: oldRelease,
    launcherPath,
    onStep: (msg) => steps1.push(msg),
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  const shortUi = uiArc.sha.slice(0, 12);
  assert.equal(res1.updated, true);
  assert.equal(uiFetches, 1);
  assert.deepEqual(res1.downloaded, ["ui"]);
  assert.deepEqual(res1.cached, ["node", "git", "cli"]);
  assert.ok(steps1.some((m) => m.includes(`2/7 下载组件 ui (${shortUi})`)), `Expected UI download step in:\n${steps1.join("\n")}`);
  assert.ok(steps1.some((m) => m.includes("2/7 校验 ui SHA-256 通过，正在解压...")), `Expected UI verify step in:\n${steps1.join("\n")}`);

  const release1 = (await readFile(launcherPath, "utf8")).match(/dir="([^"]+)"/)![1]!;

  // 2. Second v2 update (CLI/Node changed, UI unchanged) -> must reuse cached UI without re-fetching
  currentV2 = makeV2Manifest("0.1.0-preview.v2b", "plan-v2b", nodeArc2, cliArc2);
  const steps2: string[] = [];
  const res2 = await runSelfUpdate({
    installDir: release1,
    launcherPath,
    onStep: (msg) => steps2.push(msg),
    getDaemonStatus: async () => ({ state: "absent", running: false }),
  });
  assert.equal(res2.updated, true);
  assert.equal(uiFetches, 1, "UI tar.gz must be reused from cache when SHA-256 & size match");
  assert.deepEqual(res2.downloaded, ["node", "cli"]);
  assert.deepEqual(res2.cached, ["git", "ui"]);
  assert.ok(steps2.some((m) => m.includes(`2/7 命中本地缓存 ui (${shortUi})，正在解压...`)), `Expected UI cache-hit step in:\n${steps2.join("\n")}`);

  // 3. No-op update on v2 -> cached includes ui, and when a desktop shell is installed on a channel
  // without a gui component, emits a compatibility notice without touching the desktop shell.
  const release2 = (await readFile(launcherPath, "utf8")).match(/dir="([^"]+)"/)![1]!;
  const res3 = await runSelfUpdate({
    installDir: release2,
    launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
    detectDesktopShell: async () => false,
  });
  assert.equal(res3.updated, false);
  assert.deepEqual(res3.cached, ["node", "git", "cli", "ui"]);
  assert.equal(res3.guiCompatibilityNotice, undefined);

  const res4 = await runSelfUpdate({
    installDir: release2,
    launcherPath,
    getDaemonStatus: async () => ({ state: "absent", running: false }),
    detectDesktopShell: async () => true,
  });
  assert.equal(res4.updated, false);
  assert.equal(res4.guiCompatibilityNotice?.state, "not_published_on_channel");
  assert.equal(res4.guiCompatibilityNotice?.channel, "beta");
  assert.match(res4.guiCompatibilityNotice?.message ?? "", /兼容模式/);

  // 4. Actual channel switch (preview -> canary without gui) updates release and preserves desktop shell with notice.
  const sentinelShellFile = join(root, "mock-desktop-shell.app");
  await writeFile(sentinelShellFile, "sentinel-desktop-shell", "utf8");
  const canaryV2 = {
    ...makeV2Manifest("0.1.0-preview.v2b", "plan-v2c", nodeArc2, cliArc2),
    channel: "canary",
  };
  context.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "https://dl-qbase.zgq.me/channels/v2/canary.json") {
      return Response.json(canaryV2);
    }
    if (url === "https://qbase.zgq.me/manifest.json") {
      return new Response(null, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  });
  const res5 = await runSelfUpdate({
    installDir: release2,
    launcherPath,
    channel: "canary",
    getDaemonStatus: async () => ({ state: "absent", running: false }),
    detectDesktopShell: async () => true,
  });
  assert.equal(res5.updated, true);
  assert.equal(res5.currentChannel, "beta");
  assert.equal(res5.targetChannel, "canary");
  assert.equal(res5.guiCompatibilityNotice?.state, "not_published_on_channel");
  assert.equal(res5.guiCompatibilityNotice?.channel, "canary");
  assert.equal(await readFile(sentinelShellFile, "utf8"), "sentinel-desktop-shell");
});
