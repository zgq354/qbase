import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  SkillClientTarget,
} from "@qbase/core/daemon-protocol";
import { installSkill, skillClientHomes } from "../distribution.js";
import { LinkedPathError, rejectLinks } from "../pinned-root.js";
import type { AppConnector, ConnectorProbeContext } from "./types.js";

export const SKILL_CLIENT_TARGETS = ["codex", "claude", "agy", "pi", "dsh", "workbuddy"] as const;

export const CLIENT_LABELS: Record<SkillClientTarget, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  pi: "Pi",
  dsh: "DSH",
  workbuddy: "WorkBuddy",
};

export class SkillTargetLinkedError extends Error {
  readonly code = "BAD_REQUEST" as const;
  constructor(message = "目标 Skill 目录包含符号链接，请直接更新其源仓库后再试") {
    super(message);
    this.name = "SkillTargetLinkedError";
  }
}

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

async function isSkillPathLinked(clientHome: string): Promise<boolean> {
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
      if (err instanceof LinkedPathError) return true;
      // Non-link errors (e.g. ENOENT) mean path doesn't exist yet -> not linked
    }
  }
  return false;
}

export async function probeSkillClient(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
  reference?: BundledSkillReference,
): Promise<IntegrationClientStatus> {
  const homes = ctx.clientHomes ?? skillClientHomes();
  const ref = reference ?? (await resolveBundledSkillReference(ctx.expectedSkillVersion, ctx.expectedSkillSha256));
  const dir = homes[target] ?? "";
  const detected = dir ? await dirExists(dir) : false;
  const linkedExternal = dir ? await isSkillPathLinked(dir) : false;
  const skillFile = dir ? join(dir, "skills", "qbase-vault", "SKILL.md") : "";

  let skillInstalled = false;
  let installedVersion: string | undefined;
  let installedSha256: string | undefined;

  if (skillFile) {
    try {
      const info = await stat(skillFile);
      if (info.isFile()) {
        await access(skillFile, constants.R_OK);
        skillInstalled = true;
        const bytes = await readFile(skillFile);
        installedSha256 = sha256Hex(bytes);
        installedVersion = parseSkillVersionFromMarkdown(bytes.toString("utf8"));
      }
    } catch {
      // Not installed or unreadable
    }
  }

  const outdated =
    skillInstalled &&
    (ref.sha256 !== null
      ? installedSha256 !== ref.sha256
      : ref.version !== null && Boolean(installedVersion && installedVersion !== ref.version));

  return {
    target,
    label: CLIENT_LABELS[target],
    detected,
    skillInstalled,
    ...(installedVersion ? { installedVersion } : {}),
    expectedVersion: ref.version,
    outdated,
    ...(linkedExternal ? { linkedExternal: true } : {}),
    installCommand: `qbase skill install --target ${target}`,
  };
}

export async function installSkillForTarget(
  target: SkillClientTarget,
  ctx: ConnectorProbeContext,
): Promise<void> {
  const homes = ctx.clientHomes ?? skillClientHomes();
  const clientHome = homes[target];
  if (!clientHome) {
    throw new Error("Missing client home for target");
  }

  try {
    await rejectLinks(clientHome);
    await rejectLinks(join(clientHome, "skills"));
    await rejectLinks(join(clientHome, "skills", "qbase-vault"));
    await rejectLinks(join(clientHome, "skills", "qbase-vault", "SKILL.md"));
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(
        `检测到 ${CLIENT_LABELS[target]} 的 Skill 目录包含符号链接，不支持通过网页直接覆盖，请直接更新源目录。`,
      );
    }
    throw err;
  }

  const installer = ctx.installSkillFn ?? installSkill;
  await installer(["--target", target]);
}

export function createSkillClientConnector(target: Exclude<SkillClientTarget, "codex">): AppConnector {
  const label = CLIENT_LABELS[target];
  return {
    id: target,
    kind: "ai_agent",
    label,
    supportedPlatforms: ["darwin", "win32", "linux"],

    async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
      const status = await probeSkillClient(target, ctx);
      const state = status.linkedExternal
        ? "linked_external"
        : status.skillInstalled
          ? status.outdated
            ? "skill_outdated"
            : "ready"
          : status.detected
            ? "installed_unregistered"
            : "not_installed";

      return {
        id: target,
        kind: "ai_agent",
        label,
        detected: status.detected,
        state,
        capabilities: status.linkedExternal ? [] : ["install_skill"],
        ...(status.linkedExternal
          ? {
              guidance: {
                summary: `检测到 ${label} 的 Skill 目录为外部符号链接，请直接更新源仓库目录。`,
                command: status.installCommand,
              },
            }
          : {}),
      };
    },

    async installSkill(ctx: ConnectorProbeContext): Promise<void> {
      await installSkillForTarget(target, ctx);
    },
  };
}

export const skillClientConnectors: readonly AppConnector[] = [
  createSkillClientConnector("claude"),
  createSkillClientConnector("agy"),
  createSkillClientConnector("pi"),
  createSkillClientConnector("dsh"),
  createSkillClientConnector("workbuddy"),
];
