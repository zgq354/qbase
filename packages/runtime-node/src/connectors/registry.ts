import type { ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import { codexConnector } from "./codex.js";
import { folderConnector } from "./folder.js";
import { obsidianConnector } from "./obsidian.js";
import { skillClientConnectors } from "./skill-clients.js";
import type { AppConnector, ConnectorProbeContext, VerifiedVaultContext } from "./types.js";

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

  async probeAll(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus[]> {
    return Promise.all(
      this.list().map(async (connector) => {
        try {
          return await connector.probe(ctx);
        } catch (err) {
          return {
            id: connector.id,
            kind: connector.kind,
            label: connector.label,
            detected: false,
            state: "unknown" as const,
            capabilities: [],
            detail: err instanceof Error ? err.message : "Probe failed",
          };
        }
      }),
    );
  }

  async openVault(id: string, vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void> {
    const connector = this.connectors.get(id);
    if (!connector || !connector.openVault) {
      throw new Error(`Unsupported open target: ${id}`);
    }
    await connector.openVault(vaultCtx, ctx);
  }

  async installSkill(id: string, ctx: ConnectorProbeContext): Promise<void> {
    const connector = this.connectors.get(id);
    if (!connector || !connector.installSkill) {
      throw new Error(`Unsupported skill target: ${id}`);
    }
    await connector.installSkill(ctx);
  }
}

export function createDefaultConnectorRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry.register(folderConnector);
  registry.register(obsidianConnector);
  registry.register(codexConnector);
  for (const clientConnector of skillClientConnectors) {
    registry.register(clientConnector);
  }
  return registry;
}

let cachedDefaultRegistry: ConnectorRegistry | null = null;

export function getDefaultConnectorRegistry(): ConnectorRegistry {
  if (!cachedDefaultRegistry) {
    cachedDefaultRegistry = createDefaultConnectorRegistry();
  }
  return cachedDefaultRegistry;
}
