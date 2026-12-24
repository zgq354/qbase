import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  vaultKeyPattern,
  type ExternalAppConnectorStatus,
  type IntegrationClientStatus,
  type IntegrationsStatus,
  type VaultOpenMode,
  type VaultOpenTarget,
  type VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";
import { detectObsidianVaultsBatch } from "../integrations/connectors/obsidian.js";
import { isUnsafeRemoteOrRelativePath, normalizePlatform } from "../integrations/connectors/primitives.js";
import { getIntegrationsStatus } from "../integrations/integrations.js";
import { pinnedRoot, rejectLinks } from "../vault/pinned-root.js";
import {
  computeVaultKey,
  registryEntries,
  resolveRegisteredVaultStrict,
  type VaultRegistryEntry,
} from "./runtime-registry.js";
import {
  CodexAppNotInstalledError,
  ObsidianVaultNotRegisteredError,
  runVaultOpen,
  WorkBuddyAppNotInstalledError,
} from "../integrations/vault-summary.js";

export type TrayMenuNode =
  | { kind: "header"; label: string }
  | { kind: "separator" }
  | { kind: "action"; id: string; label: string; enabled?: boolean }
  | { kind: "submenu"; label: string; items: TrayMenuNode[] };

export interface TrayMenuSnapshot {
  version: 1;
  revision: string;
  items: TrayMenuNode[];
}

export interface TrayActionBinding {
  vaultKey: string;
  vaultId?: string | undefined;
  target: VaultOpenTarget;
  mode?: VaultOpenMode;
}

export type TrayActionErrorCode = "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT" | "EXEC_FAILED";

export class TrayActionError extends Error {
  constructor(
    readonly code: TrayActionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TrayActionError";
  }
}

export const MAX_TRAY_VAULTS = 20;
export const MAX_TRAY_MENU_NODES = 256;
export const MAX_TRAY_ACTIONS_PER_SNAPSHOT = 256;
export const INTEGRATIONS_CACHE_TTL_MS = 30_000;
export const MENU_CACHE_TTL_MS = 5_000;
const MAX_ACTION_ID_BYTES = 64;
const VAULT_VALIDATION_BATCH_SIZE = 5;
const MAX_SNAPSHOT_BUILD_RETRIES = 4;

export interface TrayMenuVaultCandidate {
  vaultKey: string;
  vaultId?: string | undefined;
  name: string;
  path: string;
  lastSeenAt: string;
}

export interface TrayMenuControllerOptions {
  instanceId: string;
  platform?: VaultSummaryPlatform;
  now?: () => number;
  integrationsCacheTtlMs?: number;
  menuCacheTtlMs?: number;
  getIntegrationsStatus?: () => Promise<IntegrationsStatus>;
  listVaults?: () => Promise<TrayMenuVaultCandidate[]>;
  detectObsidianBatch?: (canonicalPaths: readonly string[]) => Promise<Map<string, boolean>>;
  resolveVaultStrict?: (vaultKey: string) => Promise<{ path: string; vaultId?: string | undefined }>;
  openVault?: (
    cwd: string,
    target: VaultOpenTarget,
    options?: { mode?: VaultOpenMode },
  ) => Promise<{ opened: true; target: VaultOpenTarget }>;
}

interface ResolvedAiLauncher {
  id: "codex" | "workbuddy";
  label: string;
  supportsNewChat: boolean;
}

export function computeTrayActionId(
  instanceId: string,
  vaultKey: string,
  vaultId: string | undefined,
  target: VaultOpenTarget,
  mode?: VaultOpenMode,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([instanceId, vaultKey, vaultId ?? null, target, mode ?? "default"]))
    .digest("hex")
    .slice(0, 16);
  return `act_${digest}`;
}

function computeMenuRevision(items: readonly TrayMenuNode[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, items }))
    .digest("hex")
    .slice(0, 16);
}

function countMenuNodes(nodes: readonly TrayMenuNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1;
    if (node.kind === "submenu") {
      total += countMenuNodes(node.items);
    }
  }
  return total;
}

function isSupportedAiOpenTarget(id: string): id is "codex" | "workbuddy" {
  return id === "codex" || id === "workbuddy";
}

/**
 * Three-tier priority matching packages/ui/src/modules/integrations/integration-clients.ts:
 * - 0: Skill installed / connected (including outdated, linked_external, or connector-only ready)
 * - 1: Client detected on this machine, Skill not yet installed
 * - 2: Client not detected
 */
function aiLauncherPriority(
  connector: ExternalAppConnectorStatus | undefined,
  client: IntegrationClientStatus | undefined,
  detected: boolean,
): 0 | 1 | 2 {
  const hasInstalledSkill = Boolean(
    client?.skillInstalled ||
      client?.linkedExternal ||
      connector?.state === "skill_outdated" ||
      connector?.state === "linked_external" ||
      (!client && connector?.state === "ready"),
  );
  if (hasInstalledSkill) return 0;
  if (detected) return 1;
  return 2;
}

function resolveAiLaunchers(status: IntegrationsStatus | undefined): ResolvedAiLauncher[] {
  if (!status) return [];
  const clientByTarget = new Map<string, IntegrationClientStatus>();
  for (const c of status.clients) {
    clientByTarget.set(c.target, c);
  }

  type Item = {
    id: "codex" | "workbuddy";
    label: string;
    detected: boolean;
    supportsNewChat: boolean;
    connector?: ExternalAppConnectorStatus;
    client?: IntegrationClientStatus;
  };

  let items: Item[] = [];
  if (status.connectors !== undefined) {
    items = status.connectors
      .filter(
        (c) =>
          c.kind === "ai_agent" &&
          c.capabilities.includes("open_vault") &&
          isSupportedAiOpenTarget(c.id),
      )
      .map((c) => {
        const client = clientByTarget.get(c.id);
        return {
          id: c.id as "codex" | "workbuddy",
          label: c.label,
          detected: c.detected,
          supportsNewChat: Boolean(c.supportsNewChat),
          connector: c,
          ...(client ? { client } : {}),
        };
      });
  } else if (status.codexApp.installed) {
    const client = clientByTarget.get("codex");
    items = [
      {
        id: "codex",
        label: client?.label ?? "Codex",
        detected: true,
        supportsNewChat: false,
        ...(client ? { client } : {}),
      },
    ];
  }

  return items
    .map((item, index) => ({
      item,
      index,
      priority: aiLauncherPriority(item.connector, item.client, item.detected),
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map(({ item }) => ({
      id: item.id,
      label: item.label,
      supportsNewChat: item.supportsNewChat,
    }));
}

function parseTimestamp(iso: string): number {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

function orderByRecency<T extends { vaultKey: string; name: string; lastSeenAt: string }>(
  items: readonly T[],
  lastActiveVaultKey: string | null,
): T[] {
  const byRecency = [...items].sort((a, b) => {
    const diff = parseTimestamp(b.lastSeenAt) - parseTimestamp(a.lastSeenAt);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name) || a.vaultKey.localeCompare(b.vaultKey);
  });
  if (!lastActiveVaultKey) return byRecency;
  const activeIdx = byRecency.findIndex((v) => v.vaultKey === lastActiveVaultKey);
  if (activeIdx <= 0) return byRecency;
  const [active] = byRecency.splice(activeIdx, 1);
  return [active!, ...byRecency];
}

async function validateRegistryVaultEntry(
  v: VaultRegistryEntry,
  platform: VaultSummaryPlatform,
): Promise<TrayMenuVaultCandidate | null> {
  if (v.conflict || !vaultKeyPattern.test(v.vaultKey)) return null;
  if (isUnsafeRemoteOrRelativePath(v.path, platform)) return null;
  try {
    await rejectLinks(v.path);
    const dirInfo = await lstat(v.path);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null;
    const canonical = await realpath(v.path);
    if (canonical !== resolve(v.path)) return null;
    if (computeVaultKey(canonical) !== v.vaultKey) return null;

    const cfgPath = join(canonical, ".qbase", "config.yaml");
    await rejectLinks(cfgPath);
    const cfgInfo = await lstat(cfgPath);
    if (cfgInfo.isSymbolicLink() || !cfgInfo.isFile()) return null;

    return {
      vaultKey: v.vaultKey,
      ...(v.vaultId !== undefined ? { vaultId: v.vaultId } : {}),
      name: v.name,
      path: canonical,
      lastSeenAt: v.lastSeenAt,
    };
  } catch {
    return null;
  }
}

async function defaultListVaults(
  platform: VaultSummaryPlatform,
  lastActiveVaultKey: string | null,
): Promise<TrayMenuVaultCandidate[]> {
  const entries = await registryEntries();
  const ordered = orderByRecency(entries, lastActiveVaultKey);
  const seenKeys = new Set<string>();
  const deduped: VaultRegistryEntry[] = [];
  for (const entry of ordered) {
    if (!vaultKeyPattern.test(entry.vaultKey) || seenKeys.has(entry.vaultKey)) continue;
    seenKeys.add(entry.vaultKey);
    deduped.push(entry);
  }

  const results: TrayMenuVaultCandidate[] = [];
  for (let i = 0; i < deduped.length && results.length < MAX_TRAY_VAULTS; i += VAULT_VALIDATION_BATCH_SIZE) {
    const batch = deduped.slice(i, i + VAULT_VALIDATION_BATCH_SIZE);
    const validated = await Promise.all(batch.map((entry) => validateRegistryVaultEntry(entry, platform)));
    for (const candidate of validated) {
      if (candidate) {
        results.push(candidate);
        if (results.length >= MAX_TRAY_VAULTS) break;
      }
    }
  }
  return results;
}

export function isValidTrayActionId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const byteLen = Buffer.byteLength(value, "utf8");
  if (byteLen === 0 || byteLen > MAX_ACTION_ID_BYTES) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export class TrayMenuController {
  private readonly instanceId: string;
  private readonly platform: VaultSummaryPlatform;
  private readonly now: () => number;
  private readonly integrationsCacheTtlMs: number;
  private readonly menuCacheTtlMs: number;
  private readonly fetchIntegrations: () => Promise<IntegrationsStatus>;
  private readonly listVaultsFn?: () => Promise<TrayMenuVaultCandidate[]>;
  private readonly detectObsidianBatchFn: (canonicalPaths: readonly string[]) => Promise<Map<string, boolean>>;
  private readonly resolveVaultStrictFn: (vaultKey: string) => Promise<{ path: string; vaultId?: string | undefined }>;
  private readonly openVaultFn: (
    cwd: string,
    target: VaultOpenTarget,
    options?: { mode?: VaultOpenMode },
  ) => Promise<{ opened: true; target: VaultOpenTarget }>;

  private lastActiveVaultKey: string | null = null;
  private currentRevision: string | null = null;
  private currentActions = new Map<string, TrayActionBinding>();
  private previousActions = new Map<string, TrayActionBinding>();

  private integrationsCache: { status: IntegrationsStatus; fetchedAt: number } | null = null;
  private integrationsGeneration = 0;
  private integrationsInFlight: Promise<IntegrationsStatus> | null = null;

  private menuCache: { snapshot: TrayMenuSnapshot; builtAt: number } | null = null;
  private menuGeneration = 0;
  private menuInFlight: {
    gen: number;
    promise: Promise<{ snapshot: TrayMenuSnapshot; published: boolean }>;
  } | null = null;

  constructor(options: TrayMenuControllerOptions) {
    this.instanceId = options.instanceId;
    this.platform = options.platform ?? normalizePlatform();
    this.now = options.now ?? (() => Date.now());
    this.integrationsCacheTtlMs = options.integrationsCacheTtlMs ?? INTEGRATIONS_CACHE_TTL_MS;
    this.menuCacheTtlMs = options.menuCacheTtlMs ?? MENU_CACHE_TTL_MS;
    this.fetchIntegrations = options.getIntegrationsStatus ?? (() => getIntegrationsStatus());
    if (options.listVaults) this.listVaultsFn = options.listVaults;
    this.detectObsidianBatchFn = options.detectObsidianBatch ?? ((paths) => detectObsidianVaultsBatch(paths));
    this.resolveVaultStrictFn = options.resolveVaultStrict ?? resolveRegisteredVaultStrict;
    this.openVaultFn = options.openVault ?? runVaultOpen;
  }

  getLastActiveVaultKey(): string | null {
    return this.lastActiveVaultKey;
  }

  setLastActiveVaultKey(vaultKey: string): void {
    if (!vaultKeyPattern.test(vaultKey)) return;
    if (this.lastActiveVaultKey === vaultKey) return;
    this.lastActiveVaultKey = vaultKey;
    this.invalidate({ integrations: false });
  }

  invalidate(options?: { integrations?: boolean }): void {
    this.menuGeneration++;
    this.menuCache = null;
    this.menuInFlight = null;
    if (options?.integrations) {
      this.integrationsGeneration++;
      this.integrationsCache = null;
      this.integrationsInFlight = null;
    }
  }

  private async getCachedIntegrations(): Promise<IntegrationsStatus | undefined> {
    const now = this.now();
    if (this.integrationsCache && now - this.integrationsCache.fetchedAt < this.integrationsCacheTtlMs) {
      return this.integrationsCache.status;
    }
    if (this.integrationsInFlight) {
      return this.integrationsInFlight.catch(() => undefined);
    }
    const gen = this.integrationsGeneration;
    const promise = this.fetchIntegrations()
      .then((status) => {
        if (this.integrationsGeneration === gen) {
          this.integrationsCache = { status, fetchedAt: this.now() };
        }
        return status;
      })
      .finally(() => {
        if (this.integrationsInFlight === promise) {
          this.integrationsInFlight = null;
        }
      });
    this.integrationsInFlight = promise;
    return promise.catch(() => undefined);
  }

  async getSnapshot(): Promise<TrayMenuSnapshot> {
    let lastSnapshot: TrayMenuSnapshot | undefined;
    for (let attempt = 0; attempt < MAX_SNAPSHOT_BUILD_RETRIES; attempt++) {
      const now = this.now();
      if (this.menuCache && now - this.menuCache.builtAt < this.menuCacheTtlMs) {
        return this.menuCache.snapshot;
      }
      const gen = this.menuGeneration;
      let promise: Promise<{ snapshot: TrayMenuSnapshot; published: boolean }>;
      if (this.menuInFlight && this.menuInFlight.gen === gen) {
        promise = this.menuInFlight.promise;
      } else {
        const activeVaultAtStart = this.lastActiveVaultKey;
        const created = this.buildSnapshot(gen, activeVaultAtStart).finally(() => {
          if (this.menuInFlight?.promise === created) {
            this.menuInFlight = null;
          }
        });
        this.menuInFlight = { gen, promise: created };
        promise = created;
      }

      const result = await promise;
      lastSnapshot = result.snapshot;
      if (result.published) {
        return result.snapshot;
      }
    }
    return this.menuCache?.snapshot ?? lastSnapshot!;
  }

  private async buildSnapshot(
    gen: number,
    activeVaultAtStart: string | null,
  ): Promise<{ snapshot: TrayMenuSnapshot; published: boolean }> {
    const [rawVaults, integrations] = await Promise.all([
      Promise.resolve()
        .then(() => this.listVaultsFn ? this.listVaultsFn() : defaultListVaults(this.platform, activeVaultAtStart))
        .catch(() => null),
      this.getCachedIntegrations(),
    ]);

    const sortedVaults = orderByRecency(rawVaults ?? [], activeVaultAtStart).slice(0, MAX_TRAY_VAULTS);
    const obsidianMap =
      sortedVaults.length > 0
        ? await this.detectObsidianBatchFn(sortedVaults.map((v) => v.path)).catch(() => new Map<string, boolean>())
        : new Map<string, boolean>();
    const aiLaunchers = resolveAiLaunchers(integrations);
    const newChatLaunchers = aiLaunchers.filter((l) => l.supportsNewChat);
    const folderLabel = this.platform === "darwin" ? "在访达中打开" : "打开文件夹";

    const buildVaultActionSubtree = (
      vault: TrayMenuVaultCandidate,
    ): { nodes: TrayMenuNode[]; actions: Map<string, TrayActionBinding> } => {
      const nodes: TrayMenuNode[] = [];
      const actions = new Map<string, TrayActionBinding>();
      const makeAction = (target: VaultOpenTarget, label: string, mode?: VaultOpenMode): TrayMenuNode => {
        const id = computeTrayActionId(this.instanceId, vault.vaultKey, vault.vaultId, target, mode);
        actions.set(id, {
          vaultKey: vault.vaultKey,
          ...(vault.vaultId !== undefined ? { vaultId: vault.vaultId } : {}),
          target,
          ...(mode !== undefined ? { mode } : {}),
        });
        return { kind: "action", id, label };
      };

      if (obsidianMap.get(vault.path) === true) {
        nodes.push(makeAction("obsidian", "Obsidian 打开"));
      }
      for (const launcher of aiLaunchers) {
        nodes.push(makeAction(launcher.id, `${launcher.label} 打开`));
      }
      if (newChatLaunchers.length > 0) {
        const subItems = newChatLaunchers.map((launcher) =>
          makeAction(launcher.id, `在 ${launcher.label} 中新建对话`, "new"),
        );
        nodes.push({ kind: "submenu", label: "新建 AI 对话", items: subItems });
      }
      nodes.push(makeAction("folder", folderLabel));
      return { nodes, actions };
    };

    const nextActions = new Map<string, TrayActionBinding>();
    const items: TrayMenuNode[] = [];
    let usedNodes = 0;

    if (sortedVaults.length >= 1) {
      const activeVault = sortedVaults[0]!;
      const activeSubtree = buildVaultActionSubtree(activeVault);
      const activeNodes: TrayMenuNode[] = [{ kind: "header", label: activeVault.name }, ...activeSubtree.nodes];
      const activeNodeCount = countMenuNodes(activeNodes);
      if (
        activeNodeCount <= MAX_TRAY_MENU_NODES &&
        activeSubtree.actions.size <= MAX_TRAY_ACTIONS_PER_SNAPSHOT
      ) {
        items.push(...activeNodes);
        usedNodes += activeNodeCount;
        for (const [k, v] of activeSubtree.actions) nextActions.set(k, v);
      }

      if (sortedVaults.length >= 2) {
        const otherSubmenus: TrayMenuNode[] = [];
        // Account for separator + "其他知识库" wrapper submenu once at least one other vault fits.
        const wrapperOverhead = 2;
        for (const vault of sortedVaults.slice(1)) {
          const vaultSubtree = buildVaultActionSubtree(vault);
          const vaultSubmenu: TrayMenuNode = {
            kind: "submenu",
            label: vault.name,
            items: vaultSubtree.nodes,
          };
          const neededNodes = countMenuNodes([vaultSubmenu]);
          const totalIfAdded =
            usedNodes + (otherSubmenus.length === 0 ? wrapperOverhead : 0) + neededNodes;
          if (
            totalIfAdded > MAX_TRAY_MENU_NODES ||
            nextActions.size + vaultSubtree.actions.size > MAX_TRAY_ACTIONS_PER_SNAPSHOT
          ) {
            // Whole-vault budgeting: stop instead of truncating a vault submenu mid-way.
            break;
          }
          if (otherSubmenus.length === 0) {
            usedNodes += wrapperOverhead;
          }
          otherSubmenus.push(vaultSubmenu);
          usedNodes += neededNodes;
          for (const [k, v] of vaultSubtree.actions) nextActions.set(k, v);
        }
        if (otherSubmenus.length > 0) {
          items.push({ kind: "separator" });
          items.push({
            kind: "submenu",
            label: "其他知识库",
            items: otherSubmenus,
          });
        }
      }
    }

    const revision = computeMenuRevision(items);
    const snapshot: TrayMenuSnapshot = { version: 1, revision, items };

    // Atomic generation-guarded publish: stale concurrent builds are discarded.
    if (this.menuGeneration === gen) {
      if (rawVaults !== null && activeVaultAtStart && !sortedVaults.some((v) => v.vaultKey === activeVaultAtStart)) {
        this.lastActiveVaultKey = sortedVaults[0]?.vaultKey ?? null;
      }
      if (this.currentRevision !== null && this.currentRevision !== revision) {
        this.previousActions = this.currentActions;
      }
      this.currentRevision = revision;
      this.currentActions = nextActions;
      this.menuCache = { snapshot, builtAt: this.now() };
      return { snapshot, published: true };
    }
    return { snapshot, published: false };
  }

  resolveAction(actionId: string): TrayActionBinding | null {
    if (!isValidTrayActionId(actionId)) return null;
    return this.currentActions.get(actionId) ?? this.previousActions.get(actionId) ?? null;
  }

  async executeAction(actionId: unknown): Promise<{ opened: true; target: VaultOpenTarget }> {
    if (!isValidTrayActionId(actionId)) {
      throw new TrayActionError("BAD_REQUEST", "Invalid action_id");
    }
    const binding = this.resolveAction(actionId);
    if (!binding) {
      throw new TrayActionError("NOT_FOUND", "Action not found");
    }

    let entry: { path: string; vaultId?: string | undefined };
    try {
      entry = await this.resolveVaultStrictFn(binding.vaultKey);
    } catch {
      throw new TrayActionError("CONFLICT", "Vault unavailable");
    }

    if ((entry.vaultId ?? undefined) !== (binding.vaultId ?? undefined)) {
      throw new TrayActionError("CONFLICT", "Vault identity changed");
    }

    try {
      const result = await pinnedRoot.run(entry.path, () =>
        this.openVaultFn(
          entry.path,
          binding.target,
          binding.mode !== undefined ? { mode: binding.mode } : undefined,
        ),
      );
      this.lastActiveVaultKey = binding.vaultKey;
      this.invalidate({ integrations: false });
      return result;
    } catch (err) {
      if (
        err instanceof ObsidianVaultNotRegisteredError ||
        err instanceof CodexAppNotInstalledError ||
        err instanceof WorkBuddyAppNotInstalledError
      ) {
        throw new TrayActionError("CONFLICT", "Target application unavailable");
      }
      throw new TrayActionError("EXEC_FAILED", "Failed to open vault");
    }
  }
}
