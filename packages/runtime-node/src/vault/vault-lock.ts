import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkDerived } from "./pinned-root.js";

export const VAULT_WRITE_LOCK_REL = ".qbase/local/write.lock.sqlite";
export const VAULT_WRITE_LOCK_INFO_REL = ".qbase/local/write.lock.info.json";

export type LockHolderKind = "cli" | "daemon";

export interface VaultLockDiagnosticInfo {
  holder: LockHolderKind;
  pid: number;
  command: string;
  requestId: string;
  acquiredAt: string;
}

export interface CommandExecutionContext {
  requestId: string;
  repoRoot: string;
  cwd: string;
  holder: LockHolderKind;
  command: string;
  lockHeld: boolean;
}

export interface WithVaultWriteLockOptions {
  command: string;
  holder?: LockHolderKind;
  cwd?: string;
  requestId?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export class VaultLockBusyError extends Error {
  readonly code = "LOCK_BUSY";
  readonly repoRoot: string;
  readonly command: string;
  readonly timeoutMs: number;
  readonly activeHolder?: VaultLockDiagnosticInfo | undefined;

  constructor(params: {
    repoRoot: string;
    command: string;
    timeoutMs: number;
    activeHolder?: VaultLockDiagnosticInfo | undefined;
  }) {
    const holderSummary = params.activeHolder
      ? ` (held by ${params.activeHolder.holder} pid=${params.activeHolder.pid} command="${params.activeHolder.command}" since ${params.activeHolder.acquiredAt})`
      : "";
    super(
      `Vault write lock busy for "${params.repoRoot}" while running "${params.command}" after ${params.timeoutMs}ms${holderSummary}`,
    );
    this.name = "VaultLockBusyError";
    this.repoRoot = params.repoRoot;
    this.command = params.command;
    this.timeoutMs = params.timeoutMs;
    this.activeHolder = params.activeHolder;
  }
}

interface InProcessQueueState {
  active: boolean;
  waiters: Array<() => void>;
}

const activeLockStorage = new AsyncLocalStorage<CommandExecutionContext>();
const inProcessQueues = new Map<string, InProcessQueueState>();

export function getActiveCommandContext(): CommandExecutionContext | undefined {
  return activeLockStorage.getStore();
}

export function resolveFromCwd(cwd: string | undefined, targetPath: string): string {
  const active = activeLockStorage.getStore();
  const baseCwd = cwd ?? active?.cwd ?? process.cwd();
  return resolve(baseCwd, targetPath);
}

async function canonicalizeRepoRoot(repoRoot: string): Promise<string> {
  const abs = resolve(repoRoot);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (e.errcode === 5 || e.errcode === 6) return true; // SQLITE_BUSY / SQLITE_LOCKED
  if (e.code === "ERR_SQLITE_ERROR" && typeof e.message === "string") {
    return /locked|busy/i.test(e.message);
  }
  return false;
}

async function readDiagnosticInfo(infoPath: string): Promise<VaultLockDiagnosticInfo | undefined> {
  try {
    const raw = await readFile(infoPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<VaultLockDiagnosticInfo>;
    if (
      (parsed.holder === "cli" || parsed.holder === "daemon") &&
      typeof parsed.pid === "number" &&
      typeof parsed.command === "string" &&
      typeof parsed.requestId === "string" &&
      typeof parsed.acquiredAt === "string"
    ) {
      return parsed as VaultLockDiagnosticInfo;
    }
  } catch {
    // Diagnostic info is best-effort only.
  }
  return undefined;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function acquireInProcessSlot(
  key: string,
  deadline: number,
  onTimeout: () => Promise<VaultLockBusyError>,
): Promise<() => void> {
  let state = inProcessQueues.get(key);
  if (!state) {
    state = { active: false, waiters: [] };
    inProcessQueues.set(key, state);
  }

  const release = (): void => {
    const current = inProcessQueues.get(key);
    if (!current) return;
    const next = current.waiters.shift();
    if (next) {
      next();
    } else {
      current.active = false;
      inProcessQueues.delete(key);
    }
  };

  if (!state.active) {
    state.active = true;
    return release;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw await onTimeout();
  }

  await new Promise<void>((resolveWait, rejectWait) => {
    let settled = false;
    const onGranted = (): void => {
      if (settled) {
        release();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveWait();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = state!.waiters.indexOf(onGranted);
      if (idx >= 0) {
        state!.waiters.splice(idx, 1);
      }
      onTimeout().then(rejectWait, rejectWait);
    }, remaining);

    state!.waiters.push(onGranted);
  });

  return release;
}

/**
 * Acquires the OS-released per-vault write lock using Node 24's built-in `node:sqlite`
 * (`BEGIN IMMEDIATE` exclusive write transaction).
 *
 * - Nested calls within the same async execution context for the same canonical `repoRoot`
 *   reuse the already-held lock without self-deadlock.
 * - Cross-process crash or SIGKILL automatically releases the lock at the OS/SQLite layer.
 * - Diagnostic metadata is written beside the lock file for error reporting only and is
 *   never used to force-break an active lock.
 */
export async function withVaultWriteLock<T>(
  repoRoot: string,
  options: WithVaultWriteLockOptions,
  fn: (ctx: CommandExecutionContext) => Promise<T>,
): Promise<T> {
  const canonicalRoot = await canonicalizeRepoRoot(repoRoot);
  const existing = activeLockStorage.getStore();
  if (existing && existing.lockHeld) {
    if (existing.repoRoot === canonicalRoot) {
      return fn(existing);
    }
    throw new Error(
      `Nested cross-vault write lock acquisition is forbidden (holding "${existing.repoRoot}", requested "${canonicalRoot}")`,
    );
  }

  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 40;
  const holder: LockHolderKind = options.holder ?? "cli";
  const requestId = options.requestId ?? randomUUID();
  const cwd = options.cwd ?? canonicalRoot;
  const deadline = Date.now() + timeoutMs;

  const lockDbPath = join(canonicalRoot, VAULT_WRITE_LOCK_REL);
  const infoPath = join(canonicalRoot, VAULT_WRITE_LOCK_INFO_REL);

  await checkDerived(canonicalRoot, VAULT_WRITE_LOCK_INFO_REL);
  const makeBusyError = async (): Promise<VaultLockBusyError> => {
    const activeHolder = await readDiagnosticInfo(infoPath);
    return new VaultLockBusyError({
      repoRoot: canonicalRoot,
      command: options.command,
      timeoutMs,
      activeHolder,
    });
  };

  const releaseSlot = await acquireInProcessSlot(canonicalRoot, deadline, makeBusyError);
  try {
    await checkDerived(canonicalRoot, VAULT_WRITE_LOCK_REL);
    await mkdir(dirname(lockDbPath), { recursive: true });

    let db: DatabaseSync | undefined;

    while (true) {
      let candidate: DatabaseSync | undefined;
      try {
        await checkDerived(canonicalRoot, VAULT_WRITE_LOCK_REL);
        candidate = new DatabaseSync(lockDbPath);
        candidate.exec("PRAGMA busy_timeout = 0;");
        candidate.exec("BEGIN IMMEDIATE;");
        // Recheck after contention, outside the best-effort diagnostic write.
        await checkDerived(canonicalRoot, VAULT_WRITE_LOCK_INFO_REL);
        db = candidate;
        break;
      } catch (err) {
        try {
          candidate?.close();
        } catch {
          // ignore close errors on failed acquire
        }
        if (!isSqliteBusyError(err)) {
          throw err;
        }
        if (Date.now() >= deadline) {
          throw await makeBusyError();
        }
        const remaining = deadline - Date.now();
        await sleep(Math.min(pollIntervalMs, Math.max(5, remaining)));
      }
    }

    const diag: VaultLockDiagnosticInfo = {
      holder,
      pid: process.pid,
      command: options.command,
      requestId,
      acquiredAt: new Date().toISOString(),
    };
    try {
      await writeFile(infoPath, JSON.stringify(diag, null, 2) + "\n", "utf8");
    } catch {
      // Best-effort diagnostics; do not abort acquired lock.
    }

    const ctx: CommandExecutionContext = {
      requestId,
      repoRoot: canonicalRoot,
      cwd,
      holder,
      command: options.command,
      lockHeld: true,
    };

    try {
      return await activeLockStorage.run(ctx, () => fn(ctx));
    } finally {
      try {
        await checkDerived(canonicalRoot, VAULT_WRITE_LOCK_INFO_REL);
        await rm(infoPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  } finally {
    releaseSlot();
  }
}
