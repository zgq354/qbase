export type Scope = "read" | "read_write";
export const errorStatus = {
  UPGRADE_REQUIRED: 409,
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
export type Reply = { ok: true; exitCode: 0 | 1; data: unknown } | { ok: false; code: ErrorCode; error: string; target?: "ui" | "service" | "shell"; min_ui_rev?: number };
type Extensible<T extends string> = T | (string & {});

function extensionName(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(value);
}

function validCapabilities(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 256 && value.every(extensionName);
}

const types = [
  "ready",
  "vault.dirty",
  "vault.mutated",
  "vaults.changed",
  "preferences.changed",
  "watch.degraded",
  "daemon.draining",
] as const;
export function isKnownDaemonEventType(type: string): boolean {
  return types.some(known => known === type);
}

export type DaemonEvent = {
  v: 1;
  type: Extensible<(typeof types)[number]>;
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
    typeof r.error === "string" &&
    (r.target === undefined || ["ui", "service", "shell"].includes(r.target)) &&
    (r.min_ui_rev === undefined || validRevision(r.min_ui_rev))
  )
    return r;
  throw new Error("Invalid v1 reply");
}

export function decodeEvent(source: string): DaemonEvent {
  const e = JSON.parse(source);
  if (
    e?.v !== 1 ||
    !extensionName(e.type) ||
    !Number.isSafeInteger(e.ts) ||
    !e.payload ||
    typeof e.payload !== "object" ||
    Array.isArray(e.payload) ||
    ("vaultKey" in e && (typeof e.vaultKey !== "string" || !vaultKeyPattern.test(e.vaultKey))) ||
    (e.type === "preferences.changed" && "vaultKey" in e) ||
    (e.type === "ready" && (typeof e.payload.instance_id !== "string" || typeof e.payload.watch !== "string")) ||
    (e.type === "watch.degraded" && !["preempted", "os_limit"].includes(e.payload.reason)) ||
    ((e.type.startsWith("vault.") || e.type === "watch.degraded") && !e.vaultKey)
  )
    throw new Error("Invalid v1 event");
  return e;
}

export function encode(message: DaemonEvent | Reply): string {
  const source = JSON.stringify(message);
  if ("v" in message) {
    const event = decodeEvent(source);
    if (!isKnownDaemonEventType(event.type)) throw Error("Unknown outbound event type");
  } else decodeReply(source);
  return source;
}

export const fingerprintPattern = /^vfp1_[a-f0-9]{64}$/;
export { isAllowedGuiDownloadUrl, isAllowedReleaseNotesUrl, isValidReleaseNotes, parseReleaseNotes, type ReleaseNotes } from "./release-notes.js";
import { isAllowedGuiDownloadUrl, isValidReleaseNotes, type ReleaseNotes } from "./release-notes.js";

export type GuiDelivery = "auto" | "manual";

export type GuiUpdate = {
  available?: string;
  releaseNotes?: ReleaseNotes;
  state: "unavailable" | "up_to_date" | "available" | "not_published_on_channel";
  channel?: string;
  delivery?: GuiDelivery;
  downloadUrl?: string;
};
export type UpdateCheckGuiInfo =
  | { published: false }
  | { published: true; version: string; delivery?: GuiDelivery; downloadUrl?: string; releaseNotes?: ReleaseNotes };

interface ParsedSemver { major: bigint; minor: bigint; patch: bigint; prerelease: Array<bigint | string> }
const NUMERIC_IDENT = /^(?:0|[1-9]\d*)$/;
const PRERELEASE_IDENT = /^[0-9A-Za-z-]+$/;
export function parseStrictSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || raw.includes("+")) return null;
  const dashIdx = raw.indexOf("-");
  const coreParts = (dashIdx < 0 ? raw : raw.slice(0, dashIdx)).split(".");
  if (coreParts.length !== 3 || !coreParts.every(p => NUMERIC_IDENT.test(p))) return null;
  const prerelease: Array<bigint | string> = [];
  if (dashIdx >= 0) {
    const preRaw = raw.slice(dashIdx + 1);
    if (!preRaw) return null;
    for (const part of preRaw.split(".")) {
      if (!part || !PRERELEASE_IDENT.test(part)) return null;
      if (/^\d+$/.test(part)) { if (!NUMERIC_IDENT.test(part)) return null; prerelease.push(BigInt(part)); }
      else prerelease.push(part);
    }
  }
  return { major: BigInt(coreParts[0]!), minor: BigInt(coreParts[1]!), patch: BigInt(coreParts[2]!), prerelease };
}
export function compareStrictSemver(a: string, b: string): number | null {
  const pa = parseStrictSemver(a), pb = parseStrictSemver(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"] as const) if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  if (!pa.prerelease.length || !pb.prerelease.length) return pa.prerelease.length === pb.prerelease.length ? 0 : pa.prerelease.length ? -1 : 1;
  for (let i = 0; i < Math.min(pa.prerelease.length, pb.prerelease.length); i++) {
    const ai = pa.prerelease[i]!, bi = pb.prerelease[i]!;
    if (ai === bi) continue;
    if (typeof ai === "bigint" && typeof bi === "bigint") return ai > bi ? 1 : -1;
    if (typeof ai === "bigint") return -1;
    if (typeof bi === "bigint") return 1;
    return ai > bi ? 1 : -1;
  }
  return pa.prerelease.length === pb.prerelease.length ? 0 : pa.prerelease.length > pb.prerelease.length ? 1 : -1;
}
export function compareGuiVersionForChannel(remote: string, current: string, channel: string): "available" | "up_to_date" | "unavailable" {
  const remoteVersion = parseStrictSemver(remote), currentVersion = parseStrictSemver(current);
  if (!remoteVersion || !currentVersion) return "unavailable";
  const track = (version: ParsedSemver): string | null => {
    const first = version.prerelease[0];
    if (first === undefined) return "stable";
    if (first === "canary") return "canary";
    if (first === "beta") return "beta";
    return null;
  };
  const cmp = compareStrictSemver(remote, current)!;
  if (cmp === 0) return "up_to_date";
  const remoteTrack = track(remoteVersion);
  if (remoteTrack === track(currentVersion)) return cmp > 0 ? "available" : "up_to_date";
  if (remoteTrack === channel) return "available";
  return cmp > 0 ? "available" : "up_to_date";
}
export function resolveGuiUpdateFromManifest(gui: UpdateCheckGuiInfo, channel: string, currentVersion?: string | null): GuiUpdate {
  if (!gui.published) return { state: "not_published_on_channel", channel };
  if (gui.delivery !== undefined && gui.delivery !== "auto" && gui.delivery !== "manual") return { state: "unavailable" };
  if (gui.delivery === "manual" && !isAllowedGuiDownloadUrl(gui.downloadUrl)) return { state: "unavailable" };
  if (gui.downloadUrl !== undefined && !isAllowedGuiDownloadUrl(gui.downloadUrl)) return { state: "unavailable" };
  if (!gui.version || !parseStrictSemver(gui.version)) return { state: "unavailable" };
  const available = { state: "available" as const, channel, available: gui.version,
    ...(gui.delivery && { delivery: gui.delivery }), ...(gui.downloadUrl && { downloadUrl: gui.downloadUrl }),
    ...(gui.releaseNotes && { releaseNotes: gui.releaseNotes }) };
  if (!currentVersion) return available;
  const state = compareGuiVersionForChannel(gui.version, currentVersion, channel);
  if (state === "available") return available;
  if (state === "up_to_date") return { state, channel };
  return { state: "unavailable" };
}
export const UI_API_REV = 1;
export const MIN_DAEMON_API_REV = 1;

function validRevision(value: number) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 0xffffffff;
}

export function checkHttpProtocolAlignment(
  localUiRev: number,
  localMinApiRev: number,
  health?: DaemonHealth | null,
) {
  if (!health) return "unverified";
  if ((health.min_ui_rev ?? 1) > localUiRev) return "upgrade_or_reload_ui";
  if ((health.api_rev ?? 1) < localMinApiRev) return "upgrade_service";
  return "aligned";
}

export type DaemonHealth = {
  api_rev?: number;
  min_ui_rev?: number;
  pid?: number;
  instance_id?: string;
  install_id?: string;
  release_id?: string;
  channel?: string;
  daemon_version?: string;
  ipc_protocol_version?: number;
  capabilities?: string[];
  ui_mode?: string;
  ui_version?: string | null;
  max_scope?: string;
  draining?: boolean;
  in_flight?: number;
};
export type Warning = { code: string; message: string };
export type Vault = {
  path?: string;
  vaultKey: string;
  name: string;
  status: "ready" | "missing" | "conflict" | "unavailable";
  writable: boolean;
  warnings: Warning[];
  vaultFingerprint: string | null;
};
export type Status = {
  clean: boolean;
  entries: { path: string; status: string }[];
  staged: number;
  untracked: number;
  vaultFingerprint: string;
};
export type Snapshot = { commit: string; date: string; message: string };
export type VaultSummaryPlatform = "darwin" | "win32" | "linux";
export type ObsidianVaultState = "registered" | "installed_unregistered" | "not_installed";
export type SessionKind = "desktop" | "browser";
export type ObsidianDiscoveredVault = {
  name: string;
  path: string;
  registered: boolean;
  isQbase: boolean;
};
export type OnboardingContext = {
  defaultRoot: string;
  sessionKind: SessionKind;
  obsidianInstalled: boolean;
  obsidianVaults: ObsidianDiscoveredVault[];
};
export type VaultProbeKind = "empty_new" | "existing_qbase" | "plain_or_obsidian" | "code_repo_warning";
export type CloudSyncProvider = "icloud" | "onedrive" | "dropbox" | "google_drive" | "desktop_documents";
export type CloudSyncWarning = {
  provider: Extensible<CloudSyncProvider>;
  message: string;
};
export type VaultProbeResult = {
  kind: VaultProbeKind;
  exists: boolean;
  alreadyRegistered: boolean;
  hasObsidian: boolean;
  codeSignals?: string[];
  cloudSyncWarning?: CloudSyncWarning;
};
export type VaultCreateLayout = "standard" | "minimal";
export type VaultCreateResult = {
  vaultKey: string;
  name: string;
  path: string;
};
export type VaultUnregisterResult = { vaultKey: string; removed: boolean };
export type VaultAttachResult = {
  vaultKey: string;
  name: string;
  path: string;
  mode: "attached" | "initialized";
};
export type SkillClientTarget = "codex" | "claude" | "agy" | "pi" | "dsh" | "workbuddy";
export type ExternalAppConnectorKind = "system" | "editor" | "ai_agent";
export type ExternalAppConnectorCapability = import("./capabilities.js").ConnectorCapability;
export type VaultOpenTarget = "folder" | "obsidian" | "codex" | "workbuddy";
export type VaultOpenMode = "default" | "new";
export type ExternalAppConnectorState =
  | "ready"
  | "installed_unregistered"
  | "not_installed"
  | "skill_outdated"
  | "linked_external"
  | "unknown";
export type ExternalAppConnectorGuidance = {
  summary: string;
  steps?: string[];
  command?: string;
};
export type ExternalAppConnectorStatus = {
  id: string;
  kind: Extensible<ExternalAppConnectorKind>;
  label: string;
  detected: boolean;
  state: Extensible<ExternalAppConnectorState>;
  capabilities: Extensible<ExternalAppConnectorCapability>[];
  supportsNewChat?: boolean;
  supportsUninstallSkill?: boolean;
  guidance?: ExternalAppConnectorGuidance;
  detail?: string;
};
export type IntegrationClientStatus = {
  target: SkillClientTarget;
  label: string;
  detected: boolean;
  skillInstalled: boolean;
  installedVersion?: string;
  expectedVersion: string | null;
  outdated: boolean;
  skillOwnership?: "managed" | "unmanaged" | "local_changes" | "unavailable";
  skillRequirements?: { channel: string; minimum: string }[];
  linkedExternal?: boolean;
  installCommand: string;
};
export type SkillUpdate = {
  channel: string;
  latestVersion: string | null;
  minCliVersion?: string;
  summary?: string;
  status: "current" | "update_available" | "requires_cli_update" | "installed_skill_incompatible" | "unavailable";
  outdatedClients: SkillClientTarget[];
  clients: {
    target: SkillClientTarget;
    installedVersion?: string;
    status: SkillUpdate["status"] | "not_installed" | "linked" | "local_changes" | "unmanaged";
  }[];
};
export type SkillUpdateResult = { target: SkillClientTarget; status: "updated" | "skipped" | "failed"; reason?: string };
export type SkillUpdateBatch = { results: SkillUpdateResult[]; integrations: IntegrationsStatus };

function validSkillUpdate(value: any) {
  if (value === undefined) return true;
  const states = ["current", "update_available", "requires_cli_update", "installed_skill_incompatible", "unavailable"];
  const clientStates = [...states, "not_installed", "linked", "local_changes", "unmanaged"];
  return string(value?.channel) && (value.latestVersion === null || string(value.latestVersion)) &&
    (value.minCliVersion === undefined || string(value.minCliVersion)) &&
    (value.summary === undefined || string(value.summary)) && states.includes(value.status) &&
    list(value.outdatedClients, target => skillTargets.includes(target)) && Array.isArray(value.clients) &&
    value.clients.every((c: any) => skillTargets.includes(c?.target) && clientStates.includes(c.status) &&
      (c.installedVersion === undefined || string(c.installedVersion)));
}

export function decodeSkillBatch(value: any): SkillUpdateBatch {
  decodeIntegrationsStatus(value?.integrations);
  return checked<SkillUpdateBatch>(value, Array.isArray(value.results) && value.results.every((r: any) =>
    skillTargets.includes(r?.target) && ["updated", "skipped", "failed"].includes(r.status) && (r.reason === undefined || string(r.reason))));
}

export type SkillUpdateCheck = {
  checkedAt: string;
  latestVersion: string | null;
  latestSha256: string;
};
export type IntegrationsStatus = {
  cliLauncherState?: "enabled" | "disabled" | "conflict";
  clients: IntegrationClientStatus[];
  codexApp: { installed: boolean };
  obsidian: { installed: boolean; vaultCount: number };
  connectors?: ExternalAppConnectorStatus[];
  skillUpdate?: SkillUpdate;
  skillUpdateCheck?: SkillUpdateCheck;
};
export type VaultSummary = {
  folderName: string;
  displayPath: string;
  canonicalPath?: string;
  firstSnapshotAt: string | null;
  snapshotCount: number;
  noteCount: number | null;
  blobCount: number | null;
  truncated?: boolean;
  notesTruncated?: boolean;
  blobsTruncated?: boolean;
  platform: VaultSummaryPlatform;
  obsidian: { state: ObsidianVaultState };
  skills: { installedCount: number; installedClients: string[] };
};
export type BackupTargetStats = {
  initialized: boolean;
  truncated?: boolean;
  totalBytes: number | null;
  repoBytes: number | null;
  blobBytes: number | null;
  blobCount: number | null;
  snapshotCount: number | null;
  noteFileCount: number | null;
  lastBackupAt: string | null;
};

export type BackupTarget = {
  name: string;
  online: boolean;
  autoOnSnapshot: boolean;
  isDefault?: boolean;
  displayPath?: string;
  stats?: BackupTargetStats;
};
export type UpdateCheckReport = {
  skillUpdate?: SkillUpdate;
  gui?: UpdateCheckGuiInfo;
  releaseNotes?: ReleaseNotes;
  version: string;
  available: string;
  channel: string;
  needsUpdate: boolean;
  outdatedSkills: string[];
};
export type PassiveUpdateCheckResponse = {
  status: "checked" | "cached" | "disabled" | "backoff" | "error";
  checkedAt: number | null;
  report: UpdateCheckReport | null;
};
export type BackupTargetSyncResult = {
  name: string;
  status: "synced" | "offline" | "no-commits" | "failed";
  detail: string;
};
export type WriteIntent = { requestId: string; expectedVaultFingerprint: string };
export type SnapshotRequest = WriteIntent & { message?: string };
export type SyncRequest = WriteIntent & { targetName?: string };
export type SnapshotResult = {
  created: boolean;
  commit: string | null;
  changedFiles: number;
  backups: BackupTargetSyncResult[];
  warnings: Warning[];
};
export type SyncResult = { targets: BackupTargetSyncResult[] };
export type CheckResult = {
  report: import("./check.js").CheckReport;
  systemJunkFiles: string[];
  cleanedJunkFiles: string[];
  fixedLinks: unknown[];
};
export type Outcome =
  | { outcome: "succeeded" | "partial_success"; data: SnapshotResult | SyncResult }
  | { outcome: "failed"; code: ErrorCode; error?: string }
  | { outcome: "unknown" };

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
export function decodeDaemonHealth(value: unknown): DaemonHealth {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid health payload");
  const health = value as DaemonHealth;
  if (health.capabilities !== undefined && !validCapabilities(health.capabilities)) {
    throw Error("Invalid health capabilities");
  }
  const { api_rev, min_ui_rev } = health;
  if ((api_rev !== undefined && !validRevision(api_rev)) ||
      (min_ui_rev !== undefined && !validRevision(min_ui_rev)) ||
      (api_rev !== undefined && min_ui_rev !== undefined && min_ui_rev > api_rev)) {
    throw Error("Invalid HTTP revisions");
  }
  return health;
}

export function hasDaemonCapability(
  health: Pick<DaemonHealth, "capabilities"> | null | undefined,
  capability: string,
): boolean {
  return health?.capabilities?.includes(capability) ?? false;
}

export function decodeVaults(x: unknown) {
  return checked<Vault[]>(
    x,
    list(
      x,
      (v) =>
        string(v?.vaultKey) &&
        vaultKeyPattern.test(v.vaultKey) &&
        string(v.name) && (v.path === undefined || string(v.path)) &&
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
export function decodeUpdateCheck(x: any) {
  return checked<UpdateCheckReport>(
    x,
    string(x?.version) &&
      string(x?.available) &&
      (x.releaseNotes === undefined || isValidReleaseNotes(x.releaseNotes)) &&
      (x.gui === undefined || (x.gui?.published === false || (x.gui?.published === true && string(x.gui.version) && !!x.gui.version &&
        (x.gui.delivery === undefined || x.gui.delivery === "auto" || x.gui.delivery === "manual") &&
        (x.gui.downloadUrl === undefined || isAllowedGuiDownloadUrl(x.gui.downloadUrl)) &&
        (x.gui.delivery !== "manual" || isAllowedGuiDownloadUrl(x.gui.downloadUrl)) &&
        (x.gui.releaseNotes === undefined || isValidReleaseNotes(x.gui.releaseNotes))))) &&
      string(x?.channel) &&
      bool(x?.needsUpdate) &&
      list(x?.outdatedSkills, string) && validSkillUpdate(x.skillUpdate),
  );
}
export function decodePassiveUpdateCheck(x: unknown): PassiveUpdateCheckResponse {
  const raw = checked<Record<string, unknown>>(x, !!x && typeof x === "object" && !Array.isArray(x));
  const status = raw.status;
  const checkedAt = raw.checkedAt;
  const report = raw.report;
  return checked<PassiveUpdateCheckResponse>(raw,
    Object.hasOwn(raw, "status") && Object.hasOwn(raw, "checkedAt") && Object.hasOwn(raw, "report") &&
    typeof status === "string" && ["checked", "cached", "disabled", "backoff", "error"].includes(status) &&
    (checkedAt === null || typeof checkedAt === "number" && Number.isSafeInteger(checkedAt) && checkedAt >= 0) &&
    (report === null || (() => { try { decodeUpdateCheck(report); return true; } catch { return false; } })()));
}
export function decodeOnboardingContext(x: any) {
  return checked<OnboardingContext>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      string(x.defaultRoot) &&
      (x.sessionKind === "desktop" || x.sessionKind === "browser") &&
      bool(x.obsidianInstalled) &&
      list(
        x.obsidianVaults,
        (v) =>
          v !== null &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          string(v.name) &&
          string(v.path) &&
          bool(v.registered) &&
          bool(v.isQbase),
      ),
  );
}
export function decodeVaultProbe(x: any) {
  return checked<VaultProbeResult>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      ["empty_new", "existing_qbase", "plain_or_obsidian", "code_repo_warning"].includes(x.kind) &&
      bool(x.exists) &&
      bool(x.alreadyRegistered) &&
      bool(x.hasObsidian) &&
      (x.codeSignals === undefined || list(x.codeSignals, string)) &&
      (x.cloudSyncWarning === undefined ||
        (x.cloudSyncWarning !== null &&
          typeof x.cloudSyncWarning === "object" &&
          !Array.isArray(x.cloudSyncWarning) &&
          extensionName(x.cloudSyncWarning.provider) &&
          string(x.cloudSyncWarning.message))),
  );
}
export function decodeVaultCreate(x: any) {
  return checked<VaultCreateResult>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      string(x.vaultKey) &&
      vaultKeyPattern.test(x.vaultKey) &&
      string(x.name) &&
      string(x.path),
  );
}
export function decodeVaultUnregister(x: any) {
  return checked<VaultUnregisterResult>(
    x,
    x !== null && typeof x === "object" && !Array.isArray(x) &&
      string(x.vaultKey) && vaultKeyPattern.test(x.vaultKey) && typeof x.removed === "boolean",
  );
}
export function decodeVaultAttach(x: any) {
  return checked<VaultAttachResult>(
    x,
    x !== null &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      string(x.vaultKey) &&
      vaultKeyPattern.test(x.vaultKey) &&
      string(x.name) &&
      string(x.path) &&
      (x.mode === "attached" || x.mode === "initialized"),
  );
}
const skillTargets = ["codex", "claude", "agy", "pi", "dsh", "workbuddy"];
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
    extensionName(c.kind) &&
    string(c.label) &&
    c.label.length > 0 &&
    bool(c.detected) &&
    extensionName(c.state) &&
    // Newer services may advertise capabilities this client does not use.
    validCapabilities(c.capabilities) &&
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
      (x.cliLauncherState === undefined || ["enabled", "disabled", "conflict"].includes(x.cliLauncherState)) &&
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
          (c.skillOwnership === undefined || ["managed", "unmanaged", "local_changes", "unavailable"].includes(c.skillOwnership)) &&
          (c.skillRequirements === undefined || list(c.skillRequirements, r => string(r?.channel) && string(r.minimum))) &&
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
      (x.connectors === undefined || list(x.connectors, validExternalAppConnector)) &&
      validSkillUpdate(x.skillUpdate) &&
      (x.skillUpdateCheck === undefined ||
        (x.skillUpdateCheck !== null &&
          typeof x.skillUpdateCheck === "object" &&
          !Array.isArray(x.skillUpdateCheck) &&
          string(x.skillUpdateCheck.checkedAt) &&
          (x.skillUpdateCheck.latestVersion === null || string(x.skillUpdateCheck.latestVersion)) &&
          string(x.skillUpdateCheck.latestSha256) &&
          /^[a-f0-9]{64}$/.test(x.skillUpdateCheck.latestSha256))),
  );
}
export function decodeCheck(x: any) {
  const r = x?.report;
  return checked<CheckResult>(
    x,
    bool(r?.ok) &&
      list(r.missingBlobs, string) &&
      list(r.orphanBlobs, string) &&
      list(
        r.brokenBlobLinks,
        (b) => string(b?.markdownPath) && string(b.rawTarget) && string(b.expectedTarget) && string(b.sha256),
      ) &&
      list(
        r.unmanagedAttachments,
        (a) => string(a?.markdownPath) && string(a.rawTarget) && string(a.resolvedPath) && bool(a.existsOnDisk),
      ) &&
      list(x.systemJunkFiles, string) &&
      list(x.cleanedJunkFiles, string) &&
      Array.isArray(x.fixedLinks),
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
    if (!reply.ok && status === 409 && reply.code === "UPGRADE_REQUIRED")
      return { outcome: "failed", code: reply.code, error: reply.error };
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
export * from "./capabilities.js";

export const BOOTSTRAP_VERSION = 1;
export type ShellHint = "welcome" | "workspace";

export type BootstrapActiveVault = {
  summary?: VaultSummary;
  status?: Status;
  snapshots?: Snapshot[];
  backups?: BackupTarget[];
};

export type ThemePreference = "system" | "light" | "dark";
export type UserPreferences = { theme: ThemePreference; preferredAiLauncher: string | null; autoCheckUpdates: boolean };
export type UserPreferencesPatch = Partial<UserPreferences>;

export function decodePreferencesPatch(x: unknown): UserPreferencesPatch {
  const input = checked<Record<string, unknown>>(x, !!x && typeof x === "object" && !Array.isArray(x));
  const keys = Object.keys(input);
  if (!keys.length || keys.some(key => key !== "theme" && key !== "preferredAiLauncher" && key !== "autoCheckUpdates"))
    throw Error("Invalid preference fields");
  if (keys.includes("autoCheckUpdates") && typeof input.autoCheckUpdates !== "boolean")
    throw Error("Invalid preference fields");
  const value = decodePreferences({ theme: "system", preferredAiLauncher: null, ...input });
  return {
    ...(keys.includes("theme") && { theme: value.theme }),
    ...(keys.includes("preferredAiLauncher") && { preferredAiLauncher: value.preferredAiLauncher }),
    ...(keys.includes("autoCheckUpdates") && { autoCheckUpdates: value.autoCheckUpdates }),
  };
}

export function decodePreferences(x: unknown): UserPreferences {
  const raw = checked<Record<string, unknown>>(x, !!x && typeof x === "object" && !Array.isArray(x));
  const { theme, preferredAiLauncher: id } = raw;
  return {
    theme: checked<ThemePreference>(theme, theme === "system" || theme === "light" || theme === "dark"),
    preferredAiLauncher: checked<string | null>(id, id === null ||
      typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)),
    autoCheckUpdates: typeof raw.autoCheckUpdates === "boolean" ? raw.autoCheckUpdates : true,
  };
}

export type BootstrapPayload = {
  preferences?: UserPreferences;
  bootstrap_version: typeof BOOTSTRAP_VERSION;
  vaults: Vault[];
  activeVaultKey?: string;
  activeVault?: BootstrapActiveVault;
  integrations?: IntegrationsStatus;
  onboardingContext?: OnboardingContext;
};

export function decodeBootstrap(x: unknown): BootstrapPayload {
  const raw = checked<Record<string, unknown>>(x, !!x && typeof x === "object" && !Array.isArray(x));
  const payload: BootstrapPayload = {
    bootstrap_version: checked(raw.bootstrap_version, raw.bootstrap_version === BOOTSTRAP_VERSION),
    vaults: decodeVaults(raw.vaults),
  };
  if ("preferences" in raw) payload.preferences = decodePreferences(raw.preferences);
  if ("activeVaultKey" in raw) {
    payload.activeVaultKey = checked<string>(raw.activeVaultKey,
      typeof raw.activeVaultKey === "string" && vaultKeyPattern.test(raw.activeVaultKey) &&
      payload.vaults.some(v => v.vaultKey === raw.activeVaultKey && v.status === "ready"));
  }
  if ("activeVault" in raw) {
    const value = raw.activeVault;
    const data = checked<Record<string, unknown>>(value,
      !!payload.activeVaultKey && !!value && typeof value === "object" && !Array.isArray(value));
    const active: BootstrapActiveVault = {};
    if ("summary" in data) active.summary = decodeVaultSummary(data.summary);
    if ("status" in data) active.status = decodeStatus(data.status);
    if ("snapshots" in data) active.snapshots = decodeHistory(data.snapshots);
    if ("backups" in data) active.backups = decodeBackups(data.backups);
    payload.activeVault = active;
  }
  if ("integrations" in raw) payload.integrations = decodeIntegrationsStatus(raw.integrations);
  if ("onboardingContext" in raw) payload.onboardingContext = decodeOnboardingContext(raw.onboardingContext);
  return payload;
}

export interface VersionNotice {
  kind: "upgraded" | "switched";
  scope: "all" | "service" | "gui";
  serviceVersion: string;
  guiVersion: string | null;
  previousServiceVersion: string | null;
  previousGuiVersion: string | null;
  channel: string | null;
}

export function decodeVersionNotice(x: unknown) {
  const raw = checked<Record<string, unknown>>(x, !!x && typeof x === "object" && !Array.isArray(x));
  const n = raw.notice as Partial<VersionNotice> | null;
  const version = (v: unknown) => typeof v === "string" && !!v.trim() && v.length <= 64 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
  return checked<{ notice: VersionNotice | null }>(raw, Object.hasOwn(raw, "notice") && (n === null || (
    !!n && (n.kind === "upgraded" || n.kind === "switched") &&
    (n.scope === "all" || n.scope === "gui" || n.scope === "service") &&
    version(n.serviceVersion) && (version(n.guiVersion) || (n.scope === "service" && n.guiVersion === null)) &&
    (version(n.previousServiceVersion) || n.previousServiceVersion === null) &&
    (version(n.previousGuiVersion) || n.previousGuiVersion === null) &&
    (version(n.channel) || n.channel === null)
  )));
}
