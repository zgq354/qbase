import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { rejectLinks } from "../../vault/pinned-root.js";
import {
  isUnsafeRemoteOrRelativePath,
  normalizeComparePath,
  spawnDetachedFixed,
  stripSafeWindowsExtendedPrefix,
} from "./primitives.js";
import type {
  CodexAppDetectionOptions,
  CodexAppDetectionResult,
  CodexPlatformDriver,
  CodexVerifiedApp,
  SpawnDetachedFn,
} from "./types.js";

export const CODEX_WINDOWS_PACKAGE_FAMILY = "OpenAI.Codex_2p2nqsd0c76g0";
export const CODEX_WINDOWS_ALIAS_NAME = "chatgpt-desktop.exe";
export const WINDOWS_APPS_CODEX_TARGET_PATTERN = /^[A-Za-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[0-9A-Za-z._-]+__2p2nqsd0c76g0\\app\\ChatGPT\.exe$/i;

export function defaultCodexWindowsCandidates(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
  return [win32.join(localAppData, "Microsoft", "WindowsApps", CODEX_WINDOWS_PACKAGE_FAMILY, CODEX_WINDOWS_ALIAS_NAME)];
}

export async function inspectWindowsCodexExe(
  candidate: string,
  options?: Pick<CodexAppDetectionOptions, "readLink" | "windowsLstat" | "windowsRealpath" | "windowsRejectLinks">,
): Promise<string | null> {
  if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "win32")) return null;
  const parent = win32.dirname(candidate);
  try {
    await (options?.windowsRejectLinks ?? rejectLinks)(parent);
    const lstatPath = options?.windowsLstat ?? lstat;
    const parentInfo = await lstatPath(parent);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) return null;
    const info = await lstatPath(candidate);
    if (info.isSymbolicLink()) {
      const target = stripSafeWindowsExtendedPrefix(await (options?.readLink ?? readlink)(candidate), "win32");
      if (
        target.includes("\0") || target.split(/[\\/]+/).some((part) => part === "..") ||
        /^\\\\/.test(target) || /^\/\//.test(target) || !WINDOWS_APPS_CODEX_TARGET_PATTERN.test(target)
      ) return null;
      return candidate;
    }
    if (!info.isFile() || !/\.exe$/i.test(candidate)) return null;
    return await (options?.windowsRealpath ?? realpath)(candidate);
  } catch {
    return null;
  }
}

async function detect(options?: CodexAppDetectionOptions): Promise<CodexAppDetectionResult> {
  const home = options?.homeDir ?? homedir();
  const candidates = options?.appPaths ?? defaultCodexWindowsCandidates(home, options?.env ?? process.env);
  for (const candidate of candidates) {
    const verified = await inspectWindowsCodexExe(candidate, options);
    if (verified) return { installed: true, appPath: verified };
  }
  return { installed: false };
}

async function verifyForLaunch(appPath: string, options?: CodexAppDetectionOptions): Promise<CodexVerifiedApp | null> {
  const verified = await inspectWindowsCodexExe(appPath, options);
  return verified ? { appPath: verified } : null;
}

async function launchUri(
  uri: string,
  app: CodexVerifiedApp,
  options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn },
): Promise<void> {
  await (options?.spawnDetached ?? spawnDetachedFixed)(app.appPath, ["--single-argument", uri], { platform: "win32" });
}

async function launchFallback(
  app: CodexVerifiedApp,
  vaultPath: string,
  options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn },
): Promise<void> {
  await (options?.spawnDetached ?? spawnDetachedFixed)(app.appPath, [vaultPath], { platform: "win32" });
}

export const codexWin32Driver: CodexPlatformDriver = {
  detect,
  verifyForLaunch,
  launchUri,
  launchFallback,
  normalizeStoredCwd: (cwd) => stripSafeWindowsExtendedPrefix(cwd, "win32"),
  matchesStoredCwd: (cwd, canonicalVaultRoot) =>
    normalizeComparePath(cwd, "win32") === normalizeComparePath(canonicalVaultRoot, "win32"),
  exactCwdValues: (canonicalVaultRoot) => [canonicalVaultRoot, `\\\\?\\${canonicalVaultRoot}`],
};
