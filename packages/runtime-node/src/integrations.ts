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
import { version as CLI_VERSION } from "./install-identity.js";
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

export interface IntegrationsOptions {
  clientHomes?: Record<string, string>;
  expectedVersion?: string;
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

function parseSkillVersionFromMarkdown(content: string): string | undefined {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fmMatch) return undefined;
  const verMatch = /^version:\s*["']?([^\s"'\r\n]+)["']?\s*$/m.exec(fmMatch[1]!);
  return verMatch?.[1]?.trim() || undefined;
}

async function resolveExpectedSkillVersion(override?: string): Promise<string> {
  if (override) return override;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(here, "..", "..", "..", "skills", "qbase-vault", "SKILL.md"),
      resolve(here, "..", "..", "skills", "qbase-vault", "SKILL.md"),
    ];
    for (const candidate of candidates) {
      try {
        const content = await readFile(candidate, "utf8");
        const parsed = parseSkillVersionFromMarkdown(content);
        if (parsed) return parsed;
      } catch {
        // Try next candidate
      }
    }
  } catch {
    // Fallback to CLI version
  }
  return CLI_VERSION;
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
  const [expectedVersion, codexApp, obsidian] = await Promise.all([
    resolveExpectedSkillVersion(effective?.expectedVersion),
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

      if (skillFile) {
        try {
          const info = await stat(skillFile);
          if (info.isFile()) {
            await access(skillFile, constants.R_OK);
            skillInstalled = true;
            const content = await readFile(skillFile, "utf8");
            installedVersion = parseSkillVersionFromMarkdown(content);
          }
        } catch {
          // Not installed or unreadable
        }
      }

      const outdated =
        skillInstalled &&
        Boolean(installedVersion && expectedVersion && installedVersion !== expectedVersion);

      return {
        target,
        label: CLIENT_LABELS[target],
        detected,
        skillInstalled,
        ...(installedVersion ? { installedVersion } : {}),
        expectedVersion,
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
  const installer = effective?.installSkillFn ?? installSkill;
  await installer(["--target", target]);
  return getIntegrationsStatus(effective);
}
