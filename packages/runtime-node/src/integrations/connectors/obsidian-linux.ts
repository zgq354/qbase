import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { resolveSystemExecutable, spawnDetachedFixed } from "./primitives.js";
import type { ObsidianPlatformDriver } from "./types.js";

const run = promisify(execFile);
export function defaultObsidianLinuxPaths(home: string, env: NodeJS.ProcessEnv) {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return { configPath: join(xdgConfig, "obsidian", "obsidian.json"), appPaths: ["/usr/bin/obsidian", "/usr/local/bin/obsidian", "/snap/bin/obsidian", "/usr/share/applications/obsidian.desktop", join(xdgData, "applications", "obsidian.desktop"), "/var/lib/flatpak/exports/bin/md.obsidian.Obsidian", join(xdgData, "flatpak", "exports", "bin", "md.obsidian.Obsidian")] };
}
export async function isObsidianRunningLinux() {
  try { await run("/usr/bin/pgrep", ["-x", "obsidian"], { timeout: 2500, maxBuffer: 256 * 1024 }); return true; }
  catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; }
}
export async function launchObsidianUriLinux(uri: string, options?: { env?: NodeJS.ProcessEnv; spawnDetached?: import("./types.js").SpawnDetachedFn }) {
  await (options?.spawnDetached ?? spawnDetachedFixed)(resolveSystemExecutable("xdg-open", options?.env), [uri], { platform: "linux" });
}
export const obsidianLinuxDriver: ObsidianPlatformDriver = {
  defaultPaths: defaultObsidianLinuxPaths,
  isRunning: isObsidianRunningLinux,
  launchUri: launchObsidianUriLinux,
};
