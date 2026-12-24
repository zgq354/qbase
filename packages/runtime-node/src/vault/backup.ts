import metadata from "../../package.json" with { type: "json" };
import type { QbaseConfig } from "@qbase/core/config";
import { git, hasGitHead, checkLocalPath, pushMirror, inspectBareRepo } from "./git.js";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, open, rm, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse, stringify } from "yaml";
import { pinnedRoot, checkDerived, rejectLinks } from "./pinned-root.js";
import { findQbaseRoot, loadConfig } from "./repo-fs.js";
import { withVaultWriteLock } from "./vault-lock.js";

declare const QBASE_VERSION: string;
export const BACKUP_MANIFEST_FILE = "backup-manifest.json";
export const BACKUP_MANIFEST_SCHEMA_VERSION = 1;
const MAX_MANIFEST_BYTES = 64 * 1024;

class BackupManifestError extends Error {}

async function readBackupManifest(root: string) {
  const path = join(root, BACKUP_MANIFEST_FILE);
  await rejectLinks(path);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) {
    throw new BackupManifestError("Expected a regular backup-manifest.json up to 64 KiB");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) {
      throw new BackupManifestError("Backup manifest changed during inspection");
    }
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new BackupManifestError("Backup manifest changed during inspection");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    const manifest = JSON.parse(text) as {
      schema_version?: unknown; vault_id?: unknown; last_backup_at?: unknown;
    } | null;
    if (manifest?.schema_version !== BACKUP_MANIFEST_SCHEMA_VERSION) {
      throw new BackupManifestError("Unsupported backup schema_version. Upgrade qbase before syncing.");
    }
    return manifest;
  } finally {
    await file.close();
  }
}

async function writeBackupManifest(root: string, config: QbaseConfig, latestCommit: string | null) {
  const path = join(root, BACKUP_MANIFEST_FILE);
  const temp = `${path}.${randomUUID()}.tmp`;
  const content = JSON.stringify({
    schema_version: BACKUP_MANIFEST_SCHEMA_VERSION,
    kind: "qbase-backup",
    vault_id: config.vaultId ?? null,
    vault_name: config.name,
    layout: { git: "repo.git", blobs_dir: config.assets.blobsDir },
    last_backup_at: new Date().toISOString(),
    latest_commit: latestCommit,
    created_by_version: typeof QBASE_VERSION === "undefined" ? metadata.version : QBASE_VERSION,
  }, null, 2) + "\n";
  if (Buffer.byteLength(content) > MAX_MANIFEST_BYTES) throw new BackupManifestError("Backup manifest exceeds 64 KiB");
  await rejectLinks(path);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
    await rejectLinks(path);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export class BackupTargetNotFound extends Error {}
export const QBASE_BACKUP_CONFIG_REL = ".qbase/local/backup.yaml";

export interface BackupTarget {
  name: string;
  path: string;
  autoOnSnapshot: boolean;
  isDefault?: boolean;
}

export interface BackupConfig {
  targets: BackupTarget[];
}

interface RawBackupTarget {
  name?: unknown;
  path?: unknown;
  auto_on_snapshot?: unknown;
  is_default?: unknown;
}

interface RawBackupConfig {
  targets?: RawBackupTarget[];
}

export function resolveLocalDataHome(): string {
  const override = process.env.QBASE_DATA_HOME?.trim();
  if (override) return resolve(override);

  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "qbase");
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(localAppData, "qbase");
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return join(xdgData, "qbase");
}

export function resolveDefaultBackupDir(vaultName: string, repoRoot: string): string {
  const safeName = vaultName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "vault";
  const shortHash = createHash("sha256").update(resolve(repoRoot)).digest("hex").slice(0, 8);
  return join(resolveLocalDataHome(), "backups", `${safeName}-${shortHash}`);
}

export async function loadBackupConfig(repoRoot: string): Promise<BackupConfig> {
  try {
    await checkDerived(repoRoot, QBASE_BACKUP_CONFIG_REL);
    const rawText = await readFile(join(repoRoot, QBASE_BACKUP_CONFIG_REL), "utf8");
    const parsed = parse(rawText) as RawBackupConfig | null;
    if (!parsed || !Array.isArray(parsed.targets)) {
      return { targets: [] };
    }
    const targets: BackupTarget[] = [];
    for (const item of parsed.targets) {
      if (typeof item?.name === "string" && typeof item?.path === "string") {
        targets.push({
          name: item.name,
          path: item.path,
          autoOnSnapshot: item.auto_on_snapshot !== false,
          ...(item.is_default === true ? { isDefault: true } : {}),
        });
      }
    }
    return { targets };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { targets: [] };
    }
    throw err;
  }
}

export async function saveBackupConfig(repoRoot: string, config: BackupConfig): Promise<void> {
  const targetFile = join(repoRoot, QBASE_BACKUP_CONFIG_REL);
  await mkdir(dirname(targetFile), { recursive: true });
  const wire = {
    targets: config.targets.map((t) => ({
      name: t.name,
      path: t.path,
      auto_on_snapshot: t.autoOnSnapshot,
      ...(t.isDefault ? { is_default: true } : {}),
    })),
  };
  const header = "# Machine-local backup targets (git-ignored).\n";
  await writeFile(
    targetFile,
    header + stringify(wire, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" }),
    "utf8",
  );
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function checkBackupTarget(repoRoot: string, target: string): void {
  checkLocalPath(target);
  const rel = relative(repoRoot, target);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
    throw new Error(`Backup target must live outside the qbase repository: ${target}`);
  }
}

export async function runBackupAdd(
  cwd: string,
  targetDir: string,
  options?: { name?: string; autoOnSnapshot?: boolean; isDefault?: boolean },
): Promise<BackupTarget> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "backup add", cwd }, async () => {
  const absTarget = resolve(cwd, targetDir);
  checkBackupTarget(repoRoot, absTarget);

  const config = await loadBackupConfig(repoRoot);
  const name =
    options?.name?.trim() ||
    basename(absTarget)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-") ||
    "backup";

  const nextTarget: BackupTarget = {
    name,
    path: absTarget,
    autoOnSnapshot: options?.autoOnSnapshot ?? true,
    ...(options?.isDefault ? { isDefault: true } : {}),
  };

  const filtered = config.targets.filter((t) => t.name !== name);
  filtered.push(nextTarget);
  await saveBackupConfig(repoRoot, { targets: filtered });
  return nextTarget;
  });
}

export async function runBackupRemove(cwd: string, name: string): Promise<boolean> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "backup remove", cwd }, async () => {
  const config = await loadBackupConfig(repoRoot);
  const next = config.targets.filter((t) => t.name !== name);
  if (next.length === config.targets.length) {
    return false;
  }
  await saveBackupConfig(repoRoot, { targets: next });
  return true;
  });
}

export interface BackupTargetStats {
  initialized: boolean;
  truncated?: boolean;
  totalBytes: number | null;
  repoBytes: number | null;
  blobBytes: number | null;
  blobCount: number | null;
  snapshotCount: number | null;
  noteFileCount: number | null;
  lastBackupAt: string | null;
}

export interface BackupListItem extends BackupTarget {
  online: boolean;
  stats?: BackupTargetStats;
}

const MAX_STAT_ENTRIES = 50_000;

async function measureTree(
  root: string,
  maxEntries = MAX_STAT_ENTRIES,
): Promise<{ bytes: number; files: number; maxMtimeMs: number; incomplete: boolean }> {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  let visited = 0;
  let incomplete = false;

  async function walk(dir: string): Promise<void> {
    if (incomplete) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        incomplete = true;
        return;
      }
      visited++;
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
        if (incomplete) return;
      } else if (entry.isFile()) {
        try {
          const info = await lstat(abs);
          if (info.isSymbolicLink() || !info.isFile()) continue;
          bytes += info.size;
          files++;
          if (info.mtimeMs > maxMtimeMs) maxMtimeMs = info.mtimeMs;
        } catch {
          incomplete = true;
          return;
        }
      }
    }
  }

  try {
    const rootInfo = await lstat(root);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { bytes: 0, files: 0, maxMtimeMs: 0, incomplete: true };
    }
    await walk(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { bytes: 0, files: 0, maxMtimeMs: 0, incomplete: false };
    }
    return { bytes: 0, files: 0, maxMtimeMs: 0, incomplete: true };
  }
  return { bytes, files, maxMtimeMs, incomplete };
}

async function rejectRelativeLinks(baseDir: string, rel: string): Promise<void> {
  if (!rel || rel.split(/[\\/]/).some((s) => !s || s === "." || s === ".." || s.includes(":"))) {
    throw new Error("Unsafe derived path");
  }
  let current = baseDir;
  for (const segment of rel.split(/[\\/]/)) {
    current = join(current, segment);
    const item = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!item) return;
    if (item.isSymbolicLink()) throw new Error("Linked backup path");
  }
}

export async function inspectBackupStats(
  targetPath: string,
  blobsDir: string,
  maxEntries = MAX_STAT_ENTRIES,
): Promise<BackupTargetStats | undefined> {
  try {
    checkLocalPath(targetPath);
    if (resolve(targetPath) !== targetPath) return undefined;
    for (const rel of ["repo.git", "repo.git/HEAD", blobsDir]) {
      await checkDerived(targetPath, rel);
    }
    const targetInfo = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!targetInfo) {
      return {
        initialized: false,
        totalBytes: 0,
        repoBytes: 0,
        blobBytes: 0,
        blobCount: 0,
        snapshotCount: null,
        noteFileCount: null,
        lastBackupAt: null,
      };
    }
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) return undefined;
    const baseDir = await realpath(targetPath);
    for (const rel of ["repo.git", "repo.git/HEAD", blobsDir]) {
      await rejectRelativeLinks(baseDir, rel);
    }

    const bareRepoDir = join(baseDir, "repo.git");
    const dstBlobsDir = join(baseDir, blobsDir);

    let initialized = false;
    try {
      const headInfo = await lstat(join(bareRepoDir, "HEAD"));
      initialized = !headInfo.isSymbolicLink() && headInfo.isFile();
    } catch {}

    if (!initialized) {
      return {
        initialized: false,
        totalBytes: 0,
        repoBytes: 0,
        blobBytes: 0,
        blobCount: 0,
        snapshotCount: null,
        noteFileCount: null,
        lastBackupAt: null,
      };
    }

    const timestamp = (await readBackupManifest(baseDir))?.last_backup_at;
    const manifestTime = typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)) ? timestamp : null;
    const [repoTree, blobTree] = await Promise.all([
      measureTree(bareRepoDir, maxEntries),
      measureTree(dstBlobsDir, maxEntries),
    ]);
    const gitCounts = repoTree.incomplete ? null : await inspectBareRepo(bareRepoDir, maxEntries);
    const truncated = repoTree.incomplete || blobTree.incomplete;
    const maxMtimeMs = Math.max(repoTree.maxMtimeMs, blobTree.maxMtimeMs);
    return {
      initialized: true,
      ...(truncated ? { truncated: true } : {}),
      totalBytes: truncated ? null : repoTree.bytes + blobTree.bytes,
      repoBytes: repoTree.incomplete ? null : repoTree.bytes,
      blobBytes: blobTree.incomplete ? null : blobTree.bytes,
      blobCount: blobTree.incomplete ? null : blobTree.files,
      snapshotCount: gitCounts?.snapshotCount ?? null,
      noteFileCount: gitCounts?.noteFileCount ?? null,
      lastBackupAt: manifestTime ?? (truncated || !maxMtimeMs ? null : new Date(maxMtimeMs).toISOString()),
    };
  } catch {
    return undefined;
  }
}

export function formatDisplayPath(targetPath: string): string {
  const home = homedir();
  if (home && (targetPath === home || targetPath.startsWith(home + sep))) {
    return "~" + targetPath.slice(home.length);
  }
  return targetPath;
}

export async function launchDirectoryOpener(dirPath: string, command?: string): Promise<void> {
  const cmd =
    command ?? (process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open");
  await new Promise<void>((resolveOp, rejectOp) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectOp(err);
      else resolveOp();
    };
    const child = spawn(cmd, [dirPath], { stdio: "ignore", detached: true });
    child.once("error", (err) => done(err));
    child.once("exit", (code, signal) => {
      if (process.platform === "win32") return done();
      if (code === 0) return done();
      done(new Error(`Directory opener exited with code=${code ?? "null"}, signal=${signal ?? "null"}`));
    });
    const timer = setTimeout(() => {
      child.unref();
      done();
    }, 1500);
    timer.unref?.();
  });
}

export async function runBackupOpen(cwd: string, targetName: string): Promise<{ opened: true }> {
  const repoRoot = await findQbaseRoot(cwd);
  const config = await loadBackupConfig(repoRoot);
  const target = config.targets.find((t) => t.name === targetName);
  if (!target) throw new BackupTargetNotFound();
  checkLocalPath(target.path);
  if (resolve(target.path) !== target.path) throw new Error("Unsafe backup target");
  await rejectLinks(target.path);
  const info = await lstat(target.path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Backup directory is unavailable or invalid");
  }
  const canonical = await realpath(target.path);
  await launchDirectoryOpener(canonical);
  return { opened: true };
}

export async function runBackupList(cwd: string): Promise<BackupListItem[]> {
  const repoRoot = await findQbaseRoot(cwd);
  const [qbaseConfig, config] = await Promise.all([loadConfig(repoRoot), loadBackupConfig(repoRoot)]);
  const items: BackupListItem[] = [];
  for (const t of config.targets) {
    const online = t.isDefault ? true : (await pathExists(t.path)) || (await pathExists(dirname(t.path)));
    const stats = online ? await inspectBackupStats(t.path, qbaseConfig.assets.blobsDir) : undefined;
    items.push({ ...t, online, ...(stats ? { stats } : {}) });
  }
  return items;
}

async function syncBlobsAppendOnly(
  srcBlobsAbs: string,
  dstBlobsAbs: string,
): Promise<{ copied: number; skipped: number }> {
  let copied = 0;
  let skipped = 0;

  if (!(await pathExists(srcBlobsAbs))) {
    return { copied, skipped };
  }

  async function walk(relDir: string): Promise<void> {
    const absSrcDir = relDir ? join(srcBlobsAbs, relDir) : srcBlobsAbs;
    await rejectLinks(absSrcDir);
    const entries = await readdir(absSrcDir, { withFileTypes: true });
    for (const entry of entries) {
      const childRel = relDir ? join(relDir, entry.name) : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Linked backup source");
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        const srcFile = join(srcBlobsAbs, childRel);
        const dstFile = join(dstBlobsAbs, childRel);
        await rejectLinks(srcFile);
        await rejectLinks(dstFile);
        const srcStat = await stat(srcFile);

        try {
          const dstStat = await stat(dstFile);
          if (dstStat.size === srcStat.size) {
            skipped += 1;
            continue;
          }
        } catch {
          // destination missing, copy below
        }

        await mkdir(dirname(dstFile), { recursive: true });
        const tmpFile = `${dstFile}.tmp-${process.pid}-${Date.now()}`;
        await copyFile(srcFile, tmpFile, constants.COPYFILE_EXCL);
        await chmod(tmpFile, 0o444);
        await rename(tmpFile, dstFile);
        copied += 1;
      }
    }
  }

  await walk("");
  return { copied, skipped };
}

const BACKUP_README = `This directory is a qbase local backup mirror (NOT a second working vault).

Contents:
- repo.git/      Bare Git repository containing all Markdown notes, history, and .qbase/data/ ledgers.
- assets/blobs/  Append-only content-addressed mirror of read-only binary assets.

Restore steps:
1. git clone ./repo.git /path/to/restored-vault
2. Copy ./assets/blobs into /path/to/restored-vault/assets/blobs
`;

export interface BackupSyncTargetResult {
  name: string;
  path: string;
  status: "synced" | "offline" | "no-commits" | "failed";
  error?: string;
  gitPushed: boolean;
  blobsCopied: number;
  blobsSkipped: number;
}

async function withBackupLock(destination: string, sync: () => Promise<void>) {
  const path = join(destination, ".qbase-backup.lock");
  for (let attempt = 0; ; attempt++) {
    await rejectLinks(path);
    const lock = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!lock) {
      if (attempt >= 40) throw new BackupManifestError("Backup destination locked. Retry after the current sync finishes.");
      await delay(50);
      continue;
    }
    try {
      const owner = await lock.stat();
      try {
        await sync();
      } finally {
        await rejectLinks(path);
        const current = await lstat(path);
        if (!current.isFile() || current.dev !== owner.dev || current.ino !== owner.ino) {
          throw new BackupManifestError("Backup lock replaced during sync");
        }
        await rm(path);
      }
    } finally {
      await lock.close();
    }
    return;
  }
}

async function syncTarget(repoRoot: string, config: QbaseConfig, target: BackupTarget): Promise<BackupSyncTargetResult> {
  const { blobsDir } = config.assets;
  const result: BackupSyncTargetResult = {
    name: target.name,
    path: target.path,
    status: "offline",
    gitPushed: false,
    blobsCopied: 0,
    blobsSkipped: 0,
  };
  let stage = "prepare backup";
  try {
    checkBackupTarget(repoRoot, target.path);
    if (resolve(target.path) !== target.path) throw Error("Unsafe backup target");
    checkBackupTarget(target.path, repoRoot);
    await checkDerived(repoRoot, blobsDir);
    await rejectLinks(target.path);
    if (!target.isDefault && !(await pathExists(target.path)) && !(await pathExists(dirname(target.path)))) {
      return result;
    }
    await mkdir(target.path, { recursive: true });
    const destination = await realpath(target.path);
    checkBackupTarget(await realpath(repoRoot), destination);
    stage = "lock backup destination";
    await withBackupLock(destination, async () => {
      stage = "check backup-manifest.json";
      const manifest = await readBackupManifest(destination);
      if (manifest?.vault_id != null && manifest.vault_id !== config.vaultId) {
        throw new BackupManifestError("Backup vault_id conflict. Choose a different backup directory.");
      }
      stage = "prepare backup";
      for (const path of ["repo.git/HEAD", "repo.git/objects", "repo.git/refs", "README.txt", blobsDir]) {
        await checkDerived(destination, path);
      }
      const bareRepoDir = join(destination, "repo.git");
      if (!(await pathExists(join(bareRepoDir, "HEAD")))) {
        await mkdir(bareRepoDir, { recursive: true });
        await git(bareRepoDir, ["init", "--bare", "-b", "main"]);
      }

      const readmePath = join(destination, "README.txt");
      if (!(await pathExists(readmePath))) {
        await writeFile(readmePath, BACKUP_README, "utf8");
      }

      stage = "check Git HEAD";
      let latestCommit: string | null = null;
      if (await hasGitHead(repoRoot)) {
        latestCommit = (await git(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
        stage = "git push";
        await pushMirror(repoRoot, bareRepoDir);
        result.gitPushed = true;
      }

      stage = "copy blobs";
      const { copied, skipped } = await syncBlobsAppendOnly(join(repoRoot, blobsDir), join(destination, blobsDir));
      result.blobsCopied = copied;
      result.blobsSkipped = skipped;
      stage = "write backup-manifest.json";
      await writeBackupManifest(destination, config, latestCommit);
      result.status = result.gitPushed ? "synced" : "no-commits";
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? ` (${error.code})` : "";
    result.status = "failed";
    result.error = error instanceof BackupManifestError ? error.message : `${stage} failed${code}`;
  }
  return result;
}

export async function runBackupSync(
  cwd: string,
  options?: { targetName?: string; autoOnly?: boolean },
): Promise<BackupSyncTargetResult[]> {
  const repoRoot = await findQbaseRoot(cwd);
  return withVaultWriteLock(repoRoot, { command: "backup sync", cwd }, async () => {
  const qbaseConfig = await loadConfig(repoRoot);
  const backupConfig = await loadBackupConfig(repoRoot);

  const selected = backupConfig.targets.filter((t) => {
    if (options?.targetName && t.name !== options.targetName) return false;
    if (options?.autoOnly && !t.autoOnSnapshot) return false;
    return true;
  });

  if (pinnedRoot.getStore() && options?.targetName && !selected.length) throw new BackupTargetNotFound();
  const results: BackupSyncTargetResult[] = [];
  for (const target of selected) {
    results.push(await syncTarget(repoRoot, qbaseConfig, target));
  }

  return results;
  });
}
