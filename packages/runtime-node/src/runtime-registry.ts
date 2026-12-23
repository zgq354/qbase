import { vaultKeyPattern } from "@qbase/core/daemon-protocol";
import { verifyRoot, checkDerived } from "./pinned-root.js";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse, stringify } from "yaml";
import { loadBackupConfig, resolveLocalDataHome } from "./backup.js";
import { loadConfig } from "./repo-fs.js";

export interface RuntimePaths {
  dataHome: string;
  runtimeDir: string;
  scopeHash: string;
  registryPath: string;
  registryLockPath: string;
  daemonJsonPath: string;
  daemonLockPath: string;
  ipcPath: string;
}

export interface VaultRegistryEntry {
  vaultKey: string;
  vaultId?: string | undefined;
  path: string;
  name: string;
  lastSeenAt: string;
  conflict?: boolean;
  watchEnabled: boolean;
}

export interface VaultRegistryDocument {
  schemaVersion: 1;
  vaults: VaultRegistryEntry[];
  unregisteredPaths: string[];
}

export interface ListedVaultEntry extends VaultRegistryEntry {
  exists: boolean;
  warnings: string[];
}

function getCurrentUserIdentifier(): string {
  try {
    const info = userInfo();
    if (typeof info.uid === "number" && info.uid >= 0) {
      return `${info.uid}:${info.username}`;
    }
    return info.username || "unknown";
  } catch {
    return process.env.USER || process.env.USERNAME || "unknown";
  }
}

async function canonicalizePath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

export function computeVaultKey(canonicalVaultPath: string): string {
  return `vk_${createHash("sha256").update(canonicalVaultPath).digest("hex").slice(0, 16)}`;
}

export async function resolveRuntimePaths(): Promise<RuntimePaths> {
  const dataHome = await canonicalizePath(resolveLocalDataHome());
  const runtimeDir = join(dataHome, "runtime");
  const scopeInput = `${getCurrentUserIdentifier()}|${dataHome}`;
  const scopeHash = createHash("sha256").update(scopeInput).digest("hex").slice(0, 16);

  let ipcPath: string;
  if (process.platform === "win32") {
    ipcPath = `\\\\.\\pipe\\qbase-daemon-${scopeHash}`;
  } else {
    const preferred = join(runtimeDir, "daemon.sock");
    // POSIX sun_path limit is 104 bytes on macOS and 108 bytes on Linux.
    if (Buffer.byteLength(preferred, "utf8") <= 96) {
      ipcPath = preferred;
    } else {
      const name = join(`qbase-daemon-${scopeHash}`,"ipc.sock");
      const temporary = join(tmpdir(), name);
      ipcPath = Buffer.byteLength(temporary) <= 96 ? temporary : join("/tmp", name);
    }
  }

  return {
    dataHome,
    runtimeDir,
    scopeHash,
    registryPath: join(runtimeDir, "registry.yaml"),
    registryLockPath: join(runtimeDir, "registry.lock.sqlite"),
    daemonJsonPath: join(runtimeDir, "daemon.json"),
    daemonLockPath: join(runtimeDir, "daemon.lock.sqlite"),
    ipcPath,
  };
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (e.errcode === 5 || e.errcode === 6) return true;
  if (e.code === "ERR_SQLITE_ERROR" && typeof e.message === "string") {
    return /locked|busy/i.test(e.message);
  }
  return false;
}

async function withRegistryLock<T>(
  paths: RuntimePaths,
  fn: () => Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let db: DatabaseSync | undefined;

  while (true) {
    let candidate: DatabaseSync | undefined;
    try {
      candidate = new DatabaseSync(paths.registryLockPath);
      candidate.exec("PRAGMA busy_timeout = 0;");
      candidate.exec("BEGIN IMMEDIATE;");
      db = candidate;
      break;
    } catch (err) {
      try {
        candidate?.close();
      } catch {
        // ignore
      }
      if (!isSqliteBusyError(err) || Date.now() >= deadline) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

interface RawRegistryWire {
  schema_version?: unknown;
  vaults?: unknown;
  unregistered_paths?: unknown;
}

async function readRegistryUnlocked(registryPath: string): Promise<VaultRegistryDocument> {
  try {
    const raw = await readFile(registryPath, "utf8");
    const parsed = parse(raw) as RawRegistryWire | null;
    if (!parsed || typeof parsed !== "object") {
      return { schemaVersion: 1, vaults: [], unregisteredPaths: [] };
    }
    const vaults: VaultRegistryEntry[] = [];
    if (Array.isArray(parsed.vaults)) {
      for (const item of parsed.vaults) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.vault_key !== "string" || typeof rec.path !== "string") continue;
        vaults.push({
          vaultKey: rec.vault_key,
          ...(typeof rec.vault_id === "string" && rec.vault_id.trim().length > 0
            ? { vaultId: rec.vault_id.trim() }
            : {}),
          ...(rec.conflict === true ? {conflict:true} : {}),
          path: rec.path,
          name: typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : basename(rec.path),
          lastSeenAt: typeof rec.last_seen_at === "string" ? rec.last_seen_at : new Date(0).toISOString(),
          watchEnabled: typeof rec.watch_enabled === "boolean" ? rec.watch_enabled : true,
        });
      }
    }
    const unregisteredPaths = Array.isArray(parsed.unregistered_paths)
      ? parsed.unregistered_paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    return { schemaVersion: 1, vaults, unregisteredPaths };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemaVersion: 1, vaults: [], unregisteredPaths: [] };
    }
    throw err;
  }
}

async function writeRegistryAtomicUnlocked(paths: RuntimePaths, doc: VaultRegistryDocument): Promise<void> {
  const sortedVaults = [...doc.vaults].sort((a, b) => a.path.localeCompare(b.path));
  const sortedUnreg = [...new Set(doc.unregisteredPaths)].sort();
  const wire = {
    schema_version: 1,
    vaults: sortedVaults.map((v) => ({
      ...(v.conflict ? {conflict:true} : {}),
      vault_key: v.vaultKey,
      ...(v.vaultId ? { vault_id: v.vaultId } : {}),
      path: v.path,
      name: v.name,
      last_seen_at: v.lastSeenAt,
      watch_enabled: v.watchEnabled,
    })),
    ...(sortedUnreg.length > 0 ? { unregistered_paths: sortedUnreg } : {}),
  };
  const header = "# Local qbase vault discovery cache (rebuildable; not a source of truth).\n";
  const tmpFile = `${paths.registryPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmpFile, header + stringify(wire), { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmpFile, paths.registryPath);
  } catch (err) {
    await rm(tmpFile, { force: true }).catch(() => {});
    throw err;
  }
}

export async function registerVault(
  repoRoot: string,
  options?: { explicit?: boolean },
): Promise<{ entry?: VaultRegistryEntry; skippedUnregistered: boolean }> {
  const canonicalRoot = await canonicalizePath(repoRoot);
  const config = await loadConfig(canonicalRoot);
  const vaultKey = computeVaultKey(canonicalRoot);
  const paths = await resolveRuntimePaths();

  return withRegistryLock(paths, async () => {
    const doc = await readRegistryUnlocked(paths.registryPath);
    const isUnregistered = doc.unregisteredPaths.includes(canonicalRoot);
    if (isUnregistered && !options?.explicit) {
      return { skippedUnregistered: true };
    }
    if (options?.explicit && isUnregistered) {
      doc.unregisteredPaths = doc.unregisteredPaths.filter((p) => p !== canonicalRoot);
    }

    const existingIdx = doc.vaults.findIndex((v) => v.vaultKey === vaultKey || v.path === canonicalRoot);
    const existing = doc.vaults[existingIdx];
    if (!options?.explicit && existing && (existing.conflict || (existing.vaultId && existing.vaultId !== config.vaultId))) {
      existing.conflict = true;
      await writeRegistryAtomicUnlocked(paths,doc);
      return {entry:existing,skippedUnregistered:false};
    }
    const entry: VaultRegistryEntry = {
      vaultKey,
      ...(config.vaultId ? { vaultId: config.vaultId } : {}),
      path: canonicalRoot,
      name: config.name,
      lastSeenAt: new Date().toISOString(),
      watchEnabled: existingIdx >= 0 ? (doc.vaults[existingIdx]?.watchEnabled ?? true) : true,
    };

    if (existingIdx >= 0) {
      doc.vaults[existingIdx] = entry;
    } else {
      doc.vaults.push(entry);
    }

    await writeRegistryAtomicUnlocked(paths, doc);
    return { entry, skippedUnregistered: false };
  });
}

/**
 * Best-effort background discovery update. Failures never block autonomous single-vault CLI operations.
 */
export async function tryTouchVaultRegistry(repoRoot: string): Promise<void> {
  try {
    await registerVault(repoRoot, { explicit: false });
  } catch {
    // Registry is a rebuildable cache; degrade silently on read-only or unavailable runtime dir.
  }
}

export async function unregisterVault(
  keyOrPath: string,
  cwd: string = process.cwd(),
): Promise<{ removed: boolean; path?: string }> {
  const paths = await resolveRuntimePaths();
  const trimmed = keyOrPath.trim();
  const candidatePath = trimmed.startsWith("vk_") ? undefined : await canonicalizePath(resolve(cwd, trimmed));

  return withRegistryLock(paths, async () => {
    const doc = await readRegistryUnlocked(paths.registryPath);
    const idx = doc.vaults.findIndex(
      (v) => v.vaultKey === trimmed || (candidatePath !== undefined && v.path === candidatePath),
    );
    if (idx < 0) {
      if (candidatePath && !doc.unregisteredPaths.includes(candidatePath)) {
        doc.unregisteredPaths.push(candidatePath);
        await writeRegistryAtomicUnlocked(paths, doc);
      }
      return { removed: false, ...(candidatePath ? { path: candidatePath } : {}) };
    }
    const [removed] = doc.vaults.splice(idx, 1);
    if (removed && !doc.unregisteredPaths.includes(removed.path)) {
      doc.unregisteredPaths.push(removed.path);
    }
    await writeRegistryAtomicUnlocked(paths, doc);
    return { removed: true, ...(removed ? { path: removed.path } : {}) };
  });
}

async function hasVaultConfig(root: string): Promise<boolean> {
  try {
    if (!(await lstat(root)).isDirectory()) return false;
    const metadata = join(root, ".qbase");
    if (!(await lstat(metadata)).isDirectory()) return false;
    return (await lstat(join(metadata, "config.yaml"))).isFile();
  } catch {
    return false;
  }
}

export async function listRegisteredVaults(): Promise<ListedVaultEntry[]> {
  const paths = await resolveRuntimePaths();
  const doc = await readRegistryUnlocked(paths.registryPath);

  const existsMap = new Map<string, boolean>();
  const vaultIdOwners = new Map<string, string[]>();
  const backupTargetOwners = new Map<string, string[]>();

  for (const v of doc.vaults) {
    const ok = await hasVaultConfig(v.path);
    existsMap.set(v.vaultKey, ok);
    if (ok && v.vaultId) {
      const owners = vaultIdOwners.get(v.vaultId) ?? [];
      owners.push(v.path);
      vaultIdOwners.set(v.vaultId, owners);
    }
    if (ok) {
      try {
        // verifyRoot checks every component of .qbase/local/backup.yaml before enumeration reads it.
        await verifyRoot(v.path);
        const bcfg = await loadBackupConfig(v.path);
        for (const t of bcfg.targets) {
          const canonTarget = await canonicalizePath(t.path);
          const owners = backupTargetOwners.get(canonTarget) ?? [];
          owners.push(v.path);
          backupTargetOwners.set(canonTarget, owners);
        }
      } catch {
        // Ignore unreadable backup config in listing
      }
    }
  }

  return doc.vaults.map((v) => {
    const exists = existsMap.get(v.vaultKey) ?? false;
    const warnings: string[] = v.conflict ? ["vault_id_conflict"] : [];
    if (!exists) {
      warnings.push("vault path unreachable or missing .qbase/config.yaml");
    }
    if (exists && v.vaultId) {
      const owners = vaultIdOwners.get(v.vaultId) ?? [];
      if (owners.length > 1) {
        warnings.push(`duplicate_vault_id: shares vault_id "${v.vaultId}" with ${owners.filter((p) => p !== v.path).join(", ")}`);
      }
    }
    if (exists) {
      for (const [targetPath, owners] of backupTargetOwners.entries()) {
        if (owners.length > 1 && owners.includes(v.path)) {
          warnings.push(`shared_backup_target: shares backup target "${targetPath}" with ${owners.filter((p) => p !== v.path).join(", ")}`);
        }
      }
    }
    return { ...v, exists, warnings };
  });
}

export async function registryEntries() {
  const doc = await readRegistryUnlocked((await resolveRuntimePaths()).registryPath);
  return doc.vaults.filter((v) => !doc.unregisteredPaths.includes(v.path));
}

export async function resolveRegisteredVaultStrict(key: string) {
  if (!vaultKeyPattern.test(key)) throw Error("Invalid vault key");
  const entries = await registryEntries();
  const matches = entries.filter((v) => v.vaultKey === key);
  const entry = matches[0];
  if (!entry || entry.conflict || matches.length !== 1 || entries.filter((v) => v.path === entry.path).length !== 1)
    throw Error("Unavailable vault");
  await verifyRoot(entry.path);
  if (computeVaultKey(entry.path) !== key) throw Error("Vault moved");
  const config = await loadConfig(entry.path);
  if (entry.vaultId && entry.vaultId !== config.vaultId) throw Error("Vault changed");
  const raw = parse(await readFile(join(entry.path, ".qbase/config.yaml"), "utf8"));
  await checkDerived(entry.path, config.assets.blobsDir);
  if (raw.assets?.blobs_dir !== undefined) await checkDerived(entry.path, raw.assets.blobs_dir.trim());
  return entry;
}
