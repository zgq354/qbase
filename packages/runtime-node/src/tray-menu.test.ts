import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IntegrationsStatus, VaultOpenMode, VaultOpenTarget } from "@qbase/core/daemon-protocol";
import { runInit } from "./commands.js";
import { detectObsidianVaultsBatch } from "./connectors/obsidian.js";
import { sendIpcRequest, startDaemonServer } from "./daemon.js";
import { setIntegrationsHooksForTest } from "./integrations.js";
import { computeVaultKey, registerVault } from "./runtime-registry.js";
import {
  computeTrayActionId,
  MAX_TRAY_VAULTS,
  TrayActionError,
  TrayMenuController,
  type TrayMenuNode,
  type TrayMenuVaultCandidate,
} from "./tray-menu.js";
import { setVaultOpenHooksForTest } from "./vault-summary.js";

function makeIntegrations(overrides?: Partial<IntegrationsStatus>): IntegrationsStatus {
  return {
    clients: [
      {
        target: "codex",
        label: "Codex",
        detected: true,
        skillInstalled: false,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target codex",
      },
      {
        target: "workbuddy",
        label: "WorkBuddy",
        detected: true,
        skillInstalled: true,
        expectedVersion: "0.1.0",
        outdated: false,
        installCommand: "qbase skill install --target workbuddy",
      },
    ],
    codexApp: { installed: true },
    obsidian: { installed: true, vaultCount: 1 },
    connectors: [
      {
        id: "folder",
        kind: "system",
        label: "访达",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      },
      {
        id: "obsidian",
        kind: "editor",
        label: "Obsidian",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
      },
      {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
        supportsNewChat: true,
      },
      {
        id: "workbuddy",
        kind: "ai_agent",
        label: "WorkBuddy",
        detected: true,
        state: "ready",
        capabilities: ["open_vault", "copy_starter_prompt"],
        supportsNewChat: true,
      },
    ],
    ...overrides,
  };
}

function makeVault(idx: number, lastSeenAt: string): TrayMenuVaultCandidate {
  const path = `/virtual/vault-${idx}`;
  return {
    vaultKey: computeVaultKey(path),
    name: `Vault ${idx}`,
    path,
    lastSeenAt,
  };
}

test("tray-menu: 0 vaults returns empty items and stable revision", async () => {
  const controller = new TrayMenuController({
    instanceId: "d_test0001",
    platform: "darwin",
    listVaults: async () => [],
    getIntegrationsStatus: async () => makeIntegrations(),
    detectObsidianBatch: async () => new Map(),
  });

  const snap1 = await controller.getSnapshot();
  assert.equal(snap1.version, 1);
  assert.deepEqual(snap1.items, []);
  assert.ok(snap1.revision.length > 0);

  controller.invalidate();
  const snap2 = await controller.getSnapshot();
  assert.equal(snap2.revision, snap1.revision);
});

test("tray-menu: 1 vault renders flat menu with 3-tier AI priority, Obsidian, new chat submenu, and platform folder label", async () => {
  const vault = makeVault(1, "2026-12-22T10:00:00.000Z");
  const integrations = makeIntegrations();
  const macController = new TrayMenuController({
    instanceId: "d_test0002",
    platform: "darwin",
    listVaults: async () => [vault],
    getIntegrationsStatus: async () => integrations,
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, true])),
  });

  const snap = await macController.getSnapshot();
  assert.equal(snap.version, 1);
  assert.equal(snap.items[0]?.kind, "header");
  assert.equal((snap.items[0] as Extract<TrayMenuNode, { kind: "header" }>).label, "Vault 1");
  assert.equal((snap.items[1] as Extract<TrayMenuNode, { kind: "action" }>).label, "Obsidian 打开");
  // WorkBuddy has skillInstalled=true (tier 0) while Codex only detected=true (tier 1)
  assert.equal((snap.items[2] as Extract<TrayMenuNode, { kind: "action" }>).label, "WorkBuddy 打开");
  assert.equal((snap.items[3] as Extract<TrayMenuNode, { kind: "action" }>).label, "Codex 打开");
  assert.equal(snap.items[4]?.kind, "submenu");
  const newChat = snap.items[4] as Extract<TrayMenuNode, { kind: "submenu" }>;
  assert.equal(newChat.label, "新建 AI 对话");
  assert.deepEqual(
    newChat.items.map((n) => (n as Extract<TrayMenuNode, { kind: "action" }>).label),
    ["在 WorkBuddy 中新建对话", "在 Codex 中新建对话"],
  );
  assert.equal((snap.items[5] as Extract<TrayMenuNode, { kind: "action" }>).label, "在访达中打开");

  // Action IDs are opaque act_<16hex> and never leak path or vaultKey.
  const openAction = snap.items[1] as Extract<TrayMenuNode, { kind: "action" }>;
  assert.match(openAction.id, /^act_[0-9a-f]{16}$/);
  assert.equal(openAction.id, computeTrayActionId("d_test0002", vault.vaultKey, "obsidian"));
  assert.ok(!JSON.stringify(snap).includes(vault.path));
  assert.ok(!JSON.stringify(snap).includes(vault.vaultKey));

  // Non-darwin folder label and unregistered Obsidian omission.
  const winController = new TrayMenuController({
    instanceId: "d_test0002",
    platform: "win32",
    listVaults: async () => [vault],
    getIntegrationsStatus: async () =>
      makeIntegrations({
        connectors: [
          {
            id: "codex",
            kind: "ai_agent",
            label: "Codex",
            detected: true,
            state: "ready",
            capabilities: ["open_vault"],
            supportsNewChat: false,
          },
        ],
      }),
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, false])),
  });
  const winSnap = await winController.getSnapshot();
  assert.deepEqual(
    winSnap.items.map((n) => ("label" in n ? n.label : n.kind)),
    ["Vault 1", "Codex 打开", "打开文件夹"],
  );
});

test("tray-menu: 2+ vaults promote active vault, nest others up to depth 3, and cap at 20 vaults", async () => {
  const vaults: TrayMenuVaultCandidate[] = [];
  for (let i = 1; i <= 25; i++) {
    const day = String(i).padStart(2, "0");
    vaults.push(makeVault(i, `2026-12-${day}T00:00:00.000Z`));
  }
  const opened: Array<{ cwd: string; target: VaultOpenTarget; mode?: VaultOpenMode }> = [];
  let obsidianBatchCalls = 0;

  const controller = new TrayMenuController({
    instanceId: "d_test0003",
    platform: "darwin",
    listVaults: async () => vaults,
    getIntegrationsStatus: async () => makeIntegrations(),
    detectObsidianBatch: async (paths) => {
      obsidianBatchCalls++;
      assert.equal(paths.length, MAX_TRAY_VAULTS);
      return new Map(paths.map((p) => [p, false]));
    },
    resolveVaultStrict: async (vk) => {
      const found = vaults.find((v) => v.vaultKey === vk);
      if (!found) throw new Error("missing");
      return { path: found.path };
    },
    openVault: async (cwd, target, opts) => {
      opened.push({ cwd, target, ...(opts?.mode ? { mode: opts.mode } : {}) });
      return { opened: true, target };
    },
  });

  const snap1 = await controller.getSnapshot();
  assert.equal(obsidianBatchCalls, 1);
  // Most recent is Vault 25
  assert.equal((snap1.items[0] as Extract<TrayMenuNode, { kind: "header" }>).label, "Vault 25");
  const othersSub = snap1.items[snap1.items.length - 1] as Extract<TrayMenuNode, { kind: "submenu" }>;
  assert.equal(othersSub.kind, "submenu");
  assert.equal(othersSub.label, "其他知识库");
  assert.equal(othersSub.items.length, MAX_TRAY_VAULTS - 1);

  // Pick Vault 20 from "其他知识库" and verify it has no header inside submenu
  const v20Sub = othersSub.items.find(
    (n): n is Extract<TrayMenuNode, { kind: "submenu" }> => n.kind === "submenu" && n.label === "Vault 20",
  );
  assert.ok(v20Sub);
  assert.ok(!v20Sub.items.some((n) => n.kind === "header"));
  const folderAction = v20Sub.items.find(
    (n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action" && n.label === "在访达中打开",
  );
  assert.ok(folderAction);

  // Execute action for Vault 20 -> promotes Vault 20 to top active vault
  await controller.executeAction(folderAction.id);
  assert.deepEqual(opened, [{ cwd: "/virtual/vault-20", target: "folder" }]);

  const snap2 = await controller.getSnapshot();
  assert.equal((snap2.items[0] as Extract<TrayMenuNode, { kind: "header" }>).label, "Vault 20");
  assert.notEqual(snap2.revision, snap1.revision);
});

test("tray-menu: caches IntegrationsStatus for 30s and invalidates on demand", async () => {
  let currentTime = 1_000_000;
  let probeCount = 0;
  const vault = makeVault(1, "2026-12-22T10:00:00.000Z");

  const controller = new TrayMenuController({
    instanceId: "d_test0004",
    platform: "darwin",
    now: () => currentTime,
    listVaults: async () => [vault],
    getIntegrationsStatus: async () => {
      probeCount++;
      return makeIntegrations();
    },
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, false])),
  });

  await controller.getSnapshot();
  assert.equal(probeCount, 1);

  // Menu cache expires after 5s, but integrations cache (30s) is still warm
  currentTime += 10_000;
  await controller.getSnapshot();
  assert.equal(probeCount, 1);

  // Explicit integrations invalidation forces fresh probe
  controller.invalidate({ integrations: true });
  await controller.getSnapshot();
  assert.equal(probeCount, 2);

  // After 30s TTL, integrations cache expires naturally
  currentTime += 31_000;
  await controller.getSnapshot();
  assert.equal(probeCount, 3);
});

test("tray-menu: keeps previous snapshot action table for refresh race tolerance and rejects tampered IDs", async () => {
  let activeList: TrayMenuVaultCandidate[] = [makeVault(1, "2026-12-22T10:00:00.000Z")];
  const opened: string[] = [];

  const controller = new TrayMenuController({
    instanceId: "d_test0005",
    platform: "darwin",
    listVaults: async () => activeList,
    getIntegrationsStatus: async () => makeIntegrations({ connectors: [] }),
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, false])),
    resolveVaultStrict: async (vk) => ({ path: `/resolved/${vk}` }),
    openVault: async (cwd, target) => {
      opened.push(cwd);
      return { opened: true, target };
    },
  });

  const snap1 = await controller.getSnapshot();
  const action1 = snap1.items.find((n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action")!;

  // Switch to Vault 2 -> snap1 actions move into previousActions
  activeList = [makeVault(2, "2026-12-22T11:00:00.000Z")];
  controller.invalidate();
  const snap2 = await controller.getSnapshot();
  assert.notEqual(snap2.revision, snap1.revision);

  // Stale click from snap1 still succeeds via previousActions
  await controller.executeAction(action1.id);
  assert.equal(opened.length, 1);

  // Switch to Vault 3 -> snap1 actions are evicted
  activeList = [makeVault(3, "2026-12-22T12:00:00.000Z")];
  controller.invalidate();
  await controller.getSnapshot();

  await assert.rejects(
    () => controller.executeAction(action1.id),
    (err: unknown) => err instanceof TrayActionError && err.code === "NOT_FOUND",
  );

  // Tampered / invalid action IDs rejected safely
  for (const badId of ["", "x".repeat(65), "act_bad\nid", "act_nonexistent", null, 123]) {
    await assert.rejects(
      () => controller.executeAction(badId),
      (err: unknown) => err instanceof TrayActionError && (err.code === "BAD_REQUEST" || err.code === "NOT_FOUND"),
    );
  }
});

test("tray-menu: detectObsidianVaultsBatch reads obsidian.json once and matches dev/ino across vaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qbase-obs-batch-"));
  try {
    const v1 = join(dir, "vault-one");
    const v2 = join(dir, "vault-two");
    await mkdir(v1, { recursive: true });
    await mkdir(v2, { recursive: true });
    const cfgPath = join(dir, "obsidian.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        vaults: {
          abc123: { path: v1 },
        },
      }),
      "utf8",
    );

    const matched = await detectObsidianVaultsBatch([v1, v2], {
      configPath: cfgPath,
      appPaths: [],
    });
    assert.equal(matched.get(v1), true);
    assert.equal(matched.get(v2), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daemon IPC: tray.menu and tray.action enforce quadruple identity, draining, error redaction, and HTTP active vault sync", async () => {
  const base = await mkdtemp(join(tmpdir(), "qbase-tray-ipc-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(base, "data");

  const v1 = join(base, "vault-alpha");
  const v2 = join(base, "vault-beta");
  const openedDirs: string[] = [];
  let integrationsCalls = 0;

  setVaultOpenHooksForTest({
    obsidian: { configPath: join(base, "missing-obsidian.json"), appPaths: [] },
    launchDirectory: async (dirPath) => {
      openedDirs.push(dirPath);
    },
  });
  setIntegrationsHooksForTest({
    obsidian: { configPath: join(base, "missing-obsidian.json"), appPaths: [] },
    codexApp: { appPaths: [] },
    workbuddyApp: { appPaths: [] },
    clientHomes: {},
  });

  let daemon: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  try {
    await runInit(v1, { skipBackup: true });
    await runInit(v2, { skipBackup: true });
    await registerVault(v1, { explicit: true });
    await new Promise((r) => setTimeout(r, 20));
    await registerVault(v2, { explicit: true });

    daemon = await startDaemonServer({
      trayMenuOptions: {
        getIntegrationsStatus: async () => {
          integrationsCalls++;
          return makeIntegrations({ connectors: [] });
        },
      },
    });
    const info = daemon.info;
    const identityPayload = {
      instance_id: info.instance_id,
      install_id: info.install_id,
      release_id: info.release_id,
      channel: info.channel,
    };

    // 1. health.capabilities advertises tray.menu and tray.action
    const { response: healthResp } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "health",
    });
    assert.equal(healthResp.ok, true);
    const caps = (healthResp.data as { capabilities: string[] }).capabilities;
    assert.ok(caps.includes("tray.menu"));
    assert.ok(caps.includes("tray.action"));

    // 2. Quadruple identity mismatch is rejected
    const { response: badIdent } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.menu",
      payload: { ...identityPayload, instance_id: "d_wrong" },
    });
    assert.equal(badIdent.ok, false);
    assert.equal(badIdent.code, "DAEMON_UNAVAILABLE");

    // 3. Valid tray.menu returns 2-vault snapshot with vault-beta active (latest lastSeenAt)
    const { response: menuResp } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.menu",
      payload: identityPayload,
    });
    assert.equal(menuResp.ok, true);
    const menuData = menuResp.data as { version: number; revision: string; items: TrayMenuNode[]; instance_id: string };
    assert.equal(menuData.version, 1);
    assert.equal(menuData.instance_id, info.instance_id);
    assert.equal((menuData.items[0] as Extract<TrayMenuNode, { kind: "header" }>).label, "vault-beta");

    // 4. Unknown action_id returns NOT_FOUND without leaking paths
    const { response: unknownAct } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.action",
      payload: { ...identityPayload, action_id: "act_0000000000000000" },
    });
    assert.equal(unknownAct.ok, false);
    assert.equal(unknownAct.code, "NOT_FOUND");
    assert.ok(!String(unknownAct.error).includes(base));

    // 5. Execute action from "其他知识库" (vault-alpha) -> opens dir & promotes vault-alpha
    const others = menuData.items[menuData.items.length - 1] as Extract<TrayMenuNode, { kind: "submenu" }>;
    const alphaSub = others.items[0] as Extract<TrayMenuNode, { kind: "submenu" }>;
    const alphaFolder = alphaSub.items.find(
      (n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action",
    )!;
    const { response: actResp } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.action",
      payload: { ...identityPayload, action_id: alphaFolder.id },
    });
    assert.equal(actResp.ok, true);
    assert.equal(openedDirs.length, 1);

    const { response: promotedMenu } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.menu",
      payload: identityPayload,
    });
    assert.equal(
      ((promotedMenu.data as { items: TrayMenuNode[] }).items[0] as Extract<TrayMenuNode, { kind: "header" }>).label,
      "vault-alpha",
    );

    // 6. Loopback HTTP vault access syncs lastActiveVaultKey back to vault-beta
    const { response: sessResp } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "http.issue_session",
      payload: { ...identityPayload, scope: "read", api_compat: 1 },
    });
    assert.equal(sessResp.ok, true);
    const { origin, session_token } = sessResp.data as { origin: string; session_token: string };
    const betaKey = computeVaultKey(await import("node:fs/promises").then((fs) => fs.realpath(v2)));
    const httpRes = await fetch(`${origin}/v1/vaults/${betaKey}/status`, {
      headers: { Authorization: `Bearer ${session_token}` },
    });
    assert.equal(httpRes.status, 200);

    const { response: syncedMenu } = await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.menu",
      payload: identityPayload,
    });
    assert.equal(
      ((syncedMenu.data as { items: TrayMenuNode[] }).items[0] as Extract<TrayMenuNode, { kind: "header" }>).label,
      "vault-beta",
    );

    // 7. registry.changed invalidates integrations cache
    const callsBefore = integrationsCalls;
    await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "registry.changed",
      payload: identityPayload,
    });
    await sendIpcRequest(info.ipc_path, {
      id: randomUUID(),
      token: info.token,
      op: "tray.menu",
      payload: identityPayload,
    });
    assert.equal(integrationsCalls, callsBefore + 1);

    // 8. Draining daemon rejects tray.menu and tray.action while an in-flight write holds drain open
    const releaseWrite = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    await daemon.close();
    daemon = await startDaemonServer({
      onBeforeExec: async (req) => {
        if (req.command === "snapshot.save") {
          writeStarted.resolve();
          await releaseWrite.promise;
        }
      },
      trayMenuOptions: {
        getIntegrationsStatus: async () => makeIntegrations({ connectors: [] }),
      },
    });
    const d2 = daemon.info;
    const d2Ident = {
      instance_id: d2.instance_id,
      install_id: d2.install_id,
      release_id: d2.release_id,
      channel: d2.channel,
    };
    const writePromise = sendIpcRequest(d2.ipc_path, {
      id: "req-hold-drain",
      token: d2.token,
      op: "exec",
      payload: {
        requestId: "req-hold-drain",
        command: "snapshot.save",
        args: { skipBackup: true },
        cwd: v1,
        vaultRoot: v1,
        cliVersion: d2.daemon_version,
        isWrite: true,
      },
    });
    await writeStarted.promise;

    const shutdownPromise = sendIpcRequest(d2.ipc_path, {
      id: randomUUID(),
      token: d2.token,
      op: "shutdown",
      payload: { expectedInstanceId: d2.instance_id, drainTimeoutMs: 5000 },
    });
    // Wait briefly for daemon to flip draining=true
    for (let i = 0; i < 20; i++) {
      const { response: h } = await sendIpcRequest(d2.ipc_path, {
        id: randomUUID(),
        token: d2.token,
        op: "health",
      });
      if ((h.data as { draining?: boolean }).draining === true) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const { response: drainMenu } = await sendIpcRequest(d2.ipc_path, {
      id: randomUUID(),
      token: d2.token,
      op: "tray.menu",
      payload: d2Ident,
    });
    assert.equal(drainMenu.ok, false);
    assert.equal(drainMenu.code, "DAEMON_UNAVAILABLE");

    const { response: drainAct } = await sendIpcRequest(d2.ipc_path, {
      id: randomUUID(),
      token: d2.token,
      op: "tray.action",
      payload: { ...d2Ident, action_id: "act_0000000000000000" },
    });
    assert.equal(drainAct.ok, false);
    assert.equal(drainAct.code, "DAEMON_UNAVAILABLE");

    releaseWrite.resolve();
    await writePromise;
    const { response: shutResp } = await shutdownPromise;
    assert.equal(shutResp.ok, true);
    daemon = undefined;
  } finally {
    setVaultOpenHooksForTest(null);
    setIntegrationsHooksForTest(null);
    if (daemon) await daemon.close();
    if (prevDataHome === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = prevDataHome;
    await rm(base, { recursive: true, force: true });
  }
});
