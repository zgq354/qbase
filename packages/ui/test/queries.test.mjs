import test from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createDaemonQueryClient, invalidateAllOperational, invalidateForDaemonEvent, prefetchSectionQueries, qbaseKeys } from "../src/data/queries.ts";

test("createDaemonQueryClient sets networkMode: always so loopback operations work offline", () => {
  const qc = createDaemonQueryClient();
  assert.equal(qc.getDefaultOptions().queries?.networkMode, "always");
  assert.equal(qc.getDefaultOptions().mutations?.networkMode, "always");
});

test("invalidateForDaemonEvent invalidates vault operational queries without clobbering manual check", async () => {
  const qc = new QueryClient();
  qc.setQueryData(qbaseKeys.vaults, [{ vaultKey: "v1" }]);
  qc.setQueryData(qbaseKeys.status("v1"), { clean: true });
  qc.setQueryData(qbaseKeys.summary("v1"), { folderName: "v1" });
  qc.setQueryData(qbaseKeys.snapshots("v1"), []);
  qc.setQueryData(qbaseKeys.backups("v1"), []);
  qc.setQueryData(qbaseKeys.check("v1"), { ok: true });
  qc.setQueryData(qbaseKeys.status("v2"), { clean: true });
  qc.setQueryData(qbaseKeys.summary("v2"), { folderName: "v2" });

  invalidateForDaemonEvent(qc, { v: 1, type: "vault.dirty", ts: 1, vaultKey: "v1", payload: {} }, "v1");

  assert.equal(qc.getQueryState(qbaseKeys.status("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.summary("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.snapshots("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.backups("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.check("v1"))?.isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.vaults)?.isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.status("v2"))?.isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.summary("v2"))?.isInvalidated, false);

  // Reset v1 summary and verify vault.mutated also invalidates it.
  qc.setQueryData(qbaseKeys.summary("v1"), { folderName: "v1-updated" });
  assert.equal(qc.getQueryState(qbaseKeys.summary("v1"))?.isInvalidated, false);
  invalidateForDaemonEvent(qc, { v: 1, type: "vault.mutated", ts: 2, vaultKey: "v1", payload: {} }, "v1");
  assert.equal(qc.getQueryState(qbaseKeys.summary("v1"))?.isInvalidated, true);

  invalidateForDaemonEvent(qc, { v: 1, type: "vaults.changed", ts: 3, payload: {} }, "v2");
  assert.equal(qc.getQueryState(qbaseKeys.vaults)?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.status("v2"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.summary("v2"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.check("v1"))?.isInvalidated, false);
});

for (const mounted of [false, true]) {
  test("ready replaces an unfinished fallback prefetch " + (mounted ? "with an observer" : "before mount"), async t => {
    const cache = createDaemonQueryClient();
    const vaultKey = "vk_1234567890abcdef";
    const queryKey = qbaseKeys.snapshots(vaultKey);
    const reads = [];
    const client = {
      read(path, decode, signal) {
        const pending = Promise.withResolvers();
        reads.push({ path, signal, ...pending });
        return pending.promise.then(decode);
      },
    };
    const prefetch = prefetchSectionQueries(cache, client, vaultKey, "versions");
    const observer = mounted ? new QueryObserver(cache, cache.getQueryCache().find({ queryKey }).options) : null;
    const unsubscribe = observer?.subscribe(() => {});
    t.after(() => { unsubscribe?.(); cache.clear(); });
    assert.equal(reads.length, 1);
    invalidateAllOperational(cache, vaultKey);
    assert.equal(reads.length, 2);
    assert.equal(reads[0].signal.aborted, true);
    assert.equal(reads[1].path, reads[0].path);
    const latest = [{ commit: "new", date: "2026-12-23", message: "saved during admission" }];
    reads[1].resolve(latest);
    await prefetch;
    assert.deepEqual(cache.getQueryData(queryKey), latest);
    // Even a transport ignoring cancellation cannot overwrite the replacement.
    reads[0].resolve([]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(cache.getQueryData(queryKey), latest);
    assert.equal(cache.getQueryState(queryKey).isInvalidated, false);
  });
}
