import { homedir } from "node:os";
import { join } from "node:path";
import type { ExternalAppConnectorCapability, ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import {
  inspectMacOsAppBundle,
  isUnsafeRemoteOrRelativePath,
  normalizePlatform,
  resolveSystemExecutable,
  spawnDetachedFixed,
} from "./primitives.js";
import { installSkillForTarget, probeSkillClient } from "./skill-clients.js";
import type {
  AppConnector,
  CodexAppDetectionOptions,
  CodexAppDetectionResult,
  ConnectorPlatform,
  ConnectorProbeContext,
  PlistReader,
  SpawnDetachedFn,
  VerifiedVaultContext,
} from "./types.js";

export const CODEX_MACOS_BUNDLE_IDS = ["com.openai.codex"] as const;
export const CODEX_EMBEDDED_CLI_REL_PATH = join("Contents", "Resources", "codex-cli", "bin", "codex");

export class CodexAppNotInstalledError extends Error {
  constructor(message = "Codex desktop app is not installed") {
    super(message);
    this.name = "CodexAppNotInstalledError";
  }
}

export function defaultCodexMacOsCandidates(home: string): string[] {
  return [
    "/Applications/Codex.app",
    join(home, "Applications", "Codex.app"),
    "/Applications/ChatGPT.app",
    join(home, "Applications", "ChatGPT.app"),
  ];
}

export async function detectCodexApp(options?: CodexAppDetectionOptions): Promise<CodexAppDetectionResult> {
  const platform = options?.platform ?? normalizePlatform();
  if (platform !== "darwin") {
    return { installed: false };
  }
  const home = options?.homeDir ?? homedir();
  const candidates = options?.appPaths ?? defaultCodexMacOsCandidates(home);

  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "darwin")) {
      continue;
    }
    const verified = await inspectMacOsAppBundle(candidate, CODEX_MACOS_BUNDLE_IDS, {
      ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
      optionalCliRelPaths: [CODEX_EMBEDDED_CLI_REL_PATH],
    });
    if (verified) {
      return {
        installed: true,
        appPath: verified.bundlePath,
        ...(verified.cliPath ? { cliPath: verified.cliPath } : {}),
        bundleId: verified.bundleId,
      };
    }
  }
  return { installed: false };
}

export interface LaunchCodexAppOptions {
  platform?: ConnectorPlatform;
  readPlistKey?: PlistReader;
  spawnDetached?: SpawnDetachedFn;
}

export async function launchCodexApp(
  appPath: string,
  vaultPath: string,
  options?: LaunchCodexAppOptions,
): Promise<void> {
  const platform = options?.platform ?? normalizePlatform();
  if (platform !== "darwin") {
    throw new CodexAppNotInstalledError("Codex desktop app launch is only supported on macOS");
  }
  const verified = await inspectMacOsAppBundle(appPath, CODEX_MACOS_BUNDLE_IDS, {
    ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
    optionalCliRelPaths: [CODEX_EMBEDDED_CLI_REL_PATH],
  });
  if (!verified) {
    throw new CodexAppNotInstalledError();
  }

  const spawnFn = options?.spawnDetached ?? spawnDetachedFixed;
  if (verified.cliPath) {
    await spawnFn(verified.cliPath, ["app", vaultPath], { platform: "darwin" });
    return;
  }
  await spawnFn(resolveSystemExecutable("open"), ["-a", verified.bundlePath, vaultPath], {
    platform: "darwin",
  });
}

export const codexConnector: AppConnector = {
  id: "codex",
  kind: "ai_agent",
  label: "Codex",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
      platform: ctx.platform,
      homeDir: ctx.homeDir,
    };
    const [skill, app] = await Promise.all([probeSkillClient("codex", ctx), detectCodexApp(codexOpts)]);
    const canOpenVault = (codexOpts.platform ?? ctx.platform) === "darwin" && app.installed;

    const capabilities: ExternalAppConnectorCapability[] = [
      ...(canOpenVault ? (["open_vault"] as const) : []),
      ...(skill.linkedExternal ? [] : (["install_skill"] as const)),
      "copy_launch_command",
      "copy_starter_prompt",
    ];

    const state = skill.linkedExternal
      ? "linked_external"
      : skill.skillInstalled
        ? skill.outdated
          ? "skill_outdated"
          : "ready"
        : app.installed
          ? "ready"
          : skill.detected
            ? "installed_unregistered"
            : "not_installed";

    return {
      id: "codex",
      kind: "ai_agent",
      label: "Codex",
      detected: skill.detected || app.installed,
      state,
      capabilities,
      ...(skill.linkedExternal
        ? {
            guidance: {
              summary: "检测到 Codex 的 Skill 目录为外部符号链接，请直接更新源仓库目录。",
              command: skill.installCommand,
            },
          }
        : {}),
    };
  },

  async openVault(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void> {
    const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
      platform: vaultCtx.platform,
      homeDir: ctx.homeDir,
    };
    const detected = await detectCodexApp(codexOpts);
    if (!detected.installed || !detected.appPath) {
      throw new CodexAppNotInstalledError();
    }
    if (ctx.launchCodex) {
      await ctx.launchCodex(detected.appPath, vaultCtx.vaultRoot);
      return;
    }
    await launchCodexApp(detected.appPath, vaultCtx.vaultRoot, {
      platform: codexOpts.platform ?? vaultCtx.platform,
      ...(codexOpts.readPlistKey ? { readPlistKey: codexOpts.readPlistKey } : {}),
      ...(ctx.spawnDetached ? { spawnDetached: ctx.spawnDetached } : {}),
    });
  },

  async installSkill(ctx: ConnectorProbeContext): Promise<void> {
    await installSkillForTarget("codex", ctx);
  },
};
