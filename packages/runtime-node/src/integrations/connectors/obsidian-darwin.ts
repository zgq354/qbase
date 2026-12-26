import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { resolveSystemExecutable, spawnDetachedFixed } from "./primitives.js";
import type { ObsidianPlatformDriver } from "./types.js";

const run = promisify(execFile);
export function defaultObsidianDarwinPaths(home: string) {
  return { configPath: join(home, "Library", "Application Support", "obsidian", "obsidian.json"), appPaths: ["/Applications/Obsidian.app", join(home, "Applications", "Obsidian.app")] };
}
export async function isObsidianRunningDarwin() {
  try { await run("/usr/bin/pgrep", ["-x", "Obsidian"], { timeout: 2500, maxBuffer: 256 * 1024 }); return true; }
  catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; }
}
export async function launchObsidianUriDarwin(uri: string, options?: { env?: NodeJS.ProcessEnv; spawnDetached?: import("./types.js").SpawnDetachedFn }) {
  await (options?.spawnDetached ?? spawnDetachedFixed)(resolveSystemExecutable("open", options?.env), [uri], { platform: "darwin" });
}
export const obsidianDarwinDriver: ObsidianPlatformDriver = {
  defaultPaths: (home) => defaultObsidianDarwinPaths(home),
  isRunning: isObsidianRunningDarwin,
  launchUri: launchObsidianUriDarwin,
};
