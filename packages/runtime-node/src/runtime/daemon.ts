import { DAEMON_FEATURE_CAPABILITIES } from "@qbase/core/capabilities";
import {verifiedEntry, businessCode, targets} from "../http/http-business.js";
import {StaticUi} from "../http/static-ui.js";
import { checkSocketDirectory,windowsAcl } from "./ipc-security.js";
import { renameSync, writeFileSync, rmSync } from "node:fs";
import { Loopback, type HttpOp, type LoopbackOptions } from "../http/loopback-http.js";
import type { Scope } from "@qbase/core/daemon-protocol";
import { guardManagedStart } from "../distribution/managed-launcher.js";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { formatDisplayPath, runBackupAdd, runBackupList, runBackupOpen, runBackupRemove, runBackupSync } from "../vault/backup.js";
import { parseVaultOpenArgs, runVaultOpen, runVaultSummary } from "../integrations/vault-summary.js";
import {
  runAssetAdd,
  runAssetIngest,
  runAssetPath,
  runCheck,
  runSnapshotLog,
  runSnapshotRestore,
  runSnapshotSave,
  runSnapshotStatus,
} from "../vault/commands.js";
import { resolveInstallIdentity, parseChannel, type Channel, version as CLI_VERSION } from "../distribution/install-identity.js";
import {
  runAssetCheckout,
  assertSessionId,
  runAssetCommit,
  runEject,
  runWorkspaceArchive,
  runWorkspaceInit,
  runWorkspaceList,
} from "../vault/extended-commands.js";
import { pinnedRoot } from "../vault/pinned-root.js";
import { registryEntries, computeVaultKey, resolveRuntimePaths, tryTouchVaultRegistry, type RuntimePaths } from "./runtime-registry.js";
import { TrayActionError, TrayMenuController, type TrayMenuControllerOptions } from "./tray-menu.js";
import { withVaultWriteLock } from "../vault/vault-lock.js";

export const IPC_PROTOCOL_VERSION = 1;

export const DAEMON_EXEC_COMMANDS = [
  "snapshot.status",
  "snapshot.save",
  "snapshot.log",
  "snapshot.restore",
  "asset.add",
  "asset.path",
  "asset.ingest",
  "asset.checkout",
  "asset.commit",
  "check",
  "backup.add",
  "backup.list",
  "backup.open",
  "backup.remove",
  "backup.sync",
  "vault.summary",
  "vault.open",
  "workspace.init",
  "workspace.list",
  "workspace.archive",
  "eject",
] as const;

export const LEGACY_FEATURE_ADVERTISEMENTS = ["vault.onboarding", "integrations.manage"] as const;

export type DaemonCommandName = (typeof DAEMON_EXEC_COMMANDS)[number];

export interface DaemonInfo {
  pid: number;
  instance_id: string;
  install_id: string;
  release_id?: string;
  channel?: Channel;
  daemon_version: string;
  ipc_protocol_version: number;
  capabilities: string[];
  ipc_path: string;
  http_origin?: string;
  token: string;
  started_at: string;
}

export class DaemonOutcomeUnknownError extends Error {
  readonly code = "OUTCOME_UNKNOWN";
  readonly requestId: string;
  readonly command: string;

  constructor(command: string, requestId: string, causeMessage: string) {
    super(
      `Write command "${command}" (requestId=${requestId}) was sent to qbase daemon, but the IPC connection ended before confirmation (${causeMessage}). Refusing to replay locally; inspect repository status before retrying.`,
    );
    this.name = "DaemonOutcomeUnknownError";
    this.requestId = requestId;
    this.command = command;
  }
}

export class DaemonIncompatibleError extends Error {
  readonly code = "DAEMON_INCOMPATIBLE";

  constructor(message: string) {
    super(message);
    this.name = "DaemonIncompatibleError";
  }
}

export class DaemonUnavailableError extends Error {
  readonly code = "DAEMON_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

export interface DaemonExecRequest {
  requestId: string;
  command: DaemonCommandName;
  args: Record<string, unknown>;
  cwd: string;
  vaultRoot: string;
  cliVersion: string;
  isWrite: boolean;
}

export interface DaemonExecResult {
  data: unknown;
  exitCode: number;
}

interface IpcEnvelopeRequest {
  id: string;
  token: string;
  op:
    | HttpOp
    | "http.revoke_session"
    | "health"
    | "shutdown"
    | "exec"
    | "query_request"
    | "tray.menu"
    | "tray.action";
  payload?: unknown;
}

interface IpcEnvelopeResponse {
  id: string;
  ok: boolean;
  target?: string;
  code?: string | undefined;
  error?: string | undefined;
  data?: unknown;
  exitCode?: number | undefined;
}

function isUpgradeRequired(value: unknown): value is { code: "UPGRADE_REQUIRED"; target?: unknown; message?: unknown; error?: unknown } {
  return typeof value === "object" && value !== null && "code" in value && value.code === "UPGRADE_REQUIRED";
}

// Handle both rejected calls and explicit failure results before projecting success fields.
function ipcResult<T>(value: T): T {
  if (isUpgradeRequired(value)) throw value;
  return value;
}

function ipcErrorResponse(id: string, err: unknown, code: string, error: string): IpcEnvelopeResponse {
  if (!isUpgradeRequired(err)) return { id, ok: false, code, error };
  const message = [err.error, err.message].find((v): v is string => typeof v === "string" && !!v.trim());
  return {
    id, ok: false, code: err.code, error: message ?? "Upgrade required",
    ...(typeof err.target === "string" && err.target.trim() ? { target: err.target } : {}),
  };
}

function ipcFailure(response: IpcEnvelopeResponse) {
  const message = response.error?.trim() || response.code || "Daemon refused request";
  if (!response.code || response.code === "DAEMON_UNAVAILABLE") return new DaemonUnavailableError(message);
  if (response.code === "DAEMON_INCOMPATIBLE") return new DaemonIncompatibleError(message);
  return Object.assign(new Error(message), { code: response.code, target: typeof response.target === "string" ? response.target : undefined });
}

function tokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isProcessAlive(pid: number): "alive" | "dead" | "unknown" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

function acquireDaemonLock(paths: RuntimePaths): DatabaseSync {
  const db = new DatabaseSync(paths.daemonLockPath);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

async function acquireStartupInstanceLock(paths: RuntimePaths): Promise<DatabaseSync> {
  // Historical launchers briefly take the instance lock while polling for readiness.
  const deadline = performance.now() + 1000;
  for (;;) {
    try {
      return acquireDaemonLock(paths);
    } catch (error) {
      if (!(error instanceof Error) || !("errcode" in error) || error.errcode !== 5 /* SQLITE_BUSY */ ||
          performance.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

async function removeSocket(paths: RuntimePaths): Promise<void> {
  if (process.platform === "win32") return;
  try {
    if (!(await lstat(paths.ipcPath)).isSocket()) {
      throw new Error("Refusing to remove a non-socket at the daemon IPC path");
    }
    await rm(paths.ipcPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

async function cleanStaleDaemonFiles(paths: RuntimePaths, expected: DaemonInfo): Promise<boolean> {
  let lock: DatabaseSync;
  try {
    lock = acquireDaemonLock(paths);
  } catch {
    return false;
  }
  try {
    const current = await readDaemonInfo(paths);
    if (!current) {
      return await lstat(paths.daemonJsonPath).then(() => false, (err) => err.code === "ENOENT");
    }
    if (
      current.instance_id !== expected.instance_id ||
      current.pid !== expected.pid ||
      isProcessAlive(current.pid) !== "dead"
    ) return false;
    // Never unlink an arbitrary path supplied by daemon.json.
    if (current.ipc_path === paths.ipcPath) await removeSocket(paths);
    await rm(paths.daemonJsonPath);
    return true;
  } finally {
    lock.close(); // SQLite rolls back the ownership transaction on close.
  }
}

export async function readDaemonInfo(paths?: RuntimePaths): Promise<DaemonInfo | undefined> {
  const resolved = paths ?? (await resolveRuntimePaths());
  try {
    if (!(await lstat(resolved.daemonJsonPath)).isFile()) return undefined;
    await checkSocketDirectory(resolved);
    await windowsAcl("file",resolved.daemonJsonPath);
    const raw = await readFile(resolved.daemonJsonPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonInfo>;
    if (
      typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 &&
      typeof parsed.instance_id === "string" && parsed.instance_id.length > 0 &&
      typeof parsed.install_id === "string" && parsed.install_id.length > 0 &&
      ((parsed.release_id === undefined && parsed.channel === undefined) ||
        (typeof parsed.release_id === "string" && /^[0-9a-f]{64}$/.test(parsed.release_id) && parsed.channel !== undefined)) &&
      typeof parsed.daemon_version === "string" &&
      typeof parsed.ipc_protocol_version === "number" &&
      parsed.ipc_path === resolved.ipcPath &&
      typeof parsed.token === "string" && parsed.token.length > 0
    ) {
      return {
        ...(typeof parsed.release_id === "string" ? { release_id: parsed.release_id } : {}),
        ...(parsed.channel !== undefined ? { channel: parseChannel(parsed.channel) } : {}),
        ...(typeof parsed.http_origin === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(parsed.http_origin) ? {http_origin:parsed.http_origin} : {}),
        pid: parsed.pid,
        instance_id: parsed.instance_id,
        install_id: parsed.install_id,
        daemon_version: parsed.daemon_version,
        ipc_protocol_version: parsed.ipc_protocol_version,
        capabilities: Array.isArray(parsed.capabilities) ? parsed.capabilities : [],
        ipc_path: parsed.ipc_path,
        token: parsed.token,
        started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
      };
    }
  } catch {
    // Missing or unreadable daemon.json
  }
  return undefined;
}

export async function sendIpcRequest(
  ipcPath: string,
  req: IpcEnvelopeRequest | {id:string;token:string;op:"status"|"quit_for_update";payload:unknown},
  timeoutMs = 15_000,
): Promise<{ response: IpcEnvelopeResponse; requestSent: boolean }> {
  const wire = JSON.stringify(req) + "\n";
  return new Promise((resolvePromise, rejectPromise) => {
    let requestSent = false;
    let settled = false;
    let buffer = "";
    const socket = createConnection(ipcPath);
    socket.setEncoding("utf8");

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      const wrapped = err as Error & { requestSent?: boolean };
      wrapped.requestSent = requestSent;
      rejectPromise(wrapped);
    };

    const timer = setTimeout(() => {
      finishError(new Error(`IPC request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on("connect", () => {
      if (settled) return;
      // Once queued, even a failed write callback cannot prove non-delivery.
      requestSent = true;
      socket.write(wire, "utf8", (writeErr) => {
        if (writeErr) {
          finishError(writeErr);
          return;
        }
      });
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        if (settled) return;
        try {
          const response = JSON.parse(line) as IpcEnvelopeResponse;
          if (response?.id !== req.id || typeof response.ok !== "boolean" ||
              (req.op === "exec" && response.ok && (!("data" in response) || !Number.isInteger(response.exitCode))) ||
              (response.code !== undefined && typeof response.code !== "string") ||
              (!response.ok && typeof response.error !== "string" && !response.code)) {
            throw new Error("Invalid or mismatched IPC response");
          }
          if (!response.ok && (typeof response.error !== "string" || !response.error.trim())) {
            response.error = response.code || "Daemon refused request";
          }
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          resolvePromise({ response, requestSent });
        } catch (err) {
          finishError(err as Error);
        }
      }
    });

    socket.on("error", (err) => {
      finishError(err);
    });

    socket.on("end", () => {
      if (!settled) {
        finishError(new Error("IPC connection closed before response"));
      }
    });
  });
}

async function executeVaultCommandInDaemon(
  req: DaemonExecRequest,
  before?: (request: DaemonExecRequest) => Promise<void>,
  expectedFingerprint?: string,
): Promise<DaemonExecResult> {
  const { command, args, cwd, vaultRoot, requestId, isWrite } = req;

  const runCore = async (): Promise<DaemonExecResult> => {
    await before?.(req);
    const verified=pinnedRoot.getStore()?await verifiedEntry(computeVaultKey(vaultRoot),expectedFingerprint,vaultRoot):null;
    let exitCode = 0;
    let data: unknown;

    switch (command) {
      case "snapshot.status":
        data = {...await runSnapshotStatus(cwd), ...(verified?{vaultFingerprint:verified.vaultFingerprint}:{})};
        break;
      case "snapshot.save": {
        const res = await runSnapshotSave(cwd, {
          ...(typeof args.message === "string" ? { message: args.message } : {}),
          skipBackup: Boolean(args.skipBackup),
          autoIngest: Boolean(args.autoIngest),
          allowBinary: Boolean(args.allowBinary),
        });
        if (res.backups.some((b) => b.status === "failed")) {
          exitCode = 1;
        }
        data = verified?{created:res.created,commit:res.commit??null,changedFiles:res.changedFiles,backups:targets(res.backups),warnings:[]}:res;
        break;
      }
      case "snapshot.log":
        data = await runSnapshotLog(cwd, {
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        });
        break;
      case "snapshot.restore":
        data = await runSnapshotRestore(cwd, String(args.revision ?? ""), String(args.file ?? ""));
        break;
      case "asset.add":
        data = await runAssetAdd(cwd, String(args.file ?? ""), {
          ...(typeof args.fromMarkdown === "string" ? { fromMarkdown: args.fromMarkdown } : {}),
        });
        break;
      case "asset.path":
        data = await runAssetPath(cwd, String(args.assetId ?? ""), {
          ...(typeof args.fromMarkdown === "string" ? { fromMarkdown: args.fromMarkdown } : {}),
        });
        break;
      case "asset.ingest":
        data = await runAssetIngest(cwd, { dryRun: Boolean(args.dryRun) });
        break;
      case "asset.checkout":
        data = await runAssetCheckout(cwd, String(args.assetId ?? ""));
        break;
      case "asset.commit":
        assertSessionId(args.sessionId);
        data = await runAssetCommit(cwd, args.sessionId);
        break;
      case "check": {
        const res = await runCheck(cwd, {
          fix: Boolean(args.fix),
          cleanJunk: Boolean(args.cleanJunk),
        });
        if (!res.report.ok) exitCode = 1;
        data = res;
        break;
      }
      case "backup.add":
        data = await runBackupAdd(cwd, String(args.targetDir ?? ""), {
          ...(typeof args.name === "string" ? { name: args.name } : {}),
          autoOnSnapshot: args.autoOnSnapshot !== false,
        });
        break;
      case "backup.list":
        {
          const list = await runBackupList(cwd);
          data = verified
            ? list.map(({ name, path, online, autoOnSnapshot, isDefault, stats }) => ({
                name,
                online,
                autoOnSnapshot,
                displayPath: formatDisplayPath(path),
                ...(isDefault !== undefined ? { isDefault } : {}),
                ...(stats ? { stats } : {}),
              }))
            : list;
        }
        break;
      case "backup.open":
        data = await runBackupOpen(cwd, String(args.targetName ?? ""));
        break;
      case "vault.summary":
        data = await runVaultSummary(cwd);
        break;
      case "vault.open": {
        const parsed = parseVaultOpenArgs(args);
        if (!parsed) {
          throw new Error("Invalid vault.open arguments");
        }
        data = await runVaultOpen(cwd, parsed.target, parsed.mode ? { mode: parsed.mode } : undefined);
        break;
      }
      case "backup.remove":
        data = await runBackupRemove(cwd, String(args.name ?? ""));
        break;
      case "backup.sync": {
        const res = await runBackupSync(cwd, {
          ...(typeof args.targetName === "string" ? { targetName: args.targetName } : {}),
        });
        if (res.some((b) => b.status === "failed")) exitCode = 1;
        data = verified?{targets:targets(res)}:res;
        break;
      }
      case "workspace.init":
        data = await runWorkspaceInit(cwd, String(args.slug ?? ""), {
          ...(typeof args.rootDir === "string" ? { rootDir: args.rootDir } : {}),
          ...(typeof args.project === "string" ? { project: args.project } : {}),
        });
        break;
      case "workspace.list":
        data = await runWorkspaceList(cwd);
        break;
      case "workspace.archive":
        data = await runWorkspaceArchive(cwd, String(args.slugOrId ?? ""));
        break;
      case "eject":
        data = await runEject(cwd, String(args.outDir ?? ""));
        break;
      default:
        command satisfies never;
        throw new Error(`Unsupported daemon command: ${String(command)}`);
    }

    return { data, exitCode };
  };

  const result = isWrite
    ? await withVaultWriteLock(vaultRoot, { command, holder: "daemon", cwd, requestId }, runCore)
    : await runCore();

  if (!pinnedRoot.getStore()) void tryTouchVaultRegistry(vaultRoot);
  return result;
}

export interface RunningDaemonHandle {
  info: DaemonInfo;
  close: () => Promise<void>;
}

// Coordinate all installs sharing this runtime, including foreground launches.
// The updater holds this gate until commit. Only its own child can request
// permission over the inherited IPC pipe, after acquiring the instance lock.
export async function acquireStartupGate() {
  const paths = await resolveRuntimePaths();
  await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
  return acquireDaemonLock({ ...paths, daemonLockPath: paths.daemonLockPath + ".startup" });
}

async function authorizeChild(releaseId: string) {
  if (!process.send || !process.connected) throw new Error("Missing updater IPC");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Updater authorization timed out")), 5000);
    process.once("message", message => {
      clearTimeout(timer);
      if (message === releaseId) resolve();
      else reject(new Error("Updater rejected release"));
    });
    process.send!({ releaseId });
  });
  process.disconnect();
}

export async function startDaemonServer(options?: {
  uiReleaseDir?: string;
  onBeforeExec?: (req: DaemonExecRequest) => Promise<void>;
  loopbackOptions?: LoopbackOptions;
  trayMenuOptions?: Omit<TrayMenuControllerOptions, "instanceId">;
}): Promise<RunningDaemonHandle> {
  await mkdir((await resolveRuntimePaths()).runtimeDir, { recursive: true, mode: 0o700 });
  // realpath can resolve a symlinked parent only after the data home exists.
  const paths = await resolveRuntimePaths();

  await checkSocketDirectory(paths,true);
  await windowsAcl("dir",paths.runtimeDir);
  // Acquire scope-level OS-released daemon ownership lock before touching socket or metadata.
  const identity = resolveInstallIdentity();
  const authorized = process.env.QBASE_UPDATE_CHILD === identity.releaseId;
  const gate = authorized ? undefined : await acquireStartupGate();
  let instanceLockDb: DatabaseSync;
  let installLock;
  try {
    if (!authorized) installLock = await guardManagedStart(identity);
    instanceLockDb = await acquireStartupInstanceLock(paths);
  } catch (err) {
    const existing = await readDaemonInfo(paths);
    throw new Error(
      existing
        ? `qbase daemon is already running for this scope (pid=${existing.pid}, instance=${existing.instance_id})`
        : `Cannot acquire daemon scope lock: ${String(err)}`,
    );
  } finally {
    installLock?.release();
    gate?.close();
  }

  let draining = false;
  let inFlight = 0;
  const drained = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  let server: Server | undefined;
  const tmpPath = `${paths.daemonJsonPath}.${randomUUID()}.tmp`;
  type RecentResult = Omit<IpcEnvelopeResponse, "id">;
  const recentResults = new Map<string, RecentResult>();
  const MAX_RECENT = 128;

  try {
    if (authorized) await authorizeChild(identity.releaseId);
    await removeSocket(paths);

    const info: DaemonInfo = {
      pid: process.pid,
      instance_id: `d_${randomBytes(8).toString("hex")}`,
      install_id: identity.installId,
      release_id: identity.releaseId,
      channel: identity.channel,
      daemon_version: CLI_VERSION,
      ipc_protocol_version: IPC_PROTOCOL_VERSION,
      capabilities: [...DAEMON_EXEC_COMMANDS, ...LEGACY_FEATURE_ADVERTISEMENTS, ...DAEMON_FEATURE_CAPABILITIES],
      ipc_path: paths.ipcPath,
      token: randomBytes(32).toString("hex"),
      started_at: new Date().toISOString(),
    };

    const recordRecent = (
      requestId: string,
      entry: RecentResult,
    ): void => {
      recentResults.set(requestId, entry);
      if (recentResults.size > MAX_RECENT) {
        const oldest = recentResults.keys().next().value;
        if (oldest !== undefined) recentResults.delete(oldest);
      }
    };

    const pendingWrites = new Set<string>();
    async function executeTrackedCommand(input: DaemonExecRequest, owner?: string, expectedFingerprint?: string): Promise<DaemonExecResult> {
      if (draining) throw new DaemonUnavailableError("Daemon draining");
      const { command, args, requestId } = input;
      const isWrite =
        command === "check"
          ? Boolean(args.fix || args.cleanJunk)
          : command === "asset.ingest"
            ? !args.dryRun
            : !["snapshot.status", "snapshot.log", "backup.list", "backup.open", "vault.summary", "vault.open", "workspace.list", "asset.path"].includes(command);
      const key = JSON.stringify([owner ?? null, requestId]);
      if (isWrite && (pendingWrites.has(key) || recentResults.has(key)))
        throw Object.assign(Error("Duplicate request"), { code: "OUTCOME_UNKNOWN" });
      if (isWrite) pendingWrites.add(key);
      inFlight++;
      const req = { ...input, isWrite };
      try {
        const result = owner
          ? await pinnedRoot.run(req.vaultRoot, async () => {
              await verifiedEntry(computeVaultKey(req.vaultRoot),expectedFingerprint,req.vaultRoot);
              return executeVaultCommandInDaemon(req, options?.onBeforeExec, expectedFingerprint);
            })
          : await executeVaultCommandInDaemon(req, options?.onBeforeExec);
        if (!owner) {
          ipcResult(result);
          ipcResult(result.data);
        }
        if (isWrite) recordRecent(key, { ok: true, ...result });
        return result;
      } catch (err) {
        if (isWrite) {
          if (!owner && isUpgradeRequired(err)) {
            const { id: _id, ...failure } = ipcErrorResponse(requestId, err, err.code, "Upgrade required");
            recordRecent(key, failure);
          } else {
            const code = owner ? businessCode(err) : "EXEC_FAILED";
            recordRecent(key, { ok: false, error: code, ...(owner ? { code } : {}) });
          }
        }
        throw err;
      } finally {
        if (isWrite) {
          pendingWrites.delete(key);
          http.events.mutated(computeVaultKey(req.vaultRoot));
        }
        if (--inFlight === 0 && draining) drained.resolve();
      }
    }

    const ui = new StaticUi(identity.kind === "source" && options?.uiReleaseDir
      ? resolveInstallIdentity(options.uiReleaseDir)
      : identity);
    const health = () => {
      const { token, ipc_path, ...publicInfo } = info;
      return { ...publicInfo, ...ui.capability, draining, in_flight: inFlight };
    };
    async function trackWrite<T>(fn: () => Promise<T>): Promise<T> {
      if (draining) throw new DaemonUnavailableError("Daemon draining");
      inFlight++;
      try {
        return await fn();
      } finally {
        if (--inFlight === 0 && draining) drained.resolve();
      }
    }

    const trayMenu = new TrayMenuController({
      instanceId: info.instance_id,
      ...(options?.trayMenuOptions ?? {}),
    });

    const http = new Loopback(
      {
        health,
        execute: executeTrackedCommand,
        outcome: (key) => recentResults.get(key),
        trackWrite,
        onVaultAccessed: (vk) => trayMenu.setLastActiveVaultKey(vk),
        onIntegrationsChanged: () => trayMenu.invalidate({ integrations: true }),
        onRegistryChanged: () => trayMenu.invalidate({ integrations: false }),
      },
      (origin) => {
        try {
          writeFileSync(tmpPath, JSON.stringify({ ...info, http_origin: origin }), { mode: 0o600, flag: "wx" });
          renameSync(tmpPath, paths.daemonJsonPath);
          info.http_origin = origin;
        } finally {
          rmSync(tmpPath, { force: true });
        }
      },
      ui,
      options?.loopbackOptions,
    );

    const beginDrain = (): Promise<void> => {
      draining = true;
      http.drain();
      if (inFlight === 0) drained.resolve();
      return drained.promise;
    };

    let closing: Promise<void> | undefined;
    const shutdownServer = (): Promise<void> => {
      closing ??= beginDrain().then(async () => {
        await http.finish();
        // Let concurrent shutdown handlers enqueue their replies before ending sockets.
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          await new Promise<void>((resolve) => {
            server!.close(() => resolve());
            for (const socket of sockets) {
              // A peer that never reads or closes must not pin the scope forever.
              const timer = setTimeout(() => socket.destroy(), 1000);
              socket.once("close", () => clearTimeout(timer));
              socket.end(() => socket.destroy());
            }
          });
          const current = await readDaemonInfo(paths);
          if (current?.instance_id === info.instance_id) await rm(paths.daemonJsonPath, { force: true });
        } finally {
          instanceLockDb.close();
        }
      });
      return closing;
    };

    const writeResponse = (socket: Socket, resp: IpcEnvelopeResponse): void => {
      if (!socket.destroyed && socket.writable) {
        if (!resp.ok) {
          resp.code = resp.code?.trim() || "IPC_FAILED";
          resp.error = resp.error?.trim() || resp.code;
        }
        socket.write(JSON.stringify(resp) + "\n", "utf8", (err) => {
          if (err && !socket.destroyed) {
            socket.destroy();
          }
        });
      }
    };

    server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let pending = 0;
      socket.on("end", () => {
        if (pending === 0) socket.end();
      });
      socket.on("error", () => {
        if (!socket.destroyed) {
          socket.destroy();
        }
      });
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
          if (!line) continue;

          pending++;
          void (async () => {
            let req: IpcEnvelopeRequest;
            try {
              req = JSON.parse(line) as IpcEnvelopeRequest;
            } catch {
              writeResponse(socket, { id: "unknown", ok: false, code: "BAD_REQUEST", error: "Invalid JSON" });
              return;
            }

            if (!req || typeof req.id !== "string" || typeof req.op !== "string") {
              writeResponse(socket, { id: "unknown", ok: false, code: "BAD_REQUEST", error: "Invalid request" });
              return;
            }
            if (typeof req.token !== "string" || !tokenEquals(info.token, req.token)) {
              writeResponse(socket, { id: req.id ?? "unknown", ok: false, code: "UNAUTHORIZED", error: "Invalid token" });
              return;
            }

            if(req.op==="http.revoke_session"){
              const p=req.payload as {expectedInstanceId?:string;session_token?:string};
              if(p?.expectedInstanceId!==info.instance_id||typeof p.session_token!=="string")
                writeResponse(socket,{id:req.id,ok:false,code:"BAD_REQUEST",error:"Invalid session revocation"});
              else writeResponse(socket,{id:req.id,ok:true,data:{revoked:http.revoke(p.session_token)}});
              return;
            }
            if (req.op === "health") {
              try {
                ipcResult(http.checkUi());
                writeResponse(socket, { id: req.id, ok: true, data: health() });
              } catch (err) {
                writeResponse(socket, ipcErrorResponse(req.id, err, "DAEMON_UNAVAILABLE", "Daemon unavailable"));
              }
              return;
            }

            if (
              req.op === "http.ensure" ||
              req.op === "http.issue_session" ||
              req.op === "http.issue_ticket" ||
              req.op === "registry.changed"
            ) {
              const p = req.payload as Partial<DaemonInfo> & { scope?: Scope; api_compat?: unknown };
              const scope = p?.scope ?? "read";
              if (
                draining ||
                !p ||
                !["read", "read_write"].includes(scope) ||
                !(["instance_id", "install_id", "release_id", "channel"] as const).every((k) => p[k] === info[k])
              ) {
                writeResponse(socket, { id: req.id, ok: false, code: "DAEMON_UNAVAILABLE", error: "Daemon unavailable" });
                return;
              }
              if (
                (req.op === "http.issue_session" || req.op === "http.issue_ticket") &&
                p.api_compat !== undefined &&
                (typeof p.api_compat !== "number" || !Number.isSafeInteger(p.api_compat) || p.api_compat < 1)
              ) {
                writeResponse(socket, { id: req.id, ok: false, code: "BAD_REQUEST", error: "Invalid api_compat" });
                return;
              }
              try {
                const hint = req.op === "http.issue_session"
                  ? await registryEntries()
                      .then(entries => ({ shell_hint: entries.length ? "workspace" : "welcome" }))
                      .catch(() => ({}))
                  : {};
                const data =
                  req.op === "registry.changed"
                    ? (trayMenu.invalidate({ integrations: true }), (await http.events.registryChanged()) ?? {})
                    : await http.issue(req.op, scope, p.api_compat === 1);
                writeResponse(socket, { id: req.id, ok: true, data: { ...ipcResult(data), ...hint, instance_id: info.instance_id } });
              } catch (err) {
                writeResponse(socket, ipcErrorResponse(req.id, err, "DAEMON_UNAVAILABLE", "Daemon unavailable"));
              }
              return;
            }

            if (req.op === "tray.menu" || req.op === "tray.action") {
              const p = req.payload as (Partial<DaemonInfo> & { action_id?: unknown }) | undefined;
              if (
                draining ||
                !p ||
                !(["instance_id", "install_id", "release_id", "channel"] as const).every((k) => p[k] === info[k])
              ) {
                writeResponse(socket, {
                  id: req.id,
                  ok: false,
                  code: "DAEMON_UNAVAILABLE",
                  error: "Daemon unavailable",
                });
                return;
              }
              if (req.op === "tray.menu") {
                try {
                  const snapshot = ipcResult(await trayMenu.getSnapshot());
                  writeResponse(socket, {
                    id: req.id,
                    ok: true,
                    data: { ...snapshot, instance_id: info.instance_id },
                  });
                } catch (err) {
                  writeResponse(socket, ipcErrorResponse(req.id, err, "EXEC_FAILED", "Failed to build tray menu"));
                }
                return;
              }
              try {
                const res = ipcResult(await trackWrite(() => trayMenu.executeAction(p.action_id)));
                writeResponse(socket, {
                  id: req.id,
                  ok: true,
                  data: { opened: res.opened, instance_id: info.instance_id },
                });
              } catch (err) {
                const failure = err instanceof DaemonUnavailableError
                  ? ipcErrorResponse(req.id, err, err.code, "Daemon unavailable")
                  : err instanceof TrayActionError
                    ? ipcErrorResponse(req.id, err, err.code, err.message)
                    : ipcErrorResponse(req.id, err, "EXEC_FAILED", "Failed to execute tray action");
                writeResponse(socket, failure);
              }
              return;
            }

            if (req.op === "query_request") {
              const payload = req.payload as { requestId?: string } | undefined;
              const found = payload?.requestId ? recentResults.get(JSON.stringify([null,payload.requestId])) : undefined;
              writeResponse(socket, {
                id: req.id,
                ok: true,
                data: found ?? null,
              });
              return;
            }

            if (req.op === "shutdown") {
              const payload = req.payload as { drainTimeoutMs?: unknown; expectedInstanceId?: string } | undefined;
              if (payload?.expectedInstanceId !== undefined && payload.expectedInstanceId !== info.instance_id) {
                writeResponse(socket, { id: req.id, ok: false, code: "DAEMON_UNAVAILABLE", error: "Daemon instance changed" });
                return;
              }
              const rawDrain =
                typeof payload?.drainTimeoutMs === "number" && Number.isFinite(payload.drainTimeoutMs)
                  ? payload.drainTimeoutMs
                  : 4000;
              const drainTimeoutMs = Math.min(Math.max(rawDrain, 50), 30_000);
              const timeout = Promise.withResolvers<boolean>();
              const timer = setTimeout(() => timeout.resolve(false), drainTimeoutMs);
              const complete = await Promise.race([beginDrain().then(() => true), timeout.promise]);
              clearTimeout(timer);
              writeResponse(socket, { id: req.id, ok: true, data: { drained: complete } });
              void shutdownServer().catch((err) => console.error("Daemon shutdown failed", err));
              return;
            }

            if (req.op === "exec") {
              if (draining) {
                writeResponse(socket, {
                  id: req.id,
                  ok: false,
                  code: "DAEMON_UNAVAILABLE",
                  error: "qbase daemon is shutting down or upgrading",
                });
                return;
              }

              const payload = req.payload as DaemonExecRequest;
              if (
                !payload || payload.requestId !== req.id || !payload.args ||
                typeof payload.args !== "object" || Array.isArray(payload.args) ||
                typeof payload.cwd !== "string" || typeof payload.vaultRoot !== "string" ||
                typeof payload.isWrite !== "boolean" || !DAEMON_EXEC_COMMANDS.includes(payload.command)
              ) {
                writeResponse(socket, { id: req.id, ok: false, code: "BAD_REQUEST", error: "Invalid exec payload" });
                return;
              }
              try {
                const res = await executeTrackedCommand(payload);
                writeResponse(socket, {
                  id: req.id,
                  ok: true,
                  data: res.data,
                  exitCode: res.exitCode,
                });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                const code =
                  err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
                    ? (err as { code: string }).code
                    : "EXEC_FAILED";
                writeResponse(socket, ipcErrorResponse(req.id, err, code, message));
              }
              return;
            }

            writeResponse(socket, { id: req.id, ok: false, code: "BAD_REQUEST", error: `Unknown op: ${String(req.op)}` });
          })().catch(() => socket.destroy()).finally(() => {
            pending--;
            if (pending === 0 && socket.readableEnded) socket.end();
          });
        }
      });
    });

    const listener = server;
    await new Promise<void>((resolveListen, rejectListen) => {
      listener.once("error", rejectListen);
      listener.listen(paths.ipcPath, () => {
        listener.off("error", rejectListen);
        resolveListen();
      });
    });
    listener.on("error", (err) => {
      console.error("Daemon listener error", err);
    });

    if (process.platform !== "win32") {
      await chmod(paths.ipcPath, 0o600);
    } else {
      await windowsAcl("pipe",paths.ipcPath);
    }

    await writeFile(tmpPath, JSON.stringify(info, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await windowsAcl("file",tmpPath);
    await rename(tmpPath, paths.daemonJsonPath);

    return { info, close: shutdownServer };
  } catch (err) {
    if (server?.listening) {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    instanceLockDb.close();
    throw err;
  }
}

export type Discovery =
  | { state: "running"; running: true; info: DaemonInfo; stale?: false }
  | { state: "absent" | "confirmedDead" | "unknown"; running: false; info?: DaemonInfo; stale?: boolean };

export async function getDaemonStatus(): Promise<Discovery> {
  return discoverDaemon();
}

async function discoverDaemon(expectedChildPid?: number): Promise<Discovery> {
  const paths = await resolveRuntimePaths();
  const info = await readDaemonInfo(paths);
  const unknown = { state: "unknown", running: false, ...(info ? { info } : {}) } as const;
  try {
    // Readiness only needs positive health proof. Probing absence takes the
    // same nonblocking SQLite lock the foreground child needs to start.
    if (expectedChildPid !== undefined && info?.pid !== expectedChildPid) return unknown;
    if (info && info.ipc_path !== paths.ipcPath) return unknown;
    if (!info || isProcessAlive(info.pid) === "dead") {
      await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
      const lock = acquireDaemonLock(paths);
      try {
        if (!info) {
          const missing = await lstat(paths.daemonJsonPath).then(() => false, err => err.code === "ENOENT");
          return missing ? { state: "absent", running: false } : unknown;
        }
        const current = await readDaemonInfo(paths);
        return current && JSON.stringify(current) === JSON.stringify(info) && isProcessAlive(info.pid) === "dead"
          ? { state: "confirmedDead", running: false, info, stale: true } : unknown;
      } finally {
        lock.close();
      }
    }
    if (!info.release_id || !info.channel || info.install_id === "unknown" ||
        info.ipc_protocol_version !== IPC_PROTOCOL_VERSION) return unknown;
    const { response } = await sendIpcRequest(info.ipc_path, { id: randomUUID(), token: info.token, op: "health" }, 1500);
    if (!response.ok && isUpgradeRequired(response)) throw ipcFailure(response);
    const health = response.data as Partial<DaemonInfo> & { draining?: boolean };
    const keys = ["pid", "instance_id", "install_id", "release_id", "channel", "daemon_version", "ipc_protocol_version"] as const;
    if (response.ok && health?.draining === false && keys.every(key => health[key] === info[key])) {
      return { state: "running", running: true, info };
    }
  } catch (err) {
    if (isUpgradeRequired(err)) throw err;
    // Lock contention, unreadable metadata and IPC failures cannot prove absence.
  }
  return unknown;
}

export async function stopDaemon(
  drainTimeoutMs = 4000,
  expectedInstanceId?: string,
): Promise<{ stopped: boolean; wasRunning: boolean; drained: boolean }> {
  const paths = await resolveRuntimePaths();
  const info = await readDaemonInfo(paths);
  if (expectedInstanceId !== undefined && info?.instance_id !== expectedInstanceId) {
    throw new DaemonUnavailableError("Daemon instance changed before shutdown");
  }
  if (!info) {
    return { stopped: true, wasRunning: false, drained: true };
  }

  const stopStale = async () => {
    if (!(await cleanStaleDaemonFiles(paths, info))) {
      throw new DaemonUnavailableError("Daemon ownership changed during shutdown; check daemon status");
    }
    return { stopped: true, wasRunning: false, drained: true };
  };
  if (isProcessAlive(info.pid) === "dead") return stopStale();

  // Transport timeout strictly exceeds server drain deadline so long writes return `drained: false` cleanly.
  const transportTimeoutMs = drainTimeoutMs + 2500;
  let drained: boolean;
  try {
    const { response } = await sendIpcRequest(
      info.ipc_path,
      { id: randomUUID(), token: info.token, op: "shutdown", payload: { drainTimeoutMs, expectedInstanceId } },
      transportTimeoutMs,
    );
    if (!response.ok) {
      throw ipcFailure(response);
    }
    const respData = response.data as { drained?: unknown } | undefined;
    if (typeof respData?.drained !== "boolean") throw new Error("Invalid daemon shutdown response");
    drained = respData.drained;
  } catch (err) {
    if (isProcessAlive(info.pid) === "dead") return stopStale();
    throw err;
  }

  if (!drained) return { stopped: false, wasRunning: true, drained };
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const stopped = info.pid === process.pid
      ? (await readDaemonInfo(paths))?.instance_id !== info.instance_id
      : isProcessAlive(info.pid) === "dead";
    if (stopped) return { stopped: true, wasRunning: true, drained };
    await new Promise((r) => setTimeout(r, 40));
  }
  return { stopped: false, wasRunning: true, drained };
}

export interface StartDaemonBackgroundOptions {
  updateReleaseId?: string;
  nodePath?: string;
  cliEntryPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export async function startDaemonBackground(
  cliEntryPathOrOptions?: string | StartDaemonBackgroundOptions,
): Promise<DaemonInfo> {
  const opts: StartDaemonBackgroundOptions =
    typeof cliEntryPathOrOptions === "string"
      ? { cliEntryPath: cliEntryPathOrOptions }
      : (cliEntryPathOrOptions ?? {});

  if (!opts.updateReleaseId) {
    const gate = await acquireStartupGate();
    gate.close();
  }
  const existing = await getDaemonStatus();
  if (existing.running && existing.info) {
    if (opts.updateReleaseId) throw new Error("Unexpected running daemon during update");
    if (existing.info.release_id !== resolveInstallIdentity().releaseId) {
      throw new Error("Another release owns the running daemon. Check daemon status before restarting.");
    }
    return existing.info;
  }

  const nodePath = opts.nodePath ?? process.execPath;
  const entry = opts.cliEntryPath ?? process.argv[1];
  if (!entry) {
    throw new Error("Cannot determine CLI entrypoint to spawn qbase daemon");
  }

  const env={...(opts.env??process.env)};
  if(resolveInstallIdentity().kind==="managed"||opts.updateReleaseId){
    delete env.QBASE_UI_DIR;
    delete env.QBASE_UI_ALLOW_WRITE;
  }
  const child = spawn(nodePath, [entry, "daemon", "start", "--foreground"], {
    detached: true,
    windowsHide: true,
    stdio: opts.updateReleaseId ? ["ignore", "ignore", "ignore", "ipc"] : "ignore",
    env: opts.updateReleaseId ? { ...env, QBASE_UPDATE_CHILD: opts.updateReleaseId } : env,
  });
  if (opts.updateReleaseId) child.once("message", (message: { releaseId?: string }) => {
    if (message?.releaseId === opts.updateReleaseId && child.connected) child.send(opts.updateReleaseId!);
  });
  let spawnError: Error | undefined;
  let childExited = false;
  child.once("error", (err) => {
    spawnError = err;
    childExited = true;
  });
  child.once("exit", () => {
    childExited = true;
  });
  child.unref();

  const deadline = Date.now() + (opts.timeoutMs ?? (process.platform === "win32" ? 30000 : 5000));
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const status = await discoverDaemon(child.pid);
    if (status.running && status.info.pid === child.pid) {
      return status.info;
    }
    if (childExited) {
      throw new Error("Spawned qbase daemon exited before becoming ready");
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  let confirmedExited = childExited;
  if (!confirmedExited && child.pid) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore if already exited or inaccessible
    }
    const exitDeadline = Date.now() + 1500;
    while (Date.now() < exitDeadline) {
      if (childExited || isProcessAlive(child.pid) === "dead") {
        confirmedExited = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  const timeoutErr = new Error("Timed out waiting for qbase daemon to become ready") as Error & {
    childExited?: boolean;
    childPid?: number;
  };
  timeoutErr.childExited = confirmedExited;
  if (child.pid) timeoutErr.childPid = child.pid;
  throw timeoutErr;
}

export async function tryForwardToDaemon(
  req: Omit<DaemonExecRequest, "requestId" | "cliVersion">,
  options?: { timeoutMs?: number },
): Promise<{ forwarded: true; result: DaemonExecResult } | { forwarded: false; reason: string }> {
  const paths = await resolveRuntimePaths();
  let info = await readDaemonInfo(paths);
  if (!info) return { forwarded: false, reason: "not-running" };

  // Only retry discovery before sending. A replacement must pass every compatibility check.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (isProcessAlive(info.pid) !== "dead") {
      try {
        return await forwardToInstance(info, req, options?.timeoutMs);
      } catch (err) {
        if ((err as { requestSent?: boolean }).requestSent !== false || isProcessAlive(info.pid) !== "dead") {
          throw err;
        }
      }
    }
    if (await cleanStaleDaemonFiles(paths, info)) {
      return { forwarded: false, reason: "stale-cleaned" };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    info = (await readDaemonInfo(paths)) ?? info;
  }
  throw new DaemonUnavailableError("Cannot confirm daemon ownership; retry after startup or shutdown");
}

async function forwardToInstance(
  info: DaemonInfo,
  req: Omit<DaemonExecRequest, "requestId" | "cliVersion">,
  timeoutMs = 30_000,
): Promise<{ forwarded: true; result: DaemonExecResult }> {
  if (info.ipc_protocol_version !== IPC_PROTOCOL_VERSION) {
    throw new DaemonIncompatibleError(
      `Incompatible qbase daemon IPC protocol (daemon=${info.ipc_protocol_version}, cli=${IPC_PROTOCOL_VERSION}). Restart daemon with \`qbase daemon stop && qbase daemon start\`.`,
    );
  }
  if (req.isWrite && (info.daemon_version !== CLI_VERSION || info.release_id !== resolveInstallIdentity().releaseId)) {
    throw new DaemonIncompatibleError(
      `qbase daemon version mismatch for write command (daemon=${info.daemon_version}, cli=${CLI_VERSION}). Restart daemon with \`qbase daemon stop && qbase daemon start\`.`,
    );
  }
  if (!info.capabilities.includes(req.command)) {
    throw new DaemonIncompatibleError(
      `qbase daemon does not support command "${req.command}". Restart daemon with \`qbase daemon stop && qbase daemon start\`.`,
    );
  }

  const requestId = randomUUID();
  const fullPayload: DaemonExecRequest = {
    ...req,
    requestId,
    cliVersion: CLI_VERSION,
  };

  try {
    const { response } = await sendIpcRequest(
      info.ipc_path,
      { id: requestId, token: info.token, op: "exec", payload: fullPayload },
      timeoutMs,
    );

    if (!response.ok) throw ipcFailure(response);

    return {
      forwarded: true,
      result: {
        data: response.data,
        exitCode: response.exitCode ?? 0,
      },
    };
  } catch (err) {
    const requestSent = Boolean((err as { requestSent?: boolean } | null)?.requestSent);
    if (requestSent && req.isWrite) {
      throw new DaemonOutcomeUnknownError(
        req.command,
        requestId,
        err instanceof Error ? err.message : String(err),
      );
    }
    throw err;
  }
}

export async function requestHttp(op: HttpOp, scope: Scope = "read", api_compat?: number) {
  const status = await getDaemonStatus();
  const local = resolveInstallIdentity();
  if (
    !status.running ||
    local.releaseId !== status.info.release_id ||
    local.installId !== status.info.install_id ||
    local.channel !== status.info.channel
  )
    throw new DaemonUnavailableError("No compatible daemon");
  const { ipc_path, token, instance_id, install_id, release_id, channel } = status.info;
  const id = randomUUID();
  const { response } = await sendIpcRequest(ipc_path, {
    id,
    token,
    op,
    payload: { instance_id, install_id, release_id, channel, scope,api_compat },
  });
  const data = response.data as { instance_id: string; origin: string; scope?:Scope; ticket?: string; session_token?: string; shell_hint?: "welcome" | "workspace" };
  if (!response.ok) throw ipcFailure(response);
  if (
    response.id !== id ||
    data?.instance_id !== instance_id ||
    (op !== "registry.changed" && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(data.origin))
  )
    throw new DaemonUnavailableError("HTTP unavailable");
  return data;
}
