import { diagnostic, failureCode } from "../../vault/diagnostics-log.js";
import type { ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import { codexConnector } from "./codex.js";
import { folderConnector } from "./folder.js";
import { obsidianConnector } from "./obsidian.js";
import { createSkillClientConnector, SKILL_CLIENT_TARGETS } from "./skill-clients.js";
import { workbuddyConnector } from "./workbuddy.js";
import type {
  AppConnector,
  ConnectorProbeContext,
  ConnectorProbeDetailedResult,
  VaultOpenExecutionOptions,
  VerifiedVaultContext,
} from "./types.js";

export const DEFAULT_PROBE_TIMEOUT_MS = 3000;

async function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          diagnostic("daemon.connector", "probe_timeout", "WARN", { timeoutMs });
          reject(new Error(`Probe timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class ConnectorRegistry {
  private readonly connectors = new Map<string, AppConnector>();

  register(connector: AppConnector): void {
    this.connectors.set(connector.id, connector);
  }

  get(id: string): AppConnector | undefined {
    return this.connectors.get(id);
  }

  list(): AppConnector[] {
    return Array.from(this.connectors.values());
  }

  async probeAllDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult[]> {
    const timeoutMs = ctx.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    return Promise.all(
      this.list().map(async (connector): Promise<ConnectorProbeDetailedResult> => {
        try {
          const work = connector.probeDetailed
            ? connector.probeDetailed(ctx)
            : connector.probe(ctx).then((status) => ({ status }));
          return await raceWithTimeout(work, timeoutMs);
        } catch (err) {
          return {
            status: {
              id: connector.id,
              kind: connector.kind,
              label: connector.label,
              detected: false,
              state: "unknown" as const,
              capabilities: [],
              detail: err instanceof Error ? err.message : "Probe failed",
            },
          };
        }
      }),
    );
  }

  async probeAll(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus[]> {
    return (await this.probeAllDetailed(ctx)).map((r) => r.status);
  }

  async openVault(
    id: string,
    vaultCtx: VerifiedVaultContext,
    ctx: ConnectorProbeContext,
    openOptions?: VaultOpenExecutionOptions,
  ): Promise<void> {
    const connector = this.connectors.get(id);
    if (!connector || !connector.openVault) {
      throw new Error(`Unsupported open target: ${id}`);
    }
    try {
      await connector.openVault(vaultCtx, ctx, openOptions);
    } catch (error) {
      diagnostic("daemon.connector", "launch_failed", "ERROR", { code: failureCode(error) });
      throw error;
    }
  }

  async installSkill(id: string, ctx: ConnectorProbeContext): Promise<void> {
    const connector = this.connectors.get(id);
    if (!connector || !connector.installSkill) {
      throw new Error(`Unsupported skill target: ${id}`);
    }
    await connector.installSkill(ctx);
  }

  async uninstallSkill(id: string, ctx: ConnectorProbeContext): Promise<void> {
    const connector = this.connectors.get(id);
    if (!connector || !connector.uninstallSkill) {
      throw new Error(`Unsupported skill target: ${id}`);
    }
    await connector.uninstallSkill(ctx);
  }
}

export type ReadonlyConnectorRegistry = Omit<ConnectorRegistry, "register">;

export function createDefaultConnectorRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.register(folderConnector);
  registry.register(obsidianConnector);
  for (const target of SKILL_CLIENT_TARGETS) {
    if (target === "codex") registry.register(codexConnector);
    else if (target === "workbuddy") registry.register(workbuddyConnector);
    else registry.register(createSkillClientConnector(target));
  }
  return registry;
}

let cachedDefaultRegistry: ReadonlyConnectorRegistry | null = null;

export function getDefaultConnectorRegistry(): ReadonlyConnectorRegistry {
  if (!cachedDefaultRegistry) {
    const reg = createDefaultConnectorRegistry();
    cachedDefaultRegistry = {
      get: (id) => reg.get(id),
      list: () => reg.list(),
      probeAllDetailed: (ctx) => reg.probeAllDetailed(ctx),
      probeAll: (ctx) => reg.probeAll(ctx),
      openVault: (id, vaultCtx, ctx, openOptions) => reg.openVault(id, vaultCtx, ctx, openOptions),
      installSkill: (id, ctx) => reg.installSkill(id, ctx),
      uninstallSkill: (id, ctx) => reg.uninstallSkill(id, ctx),
    };
  }
  return cachedDefaultRegistry;
}
