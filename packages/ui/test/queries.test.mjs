import test from "node:test";
import assert from "node:assert/strict";
import { QueryClient } from "@tanstack/react-query";
import { createDaemonQueryClient, invalidateForDaemonEvent, qbaseKeys } from "../src/data/queries.ts";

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
