import assert from "node:assert/strict";
import test from "node:test";
import { decodePassiveUpdateCheck, decodePreferences, decodePreferencesPatch, decodeUpdateCheck, resolveGuiUpdateFromManifest } from "../dist/daemon-protocol.js";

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

test("manual GUI delivery requires a whitelisted URL and resolves as available", () => {
  const url = "https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-1.exe";
  const info = { published: true, version: "1.0.1", delivery: "manual", downloadUrl: url };
  assert.deepEqual(resolveGuiUpdateFromManifest(info, "preview", "1.0.0"), {
    state: "available", channel: "preview", available: "1.0.1", delivery: "manual", downloadUrl: url,
  });
  assert.throws(() => decodeUpdateCheck({ version: "1", available: "1", channel: "preview", needsUpdate: false,
    outdatedSkills: [], gui: { ...info, downloadUrl: "https://evil.invalid/file.exe" } }));
  assert.throws(() => decodeUpdateCheck({ version: "1", available: "1", channel: "preview", needsUpdate: false,
    outdatedSkills: [], gui: { published: true, version: "1.0.1", delivery: "manual" } }));
});
