// Frozen preview v1: main@06054df plus the closed four-capability allowlist from e17d8d5.
// This covers both pre-PR #59 and PR #59 readers. Only type imports may follow current code.
import type {
  Vault, Status, Snapshot, VaultSummary, BackupTarget, IntegrationsStatus, Outcome,
  SnapshotResult, SyncResult, DaemonHealth,
} from "@qbase/core/daemon-protocol";

export const errorStatus = {
  LOCK_BUSY: 409,
  BINARY_GUARD_BLOCKED: 422,
  VAULT_IDENTITY_MISMATCH: 409,
  VAULT_IDENTITY_UNAVAILABLE: 409,
  CODE_REPO_CONFIRM_REQUIRED: 409,
  BACKUP_TARGET_NOT_FOUND: 404,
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
const types = [
  "ready",
  "vault.dirty",
  "vault.mutated",
  "vaults.changed",
  "watch.degraded",
  "daemon.draining",
] as const;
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
export const fingerprintPattern = /^vfp1_[a-f0-9]{64}$/;
const string = (x: unknown): x is string => typeof x === "string";
const bool = (x: unknown) => typeof x === "boolean";
const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const list = (x: unknown, valid: (value: any) => boolean) => Array.isArray(x) && x.every(valid);
const warning = (x: any) => string(x?.code) && string(x.message);
const target = (x: any) =>
  string(x?.name) && string(x.detail) && ["synced", "offline", "no-commits", "failed"].includes(x.status);
function checked<T>(x: unknown, valid: boolean): T {
  if (!valid) throw Error("Invalid business data");
  return x as T;
}
export function decodeVaults(x: unknown) {
  return checked<Vault[]>(
    x,
    list(
      x,
      (v) =>
        string(v?.vaultKey) &&
        vaultKeyPattern.test(v.vaultKey) &&
        string(v.name) &&
        bool(v.writable) &&
        ["ready", "missing", "conflict", "unavailable"].includes(v.status) &&
        list(v.warnings, warning) &&
        (v.vaultFingerprint === null ||
          (string(v.vaultFingerprint) && fingerprintPattern.test(v.vaultFingerprint))),
    ),
  );
}
export function decodeStatus(x: any) {
  return checked<Status>(
    x,
    bool(x?.clean) &&
      count(x.staged) &&
      count(x.untracked) &&
      string(x.vaultFingerprint) &&
      fingerprintPattern.test(x.vaultFingerprint) &&
      list(x.entries, (e) => string(e?.path) && string(e.status)),
  );
}
export function decodeHistory(x: unknown) {
  return checked<Snapshot[]>(
    x,
    list(x, (s) => string(s?.commit) && string(s.date) && string(s.message)),
  );
}
export function decodeVaultSummary(x: any) {
  return checked<VaultSummary>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      string(x.folderName) &&
      string(x.displayPath) &&
      (x.canonicalPath === undefined || string(x.canonicalPath)) &&
      (x.firstSnapshotAt === null || string(x.firstSnapshotAt)) &&
      count(x.snapshotCount) &&
      (x.noteCount === null || count(x.noteCount)) &&
      (x.blobCount === null || count(x.blobCount)) &&
      (x.truncated === undefined || bool(x.truncated)) &&
      (x.notesTruncated === undefined || bool(x.notesTruncated)) &&
      (x.blobsTruncated === undefined || bool(x.blobsTruncated)) &&
      ["darwin", "win32", "linux"].includes(x.platform) &&
      x.obsidian !== null &&
      typeof x.obsidian === "object" &&
      !Array.isArray(x.obsidian) &&
      ["registered", "installed_unregistered", "not_installed"].includes(x.obsidian.state) &&
      x.skills !== null &&
      typeof x.skills === "object" &&
      !Array.isArray(x.skills) &&
      count(x.skills.installedCount) &&
      list(x.skills.installedClients, string),
  );
}
function nullableNonNegNumber(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
}
function nullableNonNegInt(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0);
}
function validBackupStats(s: any): boolean {
  return (
    s !== null &&
    typeof s === "object" &&
    bool(s.initialized) &&
    (s.truncated === undefined || bool(s.truncated)) &&
    nullableNonNegNumber(s.totalBytes) &&
    nullableNonNegNumber(s.repoBytes) &&
    nullableNonNegNumber(s.blobBytes) &&
    nullableNonNegInt(s.blobCount) &&
    nullableNonNegInt(s.snapshotCount) &&
    nullableNonNegInt(s.noteFileCount) &&
    (s.lastBackupAt === null || string(s.lastBackupAt))
  );
}
export function decodeBackups(x: unknown) {
  return checked<BackupTarget[]>(
    x,
    list(
      x,
      (t) =>
        string(t?.name) &&
        bool(t.online) &&
        bool(t.autoOnSnapshot) &&
        (t.isDefault === undefined || bool(t.isDefault)) &&
        (t.displayPath === undefined || string(t.displayPath)) &&
        (t.stats === undefined || validBackupStats(t.stats)),
    ),
  );
}
const skillTargets = ["codex", "claude", "agy", "pi", "dsh", "workbuddy"];
const connectorKinds = ["system", "editor", "ai_agent"];
const connectorStates = [
  "ready",
  "installed_unregistered",
  "not_installed",
  "skill_outdated",
  "linked_external",
  "unknown",
];
function validConnectorGuidance(g: any): boolean {
  return (
    g !== null &&
    typeof g === "object" &&
    !Array.isArray(g) &&
    string(g.summary) &&
    (g.steps === undefined || list(g.steps, string)) &&
    (g.command === undefined || string(g.command))
  );
}
function validExternalAppConnector(c: any): boolean {
  return (
    c !== null &&
    typeof c === "object" &&
    !Array.isArray(c) &&
    string(c.id) &&
    c.id.length > 0 &&
    connectorKinds.includes(c.kind) &&
    string(c.label) &&
    c.label.length > 0 &&
    bool(c.detected) &&
    connectorStates.includes(c.state) &&
    list(c.capabilities, (cap) => ["open_vault", "install_skill", "copy_launch_command", "copy_starter_prompt"].includes(cap)) &&
    (c.supportsUninstallSkill === undefined || bool(c.supportsUninstallSkill)) &&
    (c.supportsNewChat === undefined || bool(c.supportsNewChat)) &&
    (c.guidance === undefined || validConnectorGuidance(c.guidance)) &&
    (c.detail === undefined || string(c.detail))
  );
}
export function decodeIntegrationsStatus(x: any) {
  return checked<IntegrationsStatus>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      list(
        x.clients,
        (c) =>
          c !== null &&
          typeof c === "object" &&
          !Array.isArray(c) &&
          skillTargets.includes(c.target) &&
          string(c.label) &&
          bool(c.detected) &&
          bool(c.skillInstalled) &&
          (c.installedVersion === undefined || string(c.installedVersion)) &&
          (c.expectedVersion === null || string(c.expectedVersion)) &&
          bool(c.outdated) &&
          (c.linkedExternal === undefined || bool(c.linkedExternal)) &&
          string(c.installCommand),
      ) &&
      x.codexApp !== null &&
      typeof x.codexApp === "object" &&
      !Array.isArray(x.codexApp) &&
      bool(x.codexApp.installed) &&
      x.obsidian !== null &&
      typeof x.obsidian === "object" &&
      !Array.isArray(x.obsidian) &&
      bool(x.obsidian.installed) &&
      count(x.obsidian.vaultCount) &&
      (x.connectors === undefined || list(x.connectors, validExternalAppConnector)),
  );
}
export function decodeWrite(x: any, operation: "snapshot" | "backup/sync") {
  if (operation === "backup/sync") return checked<SyncResult>(x, list(x?.targets, target));
  return checked<SnapshotResult>(
    x,
    bool(x?.created) &&
      (x.created ? string(x.commit) && !!x.commit : x.commit === null) &&
      count(x.changedFiles) &&
      list(x.backups, target) &&
      list(x.warnings, warning),
  );
}
export function decodeOutcome(
  status: number,
  source: string,
  operation: "snapshot" | "backup/sync",
  lookup = false,
): Outcome {
  const unknown = { outcome: "unknown" } as const;
  try {
    const outer = decodeReply(source);
    if (lookup && (status !== 200 || !outer.ok || outer.exitCode !== 0)) return unknown;
    const reply = lookup && outer.ok ? decodeReply(JSON.stringify(outer.data)) : outer;
    if (!reply.ok)
      return reply.code === "OUTCOME_UNKNOWN" ||
        reply.code === "UNAUTHORIZED" ||
        (!lookup && errorStatus[reply.code] !== status)
        ? unknown
        : { outcome: "failed", code: reply.code };
    if (status !== 200) return unknown;
    return {
      outcome: reply.exitCode === 1 ? "partial_success" : "succeeded",
      data: decodeWrite(reply.data, operation),
    };
  } catch {
    return unknown;
  }
}

export function decodeDaemonHealth(value: unknown): DaemonHealth {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid health payload");
  const obj = value as Record<string, unknown>;
  if (
    obj.capabilities !== undefined &&
    (!Array.isArray(obj.capabilities) || !obj.capabilities.every((item) => typeof item === "string"))
  ) {
    throw Error("Invalid health capabilities");
  }
  return value as DaemonHealth;
}
