import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import { rejectLinks } from "../pinned-root.js";
import {
  isUnsafeRemoteOrRelativePath,
  launchObsidianUri,
  normalizeComparePath,
  normalizePlatform,
  OBSIDIAN_VAULT_ID_PATTERN,
  pathAccessible,
} from "./primitives.js";
import type {
  AppConnector,
  ConnectorPlatform,
  ConnectorProbeContext,
  ObsidianDetectionOptions,
  ObsidianDetectionResult,
  VerifiedVaultContext,
} from "./types.js";

export class ObsidianVaultNotRegisteredError extends Error {
  constructor(message = "Current vault is not registered in Obsidian") {
    super(message);
    this.name = "ObsidianVaultNotRegisteredError";
  }
}

export function defaultObsidianPaths(
  platform: ConnectorPlatform,
  home: string,
  env: NodeJS.ProcessEnv,
): { configPath: string; appPaths: string[] } {
  if (platform === "darwin") {
    return {
      configPath: join(home, "Library", "Application Support", "obsidian", "obsidian.json"),
      appPaths: ["/Applications/Obsidian.app", join(home, "Applications", "Obsidian.app")],
    };
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return {
      configPath: join(appData, "obsidian", "obsidian.json"),
      appPaths: [
        join(localAppData, "Programs", "Obsidian", "Obsidian.exe"),
        join(localAppData, "Obsidian", "Obsidian.exe"),
      ],
    };
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return {
    configPath: join(xdgConfig, "obsidian", "obsidian.json"),
    appPaths: [
      "/usr/bin/obsidian",
      "/usr/local/bin/obsidian",
      "/snap/bin/obsidian",
      "/usr/share/applications/obsidian.desktop",
      join(xdgData, "applications", "obsidian.desktop"),
      "/var/lib/flatpak/exports/bin/md.obsidian.Obsidian",
      join(xdgData, "flatpak", "exports", "bin", "md.obsidian.Obsidian"),
    ],
  };
}

interface ObsidianConfigReadResult {
  configExists: boolean;
  entries: Array<{ id: string; path: string }>;
}

async function readVerifiedObsidianConfig(configPath: string): Promise<ObsidianConfigReadResult> {
  let configExists = false;
  const entries: Array<{ id: string; path: string }> = [];

  try {
    await rejectLinks(configPath);
    const cfgInfo = await lstat(configPath);
    if (!cfgInfo.isFile() || cfgInfo.isSymbolicLink()) {
      throw Object.assign(new Error("Invalid obsidian.json"), { code: "EINVAL" });
    }
    const raw = await readFile(configPath, "utf8");
    configExists = true;
    const parsed = JSON.parse(raw) as { vaults?: Record<string, { path?: unknown }> } | null;
    if (parsed && typeof parsed === "object" && parsed.vaults && typeof parsed.vaults === "object") {
      for (const [id, entry] of Object.entries(parsed.vaults)) {
        if (!OBSIDIAN_VAULT_ID_PATTERN.test(id)) continue;
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") continue;
        if (!entry.path || entry.path.includes("\0")) continue;
        entries.push({ id, path: entry.path });
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && code !== "ENOENT" && code !== "ENOTDIR" && code !== "LINKED_PATH" && code !== "EINVAL") {
      configExists = await pathAccessible(configPath);
    }
  }

  return { configExists, entries };
}

export async function detectObsidianVault(
  canonicalVaultRoot: string,
  options?: ObsidianDetectionOptions,
): Promise<ObsidianDetectionResult> {
  const platform = options?.platform ?? normalizePlatform();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const defaults = defaultObsidianPaths(platform, home, env);
  const configPath = options?.configPath ?? defaults.configPath;
  const appPaths = options?.appPaths ?? defaults.appPaths;

  const targetNorm = normalizeComparePath(canonicalVaultRoot, platform);
  const targetStat = await stat(canonicalVaultRoot, { bigint: true }).catch(() => null);
  const { configExists, entries } = await readVerifiedObsidianConfig(configPath);

  for (const { id, path: vaultPath } of entries) {
    try {
      const entryCanonical = await realpath(vaultPath);
      const entryStat = await stat(entryCanonical, { bigint: true }).catch(() => null);
      const sameIdentity =
        targetStat && entryStat && targetStat.ino !== 0n && entryStat.ino !== 0n
          ? entryStat.dev === targetStat.dev && entryStat.ino === targetStat.ino
          : normalizeComparePath(entryCanonical, platform) === targetNorm;
      if (sameIdentity) {
        return { state: "registered", vaultId: id };
      }
    } catch {
      // Entry path missing or inaccessible; ignore and continue checking other vaults.
    }
  }

  if (configExists) {
    return { state: "installed_unregistered" };
  }

  for (const appPath of appPaths) {
    if (await pathAccessible(appPath)) {
      return { state: "installed_unregistered" };
    }
  }

  return { state: "not_installed" };
}

export async function listLocalObsidianVaults(
  options?: ObsidianDetectionOptions,
): Promise<{ installed: boolean; vaults: Array<{ name: string; path: string }> }> {
  const platform = options?.platform ?? normalizePlatform();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const defaults = defaultObsidianPaths(platform, home, env);
  const configPath = options?.configPath ?? defaults.configPath;
  const appPaths = options?.appPaths ?? defaults.appPaths;

  const { configExists, entries } = await readVerifiedObsidianConfig(configPath);
  const vaults: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();

  for (const { path: vaultPath } of entries) {
    if (isUnsafeRemoteOrRelativePath(vaultPath, platform)) continue;
    try {
      await rejectLinks(vaultPath);
      const info = await lstat(vaultPath);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      const canonical = await realpath(vaultPath);
      if (canonical !== resolve(vaultPath)) continue;
      const markerInfo = await lstat(join(canonical, ".obsidian"));
      if (markerInfo.isSymbolicLink() || !markerInfo.isDirectory()) continue;
      const fsStat = await stat(canonical, { bigint: true }).catch(() => null);
      const identityKey =
        fsStat && fsStat.ino !== 0n ? `${fsStat.dev}:${fsStat.ino}` : normalizeComparePath(canonical, platform);
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      vaults.push({ name: basename(canonical) || canonical, path: canonical });
    } catch {
      // Skip missing, linked, non-Obsidian, or inaccessible entries.
    }
  }

  let installed = configExists;
  if (!installed) {
    for (const appPath of appPaths) {
      if (await pathAccessible(appPath)) {
        installed = true;
        break;
      }
    }
  }

  vaults.sort((a, b) => a.name.localeCompare(b.name));
  return { installed, vaults };
}

export const obsidianConnector: AppConnector = {
  id: "obsidian",
  kind: "editor",
  label: "Obsidian",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    const obsidianOpts: ObsidianDetectionOptions = ctx.obsidian ?? {
      platform: ctx.platform,
      homeDir: ctx.homeDir,
      env: ctx.env,
    };
    const info = await listLocalObsidianVaults(obsidianOpts);
    if (!info.installed) {
      return {
        id: "obsidian",
        kind: "editor",
        label: "Obsidian",
        detected: false,
        state: "not_installed",
        capabilities: [],
      };
    }
    return {
      id: "obsidian",
      kind: "editor",
      label: "Obsidian",
      detected: true,
      state: "ready",
      capabilities: ["open_vault"],
      ...(info.vaults.length > 0 ? { detail: `${info.vaults.length} 个本地库` } : {}),
    };
  },

  async openVault(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void> {
    const obsidianOpts: ObsidianDetectionOptions = ctx.obsidian ?? {
      platform: vaultCtx.platform,
      homeDir: ctx.homeDir,
      env: ctx.env,
    };
    const detected = await detectObsidianVault(vaultCtx.vaultRoot, obsidianOpts);
    if (detected.state !== "registered" || !detected.vaultId || !OBSIDIAN_VAULT_ID_PATTERN.test(detected.vaultId)) {
      throw new ObsidianVaultNotRegisteredError();
    }
    const uri = `obsidian://open?vault=${detected.vaultId}`;
    if (ctx.launchUri) {
      await ctx.launchUri(uri);
      return;
    }
    await launchObsidianUri(uri, vaultCtx.platform, ctx.env, ctx.spawnDetached);
  },
};
