import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveInstallIdentity } from "./install-identity.js";
import { forwarder, launcherFor, probeCliLauncher, windowsHost } from "./managed-launcher.js";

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
