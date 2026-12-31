import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consumeVersionNotice } from "./version-notice.js";

test("only strictly increasing changed versions on the same channel count as upgrades", async t => {
  const home = await mkdtemp(join(tmpdir(), "qbase-versions-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  process.env.QBASE_DATA_HOME = home;
  await mkdir(join(home, "runtime"));
  assert.equal(await consumeVersionNotice("1.0.0", "2.0.0", "beta"), null);
  assert.equal((await consumeVersionNotice("2.0.0", "1.0.0", "beta"))?.kind, "switched");
  assert.equal((await consumeVersionNotice("3.0.0", "2.0.0", "canary"))?.kind, "switched");
  assert.equal((await consumeVersionNotice("dev", null, "canary"))?.kind, "switched");
  assert.equal((await consumeVersionNotice("dev", "2.0.1", "canary"))?.kind, "upgraded");
});
