import test from "node:test";
import assert from "node:assert/strict";
import { QueryClient } from "@tanstack/react-query";
import { invalidateForDaemonEvent, qbaseKeys } from "../src/data/queries.ts";

test("invalidateForDaemonEvent invalidates vault operational queries without clobbering manual check", async () => {
  const qc = new QueryClient();
  qc.setQueryData(qbaseKeys.vaults, [{ vaultKey: "v1" }]);
  qc.setQueryData(qbaseKeys.status("v1"), { clean: true });
  qc.setQueryData(qbaseKeys.snapshots("v1"), []);
  qc.setQueryData(qbaseKeys.backups("v1"), []);
  qc.setQueryData(qbaseKeys.check("v1"), { ok: true });
  qc.setQueryData(qbaseKeys.status("v2"), { clean: true });

  invalidateForDaemonEvent(qc, { type: "vault.changed", vaultKey: "v1", payload: {} }, "v1");

  assert.equal(qc.getQueryState(qbaseKeys.status("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.snapshots("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.backups("v1"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.check("v1"))?.isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.vaults)?.isInvalidated, false);
  assert.equal(qc.getQueryState(qbaseKeys.status("v2"))?.isInvalidated, false);

  invalidateForDaemonEvent(qc, { type: "registry.changed", payload: {} }, "v2");
  assert.equal(qc.getQueryState(qbaseKeys.vaults)?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.status("v2"))?.isInvalidated, true);
  assert.equal(qc.getQueryState(qbaseKeys.check("v1"))?.isInvalidated, false);
});
