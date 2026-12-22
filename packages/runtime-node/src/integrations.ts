import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  IntegrationClientStatus,
  IntegrationsStatus,
  SkillClientTarget,
} from "@qbase/core/daemon-protocol";
import { installSkill, skillClientHomes } from "./distribution.js";
import { LinkedPathError, rejectLinks } from "./pinned-root.js";
import {
  detectCodexApp,
  listLocalObsidianVaults,
  type CodexAppDetectionOptions,
  type ObsidianDetectionOptions,
} from "./vault-summary.js";

export const SKILL_CLIENT_TARGETS = ["codex", "claude", "agy", "pi", "dsh", "workbuddy"] as const;

const CLIENT_LABELS: Record<SkillClientTarget, string> = {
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

export interface IntegrationsOptions {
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

async function resolveBundledSkillReference(
  overrideVersion?: string | null,
  overrideSha256?: string | null,
): Promise<{ version: string | null; sha256: string | null }> {
  if (overrideVersion !== undefined || overrideSha256 !== undefined) {
    return {
      version: overrideVersion ?? null,
      sha256: overrideSha256 ?? null,
    };
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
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

export async function getIntegrationsStatus(options?: IntegrationsOptions): Promise<IntegrationsStatus> {
  const effective = options ?? integrationsHooks ?? undefined;
  const homes = effective?.clientHomes ?? skillClientHomes();
  const [reference, codexApp, obsidian] = await Promise.all([
    resolveBundledSkillReference(effective?.expectedVersion, effective?.expectedSha256),
    detectCodexApp(effective?.codexApp),
    listLocalObsidianVaults(effective?.obsidian),
  ]);

  const clients: IntegrationClientStatus[] = await Promise.all(
    SKILL_CLIENT_TARGETS.map(async (target) => {
      const dir = homes[target] ?? "";
      const detected = dir ? await dirExists(dir) : false;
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

      // Compare by content SHA-256 when a bundled reference exists, or by explicit expectedVersion override.
      // Never mark outdated when no reliable offline reference exists.
      const outdated =
        skillInstalled &&
        (reference.sha256 !== null
          ? installedSha256 !== reference.sha256
          : reference.version !== null && Boolean(installedVersion && installedVersion !== reference.version));

      return {
        target,
        label: CLIENT_LABELS[target],
        detected,
        skillInstalled,
        ...(installedVersion ? { installedVersion } : {}),
        expectedVersion: reference.version,
        outdated,
        installCommand: `qbase skill install --target ${target}`,
      };
    }),
  );

  return {
    clients,
    codexApp: { installed: codexApp.installed },
    obsidian: { installed: obsidian.installed, vaultCount: obsidian.vaults.length },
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
  const homes = effective?.clientHomes ?? skillClientHomes();
  const clientHome = homes[target];
  if (!clientHome) {
    throw new Error("Missing client home for target");
  }

  // Reject linked destination chains before HTTP-triggered installation.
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

  const installer = effective?.installSkillFn ?? installSkill;
  await installer(["--target", target]);
  return getIntegrationsStatus(effective);
}
