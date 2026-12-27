import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveLocalDataHome } from "./data-home.js";

const limit = 2 * 1024 * 1024;
const sources = ["daemon", "cli", "shell", "ui"] as const;
export type LogSource = typeof sources[number] | "all";
export const logsPath = () => resolve(resolveLocalDataHome(), "runtime", "logs");

// Fixed codes only. Messages and causes are inspected for shape, never logged.
const failureCodes = [
  "EACCES", "ENOENT", "EIO", "ENOSPC", "EPERM", "EEXIST", "ECONNREFUSED", "ETIMEDOUT",
  "OUTCOME_UNKNOWN", "UPGRADE_REQUIRED", "DAEMON_DRAIN_FAILED", "UPDATE_ROLLED_BACK",
  "PORTABLE_INSTALL_UNSUPPORTED", "LOCK_BUSY",
];
const timeoutCodes = [
  "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
];
const networkCodes = [
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_DESTROYED", "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "EPROTO",
];

function codeOf(error: Error | undefined) {
  const code = error && (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function failureCode(error: unknown) {
  if (!(error instanceof Error)) return "EXEC_FAILED";
  if (error.name === "ObsidianVaultNotRegisteredError") return "NOT_REGISTERED";
  if (["CodexAppNotInstalledError", "WorkBuddyAppNotInstalledError"].includes(error.name)) return "NOT_INSTALLED";
  if (/locked|lock busy|lock.*timeout|timed out.*lock/i.test(error.message)) return "LOCK_TIMEOUT";
  const cause = error.cause instanceof Error ? error.cause : undefined;
  const code = codeOf(error);
  const causeCode = codeOf(cause);
  if (/redirect/i.test(error.message) || (cause !== undefined && /redirect/i.test(cause.message)))
    return "REDIRECT_BLOCKED";
  if (/unexpected download size/i.test(error.message)) return "SIZE_LIMIT";
  // A top-level ETIMEDOUT keeps its historical dedicated code.
  if (code === "ETIMEDOUT") return "ETIMEDOUT";
  if (error.name === "TimeoutError" || error.name === "AbortError" ||
    [code, causeCode].some(item => item !== undefined && timeoutCodes.includes(item)) ||
    /timed out|timeout/i.test(error.message) ||
    (cause !== undefined && /timed out|timeout/i.test(cause.message))) return "TIMEOUT";
  if (/sha-?256|checksum/i.test(error.message)) return "CHECKSUM_FAILED";
  if (/launcher/i.test(error.message)) return "LAUNCHER_FAILED";
  if (/verification|invalid ui bundle/i.test(error.message)) return "VERIFY_FAILED";
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") {
    if (status === 404) return "HTTP_404";
    if (status === 429) return "HTTP_429";
    if (status >= 400 && status < 500) return "HTTP_4XX";
    if (status >= 500 && status < 600) return "HTTP_5XX";
  }
  // The historical top-level code allowlist keeps precedence over network folding.
  if (code !== undefined && failureCodes.includes(code)) return code;
  if (error.message === "fetch failed" ||
    [code, causeCode].some(item => item !== undefined && networkCodes.includes(item))) return "NETWORK_ERROR";
  return "EXEC_FAILED";
}

function clean(value: string) {
  // Match the remaining suffix once for an unterminated OSC, but keep its text.
  return value.replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:(\x07|\x1b\\|\x9c)|$)/g,
    (sequence, terminator) => terminator ? "" : sequence)
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
    .replace(/[a-f\d]{64,}|\bbearer\s+\S+|(?:authorization|(?:session_)?token|ticket)["']?\s*[:=].*$/gi, "[redacted]")
    .replace(/\s+/g, " ").trim();
}

function check(stat: import("node:fs").Stats, kind: "home" | "directory" | "file") {
  const file = kind === "file";
  if (stat.isSymbolicLink() || !(file ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()))
    throw Error("Unsafe log path");
  if (kind !== "home" && process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== (file ? 0o600 : 0o700)))
    throw Error("Unsafe log permissions");
}

function inspect(path: string, kind: "home" | "directory" | "file") {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) check(stat, kind);
  return stat;
}

// Inspect the configured root before any creation or resolution through links.
function directory(create: boolean) {
  const home = resolve(resolveLocalDataHome());
  const runtime = join(home, "runtime");
  const logs = join(runtime, "logs");
  for (const path of [home, runtime, logs]) {
    const kind = path === home ? "home" : "directory";
    if (inspect(path, kind)) continue;
    if (!create) throw Error("Missing log directory");
    mkdirSync(path, { recursive: path === home, mode: 0o700 });
    if (!inspect(path, kind)) throw Error("Missing log directory");
  }
  return logs;
}

function inspectPair(path: string) {
  inspect(path, "file");
  return inspect(path + ".1", "file");
}

export function diagnosticDirectory() {
  const dir = directory(true);
  for (const source of sources) inspectPair(join(dir, source + ".log"));
  return dir;
}

function withFile(path: string, append: boolean, run: (fd: number, size: number) => void) {
  const before = inspect(path, "file");
  const flags = append ? constants.O_WRONLY | constants.O_APPEND |
    (before ? 0 : constants.O_CREAT | constants.O_EXCL) : constants.O_RDONLY;
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    check(stat, "file");
    const expected = before ?? inspect(path, "file");
    if (!expected || stat.ino !== expected.ino || stat.dev !== expected.dev) throw Error("Log file changed");
    run(fd, stat.size);
  } finally { closeSync(fd); }
}

// O_APPEND alone cannot serialize the size check and rename across CLI processes.
// Never wait for a competing writer. Reclaim only an abandoned, empty guard directory.
function appendRecord(file: string, record: Buffer) {
  inspectPair(file);
  const guard = file + ".lock";
  const held = lstatSync(guard, { throwIfNoEntry: false });
  if (held) {
    if (!held.isDirectory() || Date.now() - held.mtimeMs < 60_000 || !inspect(guard, "directory")) return;
    rmdirSync(guard);
  }
  mkdirSync(guard, { mode: 0o700 });
  try {
    const history = inspectPair(file);
    if (history && history.size > limit) unlinkSync(file + ".1");
    let fullSize = 0;
    withFile(file, true, (fd, size) => {
      if (size + record.length > limit) fullSize = size;
      else writeSync(fd, record);
    });
    if (fullSize) {
      inspectPair(file);
      if (fullSize > limit) unlinkSync(file);
      else renameSync(file, file + ".1");
      withFile(file, true, (fd, size) => { if (!size) writeSync(fd, record); });
    }
  } finally {
    rmdirSync(guard);
  }
}

function sourceOf(component: string) {
  return component.startsWith("cli.") ? "cli" : component.startsWith("ui.") ? "ui" : "daemon";
}

// Only fixed event names and explicit scalar fields. Never pass raw errors or request data.
export function diagnostic(component: `daemon.${string}` | `cli.${string}` | `ui.${string}`, event: string,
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
    const file = join(directory(true), sourceOf(component) + ".log");
    appendRecord(file, record);
  } catch { /* Logging must never fail the operation. */ }
}

export function readDiagnosticLogs({ source = "all", lines = 100 }: { source?: LogSource; lines?: number } = {}) {
  const count = Math.min(1000, Math.max(1, Math.trunc(lines) || 100));
  const result: string[] = [];
  let dir: string;
  try { dir = directory(false); } catch { return []; }
  for (const name of sources) {
    if (source !== "all" && source !== name) continue;
    try { inspectPair(join(dir, name + ".log")); } catch { continue; }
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
