import * as protocol from "../dist/daemon-protocol.js";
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

test("passive update response validates required fields and report fields", () => {
  assert.deepEqual(decodePassiveUpdateCheck({ status: "disabled", checkedAt: null, report: null }), {
    status: "disabled", checkedAt: null, report: null,
  });
  assert.throws(() => decodePassiveUpdateCheck({ status: "unknown", checkedAt: null, report: null }));
  assert.throws(() => decodePassiveUpdateCheck({ status: "checked", checkedAt: -1, report: null }));
  const valid = { status: "checked", checkedAt: 1, report: null, extra: true };
  assert.equal(decodePassiveUpdateCheck(valid).status, "checked");
  for (const key of ["status", "checkedAt", "report"]) {
    const partial = { ...valid };
    delete partial[key];
    assert.throws(() => decodePassiveUpdateCheck(partial));
    assert.throws(() => decodePassiveUpdateCheck(Object.assign(Object.create(valid), partial)));
  }
  for (const bad of [{ status: ["checked"] }, { checkedAt: "1" }, { report: {} }])
    assert.throws(() => decodePassiveUpdateCheck({ ...valid, ...bad }));
});

test("manual GUI delivery requires a whitelisted URL and resolves as available", () => {
  const url = "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-1.exe";
  const info = { published: true, version: "1.0.1", delivery: "manual", downloadUrl: url };
  assert.deepEqual(resolveGuiUpdateFromManifest(info, "beta", "1.0.0"), {
    state: "available", channel: "beta", available: "1.0.1", delivery: "manual", downloadUrl: url,
  });
  assert.throws(() => decodeUpdateCheck({ version: "1", available: "1", channel: "beta", needsUpdate: false,
    outdatedSkills: [], gui: { ...info, downloadUrl: "https://evil.invalid/file.exe" } }));
  assert.throws(() => decodeUpdateCheck({ version: "1", available: "1", channel: "beta", needsUpdate: false,
    outdatedSkills: [], gui: { published: true, version: "1.0.1", delivery: "manual" } }));
});

const future = { _future_compat_field: 1 };
const vaultKey = "vk_0123456789abcdef";
const vault = { vaultKey, name: "demo", path: "demo" };
const update = { version: "1", available: "1", channel: "beta", needsUpdate: false, outdatedSkills: [] };
const responses = {
  decodeDaemonHealth: { capabilities: [] },
  decodeVaults: [{ ...vault, writable: true, status: "ready", warnings: [], vaultFingerprint: null }],
  decodeStatus: { clean: true, staged: 0, untracked: 0, vaultFingerprint: "vfp1_" + "a".repeat(64), entries: [] },
  decodeHistory: [{ commit: "abc", date: "2026-01-01", message: "init" }],
  decodeVaultSummary: {
    folderName: "demo", displayPath: "demo", firstSnapshotAt: null, snapshotCount: 0,
    noteCount: 0, blobCount: 0, platform: "linux", obsidian: { state: "not_installed" },
    skills: { installedCount: 0, installedClients: [] },
  },
  decodeBackups: [{ name: "local", online: true, autoOnSnapshot: false }],
  decodeUpdateCheck: update,
  decodeVersionNotice: { notice: { kind: "upgraded", scope: "service", serviceVersion: "2.0.0", guiVersion: null, previousServiceVersion: "1.0.0", previousGuiVersion: null, channel: "beta", ...future } },
  decodePassiveUpdateCheck: { status: "checked", checkedAt: 1, report: { ...update, ...future } },
  decodeOnboardingContext: { defaultRoot: "demo", sessionKind: "browser", obsidianInstalled: false, obsidianVaults: [] },
  decodeVaultProbe: { kind: "empty_new", exists: false, alreadyRegistered: false, hasObsidian: false },
  decodeVaultCreate: vault,
  decodeVaultUnregister: { vaultKey, removed: true },
  decodeVaultAttach: { ...vault, mode: "attached" },
  decodeIntegrationsStatus: { clients: [], codexApp: { installed: false }, obsidian: { installed: false, vaultCount: 0 } },
  decodeSkillBatch: { results: [{ target: "codex", status: "updated" }], integrations: { clients: [], codexApp: { installed: false }, obsidian: { installed: false, vaultCount: 0 } } },
  decodeCheck: {
    report: { ok: true, missingBlobs: [], orphanBlobs: [], brokenBlobLinks: [], unmanagedAttachments: [] },
    systemJunkFiles: [], cleanedJunkFiles: [], fixedLinks: [],
  },
  decodePreferences: { theme: "system", preferredAiLauncher: null, autoCheckUpdates: true },
  decodeBootstrap: { bootstrap_version: 1, vaults: [] },
};

test("every exported decoder has a compatibility case or a strict write contract", () => {
  assert.deepEqual(Object.keys(protocol).filter(name => name.startsWith("decode")).sort(),
    [...Object.keys(responses), "decodeReply", "decodeWrite", "decodeOutcome", "decodeEvent", "decodePreferencesPatch"].sort());
  assert.throws(() => decodePreferencesPatch({ theme: "dark", ...future }));
});

for (const [name, sample] of Object.entries(responses)) {
  test(name + " accepts future fields", () => {
    const extend = value => ({ ...value, ...future });
    protocol[name](Array.isArray(sample) ? sample.map(extend) : extend(sample));
  });
}

test("reply, write results and receipts accept future fields", () => {
  for (const [operation, data] of [
    ["snapshot", { created: false, commit: null, changedFiles: 0, backups: [], warnings: [] }],
    ["backup/sync", { targets: [] }],
  ]) {
    const reply = { ok: true, exitCode: 0, data: { ...data, ...future }, ...future };
    const source = JSON.stringify(reply);
    assert.equal(protocol.decodeReply(source).ok, true);
    protocol.decodeWrite(reply.data, operation);
    assert.equal(protocol.decodeOutcome(200, source, operation).outcome, "succeeded");
    const receipt = JSON.stringify({ ...reply, data: reply });
    assert.equal(protocol.decodeOutcome(200, receipt, operation, true).outcome, "succeeded");
  }
  assert.equal(protocol.decodeReply(JSON.stringify({ ok: false, code: "BAD_REQUEST", error: "bad", ...future })).ok, false);
});

test("SSE envelopes and payloads accept future fields without changing event scope", () => {
  const decode = event => protocol.decodeEvent(JSON.stringify({ v: 1, ts: 1, ...future, ...event }));
  for (const type of ["ready", "vault.dirty", "vault.mutated", "vaults.changed", "preferences.changed",
    "watch.degraded", "daemon.draining", "future.changed"]) {
    const scoped = type.startsWith("vault.") || type === "watch.degraded";
    const payload = { ...future, instance_id: "id", watch: "on", reason: "os_limit" };
    assert.equal(decode({ type, payload, ...(scoped && { vaultKey }) }).type, type);
  }
  const type = "preferences.changed";
  for (const payload of [undefined, null, [], 1, "bad"]) assert.throws(() => decode({ type, payload }));
  assert.throws(() => decode({ type, payload: {}, vaultKey }));
});

test("Skill details stay inside the passive report and preserve mixed versions", () => {
  const skillUpdate = {
    channel: "beta", latestVersion: "3", status: "update_available", outdatedClients: ["codex", "claude"],
    clients: ["codex", "claude"].map((target, i) => ({ target, installedVersion: String(i + 1), status: "update_available" })),
  };
  const report = { version: "1", available: "1", channel: "beta", needsUpdate: false, outdatedSkills: [], skillUpdate };
  const response = decodePassiveUpdateCheck({ status: "cached", checkedAt: 1, report });
  assert.deepEqual(response.report.skillUpdate, skillUpdate);
  assert.throws(() => decodeUpdateCheck({ ...report, skillUpdate: { ...skillUpdate, clients: [null] } }));
  assert.throws(() => decodeUpdateCheck({ ...report, skillUpdate: { ...skillUpdate, summary: 1 } }));
});
