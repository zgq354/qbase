import { isLegacyManagedLauncher, isLegacyForwarder, targetLauncher } from "./legacy-preview-compat.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalPath, resolveInstallIdentity, type InstallIdentity } from "./install-identity.js";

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
export function launcherFor(dir: string, managedLayout = true) {
  const name = basename(dir);
  if (windowsHost) return `@"%~dp0..\\${name}\\node.exe" "%~dp0..\\${name}\\cli.mjs" %*\r\n`;
  const quoted = dir.startsWith("$HOME/") ? dir : dir.replace(/["$`\\]/g, "\\$&");
  return targetLauncher(`#!/bin/sh\n# qbase-managed\ndir="${quoted}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`, managedLayout);
}

export function assertLauncher(text: string, dir: string) {
  const expected = launcherFor(dir);
  const homeDir = join(homedir(), ".local/share/qbase/managed", basename(dir));
  if (text === expected || isLegacyManagedLauncher(dir, text, expected) || (!windowsHost && canonicalPath(homeDir) === canonicalPath(dir) &&
      text === launcherFor(`$HOME/.local/share/qbase/managed/${basename(dir)}`))) return;
  throw new Error("Unmanaged or superseded launcher. Run update from the active qbase launcher.");
}

export function matchesLauncher(text: string, dir: string) {
  return text === launcherFor(dir) || text === launcherFor(dir, false);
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
  if (!stat.isFile() || (!windowsHost && ((stat.mode & 0o7777) !== 0o755 || stat.uid !== process.getuid?.()))) throw Error("Unsafe launcher");
  return true;
}

// Only an exact legacy direct launcher for the active release needs migration.
// Missing entries, forwarders and foreign files are all left alone.
export async function legacyDirectLauncher(path: string, installDir: string) {
  try {
    if (!lstatSync(dirname(path)).isDirectory() || !ownedFile(path) || lstatSync(path).size >= 16384) return false;
    assertLauncher(await readFile(path, "utf8"), installDir);
    return true;
  } catch {
    return false;
  }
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

export const forwarder = '#!/bin/sh\n# qbase-managed-forwarder\nexec "$HOME/.local/share/qbase/managed/bin/qbase" "$@"\n';

// Read the user's persisted PATH, not the copy inherited by a long-running daemon.
async function windowsPathIncludes(bin: string) {
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    $path = [string]$key.GetValue('Path', '')
    [int](($path.Split(';') | ForEach-Object { $_.Trim().Trim([char]34).TrimEnd('\') }) -contains $env:QBASE_PROBE_BIN)
  `;
  if (!process.env.SystemRoot) throw Error("Missing Windows system root");
  const executable = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(executable, ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 3000, env: { ...process.env, QBASE_PROBE_BIN: bin } });
  return stdout.trim() === "1";
}

export async function probeCliLauncher(identity?: InstallIdentity, home = homedir()) {
  try {
    const id = identity ?? resolveInstallIdentity();
    if (id.kind !== "managed") return {};
    const bin = windowsHost ? join(id.installRoot, "bin") : join(home, ".local", "bin");
    const path = join(bin, windowsHost ? "qbase.cmd" : "qbase");
    const parent = lstatSync(bin, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw Error("Unsafe launcher directory");
    if (!ownedFile(path)) return { cliLauncherState: "disabled" } as const;
    const stat = lstatSync(path);
    if (stat.size >= 16384 || (!windowsHost && stat.uid !== process.getuid?.())) throw Error("Unsafe launcher");
    const text = await readFile(path, "utf8");
    if (windowsHost) {
      assertLauncher(text, id.installDir);
      if (!await windowsPathIncludes(bin)) return { cliLauncherState: "disabled" } as const;
    } else {
      const absolute = forwarder.replace("$HOME/.local/share/qbase/managed",
        () => id.installRoot.replace(/["$`\\]/g, "\\$&"));
      if (text !== forwarder && text !== absolute && !isLegacyForwarder(id.installRoot, text, forwarder)) {
        const release = /release\.[\w-]+(?="\nexec )/.exec(text)?.[0];
        if (!release) throw Error("Unknown launcher");
        assertLauncher(text, join(id.installRoot, release));
      }
    }
    return { cliLauncherState: "enabled" } as const;
  } catch {
    return { cliLauncherState: "conflict" } as const;
  }
}
