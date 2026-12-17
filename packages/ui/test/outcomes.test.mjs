import test from "node:test";
import assert from "node:assert/strict";
import { decodeOutcome, decodeReply } from "@qbase/core/daemon-protocol";
import { describe } from "../src/result.ts";
const wrap = (data, exitCode = 0) => ({ ok: true, data, exitCode });
const failure = (code) => ({ ok: false, code, error: code });
const target = { name: "mirror", status: "failed", detail: "同步失败" };
const receipt = (x, op = "snapshot") => decodeOutcome(200, JSON.stringify(wrap(x)), op, true);

test("inner partial results distinguish existing history, new commits and sync", () => {
  for (const created of [true, false]) {
    const data = {
      created,
      commit: created ? "abc" : null,
      changedFiles: created ? 1 : 0,
      backups: [target],
      warnings: [],
    };
    const result = receipt(wrap(data, 1));
    assert.equal(result.outcome, "partial_success");
    assert.match(describe(result), created ? /已创建快照 abc/ : /未创建新快照/);
    assert.match(describe(result), /mirror · 同步失败/);
  }
  const sync = receipt(wrap({ targets: [target] }, 1), "backup/sync");
  assert.equal(sync.outcome, "partial_success");
  assert.doesNotMatch(describe(sync), /创建快照/);
});
test("query failures and malformed receipts never imply success", () => {
  const body = JSON.stringify(failure("BACKUP_TARGET_NOT_FOUND"));
  assert.equal(decodeOutcome(404, body, "backup/sync").outcome, "failed");
  assert.equal(decodeOutcome(404, body, "backup/sync", true).outcome, "unknown");
  assert.equal(receipt(failure("EXEC_FAILED")).outcome, "failed");
  for (const invalid of [null, wrap({}), failure("bad"), failure("OUTCOME_UNKNOWN"), { ok: true, data: {} }])
    assert.equal(receipt(invalid).outcome, "unknown");
  assert.throws(() => decodeReply(JSON.stringify(failure("constructor"))));
});

test("disconnect only queries the original session and never replays a write", async (t) => {
  const token = "a".repeat(64);
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.window = { qbaseSession: { token, scope: "read_write" } };
  globalThis.history = { replaceState() {} };
  globalThis.location = { hash: "" };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.history;
    delete globalThis.location;
  });
  let instance = "one",
    writes = 0,
    lookups = 0,
    stopped = false;
  globalThis.fetch = async (path, init) => {
    assert.equal(init.redirect, "error");
    if (path === "/v1/health") return Response.json(wrap({ instance_id: instance }));
    assert.equal(init.headers.Authorization, "Bearer " + token);
    if (path.startsWith("/v1/requests/")) {
      lookups++;
      return Response.json(wrap(wrap({ targets: [target] }, 1)));
    }
    writes++;
    if (writes === 2) instance = "two";
    throw Error("lost");
  };
  const { connect } = await import("../src/client.ts");
  assert.equal(window.qbaseSession, undefined);
  const client = await connect(() => (stopped = true));
  const write = () => client.write("vault", "backup/sync", "fp", {});
  assert.equal((await write()).outcome, "partial_success");
  assert.equal((await write()).outcome, "unknown");
  assert.equal(stopped, true);
  assert.equal(writes, 2);
  assert.equal(lookups, 1);
});
