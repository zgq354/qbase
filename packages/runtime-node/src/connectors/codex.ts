import { homedir } from "node:os";
import { join } from "node:path";
import type { ExternalAppConnectorCapability, ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import {
  inspectMacOsAppBundle,
  isUnsafeRemoteOrRelativePath,
  normalizePlatform,
  resolveSystemExecutable,
  reverifyVaultDirectory,
  spawnDetachedFixed,
  verifyMacOsCodesignMetadata,
} from "./primitives.js";
import {
  installSkillForTarget,
  LINKED_EXTERNAL_GUIDANCE_SUMMARY,
  probeSkillClientDetailed,
} from "./skill-clients.js";
import type {
  AppConnector,
  CodesignMetadataVerifier,
  CodexAppDetectionOptions,
  CodexAppDetectionResult,
  ConnectorPlatform,
  ConnectorProbeContext,
  ConnectorProbeDetailedResult,
  PlistReader,
  SpawnDetachedFn,
  VerifiedVaultContext,
} from "./types.js";

export const CODEX_MACOS_BUNDLE_IDS = ["com.openai.codex"] as const;
export const CODEX_EMBEDDED_CLI_REL_PATHS = [
  join("Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
  join("Contents", "Resources", "codex-cli", "bin", "codex"),
] as const;
export const CODEX_EMBEDDED_CLI_REL_PATH = CODEX_EMBEDDED_CLI_REL_PATHS[1];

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
      optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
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
  verifyCodesign?: CodesignMetadataVerifier;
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
    optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
  });
  if (!verified) {
    throw new CodexAppNotInstalledError();
  }

  // User-writable locations outside /Applications/ require offline codesign metadata verification.
  if (!verified.bundlePath.startsWith("/Applications/")) {
    const verifyCodesign = options?.verifyCodesign ?? verifyMacOsCodesignMetadata;
    const signedOk = await verifyCodesign(verified.bundlePath, verified.bundleId);
    if (!signedOk) {
      throw new CodexAppNotInstalledError("Codex bundle failed offline codesign metadata check");
    }
  }

  const spawnFn = options?.spawnDetached ?? spawnDetachedFixed;
  if (verified.cliPath) {
    await spawnFn(verified.cliPath, ["app", "--", vaultPath], { platform: "darwin" });
    return;
  }
  await spawnFn(resolveSystemExecutable("open"), ["-a", verified.bundlePath, vaultPath], {
    platform: "darwin",
  });
}

async function probeCodexDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult> {
  const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
    platform: ctx.platform,
    homeDir: ctx.homeDir,
  };
  const [skillOutcome, app] = await Promise.all([
    probeSkillClientDetailed("codex", ctx),
    detectCodexApp(codexOpts),
  ]);
  const skill = skillOutcome.client;
  const canOpenVault = (codexOpts.platform ?? ctx.platform) === "darwin" && app.installed;

  if (skillOutcome.probeError) {
    const capabilities: ExternalAppConnectorCapability[] = [
      ...(canOpenVault ? (["open_vault"] as const) : []),
      "copy_launch_command",
      "copy_starter_prompt",
    ];
    return {
      status: {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: app.installed,
        state: "unknown",
        capabilities,
        detail: "无法访问客户端配置目录",
      },
      details: {
        client: skill,
        codexAppInstalled: app.installed,
      },
    };
  }

  const detected = skill.detected || app.installed;
  const canInstallSkill = !skill.linkedExternal && (detected || skill.skillInstalled);
  const capabilities: ExternalAppConnectorCapability[] = [
    ...(canOpenVault ? (["open_vault"] as const) : []),
    ...(canInstallSkill ? (["install_skill"] as const) : []),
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

  const status: ExternalAppConnectorStatus = {
    id: "codex",
    kind: "ai_agent",
    label: "Codex",
    detected,
    state,
    capabilities,
    ...(skill.linkedExternal
      ? {
          guidance: {
            summary: LINKED_EXTERNAL_GUIDANCE_SUMMARY,
          },
        }
      : {}),
  };

  return {
    status,
    details: {
      client: skill,
      codexAppInstalled: app.installed,
    },
  };
}

export const codexConnector: AppConnector = {
  id: "codex",
  kind: "ai_agent",
  label: "Codex",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    return (await probeCodexDetailed(ctx)).status;
  },

  probeDetailed: probeCodexDetailed,

  async openVault(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void> {
    const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
      platform: vaultCtx.platform,
      homeDir: ctx.homeDir,
    };
    const detected = await detectCodexApp(codexOpts);
    if (!detected.installed || !detected.appPath) {
      throw new CodexAppNotInstalledError();
    }
    await reverifyVaultDirectory(vaultCtx);
    if (ctx.launchCodex) {
      await ctx.launchCodex(detected.appPath, vaultCtx.vaultRoot);
      return;
    }
    await launchCodexApp(detected.appPath, vaultCtx.vaultRoot, {
      platform: codexOpts.platform ?? vaultCtx.platform,
      ...(codexOpts.readPlistKey ? { readPlistKey: codexOpts.readPlistKey } : {}),
      ...(codexOpts.verifyCodesign ? { verifyCodesign: codexOpts.verifyCodesign } : {}),
      ...(ctx.spawnDetached ? { spawnDetached: ctx.spawnDetached } : {}),
    });
  },

  async installSkill(ctx: ConnectorProbeContext): Promise<void> {
    await installSkillForTarget("codex", ctx);
  },
};
