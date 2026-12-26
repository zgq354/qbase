import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { promisify } from "node:util";
import { mkdir, open, rename, unlink, lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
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
  resolveValidatedSystemRoot,
  resolveOptionalProgramFiles,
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
    const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local");
    const appPaths = [
      win32.join(localAppData, "Programs", "Obsidian", "Obsidian.exe"),
      win32.join(localAppData, "Obsidian", "Obsidian.exe"),
    ];
    const programFiles = resolveOptionalProgramFiles(env);
    if (programFiles) appPaths.push(win32.join(programFiles, "Obsidian", "Obsidian.exe"));
    return {
      configPath: join(appData, "obsidian", "obsidian.json"),
      appPaths: [...new Set(appPaths)],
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

function configEntries(vaults: Record<string, unknown>) {
  const entries: ObsidianConfigReadResult["entries"] = [];
  for (const [id, entry] of Object.entries(vaults).slice(0, MAX_OBSIDIAN_VAULT_ENTRIES)) {
    if (!OBSIDIAN_VAULT_ID_PATTERN.test(id) || !isRecord(entry)) continue;
    if (typeof entry.path !== "string" || !entry.path || entry.path.includes("\0")) continue;
    entries.push({ id, path: entry.path });
  }
  return entries;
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
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && isRecord(parsed.vaults)) return { configExists, entries: configEntries(parsed.vaults) };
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

  return matchObsidianVault(canonicalVaultRoot, platform, appPaths, await readVerifiedObsidianConfig(configPath));
}

async function matchObsidianVault(
  canonicalVaultRoot: string,
  platform: ConnectorPlatform,
  appPaths: string[],
  { configExists, entries }: ObsidianConfigReadResult,
): Promise<ObsidianDetectionResult> {
  const targetNorm = normalizeComparePath(canonicalVaultRoot, platform);
  const targetStat = await stat(canonicalVaultRoot, { bigint: true }).catch(() => null);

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

export type ObsidianRegistration = {
  status: "registered" | "already_registered" | "obsidian_running";
  opened: boolean;
};

async function obsidianRunning(ctx: ConnectorProbeContext) {
  if (ctx.isObsidianRunningFn) return ctx.isObsidianRunningFn();
  const run = promisify(execFile);
  const options = { timeout: 2500, maxBuffer: 256 * 1024, windowsHide: true, shell: false } as const;
  if (ctx.platform === "win32") {
    const exe = join(resolveValidatedSystemRoot(ctx.env), "System32", "tasklist.exe");
    const { stdout } = await run(exe, ["/FI", "IMAGENAME eq Obsidian.exe", "/FO", "CSV", "/NH"], options);
    if (!stdout.trim()) throw Error("Unable to determine Obsidian process state");
    return /^\s*"Obsidian\.exe",/im.test(stdout);
  }
  try {
    await run("/usr/bin/pgrep", ["-x", ctx.platform === "darwin" ? "Obsidian" : "obsidian"], options);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

function sameRevision(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

// Unlike discovery, a write must never interpret a corrupt or inaccessible file as empty.
async function readRegistrationFile(path: string) {
  await rejectLinks(path);
  const info = await lstat(path, { bigint: true }).catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (!info) return null;
  if (!info.isFile() || info.size > MAX_OBSIDIAN_CONFIG_BYTES) throw Error("Unsafe Obsidian config");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat({ bigint: true });
    if (!current.isFile() || !sameRevision(current, info)) throw Error("Obsidian config changed");
    const size = Number(info.size);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const latest = await lstat(path, { bigint: true });
    if (offset !== size || !latest.isFile() || !sameRevision(latest, info)) throw Error("Obsidian config changed");
    return { info, bytes: bytes.subarray(0, offset) };
  } finally {
    await file.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// All vaults share one application config. Serialize read-modify-rename across HTTP requests.
let registrationQueue = Promise.resolve();
export function registerObsidianVault(
  vaultCtx: VerifiedVaultContext,
  ctx: ConnectorProbeContext,
  options?: { open?: boolean },
): Promise<ObsidianRegistration> {
  const task = registrationQueue.then(() => register(vaultCtx, ctx, options?.open !== false));
  registrationQueue = task.then(() => {}, () => {});
  return task;
}

async function register(
  vaultCtx: VerifiedVaultContext,
  ctx: ConnectorProbeContext,
  launch: boolean,
): Promise<ObsidianRegistration> {
  await reverifyVaultDirectory(vaultCtx);
  const defaults = defaultObsidianPaths(ctx.platform, ctx.homeDir, ctx.env);
  const path = ctx.obsidian?.configPath ?? defaults.configPath;
  const parent = dirname(path);
  if (isUnsafeRemoteOrRelativePath(path, ctx.platform) || resolve(path) !== path) throw Error("Invalid config path");
  const original = await readRegistrationFile(path);
  const config: unknown = original === null
    ? {}
    : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original.bytes));
  if (!isRecord(config)) throw Error("Invalid Obsidian config");
  const vaults = config.vaults === undefined ? {} : config.vaults;
  if (!isRecord(vaults)) throw Error("Invalid Obsidian vaults");
  const finish = async (status: "registered" | "already_registered", id: string) => {
    if (!launch) return { status, opened: false };
    const uri = `obsidian://open?vault=${id}`;
    try {
      await reverifyVaultDirectory(vaultCtx);
      if (ctx.launchUri) await ctx.launchUri(uri);
      else await launchObsidianUri(uri, ctx.platform, ctx.env, ctx.spawnDetached);
      return { status, opened: true };
    } catch {
      return { status, opened: false };
    }
  };
  const detected = await matchObsidianVault(
    vaultCtx.vaultRoot, ctx.platform, ctx.obsidian?.appPaths ?? defaults.appPaths,
    { configExists: original !== null, entries: configEntries(vaults) },
  );
  if (detected.vaultId) return finish("already_registered", detected.vaultId);
  if (detected.state === "not_installed") throw Error("Obsidian not installed");
  const running = { status: "obsidian_running", opened: false } as const;
  if (await obsidianRunning(ctx)) return running;
  if (Object.keys(vaults).length >= MAX_OBSIDIAN_VAULT_ENTRIES) throw Error("Too many Obsidian vaults");
  let id: string;
  do { id = randomBytes(8).toString("hex"); } while (Object.hasOwn(vaults, id));
  vaults[id] = { path: vaultCtx.vaultRoot, ts: Date.now() };
  config.vaults = vaults;
  const content = JSON.stringify(config);
  if (Buffer.byteLength(content) > MAX_OBSIDIAN_CONFIG_BYTES) throw Error("Oversized Obsidian config");

  await rejectLinks(parent);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await obsidianRunning(ctx)) return running;
  await reverifyVaultDirectory(vaultCtx);
  await rejectLinks(parent);
  const temp = join(parent, `.obsidian-${randomBytes(12).toString("hex")}.tmp`);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
  const file = await open(temp, flags, 0o600);
  try {
    let created: BigIntStats;
    try {
      created = await file.stat({ bigint: true });
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    const current = await readRegistrationFile(path);
    const unchanged = original && current
      ? sameRevision(original.info, current.info) && original.bytes.equals(current.bytes)
      : original === current;
    if (!unchanged) throw Error("Obsidian config changed");
    const staged = await lstat(temp, { bigint: true });
    if (!staged.isFile() || staged.dev !== created.dev || staged.ino !== created.ino) {
      throw Error("Obsidian temporary file changed");
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(err => {
      if (err.code !== "ENOENT") throw err;
    });
    throw error;
  }
  return finish("registered", id);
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
