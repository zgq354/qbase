import { inspectCopy } from "../../distribution/skill-bundle.js";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bundled, cliDirectory } from "../../distribution/cli-directory.js";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  SkillClientTarget,
} from "@qbase/core/daemon-protocol";
import {
  antigravityCopiesOutdated, antigravityHomes, antigravityTargetHomes,
} from "../../distribution/skill-files.js";
import { installSkillDirectories, uninstallSkillDirectories, SkillTargetLinkedError, skillClientHomes, readSkillFile } from "../skill-installation.js";
import { LinkedPathError, rejectLinks } from "../../vault/pinned-root.js";
import type { AppConnector, ConnectorProbeContext, ConnectorProbeDetailedResult } from "./types.js";

export const SKILL_CLIENT_TARGETS = ["codex", "agy", "workbuddy", "claude", "pi", "dsh"] as const;
export { MAX_SKILL_FILE_BYTES } from "../skill-installation.js";

export const CLIENT_LABELS: Record<SkillClientTarget, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  pi: "Pi",
  dsh: "DSH",
  workbuddy: "WorkBuddy",
};

export const LINKED_EXTERNAL_GUIDANCE_SUMMARY = "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。";

export { SkillTargetLinkedError };

export function isSkillClientTarget(value: unknown): value is SkillClientTarget {
  return typeof value === "string" && (SKILL_CLIENT_TARGETS as readonly string[]).includes(value);
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSkillVersionFromMarkdown(content: string): string | undefined {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fmMatch) return undefined;
  const verMatch = /^version:\s*["']?([^\s"'\r\n]+)["']?\s*$/m.exec(fmMatch[1]!);
  return verMatch?.[1]?.trim() || undefined;
}

export interface BundledSkillReference {
  version: string | null;
  sha256: string | null;
}

export async function resolveBundledSkillReference(
  overrideVersion?: string | null,
  overrideSha256?: string | null,
): Promise<BundledSkillReference> {
  if (overrideVersion !== undefined || overrideSha256 !== undefined) {
    return {
      version: overrideVersion ?? null,
      sha256: overrideSha256 ?? null,
    };
  }
  try {
    const here = bundled ? cliDirectory : dirname(import.meta.dirname);
    const candidates = [
      resolve(here, "..", "..", "..", "..", "skills", "qbase-vault", "SKILL.md"),
      resolve(here, "..", "..", "..", "skills", "qbase-vault", "SKILL.md"),
      resolve(here, "..", "..", "skills", "qbase-vault", "SKILL.md"),
    ];
    for (const candidate of candidates) {
      try {
        const bytes = await readSkillFile(candidate);
        if (!bytes) continue;
        const content = bytes.toString("utf8");
        return {
          version: parseSkillVersionFromMarkdown(content) ?? null,
          sha256: sha256Hex(bytes),
        };
      } catch {
        // Try next candidate
      }
    }
  } catch {
    // No bundled reference available in packaged install; never fall back to CLI version.
  }
  return { version: null, sha256: null };
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const info = await lstat(p);
    return info.isDirectory();
  } catch {
    return false;
  }
}

type LinkInspectionResult = "ok" | "linked" | "error";

async function inspectSkillPathLinks(clientHome: string): Promise<LinkInspectionResult> {
  const pathsToCheck = [
    clientHome,
    join(clientHome, "skills"),
    join(clientHome, "skills", "qbase-vault"),
    join(clientHome, "skills", "qbase-vault", "SKILL.md"),
  ];
  for (const p of pathsToCheck) {
    try {
      await rejectLinks(p);
    } catch (err) {
      if (err instanceof LinkedPathError) return "linked";
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return "error";
    }
  }
  return "ok";
}

export interface SkillClientProbeOutcome {
  client: IntegrationClientStatus;
  probeError?: boolean;
}

export async function probeSkillClientDetailed(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
  reference?: BundledSkillReference,
): Promise<SkillClientProbeOutcome> {
  const ref = reference ?? (await resolveBundledSkillReference(ctx.expectedSkillVersion, ctx.expectedSkillSha256));
  const homes = candidateHomes(target, ctx);
  const probes = await Promise.all(homes.map(dir => probeHome(target, dir, ref, ctx.expectedSkillManifest)));
  if (target === "agy") return mergeAntigravityProbes(probes);
  const blocked = probes.find(p => p.client.linkedExternal) ?? probes.find(p => p.probeError);
  if (blocked) return blocked;
  const existing = probes.filter(p => p.client.detected);
  return existing.find(p => p.client.skillInstalled) ?? existing[0] ?? probes[0]!;
}

// Antigravity reports one client for several homes: any home makes it detected, any link fails
// closed, and only homes that already hold a Skill copy can make the shared install outdated.
function mergeAntigravityProbes(probes: SkillClientProbeOutcome[]): SkillClientProbeOutcome {
  const blocked = probes.find(p => p.client.linkedExternal) ?? probes.find(p => p.probeError);
  if (blocked) return blocked;
  const primary = probes[0]!;
  const installed = probes.filter(p => p.client.skillInstalled);
  const problem = probes.find(p => p.client.skillOwnership === "unavailable" || p.client.skillOwnership === "local_changes");
  const anchor = (primary.client.skillInstalled ? primary : installed[0])
    ?? probes.find(p => p.client.detected) ?? primary;
  return {
    client: {
      ...anchor.client,
      ...(problem?.client.skillOwnership && { skillOwnership: problem.client.skillOwnership }),
      ...(installed.some(p => p.client.skillOwnership === "unmanaged") && { skillOwnership: "unmanaged" as const }),
      skillRequirements: installed.flatMap(p => p.client.skillRequirements ?? []),
      detected: probes.some(p => p.client.detected),
      skillInstalled: installed.length > 0,
      outdated: antigravityCopiesOutdated(
        primary.client.skillInstalled,
        installed.map(p => Boolean(p.client.outdated)),
      ),
    },
  };
}

function candidateHomes(target: SkillClientTarget, ctx: ConnectorProbeContext) {
  if (target === "agy" && !ctx.clientHomes) return antigravityHomes(ctx.homeDir, ctx.env);
  return [(ctx.clientHomes ?? skillClientHomes())[target] ?? ""];
}

async function probeHome(target: SkillClientTarget, dir: string, ref: BundledSkillReference, expectedManifest?: string): Promise<SkillClientProbeOutcome> {
  const installCommand = `qbase skill install --target ${target}`;

  if (!dir) {
    return {
      client: {
        target,
        label: CLIENT_LABELS[target],
        detected: false,
        skillInstalled: false,
        expectedVersion: ref.version,
        outdated: false,
        installCommand,
      },
    };
  }

  const linkState = await inspectSkillPathLinks(dir);
  if (linkState === "linked") {
    // Short-circuit immediately: never follow symlinks to read external files.
    return {
      client: {
        target,
        label: CLIENT_LABELS[target],
        detected: true,
        skillInstalled: false,
        expectedVersion: ref.version,
        outdated: false,
        linkedExternal: true,
        installCommand,
      },
    };
  }
  if (linkState === "error") {
    return {
      client: {
        target,
        label: CLIENT_LABELS[target],
        detected: false,
        skillInstalled: false,
        expectedVersion: ref.version,
        outdated: false,
        installCommand,
      },
      probeError: true,
    };
  }

  const detected = await dirExists(dir);
  const skillDir = join(dir, "skills", "qbase-vault");
  let ownership: IntegrationClientStatus["skillOwnership"];
  const requirements: NonNullable<IntegrationClientStatus["skillRequirements"]> = [];
  let damaged = false;
  let linked = false;

  let skillInstalled = false;
  let installedVersion: string | undefined;
  let installedSha256: string | undefined;

  try {
    const copy = await inspectCopy(skillDir);
    ownership = copy.damaged ? "local_changes" : copy.managed ? "managed" : "unmanaged";
    if (copy.receipt?.min_cli_version) requirements.push({ channel: copy.receipt.channel, minimum: copy.receipt.min_cli_version });
    damaged = copy.damaged || (copy.present && !!expectedManifest && copy.receipt?.manifest_sha256 !== expectedManifest);
    skillInstalled = copy.present;
    const bytes = copy.entry;
    if (bytes) {
      installedSha256 = copy.sha;
      installedVersion = parseSkillVersionFromMarkdown(bytes.toString("utf8"));
    }
  } catch (error) {
    ownership = "unavailable";
    linked = error instanceof SkillTargetLinkedError;
    damaged = true;
  }

  const outdated =
    (damaged && !linked) || skillInstalled &&
    (ref.sha256 !== null
      ? installedSha256 !== ref.sha256
      : ref.version !== null && Boolean(installedVersion && installedVersion !== ref.version));

  return {
    client: {
      target,
      label: CLIENT_LABELS[target],
      detected,
      skillInstalled,
      ...(ownership && (skillInstalled || damaged) && { skillOwnership: ownership }),
      ...(requirements.length && { skillRequirements: requirements }),
      ...(linked && { linkedExternal: true }),
      ...(installedVersion ? { installedVersion } : {}),
      expectedVersion: ref.version,
      outdated,
      installCommand,
    },
  };
}

export async function probeSkillClient(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
  reference?: BundledSkillReference,
): Promise<IntegrationClientStatus> {
  return (await probeSkillClientDetailed(target, ctx, reference)).client;
}

export async function checkedSkillsDirectories(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
): Promise<string[]> {
  const candidates = candidateHomes(target, ctx);
  if (target !== "agy") return [await checkedSkillsDirectory(target, candidates[0]!)];
  // Explicit client homes keep their single target. Otherwise writes reach the shared home plus
  // legacy homes that already hold a copy, so an upgrade never seeds a duplicate.
  const homes = ctx.clientHomes
    ? candidates.filter(Boolean)
    : await antigravityTargetHomes(ctx.homeDir, ctx.env);
  return Promise.all((homes.length ? homes : candidates.filter(Boolean)).map(home => checkedSkillsDirectory(target, home)));
}

async function checkedSkillsDirectory(target: SkillClientTarget, clientHome: string) {
  if (!clientHome) {
    throw new Error("Missing client home for target");
  }

  const skillsDir = resolve(clientHome, "skills");
  try {
    await rejectLinks(clientHome);
    await rejectLinks(skillsDir);
    await rejectLinks(join(skillsDir, "qbase-vault"));
    await rejectLinks(join(skillsDir, "qbase-vault", "SKILL.md"));
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(
        `${CLIENT_LABELS[target]} 的 Skill 目录链接到了其他位置，请前往原目录管理。`,
      );
    }
    throw err;
  }
  return skillsDir;
}

export async function uninstallSkillForTarget(target: SkillClientTarget, ctx: ConnectorProbeContext): Promise<void> {
  const dirs = await checkedSkillsDirectories(target, ctx);
  if (ctx.uninstallSkillFn) await ctx.uninstallSkillFn(["--target", target]);
  else await uninstallSkillDirectories(dirs);
}

export async function installSkillForTarget(target: SkillClientTarget, ctx: ConnectorProbeContext): Promise<void> {
  const dirs = await checkedSkillsDirectories(target, ctx);
  if (ctx.installSkillFn) await ctx.installSkillFn(["--target", target]);
  else await installSkillDirectories(dirs, ctx.onSkillReference);
}

export function createSkillClientConnector(
  target: Exclude<SkillClientTarget, "codex" | "workbuddy">,
): AppConnector {
  const label = CLIENT_LABELS[target];
  async function probeDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult> {
    const { client, probeError } = await probeSkillClientDetailed(target, ctx);
    if (probeError) {
      return {
        status: {
          id: target,
          kind: "ai_agent",
          label,
          detected: false,
          state: "unknown",
          capabilities: [],
          detail: "无法访问客户端配置目录",
        },
        details: { client },
      };
    }

    const state = client.linkedExternal
      ? "linked_external"
      : client.skillInstalled
        ? client.outdated
          ? "skill_outdated"
          : "ready"
        : client.detected
          ? "installed_unregistered"
          : "not_installed";

    const canInstallSkill = !client.linkedExternal && (client.detected || client.skillInstalled);
    const status: ExternalAppConnectorStatus = {
      id: target,
      kind: "ai_agent",
      label,
      detected: client.detected,
      state,
      capabilities: canInstallSkill ? ["install_skill"] : [],
      ...(client.skillInstalled && !client.linkedExternal ? { supportsUninstallSkill: true } : {}),
      ...(client.linkedExternal
        ? {
            guidance: {
              summary: LINKED_EXTERNAL_GUIDANCE_SUMMARY,
            },
          }
        : {}),
    };
    return { status, details: { client } };
  }

  return {
    id: target,
    kind: "ai_agent",
    label,
    supportedPlatforms: ["darwin", "win32", "linux"],
    async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
      return (await probeDetailed(ctx)).status;
    },
    probeDetailed,
    async installSkill(ctx: ConnectorProbeContext): Promise<void> {
      await installSkillForTarget(target, ctx);
    },

    async uninstallSkill(ctx: ConnectorProbeContext): Promise<void> {
      await uninstallSkillForTarget(target, ctx);
    },
  };
}
