import { lstatSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalPath, type InstallIdentity } from "./install-identity.js";

export class UpdateLockBusyError extends Error {
  readonly code = "UPDATE_LOCK_BUSY";

  constructor(installRoot: string) {
    super(`Another qbase update is already in progress for ${installRoot}. Wait for it to finish and retry.`);
    this.name = "UpdateLockBusyError";
  }
}

export async function acquireUpdateLock(installRoot: string): Promise<{ release: () => void }> {
  await mkdir(installRoot, { recursive: true });
  const lockPath = join(installRoot, "update.lock.sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
  } catch (err) {
    db.close();
    const errCode = (err as { code?: string; errcode?: number }).code;
    const sqliteCode = (err as { errcode?: number }).errcode;
    if (errCode === "ERR_SQLITE_ERROR" && (sqliteCode === 5 || sqliteCode === 6 || /locked|busy/i.test(String(err)))) {
      throw new UpdateLockBusyError(installRoot);
    }
    throw err;
  }

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on shutdown
      }
      db.close();
    },
  };
}

export const windowsHost = process.platform === "win32";
export function launcherFor(dir: string) {
  const name = basename(dir);
  if (windowsHost) return `@"%~dp0..\\${name}\\node.exe" "%~dp0..\\${name}\\cli.mjs" %*\r\n`;
  const quoted = dir.startsWith("$HOME/") ? dir : dir.replace(/["$`\\]/g, "\\$&");
  return `#!/bin/sh\n# qbase-preview\ndir="${quoted}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`;
}

export function assertLauncher(text: string, dir: string) {
  const expected = launcherFor(dir);
  const homeDir = join(homedir(), ".local/share/qbase/preview", basename(dir));
  if (text === expected || (!windowsHost && canonicalPath(homeDir) === dir &&
      text === launcherFor(`$HOME/.local/share/qbase/preview/${basename(dir)}`))) return;
  throw new Error("Unmanaged or superseded launcher. Run update from the active qbase launcher.");
}

export function launcherPathFor(root: string) {
  const path = join(root, "bin", windowsHost ? "qbase.cmd" : "qbase");
  const bin=lstatSync(join(root,"bin"),{throwIfNoEntry:false});
  if(bin&&!bin.isDirectory()) throw Error("Unsafe launcher directory");
  if (ownedFile(path)||windowsHost) return path;
  const legacy = join(homedir(), ".local", "bin", "qbase");
  ownedFile(legacy);
  return legacy;
}

export function ownedFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || (!windowsHost && (stat.mode & 0o7777) !== 0o755)) throw Error("Unsafe launcher");
  return true;
}

// Prevent a delayed foreground child from starting a release superseded
// between spawning the process and acquiring the runtime startup gate.
export async function guardManagedStart(id: InstallIdentity) {
  if (id.kind !== "managed") return;
  const launcher = launcherPathFor(id.installRoot);
  let lock;
  try {
    lock = await acquireUpdateLock(id.installRoot);
  } catch (error) {
    if (!(error instanceof UpdateLockBusyError)) throw error;
    // D1c retains its install lock while launching its first D1d target.
    const tx = JSON.parse(await readFile(join(id.installRoot, "update-state.json"), "utf8"));
    if (tx.schema_version !== 1 || tx.state !== "verifying" || tx.previous_launcher !== undefined ||
        tx.to_release !== id.installDir || tx.launcher_path !== launcher || !tx.daemon_was_running) throw error;
  }
  try {
    assertLauncher(await readFile(launcher, "utf8"), id.installDir);
    return lock;
  } catch (error) {
    lock?.release();
    throw error;
  }
}
