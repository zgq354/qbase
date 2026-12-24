import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import { rejectLinks } from "../../vault/pinned-root.js";
import {
  isUnsafeRemoteOrRelativePath,
  launchObsidianUri,
  normalizeComparePath,
  normalizePlatform,
  OBSIDIAN_VAULT_ID_PATTERN,
  pathAccessible,
  reverifyVaultDirectory,
} from "./primitives.js";
import type {
  AppConnector,
  ConnectorPlatform,
  ConnectorProbeContext,
  ConnectorProbeDetailedResult,
  ObsidianDetectionOptions,
  ObsidianDetectionResult,
  VerifiedVaultContext,
} from "./types.js";

export const MAX_OBSIDIAN_CONFIG_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_OBSIDIAN_VAULT_ENTRIES = 512;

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
    if (cfgInfo.size > MAX_OBSIDIAN_CONFIG_BYTES) {
      configExists = true;
      return { configExists, entries };
    }
    const raw = await readFile(configPath, "utf8");
    configExists = true;
    const parsed = JSON.parse(raw) as { vaults?: Record<string, { path?: unknown }> } | null;
    if (parsed && typeof parsed === "object" && parsed.vaults && typeof parsed.vaults === "object") {
      let scanned = 0;
      for (const [id, entry] of Object.entries(parsed.vaults)) {
        if (scanned >= MAX_OBSIDIAN_VAULT_ENTRIES) break;
        scanned++;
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

async function validateObsidianCandidateVault(
  vaultPath: string,
  platform: ConnectorPlatform,
  requireMarker: boolean,
): Promise<string | null> {
  if (isUnsafeRemoteOrRelativePath(vaultPath, platform)) return null;
  try {
    await rejectLinks(vaultPath);
    const info = await lstat(vaultPath);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const canonical = await realpath(vaultPath);
    if (canonical !== resolve(vaultPath)) return null;
    if (requireMarker) {
      const markerInfo = await lstat(join(canonical, ".obsidian"));
      if (markerInfo.isSymbolicLink() || !markerInfo.isDirectory()) return null;
    }
    return canonical;
  } catch {
    return null;
  }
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
    const entryCanonical = await validateObsidianCandidateVault(vaultPath, platform, false);
    if (!entryCanonical) continue;
    const entryStat = await stat(entryCanonical, { bigint: true }).catch(() => null);
    const sameIdentity =
      targetStat && entryStat && targetStat.ino !== 0n && entryStat.ino !== 0n
        ? entryStat.dev === targetStat.dev && entryStat.ino === targetStat.ino
        : normalizeComparePath(entryCanonical, platform) === targetNorm;
    if (sameIdentity) {
      return { state: "registered", vaultId: id };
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

/**
 * Batch-check whether multiple canonical vault roots are registered in Obsidian,
 * reading and verifying obsidian.json at most once for the entire batch.
 */
export async function detectObsidianVaultsBatch(
  canonicalVaultRoots: readonly string[],
  options?: ObsidianDetectionOptions,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  for (const root of canonicalVaultRoots) {
    result.set(root, false);
  }
  if (canonicalVaultRoots.length === 0) {
    return result;
  }

  const platform = options?.platform ?? normalizePlatform();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const defaults = defaultObsidianPaths(platform, home, env);
  const configPath = options?.configPath ?? defaults.configPath;

  const { entries } = await readVerifiedObsidianConfig(configPath);
  if (entries.length === 0) {
    return result;
  }

  const registeredDevIno = new Set<string>();
  const registeredFallbackPaths = new Set<string>();
  const registeredAllPaths = new Set<string>();

  for (const { path: vaultPath } of entries) {
    const entryCanonical = await validateObsidianCandidateVault(vaultPath, platform, false);
    if (!entryCanonical) continue;
    const normPath = normalizeComparePath(entryCanonical, platform);
    registeredAllPaths.add(normPath);
    const entryStat = await stat(entryCanonical, { bigint: true }).catch(() => null);
    if (entryStat && entryStat.ino !== 0n) {
      registeredDevIno.add(`${entryStat.dev}:${entryStat.ino}`);
    } else {
      registeredFallbackPaths.add(normPath);
    }
  }

  await Promise.all(
    canonicalVaultRoots.map(async (root) => {
      const targetNorm = normalizeComparePath(root, platform);
      const targetStat = await stat(root, { bigint: true }).catch(() => null);
      if (targetStat && targetStat.ino !== 0n) {
        if (
          registeredDevIno.has(`${targetStat.dev}:${targetStat.ino}`) ||
          registeredFallbackPaths.has(targetNorm)
        ) {
          result.set(root, true);
        }
        return;
      }
      if (registeredAllPaths.has(targetNorm)) {
        result.set(root, true);
      }
    }),
  );

  return result;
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
    const canonical = await validateObsidianCandidateVault(vaultPath, platform, true);
    if (!canonical) continue;
    const fsStat = await stat(canonical, { bigint: true }).catch(() => null);
    const identityKey =
      fsStat && fsStat.ino !== 0n ? `${fsStat.dev}:${fsStat.ino}` : normalizeComparePath(canonical, platform);
    if (seen.has(identityKey)) continue;
    seen.add(identityKey);
    vaults.push({ name: basename(canonical) || canonical, path: canonical });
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

async function probeObsidianDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult> {
  const obsidianOpts: ObsidianDetectionOptions = ctx.obsidian ?? {
    platform: ctx.platform,
    homeDir: ctx.homeDir,
    env: ctx.env,
  };
  const info = await listLocalObsidianVaults(obsidianOpts);
  const status: ExternalAppConnectorStatus = info.installed
    ? {
        id: "obsidian",
        kind: "editor",
        label: "Obsidian",
        detected: true,
        state: "ready",
        capabilities: ["open_vault"],
        ...(info.vaults.length > 0 ? { detail: `${info.vaults.length} 个本地库` } : {}),
      }
    : {
        id: "obsidian",
        kind: "editor",
        label: "Obsidian",
        detected: false,
        state: "not_installed",
        capabilities: [],
      };
  return {
    status,
    details: {
      obsidian: { installed: info.installed, vaultCount: info.vaults.length },
    },
  };
}

export const obsidianConnector: AppConnector = {
  id: "obsidian",
  kind: "editor",
  label: "Obsidian",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    return (await probeObsidianDetailed(ctx)).status;
  },

  probeDetailed: probeObsidianDetailed,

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
    await reverifyVaultDirectory(vaultCtx);
    const uri = `obsidian://open?vault=${detected.vaultId}`;
    if (ctx.launchUri) {
      await ctx.launchUri(uri);
      return;
    }
    await launchObsidianUri(uri, vaultCtx.platform, ctx.env, ctx.spawnDetached);
  },
};
