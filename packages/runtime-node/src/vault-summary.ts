import { spawn } from "node:child_process";
import { access, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ObsidianVaultState, VaultSummary, VaultSummaryPlatform } from "@qbase/core/daemon-protocol";
import { formatDisplayPath, launchDirectoryOpener } from "./backup.js";
import { skillClientHomes } from "./distribution.js";
import { checkLocalPath, git, hasGitHead } from "./git.js";
import { pinnedRoot, rejectLinks } from "./pinned-root.js";
import { findQbaseRoot, loadConfig } from "./repo-fs.js";

export class ObsidianVaultNotRegisteredError extends Error {
  constructor(message = "Current vault is not registered in Obsidian") {
    super(message);
    this.name = "ObsidianVaultNotRegisteredError";
  }
}

export const OBSIDIAN_VAULT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_SUMMARY_ENTRIES = 50_000;
const IGNORED_NOTE_DIRS = new Set([".git", ".qbase", ".obsidian", ".workbuddy", "node_modules"]);

export type VaultOpenTarget = "folder" | "obsidian";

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
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
}

// Optional test-only runtime hooks for loopback integration tests.
let openHooks: {
  obsidian?: ObsidianDetectionOptions;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
} | null = null;

export function setVaultOpenHooksForTest(
  hooks: {
    obsidian?: ObsidianDetectionOptions;
    launchDirectory?: (dirPath: string) => Promise<void>;
    launchUri?: (uri: string) => Promise<void>;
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
  let configExists = false;

  try {
    const raw = await readFile(configPath, "utf8");
    configExists = true;
    const parsed = JSON.parse(raw) as { vaults?: Record<string, { path?: unknown }> } | null;
    if (parsed && typeof parsed === "object" && parsed.vaults && typeof parsed.vaults === "object") {
      for (const [id, entry] of Object.entries(parsed.vaults)) {
        if (!OBSIDIAN_VAULT_ID_PATTERN.test(id)) continue;
        if (!entry || typeof entry !== "object" || typeof entry.path !== "string") continue;
        const vaultPath = entry.path.trim();
        if (!vaultPath || vaultPath.includes("\0")) continue;
        try {
          const entryCanonical = await realpath(vaultPath);
          if (normalizeComparePath(entryCanonical, platform) === targetNorm) {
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
      // Permission error or unreadable existing file still indicates config presence.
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
        const info = await lstat(skillFile);
        if (info.isFile() || info.isSymbolicLink()) {
          // If it's a symlink, verify target is readable.
          await access(skillFile);
          installedClients.push(name);
        }
      } catch {
        // Not installed or unreadable.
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
  return name.startsWith(".") || name.endsWith(".tmp") || name.includes(".tmp-") || name.endsWith(".part") || name.endsWith("~");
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

  async function walk(absDir: string, relPrefix: string): Promise<void> {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true;
        return;
      }
      visited++;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_NOTE_DIRS.has(entry.name)) continue;
        if (normalizedBlobs && (rel === normalizedBlobs || rel.startsWith(`${normalizedBlobs}/`))) continue;
        await walk(join(absDir, entry.name), rel);
        if (truncated) return;
      } else if (entry.isFile()) {
        if (entry.name.toLowerCase().endsWith(".md")) {
          notes++;
        }
      }
    }
  }

  try {
    const info = await lstat(repoRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) return { count: null, truncated: false };
    await walk(repoRoot, "");
    return { count: notes, truncated };
  } catch {
    return { count: null, truncated: false };
  }
}

async function scanBlobsBounded(
  blobsAbsDir: string,
  maxEntries: number,
): Promise<{ count: number | null; truncated: boolean }> {
  let visited = 0;
  let blobs = 0;
  let truncated = false;

  async function walk(absDir: string): Promise<void> {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true;
        return;
      }
      visited++;
      if (entry.isSymbolicLink()) continue;
      if (isTemporaryBlobName(entry.name)) continue;
      if (entry.isDirectory()) {
        await walk(join(absDir, entry.name));
        if (truncated) return;
      } else if (entry.isFile()) {
        blobs++;
      }
    }
  }

  try {
    const info = await lstat(blobsAbsDir);
    if (info.isSymbolicLink() || !info.isDirectory()) return { count: 0, truncated: false };
    await walk(blobsAbsDir);
    return { count: blobs, truncated };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { count: 0, truncated: false };
    }
    return { count: null, truncated: false };
  }
}

async function readGitHistorySummary(repoRoot: string): Promise<{ firstSnapshotAt: string | null; snapshotCount: number }> {
  if (!(await hasGitHead(repoRoot))) {
    return { firstSnapshotAt: null, snapshotCount: 0 };
  }
  const [countRes, rootsRes] = await Promise.all([
    git(repoRoot, ["rev-list", "--count", "HEAD"]),
    git(repoRoot, ["rev-list", "--max-parents=0", "HEAD"]),
  ]);
  const parsedCount = Number.parseInt(countRes.stdout.trim(), 10);
  const snapshotCount = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  const rootCommits = rootsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40,64}$/i.test(line));

  if (rootCommits.length === 0) {
    return { firstSnapshotAt: null, snapshotCount };
  }

  const datesRes = await git(repoRoot, ["show", "-s", "--format=%cI", ...rootCommits]);
  let earliestIso: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const rawLine of datesRes.stdout.split(/\r?\n/)) {
    const iso = rawLine.trim();
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (!Number.isNaN(ts) && ts < earliestMs) {
      earliestMs = ts;
      earliestIso = iso;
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
    scanBlobsBounded(join(canonicalRoot, config.assets.blobsDir), maxEntries),
    detectObsidianVault(canonicalRoot, options?.obsidian ?? openHooks?.obsidian),
    detectInstalledSkills(options?.skills),
  ]);

  const truncated = noteScan.truncated || blobScan.truncated;
  return {
    folderName: basename(canonicalRoot) || canonicalRoot,
    displayPath: formatDisplayPath(canonicalRoot),
    firstSnapshotAt: history.firstSnapshotAt,
    snapshotCount: history.snapshotCount,
    noteCount: noteScan.count,
    blobCount: blobScan.count,
    ...(truncated ? { truncated: true } : {}),
    platform,
    obsidian: { state: obsidian.state },
    skills,
  };
}

export async function launchExternalUri(uri: string, platform: VaultSummaryPlatform = normalizePlatform()): Promise<void> {
  if (!uri.startsWith("obsidian://open?vault=") || uri.includes("\0")) {
    throw new Error("Unsupported external URI");
  }
  const vaultId = uri.slice("obsidian://open?vault=".length);
  if (!OBSIDIAN_VAULT_ID_PATTERN.test(vaultId)) {
    throw new Error("Invalid Obsidian vault identifier");
  }

  const cmd = platform === "darwin" ? "open" : platform === "win32" ? "rundll32.exe" : "xdg-open";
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
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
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
  if (target !== "folder" && target !== "obsidian") {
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
