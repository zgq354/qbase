import { homedir } from "node:os";
import { join } from "node:path";
import {
  inspectMacOsAppBundle,
  isUnsafeRemoteOrRelativePath,
  resolveSystemExecutable,
  spawnDetachedFixed,
  verifyMacOsCodesignMetadata,
} from "./primitives.js";
import type {
  CodexAppDetectionOptions,
  CodexAppDetectionResult,
  CodexPlatformDriver,
  CodexVerifiedApp,
  SpawnDetachedFn,
} from "./types.js";

export const CODEX_MACOS_BUNDLE_IDS = ["com.openai.codex"] as const;
export const CODEX_EMBEDDED_CLI_REL_PATHS = [
  join("Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
  join("Contents", "Resources", "codex-cli", "bin", "codex"),
] as const;
export const CODEX_EMBEDDED_CLI_REL_PATH = CODEX_EMBEDDED_CLI_REL_PATHS[1];

export function defaultCodexMacOsCandidates(home: string): string[] {
  return [
    "/Applications/Codex.app",
    join(home, "Applications", "Codex.app"),
    "/Applications/ChatGPT.app",
    join(home, "Applications", "ChatGPT.app"),
  ];
}

async function detect(options?: CodexAppDetectionOptions): Promise<CodexAppDetectionResult> {
  const home = options?.homeDir ?? homedir();
  const candidates = options?.appPaths ?? defaultCodexMacOsCandidates(home);
  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "darwin")) continue;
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

async function verifyForLaunch(appPath: string, options?: CodexAppDetectionOptions): Promise<CodexVerifiedApp | null> {
  const verified = await inspectMacOsAppBundle(appPath, CODEX_MACOS_BUNDLE_IDS, {
    ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
    optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
  });
  if (!verified) return null;
  if (!verified.bundlePath.startsWith("/Applications/")) {
    const verifyCodesign = options?.verifyCodesign ?? verifyMacOsCodesignMetadata;
    if (!(await verifyCodesign(verified.bundlePath, verified.bundleId))) {
      throw new Error("Codex bundle failed offline codesign metadata check");
    }
  }
  return {
    appPath: verified.bundlePath,
    bundleId: verified.bundleId,
    ...(verified.cliPath ? { cliPath: verified.cliPath } : {}),
  };
}

async function launchUri(
  uri: string,
  app: CodexVerifiedApp,
  options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn },
): Promise<void> {
  await (options?.spawnDetached ?? spawnDetachedFixed)(
    resolveSystemExecutable("open", options?.env),
    ["-a", app.appPath, uri],
    { platform: "darwin" },
  );
}

async function launchFallback(
  app: CodexVerifiedApp,
  vaultPath: string,
  options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn },
): Promise<void> {
  const spawnFn = options?.spawnDetached ?? spawnDetachedFixed;
  if (app.cliPath) {
    await spawnFn(app.cliPath, ["app", "--", vaultPath], { platform: "darwin" });
    return;
  }
  await spawnFn(resolveSystemExecutable("open", options?.env), ["-a", app.appPath, vaultPath], { platform: "darwin" });
}

export const codexDarwinDriver: CodexPlatformDriver = {
  detect,
  verifyForLaunch,
  launchUri,
  launchFallback,
};
