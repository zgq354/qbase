import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installLockPathForRoot, readReleaseReceiptPath, writeReleaseReceipt } from "./legacy-preview-compat.js";
import { lockInstaller } from "./install-lock.js";

test("old and current roots select independent locks and prefer the current receipt", async t => {
  const parent = await mkdtemp(join(tmpdir(), "installation-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  for (const name of ["managed", "preview"]) {
    const root = join(parent, name);
    const dir = join(root, "release.active");
    await mkdir(dir, { recursive: true });
    assert.equal(installLockPathForRoot(root), join(parent, name + ".install.lock"));
    const unlock = await lockInstaller(root);
    try {
      await assert.rejects(lockInstaller(root), /busy/);
    } finally {
      await unlock();
    }
    const old = join(dir, "preview.json");
    const current = join(dir, "release.json");
    await writeReleaseReceipt(dir, Buffer.from("new"));
    assert.equal(await readFile(current, "utf8"), "new");
    if (name === "managed") await assert.rejects(readFile(old), { code: "ENOENT" });
    else assert.equal(await readFile(old, "utf8"), "new");
    await writeFile(old, "old");
    assert.equal(readReleaseReceiptPath(dir), current);
    await rm(current);
    assert.equal(readReleaseReceiptPath(dir), old);
  }
});

test("legacy HOME launcher resolves a symlinked share directory", { skip: process.platform === "win32" }, async t => {
  const { symlink } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const home = await mkdtemp(join(tmpdir(), "launcher-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "share", "qbase", "preview", "release.active");
  await mkdir(dir, { recursive: true });
  await mkdir(join(home, ".local"));
  await symlink(join(home, "share"), join(home, ".local/share"));
  const module = new URL("./managed-launcher.js", import.meta.url);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { assertLauncher, launcherFor } from ${JSON.stringify(module.href)};
    import { realpathSync } from "node:fs";
    const text = launcherFor("$HOME/.local/share/qbase/preview/release.active", false);
    assertLauncher(text, realpathSync(process.argv[1]));
  `, dir], { env: { ...process.env, HOME: home } });
});

test("Windows preserves the old lock for case variants", { skip: process.platform !== "win32" }, () => {
  assert.equal(installLockPathForRoot(join(tmpdir(), "PREVIEW")), join(tmpdir(), "preview.install.lock"));
});

test("Windows split install and legacy parents keep their independent lock identities", { skip: process.platform !== "win32" }, () => {
  const local = join(tmpdir(), "Local");
  const managed = join(local, "Programs/qbase/managed");
  const legacy = join(local, "qbase/preview");
  assert.equal(installLockPathForRoot(managed), join(local, "Programs/qbase/managed.install.lock"));
  assert.equal(installLockPathForRoot(legacy), join(local, "qbase/preview.install.lock"));
});
