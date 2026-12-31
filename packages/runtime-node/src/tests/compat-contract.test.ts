import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as current from "@qbase/core/daemon-protocol";
import * as preview from "./preview-v1.fixture.js";
import { runBackupAdd } from "../vault/backup.js";
import { runInit } from "../vault/commands.js";
import { DAEMON_EXEC_COMMANDS, LEGACY_FEATURE_ADVERTISEMENTS, requestHttp, sendIpcRequest, startDaemonServer } from "../runtime/daemon.js";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { registerVault } from "../runtime/runtime-registry.js";
import { stageUi } from "../http/ui-fixture.js";

test("shared shell and TypeScript capability decoder vectors", async () => {
  const path = new URL("../../../shell-tauri/tests/capability-vectors.json", import.meta.url);
  for (const { health, entries, repeat, valid } of JSON.parse(await readFile(path, "utf8"))) {
    const capabilities = repeat ? Array(repeat).fill(entries[0]) : entries;
    const decode = () => current.decodeDaemonHealth(health === undefined ? { capabilities } : health);
    if (valid) assert.deepEqual(decode().capabilities, capabilities);
    else assert.throws(decode, health === undefined ? /Invalid health capabilities/ : /Invalid health payload/);
  }
});

test("exec allowlist matches the 21 command dispatch branches", async () => {
  const source = await readFile(new URL("../../src/runtime/daemon.ts", import.meta.url), "utf8");
  const dispatch = source.split("async function executeVaultCommandInDaemon(")[1]!.split("\n}")[0]!;
  const cases = [...dispatch.matchAll(/^\s*case "([^"]+)":/gm)].map(match => match[1]);
  assert.equal(DAEMON_EXEC_COMMANDS.length, 21);
  assert.deepEqual(cases.sort(), [...DAEMON_EXEC_COMMANDS].sort());
  assert.deepEqual(LEGACY_FEATURE_ADVERTISEMENTS, ["vault.onboarding", "integrations.manage"]);
});

test("preview v1 and current readers consume the same authenticated loopback replies", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qbase-compat-"));
  const previous = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = home;
  const claude = join(home, "claude");
  const skill = join(claude, "skills", "qbase-vault");
  t.after(async () => {
    setIntegrationsHooksForTest(null);
    if (previous === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  setIntegrationsHooksForTest({
    homeDir: home, clientHomes: { claude }, expectedVersion: "1.0.0",
    installSkillFn: async () => {
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: qbase-vault\nversion: 1.0.0\n---\n");
      return "installed";
    },
    uninstallSkillFn: async () => {
      await rm(skill, { recursive: true });
      return "removed";
    },
  });
  const root = join(home, "vault");
  await runInit(root, { skipBackup: true });
  await runBackupAdd(root, join(home, "backup"), { name: "local" });
  await registerVault(root, { explicit: true });
  const daemon = await startDaemonServer({ uiReleaseDir: await stageUi(home) });
  try {
    const { origin, session_token } = await requestHttp("http.issue_session", "read_write", 1);
    async function request(path: string, body?: unknown) {
      const response = await fetch(origin + "/v1/" + path, {
        headers: { Authorization: "Bearer " + session_token, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      const source = await response.text();
      assert.equal(response.status, 200, path + " " + source);
      const reply = current.decodeReply(source);
      assert.deepEqual(preview.decodeReply(source), reply);
      assert.ok(reply.ok);
      return { data: reply.data, source };
    }
    async function read<T>(path: string, frozen: (x: unknown) => T, live: (x: unknown) => T, body?: unknown) {
      const { data } = await request(path, body);
      const result = live(data);
      assert.deepEqual(frozen(data), result);
      return result;
    }
    const health = await read("health", preview.decodeDaemonHealth, current.decodeDaemonHealth);
    assert.equal(health.api_rev, 1);
    assert.equal(health.min_ui_rev, 1);
    const { response } = await sendIpcRequest(daemon.info.ipc_path, {
      id: "compat", token: daemon.info.token, op: "health",
    });
    assert.ok(response.ok);
    assert.deepEqual(health.capabilities, current.decodeDaemonHealth(response.data).capabilities);
    assert.deepEqual(health.capabilities, daemon.info.capabilities);
    assert.deepEqual(health.capabilities, [
      ...DAEMON_EXEC_COMMANDS, ...LEGACY_FEATURE_ADVERTISEMENTS, ...current.DAEMON_FEATURE_CAPABILITIES, ...current.HTTP_CAPABILITIES,
    ]);
    for (const command of LEGACY_FEATURE_ADVERTISEMENTS) {
      const { response } = await sendIpcRequest(daemon.info.ipc_path, {
        id: command, token: daemon.info.token, op: "exec",
        payload: { requestId: command, command, args: {}, cwd: root, vaultRoot: root, isWrite: false },
      });
      assert.equal(response.ok, false);
      assert.equal(response.code, "BAD_REQUEST");
      assert.equal(response.error, "Invalid exec payload");
    }
    for (const name of [
      "tray.menu", "tray.action", "integrations.skill_uninstall", "integrations.skill_update_check", "integrations.skill_bundle.v1",
      "vaults.unregister", "http.bootstrap.v1", "obsidian.register",
    ]) {
      assert.ok(current.hasDaemonCapability(health, name));
    }
    const vaults = await read("vaults", preview.decodeVaults, current.decodeVaults);
    assert.equal(vaults.length, 1);
    const base = "vaults/" + vaults[0]!.vaultKey + "/";
    await read(base + "summary", preview.decodeVaultSummary, current.decodeVaultSummary);
    const status = await read(base + "status", preview.decodeStatus, current.decodeStatus);
    await read(base + "snapshots", preview.decodeHistory, current.decodeHistory);
    const backups = await read(base + "backups", preview.decodeBackups, current.decodeBackups);
    assert.ok(backups.length >= 1);
    assert.ok(backups.some(target => target.name === "local"));
    const { source } = await request(base + "snapshot", {
      requestId: "compat", expectedVaultFingerprint: status.vaultFingerprint,
    });
    const outcome = current.decodeOutcome(200, source, "snapshot");
    assert.equal(outcome.outcome, "succeeded");
    assert.deepEqual(preview.decodeOutcome(200, source, "snapshot"), outcome);
    for (const action of ["status", "skill/install", "skill/uninstall"]) {
      const result = await read("integrations/" + action, preview.decodeIntegrationsStatus,
        current.decodeIntegrationsStatus, action === "status" ? undefined : { target: "claude" });
      assert.ok(result.connectors?.length);
      assert.equal(result.clients.find(c => c.target === "claude")?.skillInstalled, action === "skill/install");
    }
  } finally {
    await daemon.close();
  }
});

test("future extensions stay readable while malformed fields fail validation", () => {
  const event = (type: unknown, extra = {}) => JSON.stringify({ v: 1, ts: 1, type, payload: {}, ...extra });
  const integrations = (extra = {}) => ({
    clients: [], codexApp: { installed: false }, obsidian: { installed: false, vaultCount: 0 },
    connectors: [{ id: "app", label: "App", detected: true, kind: "editor", state: "ready",
      capabilities: ["open_vault"], ...extra }],
  });
  const probe = (provider: unknown, message: unknown = "sync") => ({
    kind: "empty_new", exists: false, alreadyRegistered: false, hasObsidian: false,
    cloudSyncWarning: { provider, message }, future: true,
  });
  const future = "x".repeat(64);
  for (const health of [undefined, null, current.decodeDaemonHealth({}), current.decodeDaemonHealth({ capabilities: undefined })]) {
    assert.equal(current.hasDaemonCapability(health, future), false);
  }
  const health = current.decodeDaemonHealth({ capabilities: [future], extra: true });
  assert.ok(current.hasDaemonCapability(health, future));
  assert.equal(current.hasDaemonCapability(health, "other"), false);
  assert.deepEqual(preview.decodeEvent(event("vaults.changed")), current.decodeEvent(event("vaults.changed")));
  assert.throws(() => preview.decodeEvent(event(future)));
  assert.equal(current.decodeEvent(event(future, { extra: true })).type, future);
  assert.throws(() => preview.decodeIntegrationsStatus(integrations({ capabilities: [future] })));
  current.decodeIntegrationsStatus(integrations({ kind: future, state: future, capabilities: [future], extra: true }));
  current.decodeVaultProbe(probe(future));
  const incoming = current.decodeEvent(event("future.changed"));
  assert.equal(current.isKnownDaemonEventType(incoming.type), false);
  assert.throws(() => current.encode(incoming), /Unknown outbound/);
  const known = current.decodeEvent(event("vaults.changed"));
  assert.deepEqual(current.decodeEvent(current.encode(known)), known);
  const capabilities = Array(256).fill("test.v1");
  current.decodeDaemonHealth({ capabilities });
  current.decodeIntegrationsStatus(integrations({ capabilities }));
  capabilities.push("extra");
  assert.throws(() => current.decodeDaemonHealth({ capabilities }));
  assert.throws(() => current.decodeIntegrationsStatus(integrations({ capabilities })));
  for (const bad of [null, 42, {}, [], "", future + "x", "a\0b", "a\rb", "a\nb", "a b", "a\t", "<tag>", ".x"]) {
    assert.throws(() => current.decodeEvent(event(bad)));
    assert.throws(() => current.decodeDaemonHealth({ capabilities: [bad] }));
    assert.throws(() => current.decodeVaultProbe(probe(bad)));
    for (const field of [{ kind: bad }, { state: bad }, { capabilities: [bad] }]) {
      assert.throws(() => current.decodeIntegrationsStatus(integrations(field)));
    }
  }
  for (const bad of [null, {}, "name", 42]) {
    assert.throws(() => current.decodeDaemonHealth({ capabilities: bad }));
    assert.throws(() => current.decodeIntegrationsStatus(integrations({ capabilities: bad })));
  }
  for (const bad of [null, [], 1]) assert.throws(() => current.decodeDaemonHealth(bad));
  assert.throws(() => current.decodeVaultProbe(probe(future, 1)));
  assert.throws(() => current.decodeEvent(event(future, { ts: "1" })));
  assert.throws(() => current.decodeEvent(event(future, { vaultKey: "bad" })));
  assert.throws(() => current.decodeEvent(event("watch.degraded", {
    vaultKey: "vk_0123456789abcdef", payload: { reason: "bad" },
  })));
});

test("v0.1.0-beta.3 can still fetch the single-file Skill from the site manifest", async () => {
  const site = new URL("../../../../site/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("manifest.json", site), "utf8"));
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.skill.name, "qbase-vault");
  assert.equal(manifest.skill.url, "https://qbase.zgq.me/skills/qbase-vault/SKILL.md");
  assert.ok(typeof manifest.skill.version === "string" && manifest.skill.version.trim());
  const file = await readFile(new URL("skills/qbase-vault/SKILL.md", site));
  assert.ok(file.length <= 256 * 1024);
  assert.equal(manifest.skill.sha256, createHash("sha256").update(file).digest("hex"));
});
