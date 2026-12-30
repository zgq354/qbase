import assert from "node:assert/strict";
import test from "node:test";
import { SkillUpdateCheck } from "./skill-update-check.js";

const sha256 = "ab633871a3b6f37433ce58300dd2cbfd178be70e4b6801bd45f596f9a873371e";
const laterSha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

test("SkillUpdateCheck retains the last successful reference for the daemon's lifetime", async () => {
  let now = Date.parse("2026-01-02T03:04:05.000Z");
  let calls = 0;
  const check = new SkillUpdateCheck({
    now: () => now,
    fetchReference: async () => {
      calls++;
      return { version: "0.2.0", sha256 };
    },
  });

  assert.equal(check.current(), undefined);
  assert.deepEqual(await check.refresh(), { version: "0.2.0", sha256, checkedAt: "2026-01-02T03:04:05.000Z" });
  assert.deepEqual(check.current(), { version: "0.2.0", sha256, checkedAt: "2026-01-02T03:04:05.000Z" });

  // Days later the reference is still the comparison basis; nothing expires back to
  // the bundled copy and no implicit refresh happens.
  now += 7 * 24 * 60 * 60 * 1000;
  assert.deepEqual(check.current(), { version: "0.2.0", sha256, checkedAt: "2026-01-02T03:04:05.000Z" });
  assert.equal(calls, 1);
});

test("SkillUpdateCheck keeps the previous reference when a refresh fails or the new one differs", async () => {
  let fail = false;
  let remote = { version: "0.2.0" as string | null, sha256 };
  const check = new SkillUpdateCheck({
    now: () => Date.parse("2026-02-03T04:05:06.000Z"),
    fetchReference: async () => {
      if (fail) throw new Error("offline");
      return remote;
    },
  });

  await check.refresh();
  fail = true;
  await assert.rejects(check.refresh(), /offline/);
  assert.deepEqual(check.current(), {
    version: "0.2.0",
    sha256,
    checkedAt: "2026-02-03T04:05:06.000Z",
  });

  // A successful refresh replaces the retained reference.
  fail = false;
  remote = { version: null, sha256: laterSha256 };
  assert.deepEqual(await check.refresh(), {
    version: null,
    sha256: laterSha256,
    checkedAt: "2026-02-03T04:05:06.000Z",
  });
  assert.equal(check.current()?.sha256, laterSha256);

  // An installer that fetched the published manifest itself can adopt that reference.
  assert.deepEqual(
    check.remember({ version: "0.3.0", sha256 }),
    { version: "0.3.0", sha256, checkedAt: "2026-02-03T04:05:06.000Z" },
  );
  assert.equal(check.current()?.version, "0.3.0");
});

test("an earlier check cannot replace a reference adopted by a completed write", async () => {
  const pending = Promise.withResolvers<{ version: string; sha256: string }>();
  const check = new SkillUpdateCheck({ fetchReference: () => pending.promise });
  const request = check.refresh();
  const installed = check.remember({ version: "2", sha256: "a".repeat(64) });
  pending.resolve({ version: "1", sha256: "b".repeat(64) });
  assert.equal(await request, installed);
  assert.equal(check.current(), installed);
});
