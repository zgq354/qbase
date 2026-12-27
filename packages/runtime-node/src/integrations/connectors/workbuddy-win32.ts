import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { rejectLinks } from "../../vault/pinned-root.js";
import { isUnsafeRemoteOrRelativePath, resolveOptionalProgramFiles, spawnDetachedFixed, stripSafeWindowsExtendedPrefix } from "./primitives.js";
import type { WorkBuddyAppDetectionOptions, WorkBuddyAppDetectionResult, WorkBuddyPlatformDriver } from "./types.js";

export function defaultWorkBuddyWindowsCandidates(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
  const candidates = [win32.join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe"), win32.join(localAppData, "WorkBuddy", "WorkBuddy.exe")];
  const programFiles = resolveOptionalProgramFiles(env);
  if (programFiles) candidates.push(win32.join(programFiles, "WorkBuddy", "WorkBuddy.exe"));
  return [...new Set(candidates)];
}

export async function inspectWindowsWorkBuddyExe(candidate: string): Promise<string | null> {
  if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "win32") || !/\.exe$/i.test(candidate)) return null;
  try {
    await rejectLinks(candidate);
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return await realpath(candidate);
  } catch { return null; }
}

async function detect(options?: WorkBuddyAppDetectionOptions): Promise<WorkBuddyAppDetectionResult> {
  const home = options?.homeDir ?? homedir();
  for (const candidate of options?.appPaths ?? defaultWorkBuddyWindowsCandidates(home, options?.env ?? process.env)) {
    const appPath = await inspectWindowsWorkBuddyExe(candidate);
    if (appPath) return { installed: true, appPath };
  }
  return { installed: false };
}

async function verifyForLaunch(appPath: string) {
  const verified = await inspectWindowsWorkBuddyExe(appPath);
  return verified ? { appPath: verified } : null;
}

async function launchUri(uri: string, app: { appPath: string }, options?: WorkBuddyAppDetectionOptions & { spawnDetached?: import("./types.js").SpawnDetachedFn }) {
  await (options?.spawnDetached ?? spawnDetachedFixed)(app.appPath, [uri], { platform: "win32", ignoreExitCodeOnWin32: false });
}

export const workbuddyWin32Driver: WorkBuddyPlatformDriver = {
  detect,
  verifyForLaunch,
  launchUri,
  normalizeStoredCwd: (cwd) => stripSafeWindowsExtendedPrefix(cwd, "win32"),
  exactCwdValues: (canonicalVaultRoot) => [...new Set([canonicalVaultRoot, `\\\\?\\${canonicalVaultRoot}`, canonicalVaultRoot.replace(/\\/g, "/")])],
};
