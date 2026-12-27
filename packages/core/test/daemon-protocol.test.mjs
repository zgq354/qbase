import assert from "node:assert/strict";
import test from "node:test";
import { decodePassiveUpdateCheck, decodePreferences, decodePreferencesPatch } from "../dist/daemon-protocol.js";

test("autoCheckUpdates defaults for old and malformed preferences and patches require boolean", () => {
  assert.deepEqual(decodePreferences({ theme: "system", preferredAiLauncher: null }), {
    theme: "system", preferredAiLauncher: null, autoCheckUpdates: true,
  });
  assert.equal(decodePreferences({ theme: "dark", preferredAiLauncher: null, autoCheckUpdates: "yes" }).autoCheckUpdates, true);
  assert.deepEqual(decodePreferencesPatch({ autoCheckUpdates: false }), { autoCheckUpdates: false });
  assert.throws(() => decodePreferencesPatch({ autoCheckUpdates: "false" }));
});

test("passive update response validates exact status envelope and report fields", () => {
  assert.deepEqual(decodePassiveUpdateCheck({ status: "disabled", checkedAt: null, report: null }), {
    status: "disabled", checkedAt: null, report: null,
  });
  assert.throws(() => decodePassiveUpdateCheck({ status: "unknown", checkedAt: null, report: null }));
  assert.throws(() => decodePassiveUpdateCheck({ status: "checked", checkedAt: -1, report: null }));
  assert.throws(() => decodePassiveUpdateCheck({ status: "checked", checkedAt: null, report: null, extra: true }));
});
