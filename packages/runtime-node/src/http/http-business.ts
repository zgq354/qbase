import { createHash } from "node:crypto";
import { realpath, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import type { ErrorCode, Vault, BackupTargetSyncResult } from "@qbase/core/daemon-protocol";
import { verifyRoot } from "../vault/pinned-root.js";
import {
  listRegisteredVaults,
  registryEntries,
  resolveRegisteredVaultStrict,
  computeVaultKey,
} from "../vault/registry.js";
import { loadConfig } from "../vault/repo-fs.js";
import { VaultLockBusyError } from "../vault/vault-lock.js";
import { BinaryGuardError } from "../vault/commands.js";
import { BackupTargetNotFound, type BackupSyncTargetResult } from "../vault/backup.js";
import {
  CodexAppNotInstalledError,
  ObsidianVaultNotRegisteredError,
  WorkBuddyAppNotInstalledError,
} from "../integrations/vault-summary.js";

class IdentityError extends Error {
  constructor(readonly code: "VAULT_IDENTITY_UNAVAILABLE" | "VAULT_IDENTITY_MISMATCH") {
    super(code);
  }
}
export async function fingerprint(root: string) {
  const canonicalPath = await realpath(root);
  await verifyRoot(root);
  const s = await stat(canonicalPath, { bigint: true });
  const { vaultId } = await loadConfig(root);
  const raw = parse(await readFile(join(root, ".qbase/config.yaml"), "utf8"));
  if (
    !s.isDirectory() ||
    !s.ino ||
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    ("vault_id" in raw && (!vaultId || raw.vault_id.trim() !== vaultId))
  )
    throw Error("Invalid vault");
  const input = {
    v: 1,
    canonicalPath,
    vaultId: vaultId ?? null,
    dev: String(s.dev),
    ino: String(s.ino),
    birthtimeNs: String(s.birthtimeNs),
  };
  return "vfp1_" + createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
export async function verifiedEntry(key: string, expected?: string, root?: string) {
  try {
    const entry = (await registryEntries()).find((v) => v.vaultKey === key);
    if (!entry) throw Error();
    const actual = await fingerprint(entry.path);
    if (expected && actual !== expected) throw new IdentityError("VAULT_IDENTITY_MISMATCH");
    const strict = await resolveRegisteredVaultStrict(key);
    if (strict.path !== entry.path || (root && root !== strict.path) || computeVaultKey(strict.path) !== key)
      throw Error();
    return { ...strict, vaultFingerprint: actual };
  } catch (err) {
    if (err instanceof IdentityError) throw err;
    throw new IdentityError("VAULT_IDENTITY_UNAVAILABLE");
  }
}
export async function vaults(write: boolean): Promise<Vault[]> {
  return Promise.all(
    (await listRegisteredVaults()).map(async (v) => {
      const entry = v.exists ? await verifiedEntry(v.vaultKey).catch(() => null) : null;
      return {
        vaultKey: v.vaultKey,
        name: v.name,
        path: v.path,
        status: v.conflict ? "conflict" : !v.exists ? "missing" : entry ? "ready" : "unavailable",
        writable: write && !!entry,
        vaultFingerprint: entry?.vaultFingerprint ?? null,
        warnings: v.warnings.map((w) => {
          const code = w.split(":")[0]!.replace(/ .*/, "_unavailable");
          return { code, message: code };
        }),
      };
    }),
  );
}
export function businessCode(err: unknown): ErrorCode {
  if (err instanceof IdentityError) return err.code;
  if (err instanceof BinaryGuardError) return "BINARY_GUARD_BLOCKED";
  if (err instanceof BackupTargetNotFound) return "BACKUP_TARGET_NOT_FOUND";
  if (err instanceof ObsidianVaultNotRegisteredError) return "CONFLICT";
  if (err instanceof CodexAppNotInstalledError) return "CONFLICT";
  if (err instanceof WorkBuddyAppNotInstalledError) return "CONFLICT";
  if (err instanceof VaultLockBusyError) return "LOCK_BUSY";
  return (err as NodeJS.ErrnoException)?.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "EXEC_FAILED";
}
export function compatible(code: ErrorCode, modern: boolean): ErrorCode {
  const legacy: Partial<Record<ErrorCode, ErrorCode>> = {
    LOCK_BUSY: "CONFLICT",
    BINARY_GUARD_BLOCKED: "EXEC_FAILED",
    VAULT_IDENTITY_UNAVAILABLE: "CONFLICT",
    VAULT_IDENTITY_MISMATCH: "CONFLICT",
    CODE_REPO_CONFIRM_REQUIRED: "CONFLICT",
    BACKUP_TARGET_NOT_FOUND: "NOT_FOUND",
  };
  return modern ? code : (legacy[code] ?? code);
}
export function targets(items: BackupSyncTargetResult[]): BackupTargetSyncResult[] {
  return items.map(({ name, status }) => ({
    name,
    status,
    detail: {
      synced: "同步完成",
      offline: "目标离线",
      failed: "同步失败，请检查目录权限与存储空间",
      "no-commits": "暂无可同步的提交",
    }[status],
  }));
}
