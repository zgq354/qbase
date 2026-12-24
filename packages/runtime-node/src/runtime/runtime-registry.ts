import { createHash } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { registerVault, resolveRegistryPaths } from "../vault/registry.js";

export {
  computeVaultKey, listRegisteredVaults, registerVault, registryEntries,
  resolveRegisteredVaultStrict, unregisterVault,
  type ListedVaultEntry, type VaultRegistryDocument, type VaultRegistryEntry,
} from "../vault/registry.js";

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

export async function resolveRuntimePaths(): Promise<RuntimePaths> {
  const { dataHome, runtimeDir, registryPath, registryLockPath } = await resolveRegistryPaths();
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
    registryPath,
    registryLockPath,
    daemonJsonPath: join(runtimeDir, "daemon.json"),
    daemonLockPath: join(runtimeDir, "daemon.lock.sqlite"),
    ipcPath,
  };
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
