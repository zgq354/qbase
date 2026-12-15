import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runBackupAdd, runBackupList, runBackupRemove, runBackupSync } from "./backup.js";
import {
  runAssetAdd,
  runAssetIngest,
  runAssetPath,
  runCheck,
  runSnapshotLog,
  runSnapshotRestore,
  runSnapshotSave,
  runSnapshotStatus,
} from "./commands.js";
import { version as CLI_VERSION } from "./distribution.js";
import {
  runAssetCheckout,
  runAssetCommit,
  runEject,
  runWorkspaceArchive,
  runWorkspaceInit,
  runWorkspaceList,
} from "./extended-commands.js";
import { resolveRuntimePaths, tryTouchVaultRegistry, type RuntimePaths } from "./runtime-registry.js";
import { withVaultWriteLock } from "./vault-lock.js";

export const IPC_PROTOCOL_VERSION = 1;

export const DAEMON_CAPABILITIES = [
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
  "backup.remove",
  "backup.sync",
  "workspace.init",
  "workspace.list",
  "workspace.archive",
  "eject",
] as const;

export type DaemonCommandName = (typeof DAEMON_CAPABILITIES)[number];

export interface DaemonInfo {
  pid: number;
  instance_id: string;
  install_id: string;
  daemon_version: string;
  ipc_protocol_version: number;
  capabilities: string[];
  ipc_path: string;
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
  op: "health" | "shutdown" | "exec" | "query_request";
  payload?: unknown;
}

interface IpcEnvelopeResponse {
  id: string;
  ok: boolean;
  code?: string | undefined;
  error?: string | undefined;
  data?: unknown;
  exitCode?: number | undefined;
}

function computeInstallId(): string {
  const entrypoint = process.argv[1] || process.execPath;
  return createHash("sha256").update(dirname(entrypoint)).digest("hex").slice(0, 12);
}

function tokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isProcessAlive(pid: number): "alive" | "dead" | "unknown" {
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

export async function readDaemonInfo(paths?: RuntimePaths): Promise<DaemonInfo | undefined> {
  const resolved = paths ?? (await resolveRuntimePaths());
  try {
    const raw = await readFile(resolved.daemonJsonPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonInfo>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.instance_id === "string" &&
      typeof parsed.daemon_version === "string" &&
      typeof parsed.ipc_protocol_version === "number" &&
      typeof parsed.ipc_path === "string" &&
      typeof parsed.token === "string"
    ) {
      return {
        pid: parsed.pid,
        instance_id: parsed.instance_id,
        install_id: typeof parsed.install_id === "string" ? parsed.install_id : "unknown",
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

async function sendIpcRequest(
  ipcPath: string,
  req: IpcEnvelopeRequest,
  timeoutMs = 15_000,
): Promise<{ response: IpcEnvelopeResponse; requestSent: boolean }> {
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
      const wire = JSON.stringify(req) + "\n";
      socket.write(wire, "utf8", (writeErr) => {
        if (writeErr) {
          finishError(writeErr);
          return;
        }
        requestSent = true;
      });
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        try {
          const response = JSON.parse(line) as IpcEnvelopeResponse;
          resolvePromise({ response, requestSent: true });
        } catch (err) {
          rejectPromise(err);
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

async function executeVaultCommandInDaemon(req: DaemonExecRequest): Promise<DaemonExecResult> {
  const { command, args, cwd, vaultRoot, requestId, isWrite } = req;

  const runCore = async (): Promise<DaemonExecResult> => {
    let exitCode = 0;
    let data: unknown;

    switch (command) {
      case "snapshot.status":
        data = await runSnapshotStatus(cwd);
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
        data = res;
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
        data = await runAssetCommit(cwd, String(args.sessionId ?? ""));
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
        data = await runBackupList(cwd);
        break;
      case "backup.remove":
        data = await runBackupRemove(cwd, String(args.name ?? ""));
        break;
      case "backup.sync": {
        const res = await runBackupSync(cwd, {
          ...(typeof args.targetName === "string" ? { targetName: args.targetName } : {}),
        });
        if (res.some((b) => b.status === "failed")) exitCode = 1;
        data = res;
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
        throw new Error(`Unsupported daemon command: ${String(command)}`);
    }

    return { data, exitCode };
  };

  const result = isWrite
    ? await withVaultWriteLock(vaultRoot, { command, holder: "daemon", cwd, requestId }, runCore)
    : await runCore();

  void tryTouchVaultRegistry(vaultRoot);
  return result;
}

export interface RunningDaemonHandle {
  info: DaemonInfo;
  close: () => Promise<void>;
}

export async function startDaemonServer(options?: {
  onBeforeExec?: (req: DaemonExecRequest) => Promise<void>;
}): Promise<RunningDaemonHandle> {
  const paths = await resolveRuntimePaths();
  await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });

  // Acquire scope-level OS-released daemon ownership lock before touching socket or metadata.
  let instanceLockDb: DatabaseSync | undefined;
  try {
    const candidate = new DatabaseSync(paths.daemonLockPath);
    candidate.exec("PRAGMA busy_timeout = 0;");
    candidate.exec("BEGIN IMMEDIATE;");
    instanceLockDb = candidate;
  } catch (err) {
    const existing = await readDaemonInfo(paths);
    throw new Error(
      existing
        ? `qbase daemon is already running for this scope (pid=${existing.pid}, instance=${existing.instance_id})`
        : `qbase daemon is already starting or running for this scope (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const releaseInstanceLock = (): void => {
    if (!instanceLockDb) return;
    const db = instanceLockDb;
    instanceLockDb = undefined;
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
  };

  let info!: DaemonInfo;
  let draining = false;
  let inFlight = 0;
  const drainWaiters: Array<() => void> = [];
  const recentResults = new Map<string, { ok: boolean; data?: unknown; exitCode?: number; error?: string }>();
  const MAX_RECENT = 128;

  try {
    if (process.platform !== "win32") {
      await rm(paths.ipcPath, { force: true }).catch(() => {});
    }

    info = {
      pid: process.pid,
      instance_id: `d_${randomBytes(8).toString("hex")}`,
      install_id: computeInstallId(),
      daemon_version: CLI_VERSION,
      ipc_protocol_version: IPC_PROTOCOL_VERSION,
      capabilities: [...DAEMON_CAPABILITIES],
      ipc_path: paths.ipcPath,
      token: randomBytes(32).toString("hex"),
      started_at: new Date().toISOString(),
    };

    const recordRecent = (
      requestId: string,
      entry: { ok: boolean; data?: unknown; exitCode?: number; error?: string },
    ): void => {
      recentResults.set(requestId, entry);
      if (recentResults.size > MAX_RECENT) {
        const oldest = recentResults.keys().next().value;
        if (oldest !== undefined) recentResults.delete(oldest);
      }
    };

    const waitForDrain = async (timeoutMs = 4000): Promise<boolean> => {
      if (inFlight === 0) return true;
      return new Promise((resolveDrain) => {
        const timer = setTimeout(() => resolveDrain(false), timeoutMs);
        drainWaiters.push(() => {
          clearTimeout(timer);
          resolveDrain(true);
        });
      });
    };

    let closed = false;
    let server: Server;

    const cleanupFiles = async (): Promise<void> => {
      const current = await readDaemonInfo(paths);
      if (!current || current.instance_id === info.instance_id) {
        await rm(paths.daemonJsonPath, { force: true }).catch(() => {});
        if (process.platform !== "win32") {
          await rm(paths.ipcPath, { force: true }).catch(() => {});
        }
      }
    };

    const shutdownServer = async (drainTimeoutMs = 4000): Promise<void> => {
      if (closed) return;
      closed = true;
      draining = true;
      await waitForDrain(drainTimeoutMs);
      await new Promise<void>((res) => {
        server.close(() => res());
      });
      await cleanupFiles();
      releaseInstanceLock();
    };

    const writeResponse = (socket: Socket, resp: IpcEnvelopeResponse): void => {
      if (!socket.destroyed) {
        socket.write(JSON.stringify(resp) + "\n", "utf8");
      }
    };

    server = createServer((socket) => {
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

          void (async () => {
            let req: IpcEnvelopeRequest;
            try {
              req = JSON.parse(line) as IpcEnvelopeRequest;
            } catch {
              writeResponse(socket, { id: "unknown", ok: false, code: "BAD_REQUEST", error: "Invalid JSON" });
              return;
            }

            if (typeof req.token !== "string" || !tokenEquals(info.token, req.token)) {
              writeResponse(socket, { id: req.id ?? "unknown", ok: false, code: "UNAUTHORIZED", error: "Invalid token" });
              return;
            }

            if (req.op === "health") {
              writeResponse(socket, {
                id: req.id,
                ok: true,
                data: {
                  pid: info.pid,
                  instance_id: info.instance_id,
                  install_id: info.install_id,
                  daemon_version: info.daemon_version,
                  ipc_protocol_version: info.ipc_protocol_version,
                  capabilities: info.capabilities,
                  started_at: info.started_at,
                  draining,
                  in_flight: inFlight,
                },
              });
              return;
            }

            if (req.op === "query_request") {
              const payload = req.payload as { requestId?: string } | undefined;
              const found = payload?.requestId ? recentResults.get(payload.requestId) : undefined;
              writeResponse(socket, {
                id: req.id,
                ok: true,
                data: found ?? null,
              });
              return;
            }

            if (req.op === "shutdown") {
              const payload = req.payload as { drainTimeoutMs?: unknown } | undefined;
              const rawDrain =
                typeof payload?.drainTimeoutMs === "number" && Number.isFinite(payload.drainTimeoutMs)
                  ? payload.drainTimeoutMs
                  : 4000;
              const drainTimeoutMs = Math.min(Math.max(rawDrain, 50), 30_000);
              draining = true;
              const drained = await waitForDrain(drainTimeoutMs);
              writeResponse(socket, { id: req.id, ok: true, data: { drained } });
              setImmediate(() => {
                void shutdownServer(0);
              });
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
              inFlight += 1;
              try {
                if (options?.onBeforeExec) {
                  await options.onBeforeExec(payload);
                }
                const res = await executeVaultCommandInDaemon(payload);
                recordRecent(payload.requestId, { ok: true, data: res.data, exitCode: res.exitCode });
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
                recordRecent(payload.requestId, { ok: false, error: message });
                writeResponse(socket, { id: req.id, ok: false, code, error: message });
              } finally {
                inFlight -= 1;
                if (inFlight === 0 && draining) {
                  while (drainWaiters.length > 0) {
                    drainWaiters.shift()?.();
                  }
                }
              }
              return;
            }

            writeResponse(socket, { id: req.id, ok: false, code: "BAD_REQUEST", error: `Unknown op: ${String(req.op)}` });
          })();
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(paths.ipcPath, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    if (process.platform !== "win32") {
      await chmod(paths.ipcPath, 0o600).catch(() => {});
    }

    await writeFile(paths.daemonJsonPath, JSON.stringify(info, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    return { info, close: shutdownServer };
  } catch (err) {
    releaseInstanceLock();
    throw err;
  }
}

export async function getDaemonStatus(): Promise<{ running: boolean; info?: DaemonInfo; stale?: boolean }> {
  const paths = await resolveRuntimePaths();
  const info = await readDaemonInfo(paths);
  if (!info) {
    return { running: false };
  }

  try {
    const { response } = await sendIpcRequest(
      info.ipc_path,
      { id: randomUUID(), token: info.token, op: "health" },
      1500,
    );
    if (response.ok) {
      return { running: true, info };
    }
  } catch {
    const alive = isProcessAlive(info.pid);
    if (alive === "dead") {
      return { running: false, info, stale: true };
    }
  }
  return { running: false, info, stale: true };
}

export async function stopDaemon(
  drainTimeoutMs = 4000,
): Promise<{ stopped: boolean; wasRunning: boolean; drained: boolean }> {
  const paths = await resolveRuntimePaths();
  const info = await readDaemonInfo(paths);
  if (!info) {
    return { stopped: true, wasRunning: false, drained: true };
  }

  // Transport timeout strictly exceeds server drain deadline so long writes return `drained: false` cleanly.
  const transportTimeoutMs = drainTimeoutMs + 2500;
  let drained = true;
  try {
    const { response } = await sendIpcRequest(
      info.ipc_path,
      { id: randomUUID(), token: info.token, op: "shutdown", payload: { drainTimeoutMs } },
      transportTimeoutMs,
    );
    if (!response.ok) {
      throw new Error(response.error ?? "Daemon refused shutdown");
    }
    const respData = response.data as { drained?: unknown } | undefined;
    if (typeof respData?.drained === "boolean") {
      drained = respData.drained;
    }
  } catch (err) {
    if (isProcessAlive(info.pid) === "dead") {
      await rm(paths.daemonJsonPath, { force: true }).catch(() => {});
      if (process.platform !== "win32") {
        await rm(info.ipc_path, { force: true }).catch(() => {});
      }
      return { stopped: true, wasRunning: false, drained: true };
    }
    throw err;
  }

  if (info.pid !== process.pid) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (isProcessAlive(info.pid) === "dead") {
        return { stopped: true, wasRunning: true, drained };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return { stopped: false, wasRunning: true, drained };
  }
  return { stopped: drained, wasRunning: true, drained };
}

export async function startDaemonBackground(cliEntryPath?: string): Promise<DaemonInfo> {
  const existing = await getDaemonStatus();
  if (existing.running && existing.info) {
    return existing.info;
  }

  const entry = cliEntryPath ?? process.argv[1];
  if (!entry) {
    throw new Error("Cannot determine CLI entrypoint to spawn qbase daemon");
  }

  const child = spawn(process.execPath, [entry, "daemon", "start", "--foreground"], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const status = await getDaemonStatus();
    if (status.running && status.info) {
      return status.info;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for qbase daemon to become ready");
}

export async function tryForwardToDaemon(
  req: Omit<DaemonExecRequest, "requestId" | "cliVersion">,
  options?: { timeoutMs?: number },
): Promise<{ forwarded: true; result: DaemonExecResult } | { forwarded: false; reason: string }> {
  const paths = await resolveRuntimePaths();
  const info = await readDaemonInfo(paths);
  if (!info) {
    return { forwarded: false, reason: "not-running" };
  }

  // Clean confirmed-dead stale metadata before enforcing version/protocol compatibility.
  if (isProcessAlive(info.pid) === "dead") {
    await rm(paths.daemonJsonPath, { force: true }).catch(() => {});
    if (process.platform !== "win32") {
      await rm(info.ipc_path, { force: true }).catch(() => {});
    }
    return { forwarded: false, reason: "stale-cleaned" };
  }

  if (info.ipc_protocol_version !== IPC_PROTOCOL_VERSION) {
    throw new DaemonIncompatibleError(
      `Incompatible qbase daemon IPC protocol (daemon=${info.ipc_protocol_version}, cli=${IPC_PROTOCOL_VERSION}). Restart daemon with \`qbase daemon stop && qbase daemon start\`.`,
    );
  }
  if (req.isWrite && info.daemon_version !== CLI_VERSION) {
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
      options?.timeoutMs ?? 30_000,
    );

    if (!response.ok) {
      if (response.code === "DAEMON_UNAVAILABLE") {
        throw new DaemonUnavailableError(response.error ?? "qbase daemon is temporarily unavailable");
      }
      const err = new Error(response.error ?? `Daemon failed to execute ${req.command}`) as Error & { code?: string };
      if (response.code) err.code = response.code;
      throw err;
    }

    return {
      forwarded: true,
      result: {
        data: response.data,
        exitCode: response.exitCode ?? 0,
      },
    };
  } catch (err) {
    if (
      err instanceof DaemonIncompatibleError ||
      err instanceof DaemonUnavailableError ||
      err instanceof DaemonOutcomeUnknownError
    ) {
      throw err;
    }
    const requestSent = Boolean((err as { requestSent?: boolean } | null)?.requestSent);
    if (requestSent && req.isWrite) {
      throw new DaemonOutcomeUnknownError(
        req.command,
        requestId,
        err instanceof Error ? err.message : String(err),
      );
    }
    if (!requestSent && isProcessAlive(info.pid) === "dead") {
      await rm(paths.daemonJsonPath, { force: true }).catch(() => {});
      if (process.platform !== "win32") {
        await rm(info.ipc_path, { force: true }).catch(() => {});
      }
      return { forwarded: false, reason: "stale-cleaned" };
    }
    throw err;
  }
}
