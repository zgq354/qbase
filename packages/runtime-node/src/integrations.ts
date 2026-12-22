import { homedir } from "node:os";
import type { IntegrationsStatus } from "@qbase/core/daemon-protocol";
import { detectCodexApp } from "./connectors/codex.js";
import { listLocalObsidianVaults } from "./connectors/obsidian.js";
import { normalizePlatform } from "./connectors/primitives.js";
import { getDefaultConnectorRegistry } from "./connectors/registry.js";
import {
  isSkillClientTarget,
  probeSkillClient,
  resolveBundledSkillReference,
  SKILL_CLIENT_TARGETS,
  SkillTargetLinkedError,
} from "./connectors/skill-clients.js";
import type {
  CodexAppDetectionOptions,
  ConnectorPlatform,
  ConnectorProbeContext,
  ObsidianDetectionOptions,
} from "./connectors/types.js";

export { isSkillClientTarget, SKILL_CLIENT_TARGETS, SkillTargetLinkedError };

export interface IntegrationsOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  clientHomes?: Record<string, string>;
  expectedVersion?: string | null;
  expectedSha256?: string | null;
  codexApp?: CodexAppDetectionOptions;
  obsidian?: ObsidianDetectionOptions;
  installSkillFn?: (args: string[]) => Promise<string>;
}

// Optional test-only runtime hooks for loopback integration tests.
let integrationsHooks: IntegrationsOptions | null = null;

export function setIntegrationsHooksForTest(hooks: IntegrationsOptions | null): void {
  integrationsHooks = hooks;
}

function buildProbeContext(effective?: IntegrationsOptions): ConnectorProbeContext {
  const platform = effective?.platform ?? effective?.codexApp?.platform ?? normalizePlatform();
  return {
    platform,
    homeDir: effective?.homeDir ?? homedir(),
    env: effective?.env ?? process.env,
    ...(effective?.clientHomes !== undefined ? { clientHomes: effective.clientHomes } : {}),
    ...(effective?.expectedVersion !== undefined ? { expectedSkillVersion: effective.expectedVersion } : {}),
    ...(effective?.expectedSha256 !== undefined ? { expectedSkillSha256: effective.expectedSha256 } : {}),
    ...(effective?.codexApp !== undefined ? { codexApp: effective.codexApp } : {}),
    ...(effective?.obsidian !== undefined ? { obsidian: effective.obsidian } : {}),
    ...(effective?.installSkillFn !== undefined ? { installSkillFn: effective.installSkillFn } : {}),
  };
}

export async function getIntegrationsStatus(options?: IntegrationsOptions): Promise<IntegrationsStatus> {
  const effective = options ?? integrationsHooks ?? undefined;
  const ctx = buildProbeContext(effective);

  const [reference, codexApp, obsidian, connectors] = await Promise.all([
    resolveBundledSkillReference(effective?.expectedVersion, effective?.expectedSha256),
    detectCodexApp(effective?.codexApp ?? { platform: ctx.platform, homeDir: ctx.homeDir }),
    listLocalObsidianVaults(effective?.obsidian ?? { platform: ctx.platform, homeDir: ctx.homeDir, env: ctx.env }),
    getDefaultConnectorRegistry().probeAll(ctx),
  ]);

  const clients = await Promise.all(
    SKILL_CLIENT_TARGETS.map((target) => probeSkillClient(target, ctx, reference)),
  );

  return {
    clients,
    codexApp: { installed: codexApp.installed },
    obsidian: { installed: obsidian.installed, vaultCount: obsidian.vaults.length },
    connectors,
  };
}

export async function installIntegrationSkill(
  target: unknown,
  options?: IntegrationsOptions,
): Promise<IntegrationsStatus> {
  if (!isSkillClientTarget(target)) {
    throw new Error("Invalid skill client target");
  }
  const effective = options ?? integrationsHooks ?? undefined;
  const ctx = buildProbeContext(effective);
  await getDefaultConnectorRegistry().installSkill(target, ctx);
  return getIntegrationsStatus(effective);
}
