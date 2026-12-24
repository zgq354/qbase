import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IntegrationsStatus, VaultOpenMode, VaultOpenTarget } from "@qbase/core/daemon-protocol";
import { runInit } from "../vault/commands.js";
import { detectObsidianVaultsBatch } from "../integrations/connectors/obsidian.js";
import { sendIpcRequest, startDaemonServer } from "./daemon.js";
import { setIntegrationsHooksForTest } from "../integrations/integrations.js";
import { pinnedRoot } from "../vault/pinned-root.js";
import { computeVaultKey, registerVault } from "./runtime-registry.js";
import {
  computeTrayActionId,
  isValidTrayActionId,
  MAX_TRAY_MENU_NODES,
  MAX_TRAY_VAULTS,
  TrayActionError,
  TrayMenuController,
  type TrayMenuNode,
  type TrayMenuVaultCandidate,
} from "./tray-menu.js";
import { setVaultOpenHooksForTest } from "../integrations/vault-summary.js";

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

function makeVault(idx: number, lastSeenAt: string, vaultId = `vid_${idx}`): TrayMenuVaultCandidate {
  const path = `/virtual/vault-${idx}`;
  return {
    vaultKey: computeVaultKey(path),
    vaultId,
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
  assert.equal(openAction.id, computeTrayActionId("d_test0002", vault.vaultKey, vault.vaultId, "obsidian"));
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
      return { path: found.path, vaultId: found.vaultId };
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
    resolveVaultStrict: async (vk) => {
      const found = [makeVault(1, ""), makeVault(2, ""), makeVault(3, "")].find((v) => v.vaultKey === vk);
      return { path: `/resolved/${vk}`, vaultId: found?.vaultId };
    },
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

  // Tampered / invalid action IDs rejected safely (including >64 UTF-8 bytes)
  assert.equal(isValidTrayActionId("中".repeat(22)), false); // 66 UTF-8 bytes > 64
  assert.equal(isValidTrayActionId("中".repeat(21)), true); // 63 UTF-8 bytes <= 64
  for (const badId of ["", "x".repeat(65), "中".repeat(22), "act_bad\nid", "act_nonexistent", null, 123]) {
    await assert.rejects(
      () => controller.executeAction(badId),
      (err: unknown) => err instanceof TrayActionError && (err.code === "BAD_REQUEST" || err.code === "NOT_FOUND"),
    );
  }
});

test("tray-menu: P1-1 pinnedRoot prevents parent vault drift and P2-5 rejects vaultId change at same path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qbase-tray-pin-"));
  try {
    const parent = join(dir, "parent");
    const child = join(parent, "child");
    await runInit(parent, { skipBackup: true });
    await runInit(child, { skipBackup: true });

    const childKey = computeVaultKey(child);
    let currentVaultId = "vid_original";
    let observedPinnedRoot: string | undefined;

    const controller = new TrayMenuController({
      instanceId: "d_pin_test",
      platform: "darwin",
      listVaults: async () => [
        { vaultKey: childKey, vaultId: currentVaultId, name: "child", path: child, lastSeenAt: "2026-12-22T10:00:00.000Z" },
      ],
      getIntegrationsStatus: async () => makeIntegrations({ connectors: [] }),
      detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, false])),
      resolveVaultStrict: async () => ({ path: child, vaultId: currentVaultId }),
      openVault: async (cwd, target) => {
        observedPinnedRoot = pinnedRoot.getStore();
        // Simulate real runVaultOpen behavior: findQbaseRoot must respect pinnedRoot and fail if child config is gone.
        const { findQbaseRoot } = await import("../vault/repo-fs.js");
        await findQbaseRoot(cwd);
        return { opened: true, target };
      },
    });

    const snap1 = await controller.getSnapshot();
    const act1 = snap1.items.find((n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action")!;

    // Normal execution runs inside pinnedRoot.run(child)
    await controller.executeAction(act1.id);
    assert.equal(observedPinnedRoot, child);

    // P1-1: Remove child .qbase/config.yaml; pinnedRoot prevents findQbaseRoot from drifting up to parent vault!
    await rm(join(child, ".qbase", "config.yaml"));
    await assert.rejects(
      () => controller.executeAction(act1.id),
      (err: unknown) => err instanceof TrayActionError && err.code === "EXEC_FAILED",
    );

    // P2-5: Same path re-registered with a new vaultId invalidates old action_id
    currentVaultId = "vid_replaced";
    await assert.rejects(
      () => controller.executeAction(act1.id),
      (err: unknown) => err instanceof TrayActionError && err.code === "CONFLICT",
    );
    const newId = computeTrayActionId("d_pin_test", childKey, "vid_replaced", "folder");
    assert.notEqual(newId, act1.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tray-menu: P2-1 invalidated concurrent build retries and returns published snapshot without polluting action table", async () => {
  const slowRelease = Promise.withResolvers<TrayMenuVaultCandidate[]>();
  let callNum = 0;
  const v1 = makeVault(1, "2026-12-22T10:00:00.000Z");
  const v2 = makeVault(2, "2026-12-22T12:00:00.000Z");

  const controller = new TrayMenuController({
    instanceId: "d_race_test",
    platform: "darwin",
    listVaults: async () => {
      callNum++;
      if (callNum === 1) return slowRelease.promise;
      return [v2];
    },
    getIntegrationsStatus: async () => makeIntegrations({ connectors: [] }),
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, false])),
  });

  // Start slow gen-0 build
  const slowSnapPromise = controller.getSnapshot();
  // Invalidate -> advances to gen-1 and builds fresh snapshot with Vault 2
  controller.invalidate();
  const fastSnap = await controller.getSnapshot();
  const fastAction = fastSnap.items.find((n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action")!;
  assert.ok(controller.resolveAction(fastAction.id));

  // Now complete the stale gen-0 build with Vault 1; caller must NOT receive unpublished Vault 1 snapshot
  slowRelease.resolve([v1]);
  const retriedSnap = await slowSnapPromise;
  const retriedAction = retriedSnap.items.find(
    (n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action",
  )!;
  const staleV1ActionId = computeTrayActionId("d_race_test", v1.vaultKey, v1.vaultId, "folder");

  assert.equal((retriedSnap.items[0] as Extract<TrayMenuNode, { kind: "header" }>).label, "Vault 2");
  assert.equal(retriedSnap.revision, fastSnap.revision);
  assert.equal(retriedAction.id, fastAction.id);
  assert.equal(controller.resolveAction(staleV1ActionId), null);
  assert.ok(controller.resolveAction(retriedAction.id));
});

test("tray-menu: P2-8 detectObsidianVaultsBatch respects distinct dev/ino even on case-insensitive platform match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qbase-obs-batch-"));
  try {
    const v1 = join(dir, "VaultOne");
    const v2 = join(dir, "vaultone");
    await mkdir(v1, { recursive: true });
    let distinctDirs = false;
    try {
      await mkdir(v2);
      distinctDirs = true;
    } catch {
      // Case-insensitive host filesystem cannot create both
    }
    const vOther = join(dir, "vault-two");
    await mkdir(vOther, { recursive: true });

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

    // Explicitly simulate darwin (case-insensitive normalizeComparePath) on Linux distinct inodes:
    const targets = distinctDirs ? [v1, v2, vOther] : [v1, vOther];
    const matched = await detectObsidianVaultsBatch(targets, {
      platform: "darwin",
      configPath: cfgPath,
      appPaths: [],
    });
    assert.equal(matched.get(v1), true);
    assert.equal(matched.get(vOther), false);
    if (distinctDirs) {
      assert.equal(matched.get(v2), false, "distinct dev/ino must not false-match via lowercased path fallback");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tray-menu: whole-vault node budgeting stays <= 256 and never truncates a vault submenu mid-way", async () => {
  const vaults: TrayMenuVaultCandidate[] = [];
  for (let i = 1; i <= 20; i++) {
    vaults.push(makeVault(i, `2026-12-${String(i).padStart(2, "0")}T00:00:00.000Z`));
  }
  const controller = new TrayMenuController({
    instanceId: "d_budget_test",
    platform: "darwin",
    listVaults: async () => vaults,
    getIntegrationsStatus: async () => makeIntegrations(),
    detectObsidianBatch: async (paths) => new Map(paths.map((p) => [p, true])),
  });
  const snap = await controller.getSnapshot();
  const count = (nodes: readonly TrayMenuNode[]): number =>
    nodes.reduce((acc, n) => acc + 1 + (n.kind === "submenu" ? count(n.items) : 0), 0);
  assert.ok(count(snap.items) <= MAX_TRAY_MENU_NODES);
  const others = snap.items.find(
    (n): n is Extract<TrayMenuNode, { kind: "submenu" }> => n.kind === "submenu" && n.label === "其他知识库",
  );
  assert.ok(others);
  for (const sub of others.items) {
    assert.equal(sub.kind, "submenu");
    const last = (sub as Extract<TrayMenuNode, { kind: "submenu" }>).items.at(-1);
    assert.equal(last?.kind, "action");
    assert.equal((last as Extract<TrayMenuNode, { kind: "action" }>).label, "在访达中打开");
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

    // 8. P2-6: Symlink vault path injected into registry.yaml is filtered out by defaultListVaults
    if (process.platform !== "win32") {
      const symPath = join(base, "vault-symlink");
      await symlink(v1, symPath);
      const { resolveRuntimePaths } = await import("./runtime-registry.js");
      const rPaths = await resolveRuntimePaths();
      const { readFile: rf, writeFile: wf } = await import("node:fs/promises");
      const rawReg = await rf(rPaths.registryPath, "utf8");
      const symKey = computeVaultKey(symPath);
      const injected = rawReg.replace(
        "vaults:\n",
        `vaults:\n  - vault_key: ${symKey}\n    path: ${symPath}\n    name: symlink-vault\n    last_seen_at: "2099-01-01T00:00:00.000Z"\n    watch_enabled: true\n`,
      );
      await wf(rPaths.registryPath, injected, "utf8");
      await sendIpcRequest(info.ipc_path, {
        id: randomUUID(),
        token: info.token,
        op: "registry.changed",
        payload: identityPayload,
      });
      const { response: symCheckMenu } = await sendIpcRequest(info.ipc_path, {
        id: randomUUID(),
        token: info.token,
        op: "tray.menu",
        payload: identityPayload,
      });
      assert.ok(!JSON.stringify(symCheckMenu.data).includes("symlink-vault"));
      await wf(rPaths.registryPath, rawReg, "utf8");
    }

    // 9. P2-4: shutdown waits for in-flight tray.action before reporting drained: true
    const actionStarted = Promise.withResolvers<void>();
    const releaseAction = Promise.withResolvers<void>();
    await daemon.close();
    daemon = await startDaemonServer({
      trayMenuOptions: {
        getIntegrationsStatus: async () => makeIntegrations({ connectors: [] }),
        openVault: async (_cwd, target) => {
          actionStarted.resolve();
          await releaseAction.promise;
          return { opened: true, target };
        },
      },
    });
    const dAction = daemon.info;
    const dActionIdent = {
      instance_id: dAction.instance_id,
      install_id: dAction.install_id,
      release_id: dAction.release_id,
      channel: dAction.channel,
    };
    const { response: dActionMenu } = await sendIpcRequest(dAction.ipc_path, {
      id: randomUUID(),
      token: dAction.token,
      op: "tray.menu",
      payload: dActionIdent,
    });
    const firstAct = ((dActionMenu.data as { items: TrayMenuNode[] }).items).find(
      (n): n is Extract<TrayMenuNode, { kind: "action" }> => n.kind === "action",
    )!;
    const inFlightAct = sendIpcRequest(dAction.ipc_path, {
      id: randomUUID(),
      token: dAction.token,
      op: "tray.action",
      payload: { ...dActionIdent, action_id: firstAct.id },
    });
    try {
      await actionStarted.promise;
      // Short drainTimeoutMs must report drained: false while tray.action is still running
      const { response: earlyShut } = await sendIpcRequest(dAction.ipc_path, {
        id: randomUUID(),
        token: dAction.token,
        op: "shutdown",
        payload: { expectedInstanceId: dAction.instance_id, drainTimeoutMs: 60 },
      });
      assert.equal(earlyShut.ok, true);
      assert.equal((earlyShut.data as { drained: boolean }).drained, false);
    } finally {
      releaseAction.resolve();
      await inFlightAct.catch(() => {});
    }
    await daemon.close();

    // 10. Draining daemon rejects tray.menu and tray.action while an in-flight write holds drain open
    const releaseWrite = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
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
    let shutdownPromise: ReturnType<typeof sendIpcRequest> | undefined;
    try {
      await writeStarted.promise;

      shutdownPromise = sendIpcRequest(d2.ipc_path, {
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
    } finally {
      releaseWrite.resolve();
      await writePromise.catch(() => {});
    }
    if (shutdownPromise) {
      const { response: shutResp } = await shutdownPromise;
      assert.equal(shutResp.ok, true);
    }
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

test("tray-menu: refreshing after unregister replaces the active vault and clears the final menu", async () => {
  const a = makeVault(1, "2026-01-01");
  const b = makeVault(2, "2026-01-02");
  let vaults = [a, b];
  const controller = new TrayMenuController({
    instanceId: "d_test0001",
    platform: "darwin",
    listVaults: async () => vaults,
    getIntegrationsStatus: async () => makeIntegrations(),
    detectObsidianBatch: async () => new Map(),
  });
  controller.setLastActiveVaultKey(a.vaultKey);
  const initial = await controller.getSnapshot();
  vaults = [b];
  controller.invalidate();
  const single = await controller.getSnapshot();
  assert.notEqual(single.revision, initial.revision);
  assert.ok(single.items.length);
  assert.equal(controller.getLastActiveVaultKey(), b.vaultKey);
  vaults = [];
  controller.invalidate();
  assert.deepEqual((await controller.getSnapshot()).items, []);
  assert.equal(controller.getLastActiveVaultKey(), null);
});

test("tray-menu: a transient enumeration failure preserves the active selection", async () => {
  const active = makeVault(1, "2026-01-01");
  const newer = makeVault(2, "2026-01-02");
  let fail = false;
  const controller = new TrayMenuController({
    instanceId: "d_test0001",
    platform: "darwin",
    listVaults: async () => {
      if (fail) throw new Error("registry temporarily unavailable");
      return [newer, active];
    },
    getIntegrationsStatus: async () => makeIntegrations(),
    detectObsidianBatch: async () => new Map(),
  });
  controller.setLastActiveVaultKey(active.vaultKey);
  const before = await controller.getSnapshot();
  fail = true;
  controller.invalidate();
  await controller.getSnapshot();
  assert.equal(controller.getLastActiveVaultKey(), active.vaultKey);
  fail = false;
  controller.invalidate();
  assert.equal((await controller.getSnapshot()).revision, before.revision);
});
