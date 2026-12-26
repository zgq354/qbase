import assert from "node:assert/strict";
import test from "node:test";
import { SKILL_UPDATE_CHECK_TTL_MS, SkillUpdateCheck } from "./skill-update-check.js";

const sha256 = "ab633871a3b6f37433ce58300dd2cbfd178be70e4b6801bd45f596f9a873371e";

test("SkillUpdateCheck caches one reference for the configured TTL", async () => {
  let now = Date.parse("2026-01-02T03:04:05.000Z");
  let calls = 0;
  const check = new SkillUpdateCheck({
    now: () => now,
    fetchReference: async () => {
      calls++;
      return { version: "0.2.0", sha256 };
    },
  });

  assert.equal(check.cached(), undefined);
  assert.deepEqual(await check.refresh(), { version: "0.2.0", sha256, checkedAt: "2026-01-02T03:04:05.000Z" });
  assert.deepEqual(check.cached(), { version: "0.2.0", sha256, checkedAt: "2026-01-02T03:04:05.000Z" });

  now += SKILL_UPDATE_CHECK_TTL_MS - 1;
  assert.ok(check.cached());
  now += 1;
  assert.equal(check.cached(), undefined);
  // An expired entry never triggers an implicit refresh: callers decide.
  assert.equal(check.cached(), undefined);
  assert.equal(calls, 1);
});

test("SkillUpdateCheck keeps the previous reference when a refresh fails", async () => {
  let fail = false;
  const check = new SkillUpdateCheck({
    fetchReference: async () => {
      if (fail) throw new Error("offline");
      return { version: null, sha256 };
    },
  });

  await check.refresh();
  fail = true;
  await assert.rejects(check.refresh(), /offline/);
  assert.deepEqual(check.cached(), {
    version: null,
    sha256,
    checkedAt: check.cached()!.checkedAt,
  });
});
