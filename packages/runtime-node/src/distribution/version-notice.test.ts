import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

test("a browser channel switch preserves the desktop channel, including legacy records", async t => {
  const home = await mkdtemp(join(tmpdir(), "qbase-versions-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  process.env.QBASE_DATA_HOME = home;
  await mkdir(join(home, "runtime"));
  const file = join(home, "runtime", "seen-versions.json");
  const old = "1.0.0-canary.30", next = "1.1.0-beta.1";
  for (const legacy of [false, true]) {
    if (legacy) {
      await writeFile(file, JSON.stringify({ schema_version: 1, service_version: old, gui_version: old, channel: "canary" }));
    } else assert.equal(await consumeVersionNotice(old, old, "canary"), null);
    assert.equal((await consumeVersionNotice(next, null, "beta"))?.scope, "service");
    assert.equal(JSON.parse(await readFile(file, "utf8")).gui_channel, "canary");
    const notice = await consumeVersionNotice(next, next, "beta");
    assert.equal(notice?.scope, "gui");
    assert.equal(notice.kind, "switched");
    assert.equal((await consumeVersionNotice(next, "1.1.0-beta.2", "beta"))?.kind, "upgraded");
  }
});
