import { DatabaseSync } from "node:sqlite";

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (e.errcode === 5 || e.errcode === 6) return true;
  if (e.code === "ERR_SQLITE_ERROR" && typeof e.message === "string") {
    return /locked|busy/i.test(e.message);
  }
  return false;
}

export async function withSqliteLock<T>(
  path: string,
  fn: () => Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let db: DatabaseSync | undefined;

  while (true) {
    let candidate: DatabaseSync | undefined;
    try {
      candidate = new DatabaseSync(path);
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
