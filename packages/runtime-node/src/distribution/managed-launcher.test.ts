import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveInstallIdentity } from "./install-identity.js";
import { assertLauncher, forwarder, launcherFor, matchesLauncher, parseSharedLauncher, probeCliLauncher, windowsHost, windowsRunScriptFor } from "./managed-launcher.js";

test("integration probe reports only managed entries and preserves conflicts", async t => {
  const home = await mkdtemp(join(tmpdir(), "launcher-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const installRoot = join(home, ".local", "share", "qbase", "managed");
  const installDir = join(installRoot, "release.active");
  const id = { ...resolveInstallIdentity(), kind: "managed" as const, installRoot, installDir };
  const bin = windowsHost ? join(installRoot, "bin") : join(home, ".local", "bin");
  const path = join(bin, windowsHost ? "qbase.cmd" : "qbase");
  const probe = () => probeCliLauncher(id, home);
  assert.deepEqual(await probeCliLauncher({ ...id, kind: "portable" }, home), {});
  assert.deepEqual(await probe(), { cliLauncherState: "disabled" });
  await mkdir(bin, { recursive: true });
  await writeFile(path, "foreign", { mode: 0o755 });
  assert.deepEqual(await probe(), { cliLauncherState: "conflict" });
  assert.equal(await readFile(path, "utf8"), "foreign");
  await writeFile(path, launcherFor(installDir));
  if (windowsHost) {
    assert.deepEqual(await probe(), { cliLauncherState: "disabled" });
    return;
  }
  const nodeHash = "c".repeat(64);
  await mkdir(installDir, { recursive: true });
  await writeFile(join(installDir, "release.json"), JSON.stringify({ [`${process.platform}-${process.arch}-node`]: nodeHash }));
  await writeFile(path, launcherFor(installDir, true, nodeHash));
  await chmod(path, 0o755);
  assert.deepEqual(await probe(), { cliLauncherState: "enabled" });
  await writeFile(path, launcherFor(installDir));
  await chmod(path, 0o755);
  assert.deepEqual(await probe(), { cliLauncherState: "enabled" });
  await writeFile(path, forwarder);
  assert.deepEqual(await probe(), { cliLauncherState: "enabled" });
  await chmod(path, 0o700);
  assert.deepEqual(await probe(), { cliLauncherState: "conflict" });
  await rm(path);
  await symlink("missing", path);
  assert.deepEqual(await probe(), { cliLauncherState: "conflict" });
});

test("shared runtime launcher is exact and binds the node receipt", async t => {
  const home = await mkdtemp(join(tmpdir(), "launcher-shared-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, ".local/share/qbase/managed");
  const dir = join(root, "release.shared");
  const hash = "a".repeat(64);
  const text = launcherFor(dir, true, hash);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "release.json"), JSON.stringify({ [`${process.platform}-${process.arch}-node`]: hash }));
  if (windowsHost) await writeFile(join(dir, "run.cmd"), windowsRunScriptFor(hash));
  assert.equal(parseSharedLauncher(text, dir), hash);
  assert.equal(matchesLauncher(text, dir, hash), true);
  assert.equal(matchesLauncher(text, dir, "b".repeat(64)), false);
  assert.throws(() => launcherFor(dir, true, "bad"));
  assert.doesNotThrow(() => assertLauncher(text, dir));
  await writeFile(join(dir, "release.json"), JSON.stringify({ [`${process.platform}-${process.arch}-node`]: "b".repeat(64) }));
  assert.throws(() => assertLauncher(text, dir));
  assert.equal(parseSharedLauncher(windowsHost ? text.replace("run.cmd", "fake.cmd") : text.replace("/cli.mjs", "/fake.mjs"), dir), undefined);
  const missingDir = join(home, "gone", "release.terminal");
  const terminalText = launcherFor(missingDir, true, hash);
  assert.throws(() => assertLauncher(terminalText, missingDir));
  assert.doesNotThrow(() => assertLauncher(terminalText, missingDir, { allowMissingRelease: true }));
  if (!windowsHost) {
    const managedDir = join(homedir(), ".local/share/qbase/managed/release.current");
    const homeTemplate = launcherFor(managedDir, true, hash);
    assert.equal(parseSharedLauncher(homeTemplate, managedDir), hash);
    assert.equal(parseSharedLauncher(homeTemplate, dir), undefined);
  } else {
    assert.equal(text, `@"%~dp0..\\release.shared\\run.cmd" %*\r\n`);
    assert.ok(windowsRunScriptFor(hash).endsWith("\r\n"));
  }
});
