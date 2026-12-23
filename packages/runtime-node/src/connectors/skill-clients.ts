import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  SkillClientTarget,
} from "@qbase/core/daemon-protocol";
import { installSkill, uninstallSkill, SkillTargetLinkedError, skillClientHomes } from "../distribution.js";
import { LinkedPathError, rejectLinks } from "../pinned-root.js";
import type { AppConnector, ConnectorProbeContext, ConnectorProbeDetailedResult } from "./types.js";

export const SKILL_CLIENT_TARGETS = ["codex", "claude", "agy", "pi", "dsh", "workbuddy"] as const;
export const MAX_SKILL_FILE_BYTES = 256 * 1024; // 256 KiB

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
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(here, "..", "..", "..", "..", "skills", "qbase-vault", "SKILL.md"),
      resolve(here, "..", "..", "..", "skills", "qbase-vault", "SKILL.md"),
      resolve(here, "..", "..", "skills", "qbase-vault", "SKILL.md"),
    ];
    for (const candidate of candidates) {
      try {
        const bytes = await readFile(candidate);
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
    const info = await stat(p);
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
  const homes = ctx.clientHomes ?? skillClientHomes();
  const ref = reference ?? (await resolveBundledSkillReference(ctx.expectedSkillVersion, ctx.expectedSkillSha256));
  const dir = homes[target] ?? "";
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
  const skillFile = join(dir, "skills", "qbase-vault", "SKILL.md");

  let skillInstalled = false;
  let installedVersion: string | undefined;
  let installedSha256: string | undefined;

  try {
    const info = await lstat(skillFile);
    if (!info.isSymbolicLink() && info.isFile() && info.size <= MAX_SKILL_FILE_BYTES) {
      await access(skillFile, constants.R_OK);
      skillInstalled = true;
      const bytes = await readFile(skillFile);
      installedSha256 = sha256Hex(bytes);
      installedVersion = parseSkillVersionFromMarkdown(bytes.toString("utf8"));
    }
  } catch {
    // Not installed or unreadable
  }

  const outdated =
    skillInstalled &&
    (ref.sha256 !== null
      ? installedSha256 !== ref.sha256
      : ref.version !== null && Boolean(installedVersion && installedVersion !== ref.version));

  return {
    client: {
      target,
      label: CLIENT_LABELS[target],
      detected,
      skillInstalled,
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

async function checkedSkillsDirectory(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
): Promise<string> {
  const homes = ctx.clientHomes ?? skillClientHomes();
  const clientHome = homes[target];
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
  const skillsDir = await checkedSkillsDirectory(target, ctx);
  if (ctx.uninstallSkillFn) await ctx.uninstallSkillFn(["--target", target]);
  else await uninstallSkill(["--dir", skillsDir]);
}

export async function installSkillForTarget(target: SkillClientTarget, ctx: ConnectorProbeContext): Promise<void> {
  const skillsDir = await checkedSkillsDirectory(target, ctx);
  if (ctx.installSkillFn) await ctx.installSkillFn(["--target", target]);
  else await installSkill(["--dir", skillsDir]);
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
      capabilities: [
        ...(canInstallSkill ? (["install_skill"] as const) : []),
        ...(client.skillInstalled && !client.linkedExternal ? (["uninstall_skill"] as const) : []),
      ],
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

export const skillClientConnectors: readonly AppConnector[] = [
  createSkillClientConnector("claude"),
  createSkillClientConnector("agy"),
  createSkillClientConnector("pi"),
  createSkillClientConnector("dsh"),
];
