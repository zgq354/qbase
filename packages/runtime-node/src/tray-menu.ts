import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  vaultKeyPattern,
  type ExternalAppConnectorStatus,
  type IntegrationClientStatus,
  type IntegrationsStatus,
  type VaultOpenMode,
  type VaultOpenTarget,
  type VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";
import { detectObsidianVaultsBatch } from "./connectors/obsidian.js";
import { normalizePlatform } from "./connectors/primitives.js";
import { getIntegrationsStatus } from "./integrations.js";
import { registryEntries, resolveRegisteredVaultStrict, type VaultRegistryEntry } from "./runtime-registry.js";
import {
  CodexAppNotInstalledError,
  ObsidianVaultNotRegisteredError,
  runVaultOpen,
  WorkBuddyAppNotInstalledError,
} from "./vault-summary.js";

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
export const MAX_TRAY_ACTIONS_PER_SNAPSHOT = 256;
export const INTEGRATIONS_CACHE_TTL_MS = 30_000;
export const MENU_CACHE_TTL_MS = 5_000;
const MAX_ACTION_ID_LENGTH = 64;

export interface TrayMenuVaultCandidate {
  vaultKey: string;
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
  resolveVaultStrict?: (vaultKey: string) => Promise<{ path: string }>;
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
  target: VaultOpenTarget,
  mode?: VaultOpenMode,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([instanceId, vaultKey, target, mode ?? "default"]))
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

function isSupportedAiOpenTarget(id: string): id is "codex" | "workbuddy" {
  return id === "codex" || id === "workbuddy";
}

/**
 * Three-tier priority matching packages/ui/src/modules/integrations-helpers.ts:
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

async function defaultListVaults(): Promise<TrayMenuVaultCandidate[]> {
  const entries = await registryEntries();
  const valid = entries.filter((v: VaultRegistryEntry) => !v.conflict);
  const checked = await Promise.all(
    valid.map(async (v): Promise<TrayMenuVaultCandidate | null> => {
      try {
        const cfg = await stat(join(v.path, ".qbase", "config.yaml"));
        if (!cfg.isFile()) return null;
        const canonical = await realpath(v.path).catch(() => v.path);
        return {
          vaultKey: v.vaultKey,
          name: v.name,
          path: canonical,
          lastSeenAt: v.lastSeenAt,
        };
      } catch {
        return null;
      }
    }),
  );
  return checked.filter((v): v is TrayMenuVaultCandidate => v !== null);
}

export function isValidTrayActionId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ACTION_ID_LENGTH) return false;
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
  private readonly listVaultsFn: () => Promise<TrayMenuVaultCandidate[]>;
  private readonly detectObsidianBatchFn: (canonicalPaths: readonly string[]) => Promise<Map<string, boolean>>;
  private readonly resolveVaultStrictFn: (vaultKey: string) => Promise<{ path: string }>;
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

  constructor(options: TrayMenuControllerOptions) {
    this.instanceId = options.instanceId;
    this.platform = options.platform ?? normalizePlatform();
    this.now = options.now ?? (() => Date.now());
    this.integrationsCacheTtlMs = options.integrationsCacheTtlMs ?? INTEGRATIONS_CACHE_TTL_MS;
    this.menuCacheTtlMs = options.menuCacheTtlMs ?? MENU_CACHE_TTL_MS;
    this.fetchIntegrations = options.getIntegrationsStatus ?? (() => getIntegrationsStatus());
    this.listVaultsFn = options.listVaults ?? defaultListVaults;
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
    const now = this.now();
    if (this.menuCache && now - this.menuCache.builtAt < this.menuCacheTtlMs) {
      return this.menuCache.snapshot;
    }
    const gen = this.menuGeneration;

    const [rawVaults, integrations] = await Promise.all([
      this.listVaultsFn().catch(() => [] as TrayMenuVaultCandidate[]),
      this.getCachedIntegrations(),
    ]);

    const sortedVaults = this.orderVaults(rawVaults).slice(0, MAX_TRAY_VAULTS);
    const obsidianMap =
      sortedVaults.length > 0
        ? await this.detectObsidianBatchFn(sortedVaults.map((v) => v.path)).catch(() => new Map<string, boolean>())
        : new Map<string, boolean>();
    const aiLaunchers = resolveAiLaunchers(integrations);
    const newChatLaunchers = aiLaunchers.filter((l) => l.supportsNewChat);
    const folderLabel = this.platform === "darwin" ? "在访达中打开" : "打开文件夹";

    const nextActions = new Map<string, TrayActionBinding>();
    const registerAction = (
      vaultKey: string,
      target: VaultOpenTarget,
      label: string,
      mode?: VaultOpenMode,
    ): TrayMenuNode | null => {
      if (nextActions.size >= MAX_TRAY_ACTIONS_PER_SNAPSHOT) return null;
      const id = computeTrayActionId(this.instanceId, vaultKey, target, mode);
      nextActions.set(id, { vaultKey, target, ...(mode !== undefined ? { mode } : {}) });
      return { kind: "action", id, label };
    };

    const buildVaultActionNodes = (vault: TrayMenuVaultCandidate): TrayMenuNode[] => {
      const nodes: TrayMenuNode[] = [];
      if (obsidianMap.get(vault.path) === true) {
        const node = registerAction(vault.vaultKey, "obsidian", "Obsidian 打开");
        if (node) nodes.push(node);
      }
      for (const launcher of aiLaunchers) {
        const node = registerAction(vault.vaultKey, launcher.id, `${launcher.label} 打开`);
        if (node) nodes.push(node);
      }
      if (newChatLaunchers.length > 0) {
        const subItems: TrayMenuNode[] = [];
        for (const launcher of newChatLaunchers) {
          const node = registerAction(vault.vaultKey, launcher.id, `在 ${launcher.label} 中新建对话`, "new");
          if (node) subItems.push(node);
        }
        if (subItems.length > 0) {
          nodes.push({ kind: "submenu", label: "新建 AI 对话", items: subItems });
        }
      }
      const folderNode = registerAction(vault.vaultKey, "folder", folderLabel);
      if (folderNode) nodes.push(folderNode);
      return nodes;
    };

    const items: TrayMenuNode[] = [];
    if (sortedVaults.length === 1) {
      const only = sortedVaults[0]!;
      items.push({ kind: "header", label: only.name });
      items.push(...buildVaultActionNodes(only));
    } else if (sortedVaults.length >= 2) {
      const [activeVault, ...others] = sortedVaults;
      items.push({ kind: "header", label: activeVault!.name });
      items.push(...buildVaultActionNodes(activeVault!));
      const otherSubmenus: TrayMenuNode[] = [];
      for (const vault of others) {
        const vaultNodes = buildVaultActionNodes(vault);
        if (vaultNodes.length > 0) {
          otherSubmenus.push({
            kind: "submenu",
            label: vault.name,
            items: vaultNodes,
          });
        }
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

    const revision = computeMenuRevision(items);
    const snapshot: TrayMenuSnapshot = { version: 1, revision, items };

    if (this.currentRevision !== null && this.currentRevision !== revision) {
      this.previousActions = this.currentActions;
    }
    this.currentRevision = revision;
    this.currentActions = nextActions;

    if (this.menuGeneration === gen) {
      this.menuCache = { snapshot, builtAt: this.now() };
    }
    return snapshot;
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

    let entry: { path: string };
    try {
      entry = await this.resolveVaultStrictFn(binding.vaultKey);
    } catch {
      throw new TrayActionError("CONFLICT", "Vault unavailable");
    }

    try {
      const result = await this.openVaultFn(
        entry.path,
        binding.target,
        binding.mode !== undefined ? { mode: binding.mode } : undefined,
      );
      this.setLastActiveVaultKey(binding.vaultKey);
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

  private orderVaults(vaults: readonly TrayMenuVaultCandidate[]): TrayMenuVaultCandidate[] {
    const byRecency = [...vaults].sort((a, b) => {
      const diff = parseTimestamp(b.lastSeenAt) - parseTimestamp(a.lastSeenAt);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name) || a.vaultKey.localeCompare(b.vaultKey);
    });
    if (!this.lastActiveVaultKey) return byRecency;
    const activeIdx = byRecency.findIndex((v) => v.vaultKey === this.lastActiveVaultKey);
    if (activeIdx <= 0) return byRecency;
    const [active] = byRecency.splice(activeIdx, 1);
    return [active!, ...byRecency];
  }
}
