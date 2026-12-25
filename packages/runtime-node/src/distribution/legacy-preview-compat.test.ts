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
