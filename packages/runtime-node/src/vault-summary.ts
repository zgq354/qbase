import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, opendir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ObsidianVaultState, VaultSummary, VaultSummaryPlatform } from "@qbase/core/daemon-protocol";
import { formatDisplayPath, launchDirectoryOpener } from "./backup.js";
import { skillClientHomes } from "./distribution.js";
import { checkLocalPath, git, hasGitHead } from "./git.js";
import { checkDerived, pinnedRoot, rejectLinks } from "./pinned-root.js";
import { findQbaseRoot, loadConfig } from "./repo-fs.js";

export class ObsidianVaultNotRegisteredError extends Error {
  constructor(message = "Current vault is not registered in Obsidian") {
    super(message);
    this.name = "ObsidianVaultNotRegisteredError";
  }
}

export class CodexAppNotInstalledError extends Error {
  constructor(message = "Codex desktop app is not installed") {
    super(message);
    this.name = "CodexAppNotInstalledError";
  }
}

export const OBSIDIAN_VAULT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_SUMMARY_ENTRIES = 50_000;
const IGNORED_NOTE_DIRS = new Set([".git", ".qbase", ".obsidian", ".workbuddy", "node_modules"]);

export type VaultOpenTarget = "folder" | "obsidian" | "codex";

export interface CodexAppDetectionOptions {
  platform?: VaultSummaryPlatform;
  homeDir?: string;
  appPaths?: string[];
}

export interface ObsidianDetectionOptions {
  platform?: VaultSummaryPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  appPaths?: string[];
}

export interface ObsidianDetectionResult {
  state: ObsidianVaultState;
  vaultId?: string;
}

export interface SkillDetectionOptions {
  clientHomes?: Record<string, string>;
  sharedSkillsDir?: string;
}

export interface VaultSummaryOptions {
  maxEntries?: number;
  platform?: VaultSummaryPlatform;
  obsidian?: ObsidianDetectionOptions;
  skills?: SkillDetectionOptions;
}

export interface VaultOpenOptions {
  platform?: VaultSummaryPlatform;
  obsidian?: ObsidianDetectionOptions;
  codexApp?: CodexAppDetectionOptions;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
}

// Optional test-only runtime hooks for loopback integration tests.
let openHooks: {
  obsidian?: ObsidianDetectionOptions;
  codexApp?: CodexAppDetectionOptions;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
} | null = null;

export function setVaultOpenHooksForTest(
  hooks: {
    obsidian?: ObsidianDetectionOptions;
    codexApp?: CodexAppDetectionOptions;
    launchDirectory?: (dirPath: string) => Promise<void>;
    launchUri?: (uri: string) => Promise<void>;
    launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
  } | null,
): void {
  openHooks = hooks;
}

function normalizePlatform(platform: string = process.platform): VaultSummaryPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

function normalizeComparePath(p: string, platform: VaultSummaryPlatform): string {
  const trimmed = p.replace(/[\\/]+$/, "") || p;
  return platform === "darwin" || platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

async function pathAccessible(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function defaultObsidianPaths(
  platform: VaultSummaryPlatform,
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
  let configExists = false;

  try {
    const raw = await readFile(configPath, "utf8");
    configExists = true;
    const parsed = JSON.parse(raw) as { vaults?: Record<string, { path?: unknown }> } | null;
    if (parsed && typeof parsed === "object" && parsed.vaults && typeof parsed.vaults === "object") {
      for (const [id, entry] of Object.entries(parsed.vaults)) {
        if (!OBSIDIAN_VAULT_ID_PATTERN.test(id)) continue;
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") continue;
        const vaultPath = entry.path;
        if (!vaultPath || vaultPath.includes("\0")) continue;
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
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && code !== "ENOENT" && code !== "ENOTDIR") {
      configExists = await pathAccessible(configPath);
    }
    // Corrupt JSON or unreadable config degrades cleanly without throwing.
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

function isUnsafeRemoteOrRelativePath(raw: string): boolean {
  if (!raw || raw.includes("\0")) return true;
  if (/^\\\\/.test(raw) || /^\/\/[^/]/.test(raw)) return true;
  if (/^\\[?.]\\/.test(raw)) return true;
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(raw)) return true;
  return !isAbsolute(raw);
}

export async function listLocalObsidianVaults(
  options?: ObsidianDetectionOptions,
): Promise<{ installed: boolean; vaults: Array<{ name: string; path: string }> }> {
  const effective = options ?? openHooks?.obsidian;
  const platform = effective?.platform ?? normalizePlatform();
  const home = effective?.homeDir ?? homedir();
  const env = effective?.env ?? process.env;
  const defaults = defaultObsidianPaths(platform, home, env);
  const configPath = effective?.configPath ?? defaults.configPath;
  const appPaths = effective?.appPaths ?? defaults.appPaths;

  let configExists = false;
  const vaults: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();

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
        const vaultPath = entry.path;
        if (isUnsafeRemoteOrRelativePath(vaultPath)) continue;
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
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && code !== "ENOENT" && code !== "ENOTDIR" && code !== "LINKED_PATH" && code !== "EINVAL") {
      configExists = await pathAccessible(configPath);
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

const CODEX_BUNDLE_ID_PATTERN = /<key>CFBundleIdentifier<\/key>\s*<string>\s*com\.openai\.codex(?:\.[^<\s]+)?\s*<\/string>/i;

async function isValidMacOsCodexBundle(bundlePath: string): Promise<boolean> {
  if (!bundlePath.endsWith(".app")) return false;
  await rejectLinks(bundlePath);
  const info = await lstat(bundlePath);
  if (info.isSymbolicLink() || !info.isDirectory()) return false;

  const plistPath = join(bundlePath, "Contents", "Info.plist");
  await rejectLinks(plistPath);
  const plistInfo = await lstat(plistPath);
  if (plistInfo.isSymbolicLink() || !plistInfo.isFile()) return false;
  const plistRaw = await readFile(plistPath, "utf8");
  if (!CODEX_BUNDLE_ID_PATTERN.test(plistRaw)) return false;

  const macosDir = join(bundlePath, "Contents", "MacOS");
  await rejectLinks(macosDir);
  const macosInfo = await lstat(macosDir);
  if (macosInfo.isSymbolicLink() || !macosInfo.isDirectory()) return false;
  const entries = await readdir(macosDir);
  for (const name of entries) {
    const exePath = join(macosDir, name);
    try {
      const exeInfo = await lstat(exePath);
      if (!exeInfo.isSymbolicLink() && exeInfo.isFile()) {
        await access(exePath, constants.X_OK);
        return true;
      }
    } catch {
      // Continue checking executables under Contents/MacOS
    }
  }
  return false;
}

export async function detectCodexApp(
  options?: CodexAppDetectionOptions,
): Promise<{ installed: boolean; appPath?: string }> {
  const effective = options ?? openHooks?.codexApp;
  const platform = effective?.platform ?? normalizePlatform();
  const home = effective?.homeDir ?? homedir();
  const candidates =
    effective?.appPaths ??
    (platform === "darwin" ? ["/Applications/Codex.app", join(home, "Applications", "Codex.app")] : []);

  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate)) continue;
    try {
      if (platform === "darwin") {
        if (await isValidMacOsCodexBundle(candidate)) {
          return { installed: true, appPath: await realpath(candidate) };
        }
      }
    } catch {
      // Not present or invalid bundle at this candidate path.
    }
  }
  return { installed: false };
}

async function launchCodexApp(
  appPath: string,
  vaultPath: string,
  platform: VaultSummaryPlatform = normalizePlatform(),
): Promise<void> {
  if (platform !== "darwin") {
    throw new CodexAppNotInstalledError("Codex desktop app launch is only supported on macOS");
  }
  // Revalidate immediately before launch.
  const rechecked = await detectCodexApp({ platform, appPaths: [appPath] });
  if (!rechecked.installed || !rechecked.appPath) {
    throw new CodexAppNotInstalledError();
  }
  await new Promise<void>((resolveOp, rejectOp) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectOp(err);
      else resolveOp();
    };
    const child = spawn("/usr/bin/open", ["-a", rechecked.appPath!, vaultPath], {
      stdio: "ignore",
      detached: true,
    });
    child.once("error", (err) => done(err));
    child.once("exit", (code, signal) => {
      if (code === 0) return done();
      done(new Error(`Codex opener exited with code=${code ?? "null"}, signal=${signal ?? "null"}`));
    });
    const timer = setTimeout(() => {
      child.unref();
      done();
    }, 1500);
    timer.unref?.();
  });
}

export async function detectInstalledSkills(
  options?: SkillDetectionOptions,
): Promise<{ installedCount: number; installedClients: string[] }> {
  const clientHomes = options?.clientHomes ?? skillClientHomes();
  const sharedSkillsDir = options?.sharedSkillsDir ?? join(homedir(), ".agents", "skills");

  const candidates: Array<{ name: string; skillFile: string }> = Object.entries(clientHomes).map(
    ([name, dir]) => ({ name, skillFile: join(dir, "skills", "qbase-vault", "SKILL.md") }),
  );
  candidates.push({ name: "agents", skillFile: join(sharedSkillsDir, "qbase-vault", "SKILL.md") });

  const installedClients: string[] = [];
  await Promise.all(
    candidates.map(async ({ name, skillFile }) => {
      try {
        const info = await stat(skillFile);
        if (info.isFile()) {
          await access(skillFile, constants.R_OK);
          installedClients.push(name);
        }
      } catch {
        // Not installed, points to a directory, or unreadable.
      }
    }),
  );

  installedClients.sort();
  return {
    installedCount: installedClients.length,
    installedClients,
  };
}

function normalizeRelDir(relDir: string): string {
  return relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function isTemporaryBlobName(name: string): boolean {
  return (
    name.startsWith(".") ||
    name.endsWith(".tmp") ||
    name.includes(".tmp-") ||
    name.endsWith(".part") ||
    name.endsWith("~")
  );
}

async function scanNotesBounded(
  repoRoot: string,
  blobsDirRel: string,
  maxEntries: number,
): Promise<{ count: number | null; truncated: boolean }> {
  const normalizedBlobs = normalizeRelDir(blobsDirRel);
  let visited = 0;
  let notes = 0;
  let truncated = false;
  let incomplete = false;

  async function walk(absDir: string, relPrefix: string): Promise<void> {
    if (truncated) return;
    let dir;
    try {
      dir = await opendir(absDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        incomplete = true;
      }
      return;
    }
    try {
      for await (const entry of dir) {
        if (visited >= maxEntries) {
          truncated = true;
          break;
        }
        visited++;
        if (entry.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (IGNORED_NOTE_DIRS.has(entry.name)) continue;
          if (normalizedBlobs && (rel === normalizedBlobs || rel.startsWith(`${normalizedBlobs}/`))) continue;
          const childAbs = join(absDir, entry.name);
          try {
            const childInfo = await lstat(childAbs);
            if (childInfo.isSymbolicLink() || !childInfo.isDirectory()) continue;
          } catch (err) {
            if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
              incomplete = true;
            }
            continue;
          }
          await walk(childAbs, rel);
          if (truncated) break;
        } else if (entry.isFile()) {
          if (entry.name.toLowerCase().endsWith(".md")) {
            notes++;
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        incomplete = true;
      }
    }
  }

  try {
    const info = await lstat(repoRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) return { count: null, truncated: false };
    await walk(repoRoot, "");
    return { count: incomplete ? null : notes, truncated };
  } catch {
    return { count: null, truncated: false };
  }
}

async function scanBlobsBounded(
  canonicalRoot: string,
  blobsDirRel: string,
  maxEntries: number,
): Promise<{ count: number | null; truncated: boolean }> {
  try {
    await checkDerived(canonicalRoot, blobsDirRel);
  } catch {
    return { count: null, truncated: false };
  }

  const blobsAbsDir = join(canonicalRoot, blobsDirRel);
  let visited = 0;
  let blobs = 0;
  let truncated = false;
  let incomplete = false;

  async function walk(absDir: string): Promise<void> {
    if (truncated) return;
    let dir;
    try {
      dir = await opendir(absDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        incomplete = true;
      }
      return;
    }
    try {
      for await (const entry of dir) {
        if (visited >= maxEntries) {
          truncated = true;
          break;
        }
        visited++;
        if (entry.isSymbolicLink()) continue;
        if (isTemporaryBlobName(entry.name)) continue;
        if (entry.isDirectory()) {
          const childAbs = join(absDir, entry.name);
          try {
            const childInfo = await lstat(childAbs);
            if (childInfo.isSymbolicLink() || !childInfo.isDirectory()) continue;
          } catch (err) {
            if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
              incomplete = true;
            }
            continue;
          }
          await walk(childAbs);
          if (truncated) break;
        } else if (entry.isFile()) {
          blobs++;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        incomplete = true;
      }
    }
  }

  try {
    const info = await lstat(blobsAbsDir);
    if (info.isSymbolicLink() || !info.isDirectory()) return { count: null, truncated: false };
    await walk(blobsAbsDir);
    return { count: incomplete ? null : blobs, truncated };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { count: 0, truncated: false };
    }
    return { count: null, truncated: false };
  }
}

async function readGitHistorySummary(
  repoRoot: string,
): Promise<{ firstSnapshotAt: string | null; snapshotCount: number }> {
  if (!(await hasGitHead(repoRoot))) {
    return { firstSnapshotAt: null, snapshotCount: 0 };
  }
  const [countRes, rootsRes] = await Promise.all([
    git(repoRoot, ["rev-list", "--count", "HEAD"]),
    git(repoRoot, ["rev-list", "--max-parents=0", "--format=%cI", "HEAD"]),
  ]);
  const parsedCount = Number.parseInt(countRes.stdout.trim(), 10);
  const snapshotCount = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  let earliestIso: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const rawLine of rootsRes.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("commit ")) continue;
    const ts = Date.parse(line);
    if (!Number.isNaN(ts) && ts < earliestMs) {
      earliestMs = ts;
      earliestIso = line;
    }
  }
  return { firstSnapshotAt: earliestIso, snapshotCount };
}

export async function runVaultSummary(cwd: string, options?: VaultSummaryOptions): Promise<VaultSummary> {
  const repoRoot = await findQbaseRoot(cwd);
  const canonicalRoot = await realpath(repoRoot);
  const config = await loadConfig(repoRoot);
  const maxEntries = options?.maxEntries ?? MAX_SUMMARY_ENTRIES;
  const platform = options?.platform ?? normalizePlatform();

  const [history, noteScan, blobScan, obsidian, skills] = await Promise.all([
    readGitHistorySummary(repoRoot),
    scanNotesBounded(canonicalRoot, config.assets.blobsDir, maxEntries),
    scanBlobsBounded(canonicalRoot, config.assets.blobsDir, maxEntries),
    detectObsidianVault(canonicalRoot, options?.obsidian ?? openHooks?.obsidian),
    detectInstalledSkills(options?.skills),
  ]);

  const truncated = noteScan.truncated || blobScan.truncated;
  return {
    folderName: basename(canonicalRoot) || canonicalRoot,
    displayPath: formatDisplayPath(canonicalRoot),
    canonicalPath: canonicalRoot,
    firstSnapshotAt: history.firstSnapshotAt,
    snapshotCount: history.snapshotCount,
    noteCount: noteScan.count,
    blobCount: blobScan.count,
    ...(truncated ? { truncated: true } : {}),
    ...(noteScan.truncated ? { notesTruncated: true } : {}),
    ...(blobScan.truncated ? { blobsTruncated: true } : {}),
    platform,
    obsidian: { state: obsidian.state },
    skills,
  };
}

export async function launchExternalUri(
  uri: string,
  platform: VaultSummaryPlatform = normalizePlatform(),
): Promise<void> {
  if (!uri.startsWith("obsidian://open?vault=") || uri.includes("\0")) {
    throw new Error("Unsupported external URI");
  }
  const vaultId = uri.slice("obsidian://open?vault=".length);
  if (!OBSIDIAN_VAULT_ID_PATTERN.test(vaultId)) {
    throw new Error("Invalid Obsidian vault identifier");
  }

  const systemRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
  const cmd =
    platform === "darwin"
      ? "open"
      : platform === "win32"
        ? join(systemRoot, "System32", "rundll32.exe")
        : "xdg-open";
  const args = platform === "win32" ? ["url.dll,FileProtocolHandler", uri] : [uri];

  await new Promise<void>((resolveOp, rejectOp) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectOp(err);
      else resolveOp();
    };
    const child = spawn(cmd, args, {
      stdio: "ignore",
      detached: true,
      ...(platform === "win32" ? { windowsHide: true, cwd: systemRoot } : {}),
    });
    child.once("error", (err) => done(err));
    child.once("exit", (code, signal) => {
      if (platform === "win32") return done();
      if (code === 0) return done();
      done(new Error(`URI opener exited with code=${code ?? "null"}, signal=${signal ?? "null"}`));
    });
    const timer = setTimeout(() => {
      child.unref();
      done();
    }, 1500);
    timer.unref?.();
  });
}

export async function runVaultOpen(
  cwd: string,
  target: VaultOpenTarget = "folder",
  options?: VaultOpenOptions,
): Promise<{ opened: true; target: VaultOpenTarget }> {
  if (target !== "folder" && target !== "obsidian" && target !== "codex") {
    throw new Error("Unsupported open target");
  }
  const repoRoot = await findQbaseRoot(cwd);
  checkLocalPath(repoRoot);
  if (pinnedRoot.getStore()) {
    if (resolve(repoRoot) !== repoRoot) throw new Error("Unsafe vault root");
    await rejectLinks(repoRoot);
  }
  const info = await lstat(repoRoot);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Vault directory is unavailable or invalid");
  }
  const canonical = await realpath(repoRoot);

  if (target === "folder") {
    const opener = options?.launchDirectory ?? openHooks?.launchDirectory ?? launchDirectoryOpener;
    await opener(canonical);
    return { opened: true, target: "folder" };
  }

  if (target === "codex") {
    const detected = await detectCodexApp(options?.codexApp ?? openHooks?.codexApp);
    if (!detected.installed || !detected.appPath) {
      throw new CodexAppNotInstalledError();
    }
    const codexOpener =
      options?.launchCodex ??
      openHooks?.launchCodex ??
      ((appPath: string, vaultPath: string) => launchCodexApp(appPath, vaultPath, options?.platform));
    await codexOpener(detected.appPath, canonical);
    return { opened: true, target: "codex" };
  }

  const detected = await detectObsidianVault(canonical, options?.obsidian ?? openHooks?.obsidian);
  if (detected.state !== "registered" || !detected.vaultId || !OBSIDIAN_VAULT_ID_PATTERN.test(detected.vaultId)) {
    throw new ObsidianVaultNotRegisteredError();
  }
  const uri = `obsidian://open?vault=${detected.vaultId}`;
  const uriOpener =
    options?.launchUri ?? openHooks?.launchUri ?? ((u: string) => launchExternalUri(u, options?.platform));
  await uriOpener(uri);
  return { opened: true, target: "obsidian" };
}
