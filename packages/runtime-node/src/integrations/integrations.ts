import { probeCliLauncher } from "../distribution/managed-launcher.js";
import { SkillUpdateCheck } from "./skill-update-check.js";
import { homedir } from "node:os";
import type { IntegrationClientStatus, IntegrationsStatus } from "@qbase/core/daemon-protocol";
import { normalizePlatform } from "./connectors/primitives.js";
import { getDefaultConnectorRegistry, type ReadonlyConnectorRegistry } from "./connectors/registry.js";
import {
  CLIENT_LABELS,
  isSkillClientTarget,
  resolveBundledSkillReference,
  SKILL_CLIENT_TARGETS,
  SkillTargetLinkedError,
} from "./connectors/skill-clients.js";
import type {
  CodexAppDetectionOptions,
  ConnectorPlatform,
  ConnectorProbeContext,
  ObsidianDetectionOptions,
  WorkBuddyAppDetectionOptions,
} from "./connectors/types.js";

export { isSkillClientTarget, SKILL_CLIENT_TARGETS, SkillTargetLinkedError };

export interface IntegrationsOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  clientHomes?: Record<string, string>;
  expectedVersion?: string | null;
  expectedSha256?: string | null;
  codexApp?: CodexAppDetectionOptions;
  workbuddyApp?: WorkBuddyAppDetectionOptions;
  obsidian?: ObsidianDetectionOptions;
  installSkillFn?: (args: string[]) => Promise<string>;
  uninstallSkillFn?: (args: string[]) => Promise<string>;
  registry?: ReadonlyConnectorRegistry;
  skillUpdateCheck?: SkillUpdateCheck;
}

// Optional test-only runtime hooks for loopback integration tests.
let integrationsHooks: IntegrationsOptions | null = null;

export function setIntegrationsHooksForTest(hooks: IntegrationsOptions | null): void {
  integrationsHooks = hooks;
}

// One daemon runs per process, so a module-level cache is the daemon-scoped cache.
// Tests inject their own instance through `IntegrationsOptions.skillUpdateCheck`.
const daemonSkillUpdateCheck = new SkillUpdateCheck();

export interface IntegrationsStatusOptions {
  /** Only an explicit user-triggered check may reach the network. */
  checkSkillUpdates?: boolean;
}

function buildProbeContext(
  effective: IntegrationsOptions | undefined,
  reference?: { version: string | null; sha256: string | null },
): ConnectorProbeContext {
  const platform = effective?.platform ?? effective?.codexApp?.platform ?? normalizePlatform();
  return {
    platform,
    homeDir: effective?.homeDir ?? homedir(),
    env: effective?.env ?? process.env,
    ...(effective?.probeTimeoutMs !== undefined ? { probeTimeoutMs: effective.probeTimeoutMs } : {}),
    ...(effective?.clientHomes !== undefined ? { clientHomes: effective.clientHomes } : {}),
    ...(reference !== undefined
      ? { expectedSkillVersion: reference.version, expectedSkillSha256: reference.sha256 }
      : {
          ...(effective?.expectedVersion !== undefined ? { expectedSkillVersion: effective.expectedVersion } : {}),
          ...(effective?.expectedSha256 !== undefined ? { expectedSkillSha256: effective.expectedSha256 } : {}),
        }),
    ...(effective?.codexApp !== undefined ? { codexApp: effective.codexApp } : {}),
    ...(effective?.workbuddyApp !== undefined ? { workbuddyApp: effective.workbuddyApp } : {}),
    ...(effective?.obsidian !== undefined ? { obsidian: effective.obsidian } : {}),
    ...(effective?.installSkillFn !== undefined ? { installSkillFn: effective.installSkillFn } : {}),
    ...(effective?.uninstallSkillFn !== undefined ? { uninstallSkillFn: effective.uninstallSkillFn } : {}),
  };
}

export async function getIntegrationsStatus(
  options?: IntegrationsOptions,
  request: IntegrationsStatusOptions = {},
): Promise<IntegrationsStatus> {
  const effective = options ?? integrationsHooks ?? undefined;
  const registry = effective?.registry ?? getDefaultConnectorRegistry();
  const updates = effective?.skillUpdateCheck ?? daemonSkillUpdateCheck;
  // A remote reference outranks the bundled copy so a client updated by
  // `installIntegrationSkill` immediately reports the newer content, and offline reads
  // keep comparing against the last successful check instead of the shipped copy.
  const remote = request.checkSkillUpdates ? await updates.refresh() : updates.current();
  const reference = remote
    ? { version: remote.version, sha256: remote.sha256 }
    : await resolveBundledSkillReference(effective?.expectedVersion, effective?.expectedSha256);
  const ctx = buildProbeContext(effective, reference);
  if (remote?.bundle) ctx.expectedSkillManifest = remote.bundle.manifest_sha256;

  // Single-pass fault-isolated probe across all registered connectors.
  const [detailedResults, launcher] = await Promise.all([registry.probeAllDetailed(ctx), probeCliLauncher()]);
  const resultById = new Map(detailedResults.map((r) => [r.status.id, r]));

  const clients: IntegrationClientStatus[] = SKILL_CLIENT_TARGETS.map((target) => {
    const probedClient = resultById.get(target)?.details?.client;
    if (probedClient) return probedClient;
    return {
      target,
      label: CLIENT_LABELS[target],
      detected: false,
      skillInstalled: false,
      expectedVersion: reference.version,
      outdated: false,
      installCommand: `qbase skill install --target ${target}`,
    };
  });

  const codexInstalled = Boolean(resultById.get("codex")?.details?.codexAppInstalled);
  const obsidianSummary = resultById.get("obsidian")?.details?.obsidian ?? {
    installed: false,
    vaultCount: 0,
  };

  return {
    ...launcher,
    clients,
    codexApp: { installed: codexInstalled },
    obsidian: obsidianSummary,
    connectors: detailedResults.map((r) => r.status),
    ...(remote && {
      skillUpdateCheck: {
        checkedAt: remote.checkedAt,
        latestVersion: remote.version,
        latestSha256: remote.sha256,
      },
    }),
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
  const registry = effective?.registry ?? getDefaultConnectorRegistry();
  const updates = effective?.skillUpdateCheck ?? daemonSkillUpdateCheck;
  const ctx = buildProbeContext(effective);
  // The install fetches the published manifest itself. Adopt that reference before probing
  // so a Skill published after the last check is not compared against the older sha256.
  await registry.installSkill(target, { ...ctx, onSkillReference: (reference) => updates.remember(reference) });
  return getIntegrationsStatus(effective);
}

export async function uninstallIntegrationSkill(
  target: unknown,
  options?: IntegrationsOptions,
): Promise<IntegrationsStatus> {
  if (!isSkillClientTarget(target)) {
    throw new Error("Invalid skill client target");
  }
  const effective = options ?? integrationsHooks ?? undefined;
  const registry = effective?.registry ?? getDefaultConnectorRegistry();
  const ctx = buildProbeContext(effective);
  await registry.uninstallSkill(target, ctx);
  return getIntegrationsStatus(effective);
}
