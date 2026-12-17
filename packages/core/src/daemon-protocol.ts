export type Scope = "read" | "read_write";
export const errorStatus = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD: 405,
  CONFLICT: 409,
  OUTCOME_UNKNOWN: 409,
  TOO_LARGE: 413,
  CONTENT_TYPE: 415,
  LIMIT: 429,
  EXEC_FAILED: 500,
  DRAINING: 503,
} as const;
export type ErrorCode = keyof typeof errorStatus;
export type Reply = { ok: true; exitCode: 0 | 1; data: unknown } | { ok: false; code: ErrorCode; error: string };
const types = ["ready", "vault.dirty", "vault.mutated", "vaults.changed", "watch.degraded", "daemon.draining"] as const;
export type DaemonEvent = {
  v: 1;
  type: (typeof types)[number];
  ts: number;
  vaultKey?: string;
  payload: Record<string, unknown>;
};
export const vaultKeyPattern = /^vk_[0-9a-f]{16}$/;

export function decodeReply(source: string): Reply {
  const r = JSON.parse(source);
  if (r?.ok === true && (r.exitCode === 0 || r.exitCode === 1) && "data" in r) return r;
  if (
    r?.ok === false &&
    typeof r.code === "string" &&
    Object.hasOwn(errorStatus, r.code) &&
    typeof r.error === "string"
  )
    return r;
  throw new Error("Invalid v1 reply");
}

export function decodeEvent(source: string): DaemonEvent {
  const e = JSON.parse(source);
  if (
    e?.v !== 1 ||
    !types.includes(e.type) ||
    !Number.isSafeInteger(e.ts) ||
    !e.payload ||
    typeof e.payload !== "object" ||
    Array.isArray(e.payload) ||
    ("vaultKey" in e && (typeof e.vaultKey !== "string" || !vaultKeyPattern.test(e.vaultKey))) ||
    (e.type === "ready" && (typeof e.payload.instance_id !== "string" || typeof e.payload.watch !== "string")) ||
    (e.type === "watch.degraded" && !["preempted", "os_limit"].includes(e.payload.reason)) ||
    ((e.type.startsWith("vault.") || e.type === "watch.degraded") && !e.vaultKey)
  )
    throw new Error("Invalid v1 event");
  return e;
}

export function encode(message: DaemonEvent | Reply): string {
  const source = JSON.stringify(message);
  if ("v" in message) decodeEvent(source);
  else decodeReply(source);
  return source;
}
