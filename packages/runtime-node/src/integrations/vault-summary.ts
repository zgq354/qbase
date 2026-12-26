import { constants } from "node:fs";
import { access, lstat, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  VaultOpenMode,
  VaultOpenTarget,
  VaultSummary,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";
import { formatDisplayPath } from "../vault/backup.js";
import {
  CodexAppNotInstalledError,
  detectCodexApp as detectCodexAppConnector,
} from "./connectors/codex.js";
import {
  detectObsidianVault as detectObsidianVaultConnector,
  listLocalObsidianVaults as listLocalObsidianVaultsConnector,
  ObsidianVaultNotRegisteredError,
} from "./connectors/obsidian.js";
import {
  launchObsidianUri,
  normalizePlatform,
  OBSIDIAN_VAULT_ID_PATTERN,
  verifyVaultDirectory,
} from "./connectors/primitives.js";
import { getDefaultConnectorRegistry } from "./connectors/registry.js";
import {
  detectWorkBuddyApp as detectWorkBuddyAppConnector,
  WorkBuddyAppNotInstalledError,
} from "./connectors/workbuddy.js";
import type {
  CodexAppDetectionOptions,
  ConnectorProbeContext,
  ObsidianDetectionOptions,
  ObsidianDetectionResult,
  WorkBuddyAppDetectionOptions,
} from "./connectors/types.js";
import { antigravityHomes } from "../distribution/skill-files.js";
import { rejectLinks } from "../vault/pinned-root.js";
import { skillClientHomes } from "./skill-installation.js";
import { git, gitObjectsFingerprint, hasGitHead, hasHistoryShapingMetadata, validateGitRepository, resolveHeadCommit, registerGitCacheReset } from "../vault/git.js";
import { checkDerived } from "../vault/pinned-root.js";
import { findQbaseRoot, loadConfig } from "../vault/repo-fs.js";

export {
  CodexAppNotInstalledError,
  OBSIDIAN_VAULT_ID_PATTERN,
  ObsidianVaultNotRegisteredError,
  WorkBuddyAppNotInstalledError,
  type CodexAppDetectionOptions,
  type ObsidianDetectionOptions,
  type ObsidianDetectionResult,
  type VaultOpenMode,
  type VaultOpenTarget,
  type WorkBuddyAppDetectionOptions,
};

const MAX_SUMMARY_ENTRIES = 50_000;
const IGNORED_NOTE_DIRS = new Set([".git", ".qbase", ".obsidian", ".workbuddy", "node_modules"]);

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
  mode?: VaultOpenMode;
  obsidian?: ObsidianDetectionOptions;
  codexApp?: CodexAppDetectionOptions;
  workbuddyApp?: WorkBuddyAppDetectionOptions;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
  launchCodexUri?: (uri: string, appPath?: string) => Promise<void>;
  launchWorkBuddyUri?: (uri: string, appPath?: string) => Promise<void>;
}

// Optional test-only runtime hooks for loopback integration tests.
let openHooks: {
  obsidian?: ObsidianDetectionOptions;
  codexApp?: CodexAppDetectionOptions;
  workbuddyApp?: WorkBuddyAppDetectionOptions;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
  launchCodexUri?: (uri: string, appPath?: string) => Promise<void>;
  launchWorkBuddyUri?: (uri: string, appPath?: string) => Promise<void>;
} | null = null;

export function setVaultOpenHooksForTest(
  hooks: {
    obsidian?: ObsidianDetectionOptions;
    codexApp?: CodexAppDetectionOptions;
    workbuddyApp?: WorkBuddyAppDetectionOptions;
    launchDirectory?: (dirPath: string) => Promise<void>;
    launchUri?: (uri: string) => Promise<void>;
    launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
    launchCodexUri?: (uri: string, appPath?: string) => Promise<void>;
    launchWorkBuddyUri?: (uri: string, appPath?: string) => Promise<void>;
  } | null,
): void {
  openHooks = hooks;
}

export async function detectObsidianVault(
  canonicalVaultRoot: string,
  options?: ObsidianDetectionOptions,
): Promise<ObsidianDetectionResult> {
  return detectObsidianVaultConnector(canonicalVaultRoot, options);
}

export async function listLocalObsidianVaults(
  options?: ObsidianDetectionOptions,
): Promise<{ installed: boolean; vaults: Array<{ name: string; path: string }> }> {
  return listLocalObsidianVaultsConnector(options ?? openHooks?.obsidian);
}

export async function detectCodexApp(
  options?: CodexAppDetectionOptions,
): Promise<{ installed: boolean; appPath?: string; cliPath?: string; bundleId?: string }> {
  return detectCodexAppConnector(options ?? openHooks?.codexApp);
}

export async function detectWorkBuddyApp(
  options?: WorkBuddyAppDetectionOptions,
): Promise<{ installed: boolean; appPath?: string; bundleId?: string }> {
  return detectWorkBuddyAppConnector(options ?? openHooks?.workbuddyApp);
}

export async function detectInstalledSkills(
  options?: SkillDetectionOptions,
): Promise<{ installedCount: number; installedClients: string[] }> {
  const clientHomes = options?.clientHomes ?? skillClientHomes();
  const sharedSkillsDir = options?.sharedSkillsDir ?? join(homedir(), ".agents", "skills");

  const candidates: Array<{ name: string; skillFile: string }> = Object.entries(clientHomes).flatMap(
    ([name, dir]) => (name === "agy" && !options?.clientHomes ? antigravityHomes() : [dir])
      .map(home => ({ name, skillFile: join(home, "skills", "qbase-vault", "SKILL.md") })),
  );
  candidates.push({ name: "agents", skillFile: join(sharedSkillsDir, "qbase-vault", "SKILL.md") });

  const installedClients: string[] = [];
  await Promise.all(
    candidates.map(async ({ name, skillFile }) => {
      try {
        if (name === "agy") await rejectLinks(skillFile);
        const info = await stat(skillFile);
        if (info.isFile()) {
          await access(skillFile, constants.R_OK);
          if (!installedClients.includes(name)) installedClients.push(name);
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

const historyCache = new Map<string, { firstSnapshotAt: string | null; snapshotCount: number }>();
registerGitCacheReset(() => historyCache.clear());
async function readGitHistorySummary(
  repoRoot: string,
): Promise<{ firstSnapshotAt: string | null; snapshotCount: number }> {
  const gitDir = await validateGitRepository(repoRoot);
  const head = await resolveHeadCommit(repoRoot);
  const historyShaped = await hasHistoryShapingMetadata(gitDir);
  const objectsFingerprint = head && !historyShaped ? await gitObjectsFingerprint(gitDir, head) : null;
  const key = head && objectsFingerprint && !historyShaped ? `${gitDir}\0${head}\0${objectsFingerprint}` : "";
  const cached = key ? historyCache.get(key) : undefined;
  if (cached) { historyCache.delete(key); historyCache.set(key, cached); return { ...cached }; }
  let countRes;
  if (head) countRes = await git(repoRoot, ["rev-list", "--count", "HEAD"]);
  else {
    try { countRes = await git(repoRoot, ["rev-list", "--count", "HEAD"]); }
    catch (error) {
      if (!head) {
        try { if (!(await hasGitHead(repoRoot))) return { firstSnapshotAt: null, snapshotCount: 0 }; }
        catch { /* Preserve the original rev-list failure. */ }
      }
      throw error;
    }
  }
  const rootsRes = await git(repoRoot, ["rev-list", "--max-parents=0", "--format=%cI", "HEAD"]);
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
  const result = { firstSnapshotAt: earliestIso, snapshotCount };
  if (key && await resolveHeadCommit(repoRoot) === head && !await hasHistoryShapingMetadata(gitDir) &&
      await gitObjectsFingerprint(gitDir, head!) === objectsFingerprint) {
    historyCache.delete(key); historyCache.set(key, result);
    if (historyCache.size > 64) historyCache.delete(historyCache.keys().next().value!);
  }
  return { ...result };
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
    displayPath: formatDisplayPath(canonicalRoot, platform),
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
  return launchObsidianUri(uri, platform);
}

export function parseVaultOpenArgs(
  input: unknown,
): { target: VaultOpenTarget; mode?: VaultOpenMode } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const obj = input as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.some((k) => k !== "target" && k !== "mode")) {
    return null;
  }
  const hasTarget = Object.hasOwn(obj, "target") && obj.target !== undefined;
  const target = hasTarget ? obj.target : "folder";
  if (
    typeof target !== "string" ||
    target.includes("\0") ||
    (target !== "folder" && target !== "obsidian" && target !== "codex" && target !== "workbuddy")
  ) {
    return null;
  }
  if (Object.hasOwn(obj, "mode") && obj.mode !== undefined) {
    if (
      (target !== "workbuddy" && target !== "codex") ||
      (obj.mode !== "default" && obj.mode !== "new")
    ) {
      return null;
    }
    return { target, mode: obj.mode };
  }
  return { target };
}

export async function runVaultOpen(
  cwd: string,
  target: VaultOpenTarget = "folder",
  options?: VaultOpenOptions,
): Promise<{ opened: true; target: VaultOpenTarget }> {
  if (target !== "folder" && target !== "obsidian" && target !== "codex" && target !== "workbuddy") {
    throw new Error("Unsupported open target");
  }
  if (options?.mode !== undefined) {
    if (
      (target !== "workbuddy" && target !== "codex") ||
      (options.mode !== "default" && options.mode !== "new")
    ) {
      throw new Error("Unsupported open mode");
    }
  }
  const platform = options?.platform ?? normalizePlatform();
  const vaultCtx = await verifyVaultDirectory(cwd, platform);
  const obsidian = options?.obsidian ?? openHooks?.obsidian;
  const codexApp = options?.codexApp ?? openHooks?.codexApp;
  const workbuddyApp = options?.workbuddyApp ?? openHooks?.workbuddyApp;
  const launchDirectory = options?.launchDirectory ?? openHooks?.launchDirectory;
  const launchUri = options?.launchUri ?? openHooks?.launchUri;
  const launchCodex = options?.launchCodex ?? openHooks?.launchCodex;
  const launchCodexUri = options?.launchCodexUri ?? openHooks?.launchCodexUri;
  const launchWorkBuddyUri = options?.launchWorkBuddyUri ?? openHooks?.launchWorkBuddyUri;
  const probeCtx: ConnectorProbeContext = {
    platform,
    homeDir: homedir(),
    env: process.env,
    ...(obsidian !== undefined ? { obsidian } : {}),
    ...(codexApp !== undefined ? { codexApp } : {}),
    ...(workbuddyApp !== undefined ? { workbuddyApp } : {}),
    ...(launchDirectory !== undefined ? { launchDirectory } : {}),
    ...(launchUri !== undefined ? { launchUri } : {}),
    ...(launchCodex !== undefined ? { launchCodex } : {}),
    ...(launchCodexUri !== undefined ? { launchCodexUri } : {}),
    ...(launchWorkBuddyUri !== undefined ? { launchWorkBuddyUri } : {}),
  };

  await getDefaultConnectorRegistry().openVault(
    target,
    vaultCtx,
    probeCtx,
    options?.mode !== undefined ? { mode: options.mode } : undefined,
  );
  return { opened: true, target };
}
