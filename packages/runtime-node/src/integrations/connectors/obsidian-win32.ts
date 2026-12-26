import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { rejectLinks } from "../../vault/pinned-root.js";
import { isUnsafeRemoteOrRelativePath, resolveOptionalProgramFiles, resolveSystemExecutable, resolveValidatedSystemRoot, spawnDetachedFixed } from "./primitives.js";
import type { ObsidianLaunchOptions, ObsidianPlatformDriver } from "./types.js";

const run = promisify(execFile);
export function defaultObsidianWin32Paths(home: string, env: NodeJS.ProcessEnv = process.env) {
  const appData = env.APPDATA?.trim() || win32.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
  const appPaths = [win32.join(localAppData, "Programs", "Obsidian", "Obsidian.exe"), win32.join(localAppData, "Obsidian", "Obsidian.exe")];
  const programFiles = resolveOptionalProgramFiles(env);
  if (programFiles) appPaths.push(win32.join(programFiles, "Obsidian", "Obsidian.exe"));
  return { configPath: join(appData, "obsidian", "obsidian.json"), appPaths: [...new Set(appPaths)] };
}

export async function inspectWindowsObsidianExe(
  candidate: string,
  options?: Pick<ObsidianLaunchOptions, "windowsLstat" | "windowsRealpath" | "windowsRejectLinks">,
): Promise<string | null> {
  if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "win32") || !/\.exe$/i.test(candidate)) return null;
  try {
    await (options?.windowsRejectLinks ?? rejectLinks)(candidate);
    const info = await (options?.windowsLstat ?? lstat)(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return await (options?.windowsRealpath ?? realpath)(candidate);
  } catch { return null; }
}

export async function isObsidianRunningWin32(env: NodeJS.ProcessEnv = process.env) {
  const exe = join(resolveValidatedSystemRoot(env), "System32", "tasklist.exe");
  const { stdout } = await run(exe, ["/FI", "IMAGENAME eq Obsidian.exe", "/FO", "CSV", "/NH"], { timeout: 2500, maxBuffer: 256 * 1024, windowsHide: true, shell: false });
  if (!stdout.trim()) throw Error("Unable to determine Obsidian process state");
  return /^\s*"Obsidian\.exe",/im.test(stdout);
}

export async function launchObsidianUriWin32(uri: string, options?: ObsidianLaunchOptions & { env?: NodeJS.ProcessEnv; spawnDetached?: import("./types.js").SpawnDetachedFn }) {
  const env = options?.env ?? process.env;
  const candidates = options?.appPaths ?? defaultObsidianWin32Paths(options?.homeDir ?? homedir(), env).appPaths;
  const spawnFn = options?.spawnDetached ?? spawnDetachedFixed;
  for (const candidate of candidates) {
    const verifiedExe = await inspectWindowsObsidianExe(candidate, options);
    if (verifiedExe) {
      await spawnFn(verifiedExe, [uri], { platform: "win32", ignoreExitCodeOnWin32: false });
      return;
    }
  }
  await spawnFn(resolveSystemExecutable("rundll32", env), ["url.dll,FileProtocolHandler", uri], { platform: "win32", cwd: resolveValidatedSystemRoot(env) });
}

export const obsidianWin32Driver: ObsidianPlatformDriver = {
  defaultPaths: defaultObsidianWin32Paths,
  isRunning: isObsidianRunningWin32,
  launchUri: launchObsidianUriWin32,
};
