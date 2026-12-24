import test from "node:test";
import assert from "node:assert/strict";
import { useAppStore } from "../src/store/app-store.ts";

test("useAppStore isolates multi-vault feedback, records SSE state, and marks session expiry", () => {
  useAppStore.getState().resetForTest();

  useAppStore.getState().recordDaemonEvent({ type: "ready", payload: { watch: "ok" } }, "v1");
  assert.equal(useAppStore.getState().connection, "已连接");
  assert.equal(useAppStore.getState().degraded, false);
  assert.equal(useAppStore.getState().lastEventByVault.v1?.type, "ready");

  useAppStore.getState().recordDaemonEvent({ type: "watch.degraded", vaultKey: "v2", payload: {} }, "v1");
  assert.equal(useAppStore.getState().degraded, true);
  assert.equal(useAppStore.getState().lastEventByVault.v2?.type, "watch.degraded");

  useAppStore.getState().setVaultFeedback("v1", {
    op: "snapshot",
    outcome: { outcome: "succeeded" },
    message: "ok",
  });
  useAppStore.getState().setVaultFeedback("v2", {
    op: "backup/sync",
    outcome: { outcome: "failed" },
    message: "err",
  });
  assert.equal(useAppStore.getState().feedbacksByVault.v1?.message, "ok");
  assert.equal(useAppStore.getState().feedbacksByVault.v2?.message, "err");

  useAppStore.getState().dismissVaultFeedback("v1");
  assert.equal(useAppStore.getState().feedbacksByVault.v1, undefined);
  assert.equal(useAppStore.getState().feedbacksByVault.v2?.message, "err");

  useAppStore.getState().requestResubscribe();
  assert.equal(useAppStore.getState().subscriptionNonce, 1);

  assert.equal(useAppStore.getState().skillGuideDismissed, false);
  useAppStore.getState().dismissSkillGuide();
  assert.equal(useAppStore.getState().skillGuideDismissed, true);

  useAppStore.getState().markSessionExpired();
  assert.equal(useAppStore.getState().sessionExpired, true);
  useAppStore.getState().resetForTest();
  assert.equal(useAppStore.getState().skillGuideDismissed, false);
});

test("a retired write token cannot release a new write after the same vault is reattached", () => {
  const { beginWrite, clearVault, finishWrite } = useAppStore.getState();
  const old = beginWrite("v1");
  assert.ok(old);
  assert.equal(beginWrite("v1"), undefined);
  clearVault("v1");
  const current = beginWrite("v1");
  assert.ok(current);
  assert.notEqual(current, old);
  finishWrite("v1", old);
  assert.equal(useAppStore.getState().pendingWrites.v1, current);
  finishWrite("v1", current);
  assert.equal(useAppStore.getState().pendingWrites.v1, undefined);
});

test("starter progress is per vault, survives navigation and ignores late completion after removal", () => {
  const state = useAppStore.getState;
  state().resetForTest();
  for (const key of ["one", "two"]) state().markVaultHandoffPending(key);
  state().markVaultAiStarted("one");
  state().setWatchedVault("two");
  assert.equal(state().aiStartedByVault.one, true);
  assert.equal(state().aiStartedByVault.two, false);
  state().dismissVaultHandoff("two");
  assert.equal(state().handoffByVault.two, false);
  state().clearVault("one");
  state().markVaultAiStarted("one");
  assert.equal(state().aiStartedByVault.one, undefined);
  assert.equal(state().handoffByVault.one, undefined);
});
