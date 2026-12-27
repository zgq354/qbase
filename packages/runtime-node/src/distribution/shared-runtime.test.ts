import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureSharedRuntime, verifyRuntimePart } from "./shared-runtime.js";

test("shared Node runtime is reused without invoking the population callback", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-shared-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hash = "a".repeat(64);
  let populated = 0;
  const first = await ensureSharedRuntime(root, "node", hash, async dir => {
    populated++;
    const node = process.platform === "win32" ? join(dir, "node.exe") : join(dir, "bin/node");
    if (process.platform !== "win32") await mkdir(join(dir, "bin"), { recursive: true });
    await writeFile(node, "node");
    if (process.platform !== "win32") await chmod(node, 0o755);
    await writeFile(join(dir, "node.LICENSE"), "license");
  });
  assert.equal(first.reused, false);
  assert.equal(await verifyRuntimePart(root, "node", hash), true);
  const second = await ensureSharedRuntime(root, "node", hash, async () => { populated++; });
  assert.equal(second.reused, true);
  assert.equal(populated, 1);
});
