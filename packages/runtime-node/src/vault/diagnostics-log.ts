import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { resolveLocalDataHome } from "./data-home.js";

const limit = 2 * 1024 * 1024;
const sources = ["daemon", "cli", "shell"] as const;
export type LogSource = typeof sources[number] | "all";
export const logsPath = () => resolve(resolveLocalDataHome(), "runtime", "logs");

export function failureCode(error: unknown) {
  if (!(error instanceof Error)) return "EXEC_FAILED";
  if (error.name === "ObsidianVaultNotRegisteredError") return "NOT_REGISTERED";
  if (["CodexAppNotInstalledError", "WorkBuddyAppNotInstalledError"].includes(error.name)) return "NOT_INSTALLED";
  if (/locked|lock busy|lock.*timeout|timed out.*lock/i.test(error.message)) return "LOCK_TIMEOUT";
  if (/timed out|timeout/i.test(error.message)) return "TIMEOUT";
  if (/sha-?256|checksum/i.test(error.message)) return "CHECKSUM_FAILED";
  if (/launcher/i.test(error.message)) return "LAUNCHER_FAILED";
  if (/verification|invalid ui bundle/i.test(error.message)) return "VERIFY_FAILED";
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" && [
    "EACCES", "ENOENT", "EIO", "ENOSPC", "EPERM", "EEXIST", "ECONNREFUSED", "ETIMEDOUT",
    "OUTCOME_UNKNOWN", "UPGRADE_REQUIRED", "DAEMON_DRAIN_FAILED", "UPDATE_ROLLED_BACK",
    "PORTABLE_INSTALL_UNSUPPORTED", "LOCK_BUSY",
  ].includes(code) ? code : "EXEC_FAILED";
}

function clean(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "")
    .replace(/[a-f\d]{64,}|\bbearer\s+\S+|(?:authorization|(?:session_)?token|ticket)["']?\s*[:=].*$/gi, "[redacted]");
}

// lstat uses FILE_FLAG_OPEN_REPARSE_POINT on Windows. Also reject non-link
// reparse tags which libuv can expose as ordinary files or directories.
function inspect(path: string, directory: boolean) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      (process.getuid && stat.uid !== process.getuid())) throw Error("Unsafe log path");
  if (process.platform === "win32") {
    execFileSync(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; if ([IO.File]::GetAttributes($env:LOG_ITEM) -band 1024) { exit 1 }"],
      { env: { SystemRoot: process.env.SystemRoot, LOG_ITEM: path }, windowsHide: true, timeout: 2000, stdio: "ignore" });
  }
  return stat;
}

export function diagnosticDirectory(create = true) {
  const runtime = resolve(resolveLocalDataHome(), "runtime");
  if (create) mkdirSync(runtime, { recursive: true, mode: 0o700 });
  if (!inspect(runtime, true)) throw Error("Missing runtime");
  const path = logsPath();
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const dir = inspect(path, true);
  if (!dir) throw Error("Missing logs");
  if (process.getuid && (dir.mode & 0o7777) !== 0o700) {
    const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fchmodSync(fd, 0o700); } finally { closeSync(fd); }
  }
  return path;
}

function withFile(path: string, append: boolean, run: (fd: number, size: number) => void) {
  const before = inspect(path, false);
  const flags = append ? constants.O_WRONLY | constants.O_APPEND |
    (before ? 0 : constants.O_CREAT | constants.O_EXCL) : constants.O_RDONLY;
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (before && (stat.ino !== before.ino || stat.dev !== before.dev))) return;
    if (append && process.getuid && (stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
    run(fd, stat.size);
  } finally { closeSync(fd); }
}

// O_APPEND alone cannot serialize the size check and rename across CLI processes.
// Never wait for a competing writer. Reclaim only an abandoned, empty guard directory.
function appendRecord(file: string, record: Buffer) {
  const guard = file + ".lock";
  const held = lstatSync(guard, { throwIfNoEntry: false });
  if (held) {
    if (!held.isDirectory() || Date.now() - held.mtimeMs < 60_000 || !inspect(guard, true)) return;
    rmdirSync(guard);
  }
  mkdirSync(guard, { mode: 0o700 });
  try {
    let rotate = false;
    withFile(file, true, (fd, size) => {
      rotate = size + record.length > limit;
      if (!rotate) writeSync(fd, record);
    });
    if (rotate) {
      inspect(file + ".1", false);
      inspect(file, false);
      renameSync(file, file + ".1");
      withFile(file, true, (fd, size) => { if (!size) writeSync(fd, record); });
    }
  } finally {
    rmdirSync(guard);
  }
}

// Only fixed event names and explicit scalar fields. Never pass raw errors or request data.
export function diagnostic(component: `daemon.${string}` | `cli.${string}`, event: string,
  level: "INFO" | "WARN" | "ERROR" = "INFO", fields: Record<string, string | number | boolean> = {}) {
  try {
    const suffix = Object.entries(fields).map(([key, value]) => " " + key + "=" + value).join("");
    let line = clean(`${new Date().toISOString()} ${level} [${component}] ${event}${suffix}`);
    if (Buffer.byteLength(line) > 2047) {
      let end = 2044;
      const bytes = Buffer.from(line);
      while ((bytes[end]! & 0xc0) === 0x80) end--;
      line = bytes.toString("utf8", 0, end) + "...";
    }
    const record = Buffer.from(line + "\n");
    const file = join(diagnosticDirectory(), component.startsWith("cli.") ? "cli.log" : "daemon.log");
    appendRecord(file, record);
  } catch { /* Logging must never fail the operation. */ }
}

export function readDiagnosticLogs({ source = "all", lines = 100 }: { source?: LogSource; lines?: number } = {}) {
  const count = Math.min(1000, Math.max(1, Math.trunc(lines) || 100));
  const result: string[] = [];
  let dir: string;
  try { dir = diagnosticDirectory(false); } catch { return []; }
  for (const name of sources) {
    if (source !== "all" && source !== name) continue;
    const tail: string[] = [];
    for (const suffix of [".log", ".log.1"]) {
      if (tail.length >= count) break;
      try {
        withFile(join(dir, name + suffix), false, (fd, size) => {
          const buffer = Buffer.alloc(Math.min(size, (count + 1) * 2048));
          const n = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
          const rows = buffer.toString("utf8", 0, n).split("\n");
          if (size > buffer.length) rows.shift();
          tail.unshift(...rows.filter(Boolean).slice(tail.length - count).map(clean));
        });
      } catch { /* Missing or unsafe source. */ }
    }
    result.push(...tail);
  }
  if (source === "all") result.sort((a, b) => a.slice(0, 24).localeCompare(b.slice(0, 24)));
  return result.slice(-count);
}
