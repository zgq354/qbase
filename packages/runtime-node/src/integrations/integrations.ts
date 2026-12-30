import type { IntegrationClientStatus, IntegrationsStatus, SkillClientTarget, SkillUpdateBatch, SkillUpdateResult } from "@qbase/core/daemon-protocol";
import { fetchRemoteSkillReference, SkillInstallError } from "../distribution/skill-files.js";
import { stageSkill } from "../distribution/skill-bundle.js";
import { transactSkills } from "./skill-transaction.js";
import { resolveInstallIdentity } from "../distribution/install-identity.js";
import { route } from "../distribution/update-check.js";
import { probeCliLauncher } from "../distribution/managed-launcher.js";
import { describeSkillUpdate, SkillUpdateCheck } from "./skill-update-check.js";
import { homedir } from "node:os";
import { normalizePlatform } from "./connectors/primitives.js";
import { getDefaultConnectorRegistry, type ReadonlyConnectorRegistry } from "./connectors/registry.js";
import {
  checkedSkillsDirectories,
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
const channelUpdates = new Map<string, SkillUpdateCheck>();

export function integrationUpdates() {
  if (integrationsHooks?.skillUpdateCheck) return integrationsHooks.skillUpdateCheck;
  const channel = route(resolveInstallIdentity().channel).targetChannel;
  let updates = channelUpdates.get(channel);
  if (!updates) {
    updates = new SkillUpdateCheck({ channel });
    channelUpdates.set(channel, updates);
  }
  return updates;
}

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
  const updates = effective?.skillUpdateCheck ?? integrationUpdates();
  // A remote reference outranks the bundled copy so a client updated by
  // `installIntegrationSkill` immediately reports the newer content, and offline reads
  // keep comparing against the last successful check instead of the shipped copy.
  const revision = updates.revision;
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
    const result = resultById.get(target);
    const client: IntegrationClientStatus = result?.details?.client ?? {
      target,
      label: CLIENT_LABELS[target],
      detected: false,
      skillInstalled: false,
      expectedVersion: reference.version,
      outdated: false,
      installCommand: `qbase skill install --target ${target}`,
    };
    // Failed probes can carry partial details or no details at all.
    return result?.status.state === "unknown" ? { ...client, skillOwnership: "unavailable" } : client;
  });

  const codexInstalled = Boolean(resultById.get("codex")?.details?.codexAppInstalled);
  const obsidianSummary = resultById.get("obsidian")?.details?.obsidian ?? {
    installed: false,
    vaultCount: 0,
  };

  const skillUpdate = remote || updates.offline || clients.some(c => c.skillInstalled || c.skillOwnership === "unavailable")
    ? await describeSkillUpdate(clients, remote, updates.offline, updates.channel)
    : undefined;
  if (revision !== updates.revision || remote !== updates.current()) return getIntegrationsStatus(effective);
  return {
    ...(skillUpdate && { skillUpdate }),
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
  const updates = effective?.skillUpdateCheck ?? integrationUpdates();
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
  (effective?.skillUpdateCheck ?? integrationUpdates()).changed();
  return getIntegrationsStatus(effective);
}

export async function updateIntegrationSkills(target?: SkillClientTarget): Promise<SkillUpdateBatch> {
  const updates = integrationUpdates();
  const previous = updates.current();
  const reference = await fetchRemoteSkillReference();
  if (previous !== updates.current()) throw new SkillInstallError("CONFLICT", "Skill 版本已变化，请重新检查更新");
  const adopted = updates.remember(reference);
  const before = await getIntegrationsStatus();
  const skill = before.skillUpdate!;
  if (skill.status === "installed_skill_incompatible")
    throw new SkillInstallError("CONFLICT", "请先运行 qbase update 更新本地服务");
  const ctx = buildProbeContext(integrationsHooks ?? undefined);
  const results: SkillUpdateResult[] = [];
  const candidates = skill.clients.filter(c => !target || target === c.target);
  const bundle = candidates.some(c => c.status === "update_available") ? await stageSkill(reference) : undefined;
  for (const item of candidates) {
    const target = item.target;
    if (!bundle || item.status !== "update_available") {
      const reason = item.status === "linked" ? "目录为链接" : item.status === "not_installed" ? "未安装"
        : item.status === "current" ? "无需更新" : item.status === "local_changes" ? "本地文件已修改"
        : item.status === "unmanaged" ? "没有安装记录" : "无法确认安装状态";
      results.push({ target, status: "skipped", reason });
      continue;
    }
    try {
      const dirs = await checkedSkillsDirectories(target, ctx);
      if (updates.current() !== adopted) throw new SkillInstallError("CONFLICT", "Skill 版本已变化");
      await transactSkills(dirs, bundle, false, true);
      updates.changed();
      results.push({ target, status: "updated" });
    } catch (error) {
      results.push(error instanceof SkillInstallError
        ? { target, status: "skipped", reason: "本地文件或路径发生变化" }
        : { target, status: "failed", reason: "无法写入，请检查目录权限和安装记录" });
    }
  }
  return { results, integrations: await getIntegrationsStatus() };
}
