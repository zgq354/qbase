import { consumeVersionNotice, safeVersion } from "../distribution/version-notice.js";
import type { DaemonExecRequest, DaemonExecResult } from "./exec-contract.js";
import { ChannelCache } from "../distribution/channel-cache.js";
import { checkUpdates } from "../distribution/update-check.js";
import { diagnostic, diagnosticDirectory } from "../vault/diagnostics-log.js";
import { ClientErrorRateLimit, readClientErrorReport } from "./client-error-reports.js";
import { launchSystemDirectory } from "../integrations/connectors/primitives.js";
import { decodePreferencesPatch } from "@qbase/core/daemon-protocol";
import { readPreferences, writePreferences } from "../vault/preferences.js";
import { homedir } from "node:os";
import { registerObsidianVault } from "../integrations/connectors/obsidian.js";
import { normalizePlatform, verifyVaultDirectory } from "../integrations/connectors/primitives.js";
import { pinnedRoot } from "../vault/pinned-root.js";
import { SkillInstallError } from "../integrations/skill-installation.js";
import { StaticUi } from "./static-ui.js";
import { verifiedEntry, vaults, businessCode, compatible } from "./http-business.js";
import type { VaultRegistryEntry } from "../vault/registry.js";
import { resolveRegisteredVaultStrict, unregisterVault } from "../vault/registry.js";
import { probe } from "./probe.js";
import {
  attachVaultFromOnboarding,
  createVaultFromOnboarding,
  getOnboardingContext,
  OnboardingBadRequestError,
  OnboardingConflictError,
  OnboardingForbiddenError,
  probeVaultPath,
} from "./onboarding.js";
import {
  getIntegrationsStatus, integrationUpdates, updateIntegrationSkills,
  installIntegrationSkill,
  uninstallIntegrationSkill,
  isSkillClientTarget,
} from "../integrations/integrations.js";
import { parseVaultOpenArgs } from "../integrations/vault-summary.js";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BOOTSTRAP_VERSION, decodeDaemonHealth, UI_API_REV, fingerprintPattern, errorStatus, type ErrorCode, type Scope, type UpdateCheckReport } from "@qbase/core/daemon-protocol";

interface VaultEvents {
  preferencesChanged(): void;
  readonly size: number;
  mutated(key: string): void;
  registryChanged(): Promise<void>;
  open(instanceId: string, signal: AbortSignal, session: Set<() => void>, entry?: VaultRegistryEntry): Response;
  drain(): Promise<void>;
}

export type HttpOp = "http.ensure" | "http.issue_ticket" | "http.issue_session" | "registry.changed";

export const BROWSER_SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
export const BROWSER_SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
export { PASSIVE_UPDATE_CHECK_TTL_MS, PASSIVE_UPDATE_FAILURE_BACKOFF_MS } from "../distribution/channel-cache.js";

const defaultRevisions = { api_rev: UI_API_REV, min_ui_rev: 1 };

export interface LoopbackOptions {
  apiRev?: number;
  minUiRev?: number;
  now?: () => number;
  monotonicNow?: () => number;
  browserIdleTtlMs?: number;
  browserAbsoluteTtlMs?: number;
  cleanupIntervalMs?: number;
  checkUpdates?: () => Promise<UpdateCheckReport>;
}

type Session = {
  negotiatedApiCompat: boolean;
  id: string;
  scope: Scope;
  close: Set<() => void>;
  kind: "desktop" | "browser";
  lastActiveAt?: number;
  expiresAtMono?: number;
};
const secret = () => randomBytes(32).toString("hex");

class Credentials {
  serviceNoticeDelivered = false;
  sessions = new Map<string, Session>();
  tickets = new Map<string, { expires: number; scope: Scope; modern: boolean }>();
  issued: number[] = [];
  private now: () => number;
  private monotonicNow: () => number;
  private idleTtlMs: number;
  private absoluteTtlMs: number;

  constructor(options?: LoopbackOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.monotonicNow = options?.monotonicNow ?? (() => performance.now());
    this.idleTtlMs = options?.browserIdleTtlMs ?? BROWSER_SESSION_IDLE_TTL_MS;
    this.absoluteTtlMs = options?.browserAbsoluteTtlMs ?? BROWSER_SESSION_ABSOLUTE_TTL_MS;
  }

  revoke(token: string) {
    const session = this.sessions.get(token);
    this.sessions.delete(token);
    session?.close.forEach((close) => close());
    return !!session;
  }

  isExpired(session: Session, monoNow = this.monotonicNow()) {
    if (session.kind !== "browser") return false;
    return monoNow >= session.expiresAtMono! || monoNow - session.lastActiveAt! >= this.idleTtlMs;
  }

  authenticate(token: string) {
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (this.isExpired(session)) {
      this.revoke(token);
      return undefined;
    }
    return session;
  }

  touch(session: Session) {
    if (session.kind !== "browser") return;
    const monoNow = this.monotonicNow();
    if (!this.isExpired(session, monoNow)) session.lastActiveAt = monoNow;
  }

  sweep() {
    const monoNow = this.monotonicNow();
    for (const [key, t] of this.tickets) if (t.expires <= monoNow) this.tickets.delete(key);
    for (const [token, s] of this.sessions) if (this.isExpired(s, monoNow)) this.revoke(token);
  }

  session(scope: Scope, negotiatedApiCompat = false, kind: "desktop" | "browser" = "desktop") {
    if (this.sessions.size >= 32) this.revoke(this.sessions.keys().next().value!);
    const session_token = secret();
    if (kind === "browser") {
      const wallNow = this.now();
      const monoNow = this.monotonicNow();
      const expiresAtWall = wallNow + this.absoluteTtlMs;
      const expiresAtMono = monoNow + this.absoluteTtlMs;
      this.sessions.set(session_token, {
        id: randomUUID(),
        negotiatedApiCompat,
        scope,
        close: new Set(),
        kind: "browser",
        lastActiveAt: monoNow,
        expiresAtMono,
      });
      return { session_token, scope, expires_at: expiresAtWall };
    }
    this.sessions.set(session_token, {
      id: randomUUID(),
      negotiatedApiCompat,
      scope,
      close: new Set(),
      kind: "desktop",
    });
    return { session_token, scope };
  }

  ticket(scope: Scope, modern: boolean) {
    const monoNow = this.monotonicNow();
    this.issued = this.issued.filter((t) => monoNow - t < 60000);
    if (this.issued.length >= 64 || this.tickets.size >= 32) throw Error("Ticket limit");
    this.issued.push(monoNow);
    const ticket = secret();
    this.tickets.set(ticket, { scope, modern, expires: monoNow + 45000 });
    return { ticket, scope };
  }

  exchange(ticket: string) {
    const grant = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (grant && grant.expires > this.monotonicNow()) return this.session(grant.scope, grant.modern, "browser");
  }
}

export interface DaemonRequestContext {
  health(): Record<string, unknown> & { capabilities?: string[] };
  execute(req: DaemonExecRequest, owner: string, expectedFingerprint?: string): Promise<DaemonExecResult>;
  outcome(key: string): unknown;
  trackWrite?: <T>(fn: () => Promise<T>) => Promise<T>;
  onVaultAccessed?: (vaultKey: string) => void;
  openLogs?: (path: string) => Promise<void>;
  registerObsidian?: typeof registerObsidianVault;
  onIntegrationsChanged?: () => void;
  onRegistryChanged?: () => void;
  credentials: Credentials;
  clientErrors: ClientErrorRateLimit;
  events: VaultEvents;
  passiveUpdateCheck?: (force?: boolean | "skill") => Promise<{ status: "checked" | "cached" | "disabled" | "backoff" | "error"; checkedAt: number | null; report: UpdateCheckReport | null }>;
}

function fail(code: ErrorCode, message?: string) {
  return Response.json({ ok: false, code, error: message || code }, { status: errorStatus[code] });
}

const success = (data: unknown, exitCode = 0) => Response.json({ ok: true, exitCode, data });
const routes = {
  status: "snapshot.status",
  check: "check",
  snapshots: "snapshot.log",
  backups: "backup.list",
  summary: "vault.summary",
  snapshot: "snapshot.save",
  "backup/sync": "backup.sync",
  "backup/open": "backup.open",
  open: "vault.open",
} as const;

async function body(request: Request, { optional = false } = {}) {
  const json = /^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "");
  if (!json && !optional) return fail("CONTENT_TYPE");
  const reader = request.body?.getReader();
  if (!reader) return optional ? {} : fail("BAD_REQUEST");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 16384) return fail("TOO_LARGE");
    chunks.push(value);
  }
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    if (optional && raw.trim() === "") return {};
    if (!json) return fail("CONTENT_TYPE");
    const data = JSON.parse(raw);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {}
  return fail("BAD_REQUEST");
}

export async function application(
  request: Request,
  context: DaemonRequestContext,
  revisions: typeof defaultRevisions = defaultRevisions,
): Promise<Response> {
  const { pathname: path, search, origin } = new URL(request.url);
  const { credentials } = context;
  const post = request.method === "POST";
  const skillUpdateQuery = /^\?checkSkillUpdates=(?:1|true)$/.test(search);
  if (
    search &&
    path !== "/v1/bootstrap" &&
    path !== "/v1/events" &&
    path !== "/v1/integrations/status" && !(path === "/v1/update/check" && search === "?mode=passive") &&
    !/^\/v1\/vaults\/vk_[a-f0-9]{16}\/snapshots$/.test(path)
  )
    return fail("BAD_REQUEST");
  if (!post && request.method !== "GET") return fail("METHOD");
  if (!post && path === "/") return probe(String(context.health().instance_id));
  const auth = request.headers.get("authorization");
  const token = /^Bearer ([0-9a-f]{64})$/.exec(auth ?? "")?.[1] ?? "";
  if (!post && path === "/v1/health" && auth === null)
    return success({ instance_id: context.health().instance_id });
  if (path === "/v1/auth/exchange") {
    if (!post) return fail("METHOD");
    if (request.headers.get("origin") !== origin) return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (Object.keys(input).length !== 1 || typeof input.ticket !== "string") return fail("BAD_REQUEST");
    const grant = credentials.exchange(input.ticket);
    return grant ? success(grant) : fail("UNAUTHORIZED");
  }
  const session = credentials.authenticate(token);
  if (!session) return fail("UNAUTHORIZED");
  if (path === "/v1/auth/logout") {
    if (!post) return fail("METHOD");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (Object.keys(input).length) return fail("BAD_REQUEST");
    credentials.revoke(token);
    return success(null);
  }
  if (path === "/v1/health") {
    if (post) return fail("METHOD");
    credentials.touch(session);
    return success({ ...context.health(), ...revisions });
  }
  const query = /^\/v1\/requests\/([\w-]{1,96})$/.exec(path);
  if (query) {
    if (post) return fail("METHOD");
    credentials.touch(session);
    const outcome = context.outcome(JSON.stringify([session.id, query[1]])) as
      { ok: boolean; code: ErrorCode } | undefined;
    if (outcome && !outcome.ok) {
      const code = compatible(outcome.code, session.negotiatedApiCompat);
      return success({ ok: false, code, error: code });
    }
    return outcome ? success(outcome) : fail("OUTCOME_UNKNOWN");
  }
  // Missing revisions identify legacy preview clients. Scope still comes from the session.
  if (Number(request.headers.get("X-Qbase-Api-Rev") ?? 1) < revisions.min_ui_rev) {
    return Response.json({
      ok: false, code: "UPGRADE_REQUIRED", error: "Client API revision is too old",
      target: "ui", min_ui_rev: revisions.min_ui_rev,
    }, { status: errorStatus.UPGRADE_REQUIRED });
  }
  if (path === "/v1/update/version-notice") {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    const gui = typeof input.guiVersion === "string" ? input.guiVersion.trim() : input.guiVersion ?? null;
    if (Object.keys(input).some(key => key !== "guiVersion") || (gui !== null && !safeVersion(gui)) ||
        (typeof input.guiVersion === "string" && /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input.guiVersion))) return fail("BAD_REQUEST");
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    const health = context.health();
    if (request.signal.aborted || health.draining) return fail("DRAINING");
    credentials.touch(session);
    const run = () => consumeVersionNotice(health.daemon_version, gui, health.channel);
    try {
      const notice = await (context.trackWrite ? context.trackWrite(run) : run());
      const response = success({ notice });
      // A restored main window can consume the change before settings sees update_core.
      if (!request.signal.aborted && notice && notice.scope !== "gui") credentials.serviceNoticeDelivered = true;
      else if (!notice && credentials.serviceNoticeDelivered) response.headers.set("X-Qbase-Service-Notice", "delivered");
      return response;
    } catch { return fail("EXEC_FAILED"); }
  }
  if (path === "/v1/update/check") {
    if (post) return fail("METHOD");
    const passive = search === "?mode=passive";
    if (!passive) credentials.touch(session);
    if (passive) {
      try {
        const result = context.passiveUpdateCheck
          ? await context.passiveUpdateCheck()
          : { status: "error" as const, checkedAt: null, report: null };
        return success(result);
      }
      catch { return success({ status: "error", checkedAt: null, report: null }); }
    }
    try {
      const result = context.passiveUpdateCheck
        ? await context.passiveUpdateCheck(true)
        : { status: "error" as const, checkedAt: null, report: null };
      if (result.status !== "checked" || !result.report) return fail("EXEC_FAILED");
      const report = result.report;
      return success({
        version: report.version,
        available: report.available,
        ...(report.releaseNotes && { releaseNotes: report.releaseNotes }),
        ...(report.gui && { gui: report.gui }),
        channel: report.channel,
        needsUpdate: report.needsUpdate,
        outdatedSkills: report.outdatedSkills,
        ...(report.skillUpdate && { skillUpdate: report.skillUpdate }),
      });
    } catch {
      return fail("EXEC_FAILED");
    }
  }
  function executeVault(
    entry: Awaited<ReturnType<typeof verifiedEntry>>,
    owner: string,
    command: DaemonExecRequest["command"],
    args: DaemonExecRequest["args"],
    post = false,
    requestId?: unknown,
  ) {
    return context.execute(
      {
        command,
        args,
        requestId: typeof requestId === "string" ? requestId : randomUUID(),
        cwd: entry.path,
        vaultRoot: entry.path,
        cliVersion: "v1",
        isWrite: post && command !== "backup.open" && command !== "vault.open",
      },
      owner,
      entry.vaultFingerprint,
    );
  }

  if (path === "/v1/diagnostics/open-logs") {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (Object.keys(input).length) return fail("BAD_REQUEST");
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const run = async () => {
      credentials.touch(session);
      const dir = diagnosticDirectory();
      if (context.openLogs) await context.openLogs(dir);
      else await launchSystemDirectory(dir, undefined, undefined, undefined, "open");
    };
    try {
      await (context.trackWrite ? context.trackWrite(run) : run());
      return success(null);
    } catch {
      return fail(context.health().draining ? "DRAINING" : "EXEC_FAILED");
    }
  }
  if (path === "/v1/diagnostics/client-error") {
    if (!post) return fail("METHOD");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const input = await body(request);
    if (input instanceof Response) return input;
    const report = readClientErrorReport(input);
    if (!report) return fail("BAD_REQUEST");
    // Background error reports never refresh a browser session idle timer.
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (!context.clientErrors.take()) return success({ accepted: false });
    diagnostic(`ui.${report.kind}`, "error", "ERROR", {
      surface: report.surface,
      ...(report.module !== undefined && { module: report.module }),
      ...(report.name !== undefined && { name: report.name }),
      ...(report.location !== undefined && { location: report.location }),
      ...(report.message !== undefined && { message: report.message }),
    });
    return success({ accepted: true });
  }
  if (path === "/v1/preferences") {
    if (post && session.scope !== "read_write") return fail("FORBIDDEN");
    if (!post) {
      credentials.touch(session);
      return readPreferences().then(success, () => fail("EXEC_FAILED"));
    }
    const input = await body(request);
    if (input instanceof Response) return input;
    let patch;
    try {
      patch = decodePreferencesPatch(input);
    } catch {
      return fail("BAD_REQUEST");
    }
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const run = async () => {
      const result = await writePreferences(patch);
      context.events.preferencesChanged();
      return result;
    };
    try {
      const result = await (context.trackWrite ? context.trackWrite(run) : run());
      credentials.touch(session);
      return success(result);
    } catch {
      return fail("EXEC_FAILED");
    }
  }

  if (path === "/v1/bootstrap") {
    if (post) return fail("METHOD");
    const match = /^\?vaultKey=(vk_[a-f0-9]{16})$/.exec(search);
    if (search && !match) return fail("BAD_REQUEST");
    credentials.touch(session);
    const [list, preferences] = await Promise.all([
      vaults(session.scope === "read_write"), readPreferences().catch(() => undefined),
    ]);
    const target = list.find(v => v.vaultKey === match?.[1]) ?? list[0];
    const data = { bootstrap_version: BOOTSTRAP_VERSION, vaults: list, preferences };
    if (!target) {
      const [onboarding, integrations] = await Promise.allSettled([
        getOnboardingContext(session.kind), getIntegrationsStatus(),
      ]);
      if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
      return success({
        ...data,
        ...(onboarding.status === "fulfilled" && { onboardingContext: onboarding.value }),
        ...(integrations.status === "fulfilled" && { integrations: integrations.value }),
      });
    }
    const resources = ["summary", "status", "snapshots", "backups"] as const;
    const ready = target.status === "ready";
    if (ready) context.onVaultAccessed?.(target.vaultKey);
    const reads = ready ? resources.map(async name => {
      const entry = await verifiedEntry(target.vaultKey, target.vaultFingerprint ?? undefined);
      if (credentials.authenticate(token) !== session) throw Error("UNAUTHORIZED");
      request.signal.throwIfAborted();
      const args = name === "snapshots" ? { limit: 10 } : {};
      const result = await executeVault(entry, session.id, routes[name], args);
      return [name, result.data] as const;
    }) : [];
    const [integrations, ...results] = await Promise.allSettled([getIntegrationsStatus(), ...reads] as const);
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    return success({
      ...data,
      ...(integrations.status === "fulfilled" && { integrations: integrations.value }),
      ...(ready && {
        activeVaultKey: target.vaultKey,
        activeVault: Object.fromEntries(results.flatMap(r => r.status === "fulfilled" ? [r.value] : [])),
      }),
    });
  }
  if (path === "/v1/vaults") {
    if (post) return fail("METHOD");
    credentials.touch(session);
    return success(await vaults(session.scope === "read_write"));
  }
  if (path === "/v1/onboarding/context") {
    if (post) return fail("METHOD");
    credentials.touch(session);
    try {
      return success(await getOnboardingContext(session.kind));
    } catch {
      return fail("EXEC_FAILED");
    }
  }
  if (path === "/v1/vaults/probe") {
    if (!post) return fail("METHOD");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (context.health().draining) return fail("DRAINING");
    const keys = Object.keys(input);
    if (keys.length !== 1 || keys[0] !== "path" || typeof input.path !== "string") {
      return fail("BAD_REQUEST");
    }
    try {
      const result = await probeVaultPath(input.path, session.kind);
      credentials.touch(session);
      return success(result);
    } catch (err) {
      if (err instanceof OnboardingBadRequestError) return fail("BAD_REQUEST", err.message);
      if (err instanceof OnboardingForbiddenError) return fail("FORBIDDEN", err.message);
      return fail("EXEC_FAILED");
    }
  }
  if (path === "/v1/vaults/create") {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const allowedKeys = new Set(["name", "parentDir", "layout"]);
    if (Object.keys(input).some((k) => !allowedKeys.has(k))) return fail("BAD_REQUEST");
    if (typeof input.name !== "string") return fail("BAD_REQUEST");
    if (input.parentDir !== undefined && typeof input.parentDir !== "string") return fail("BAD_REQUEST");
    if (input.layout !== "standard" && input.layout !== "minimal") return fail("BAD_REQUEST");
    const run = async () =>
      createVaultFromOnboarding({
        name: input.name,
        parentDir: input.parentDir,
        layout: input.layout,
        sessionKind: session.kind,
      });
    try {
      const created = await (context.trackWrite ? context.trackWrite(run) : run());
      credentials.touch(session);
      context.onVaultAccessed?.(created.vaultKey);
      context.onRegistryChanged?.();
      void context.events.registryChanged();
      return success(created);
    } catch (err) {
      if (context.health().draining) return fail("DRAINING");
      if (err instanceof OnboardingBadRequestError) return fail("BAD_REQUEST", err.message);
      if (err instanceof OnboardingForbiddenError) return fail("FORBIDDEN", err.message);
      if (err instanceof OnboardingConflictError)
        return fail(compatible(err.code, session.negotiatedApiCompat), err.message);
      return fail("EXEC_FAILED");
    }
  }
  const unregister = /^\/v1\/vaults\/(vk_[a-f0-9]{16})\/unregister$/.exec(path);
  if (unregister) {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (Object.keys(input).length) return fail("BAD_REQUEST");
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    // Registry-only operation: even an unreachable vault can be forgotten.
    const vaultKey = unregister[1]!;
    const run = () => unregisterVault(vaultKey);
    try {
      const res = await (context.trackWrite ? context.trackWrite(run) : run());
      if (!res.removed) return fail("NOT_FOUND", "Vault not registered");
      credentials.touch(session);
      context.onRegistryChanged?.();
      void context.events.registryChanged();
      return success({ vaultKey, removed: true });
    } catch {
      return fail(context.health().draining ? "DRAINING" : "EXEC_FAILED");
    }
  }
  if (path === "/v1/vaults/attach") {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const allowedKeys = new Set(["path", "confirmCodeRepo"]);
    if (Object.keys(input).some((k) => !allowedKeys.has(k))) return fail("BAD_REQUEST");
    if (typeof input.path !== "string") return fail("BAD_REQUEST");
    if (input.confirmCodeRepo !== undefined && typeof input.confirmCodeRepo !== "boolean") return fail("BAD_REQUEST");
    const run = async () =>
      attachVaultFromOnboarding({
        path: input.path,
        confirmCodeRepo: input.confirmCodeRepo,
        sessionKind: session.kind,
      });
    try {
      const attached = await (context.trackWrite ? context.trackWrite(run) : run());
      credentials.touch(session);
      context.onVaultAccessed?.(attached.vaultKey);
      context.onRegistryChanged?.();
      void context.events.registryChanged();
      return success(attached);
    } catch (err) {
      if (context.health().draining) return fail("DRAINING");
      if (err instanceof OnboardingBadRequestError) return fail("BAD_REQUEST", err.message);
      if (err instanceof OnboardingForbiddenError) return fail("FORBIDDEN", err.message);
      if (err instanceof OnboardingConflictError)
        return fail(compatible(err.code, session.negotiatedApiCompat), err.message);
      return fail("EXEC_FAILED");
    }
  }
  if (path === "/v1/integrations/status") {
    if (post) return fail("METHOD");
    if (search && !skillUpdateQuery) return fail("BAD_REQUEST");
    credentials.touch(session);
    try {
      if (skillUpdateQuery && context.passiveUpdateCheck) {
        const result = await context.passiveUpdateCheck("skill");
        if (!result.report || result.status === "error" || result.status === "backoff") throw Error();
        return success(await getIntegrationsStatus());
      }
      return success(await getIntegrationsStatus(undefined, { checkSkillUpdates: skillUpdateQuery }));
    } catch {
      return fail(
        "EXEC_FAILED",
        skillUpdateQuery ? "无法从更新服务获取 Skill 版本信息，请检查网络后重试" : undefined,
      );
    }
  }
  const batch = path === "/v1/integrations/skills/update-all";
  if (batch || path === "/v1/integrations/skill/install" || path === "/v1/integrations/skill/uninstall") {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request);
    if (input instanceof Response) return input;
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    if (request.signal.aborted || context.health().draining) return fail("DRAINING");
    const keys = Object.keys(input);
    if (batch ? keys.length !== 0 : keys.length !== 1 || keys[0] !== "target" || !isSkillClientTarget(input.target)) {
      return fail("BAD_REQUEST");
    }
    const changeSkill = path.endsWith("/uninstall") ? uninstallIntegrationSkill : installIntegrationSkill;
    const run = async () => batch ? updateIntegrationSkills() : changeSkill(input.target);
    try {
      const updated = await (context.trackWrite ? context.trackWrite(run) : run());
      credentials.touch(session);
      context.onIntegrationsChanged?.();
      return success(updated);
    } catch (err) {
      if (context.health().draining) return fail("DRAINING");
      if (err instanceof SkillInstallError) {
        const message = err.message.startsWith("requires_cli_update:") ? "有新版 Skill，需先更新本地服务后再同步" : err.message;
        return fail(compatible(err.code, session.negotiatedApiCompat), message);
      }
      return fail("EXEC_FAILED", err instanceof Error ? err.message : undefined);
    }
  }
  const registration = /^\/v1\/vaults\/(vk_[a-f0-9]{16})\/obsidian\/register$/.exec(path);
  if (registration) {
    if (!post) return fail("METHOD");
    if (session.scope !== "read_write") return fail("FORBIDDEN");
    const input = await body(request, { optional: true });
    if (input instanceof Response) return input;
    if (Object.keys(input).some(key => key !== "open") ||
        (input.open !== undefined && typeof input.open !== "boolean")) return fail("BAD_REQUEST");
    const open = input.open !== false;
    const run = async () => {
      const entry = await resolveRegisteredVaultStrict(registration[1]!).catch(() => undefined);
      if (!entry) return fail("CONFLICT");
      return pinnedRoot.run(entry.path, async () => {
        const platform = normalizePlatform();
        const vault = await verifyVaultDirectory(entry.path, platform);
        if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
        if (request.signal.aborted || context.health().draining) return fail("DRAINING");
        credentials.touch(session);
        const { status, opened } = await (context.registerObsidian ?? registerObsidianVault)(
          vault, { platform, homeDir: homedir(), env: process.env }, { open },
        );
        if (status !== "obsidian_running") context.onIntegrationsChanged?.();
        return success({ status, opened });
      });
    };
    try {
      return await (context.trackWrite ? context.trackWrite(run) : run());
    } catch {
      return fail(context.health().draining ? "DRAINING" : "EXEC_FAILED");
    }
  }
  if (path === "/v1/events") {
    if (post) return fail("METHOD");
    const match = /^\?vaultKey=(vk_[a-f0-9]{16})$/.exec(search);
    if (search && !match) return fail("BAD_REQUEST");
    const entry = match ? await resolveRegisteredVaultStrict(match[1]!).catch(() => undefined) : undefined;
    if (request.signal.aborted) return fail("DRAINING");
    if (match && !entry) return fail("CONFLICT");
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    const maxStreams = session.kind === "browser" ? 4 : 8;
    if (context.events.size >= 32 || session.close.size >= maxStreams) return fail("LIMIT");
    credentials.touch(session);
    if (match) context.onVaultAccessed?.(match[1]!);
    return context.events.open(String(context.health().instance_id), request.signal, session.close, entry);
  }
  const match = /^\/v1\/vaults\/(vk_[a-f0-9]{16})\/(.+)$/.exec(path);
  if (!match || !Object.hasOwn(routes, match[2]!)) return fail("NOT_FOUND");
  const command = routes[match[2] as keyof typeof routes];
  if (post !== (command === "snapshot.save" || command === "backup.sync" || command === "backup.open" || command === "vault.open"))
    return fail("METHOD");
  if (post && session.scope !== "read_write") return fail("FORBIDDEN");
  const input = post ? await body(request) : {};
  if (input instanceof Response) return input;
  const { requestId, expectedVaultFingerprint, ...args } = input;
  if (command === "snapshot.log") {
    if (search && !/^\?limit=([1-9]\d?|100)$/.test(search)) return fail("BAD_REQUEST");
    args.limit = search ? Number(search.slice(7)) : 10;
  }
  if (command === "backup.open") {
    if (
      Object.keys(input).length !== 1 ||
      typeof args.targetName !== "string" ||
      !args.targetName.trim() ||
      args.targetName.includes("\0")
    )
      return fail("BAD_REQUEST");
  } else if (command === "vault.open") {
    const parsed = parseVaultOpenArgs(input);
    if (!parsed) return fail("BAD_REQUEST");
    args.target = parsed.target;
    if (parsed.mode !== undefined) args.mode = parsed.mode;
  } else if (post && (typeof expectedVaultFingerprint !== "string" || !fingerprintPattern.test(expectedVaultFingerprint)))
    return fail("BAD_REQUEST");
  if (
    post &&
    command !== "backup.open" &&
    command !== "vault.open" &&
    (typeof requestId !== "string" ||
      !/^[\w-]{1,96}$/.test(requestId) ||
      Object.entries(args).some(
        ([key, val]) =>
          key !== (command === "snapshot.save" ? "message" : "targetName") ||
          typeof val !== "string" ||
          !val.trim() ||
          val.includes("\0"),
      ))
  )
    return fail("BAD_REQUEST");
  try {
    const entry = await verifiedEntry(
      match[1]!,
      typeof expectedVaultFingerprint === "string" ? expectedVaultFingerprint : undefined,
    );
    if (credentials.authenticate(token) !== session) return fail("UNAUTHORIZED");
    request.signal.throwIfAborted();
    credentials.touch(session);
    context.onVaultAccessed?.(match[1]!);
    const result = await executeVault(entry, session.id, command, args, post, requestId);
    return success(result.data, result.exitCode);
  } catch (err) {
    if (context.health().draining) return fail("DRAINING");
    return fail(compatible(businessCode(err), session.negotiatedApiCompat));
  }
}

export class Loopback {
  state: "off" | "starting" | "listening" | "draining" | "closed" = "off";
  private server?: Server;
  private starting?: Promise<string>;
  private origin = "";
  private active = 0;
  private transport = Promise.withResolvers<void>();
  private readonly revisions: typeof defaultRevisions;
  private credentials: Credentials;
  private clientErrors = new ClientErrorRateLimit();
  private cleanup?: NodeJS.Timeout;
  private updates = new ChannelCache<UpdateCheckReport>(
    () => this.options?.now?.() ?? Date.now(),
    () => !this.options?.checkUpdates && integrationUpdates().offline,
  );
  constructor(
    readonly events: VaultEvents,
    private context: Omit<DaemonRequestContext, "credentials" | "clientErrors" | "events">,
    private publish: (origin: string) => void,
    private ui = new StaticUi(),
    private options?: LoopbackOptions,
  ) {
    const { apiRev = defaultRevisions.api_rev, minUiRev = defaultRevisions.min_ui_rev } = options ?? {};
    this.revisions = { api_rev: apiRev, min_ui_rev: minUiRev };
    decodeDaemonHealth(this.revisions);
    this.credentials = new Credentials(options);
  }

  private async passiveUpdateCheck(force: boolean | "skill" = false) {
    const mode = force === true ? "force" : !force && !(await readPreferences()).autoCheckUpdates ? "disabled" : "normal";
    const updates = integrationUpdates();
    const { channel } = updates;
    const result = await this.updates.read(channel, async () => {
      if (this.options?.checkUpdates) return this.options.checkUpdates();
      const remember = updates.capture();
      const previous = updates.current();
      try {
        const { version, available, channel, gui, releaseNotes, needsUpdate } = await checkUpdates({ onReference: remember });
        return { version, available, channel, needsUpdate, outdatedSkills: [],
          ...(gui && { gui }), ...(releaseNotes && { releaseNotes }) };
      } finally {
        if (updates.current() === previous) updates.offline = true;
      }
    }, mode);
    if (!result.report || this.options?.checkUpdates || force === "skill") return result;
    const { skillUpdate, clients } = await getIntegrationsStatus();

    const report = {
      ...result.report,
      outdatedSkills: clients.filter(c => c.skillInstalled && c.outdated && !c.linkedExternal &&
        !skillUpdate?.clients.some(s => s.target === c.target &&
          (s.status === "requires_cli_update" || s.status === "installed_skill_incompatible"))).map(c => c.target),
      skillUpdate: !skillUpdate
        ? { channel, latestVersion: null, status: "unavailable" as const, clients: [], outdatedClients: [] }
        : skillUpdate,
    };
    return { ...result, report };
  }

  revoke(token: string) {
    return this.credentials.revoke(token);
  }
  checkUi() {
    const wasValid = !this.ui.invalidated;
    const valid = this.ui.check();
    if (!valid && this.ui.invalidated) {
      if (wasValid) diagnostic("daemon.http", "ui_integrity_failed", "ERROR");
      for (const [token, s] of this.credentials.sessions) if (s.scope === "read_write") this.revoke(token);
      for (const [key, t] of this.credentials.tickets) if (t.scope === "read_write") this.credentials.tickets.delete(key);
    }
    return valid;
  }
  async issue(op: HttpOp, scope: Scope, modern = false) {
    if (this.state === "off") {
      this.state = "starting";
      this.starting = this.start();
    }
    const origin = await this.starting;
    if (!origin || this.state !== "listening") throw Error("Unavailable");
    this.checkUi();
    const allowedScope: Scope =
      modern && this.ui.capability.ui_mode === "full" && this.ui.capability.max_scope === "read_write"
        ? scope
        : "read";
    const grant =
      op === "http.issue_ticket"
        ? this.credentials.ticket(allowedScope, modern)
        : op === "http.issue_session"
          ? {
              ...this.ui.capability,
              ...this.credentials.session(allowedScope, modern, "desktop"),
            }
          : {};
    return { origin, ...grant };
  }

  private async start() {
    const server = (this.server = createServer({ maxHeaderSize: 8192, requestTimeout: 15000 }, (req, res) => {
      void this.respond(req, res).catch(() => res.destroy());
    }));
    server.maxConnections = 64;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string" || this.state !== "starting") throw Error("Unavailable");
      this.origin = "http://127.0.0.1:" + address.port;
      this.publish(this.origin);
      this.state = "listening";
      this.cleanup = setInterval(() => {
        this.credentials.sweep();
      }, this.options?.cleanupIntervalMs ?? 5000);
      diagnostic("daemon.http", "listening");
      return this.origin;
    } catch (err) {
      diagnostic("daemon.http", "listen_failed", "ERROR");
      server.close();
      server.closeAllConnections();
      if (this.state === "starting") this.state = "off";
      throw err;
    }
  }

  private async respond(req: IncomingMessage, res: ServerResponse) {
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const signal = req.signal ? AbortSignal.any([req.signal, abort.signal]) : abort.signal;
    const { host, origin, authorization, "x-qbase-api-rev": rev } = req.headersDistinct;
    this.active++;
    try {
      let response: Response;
      const raw = req.url ?? "";
      const full = this.ui.capability.ui_mode === "full";

      if (this.state !== "listening") response = fail("DRAINING");
      else if (this.active > 48) response = fail("LIMIT");
      else if (
        req.method !== "POST" &&
        (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0))
      )
        response = fail("BAD_REQUEST");
      else if (
        host?.length !== 1 ||
        "http://" + host[0] !== this.origin ||
        (origin && (origin.length !== 1 || origin[0] !== this.origin)) ||
        (authorization && authorization.length !== 1) ||
        !/^\/(?!\/)/.test(req.url!)
      )
        response = fail("FORBIDDEN");
      else if (
        !/^\/(?:v1\/[A-Za-z0-9_/-]+(?:\?[A-Za-z0-9_=&-]+)?|assets\/[A-Za-z0-9._-]+)?$/.test(raw) ||
        raw.includes("//") ||
        /\/\.{1,2}$/.test(raw)
      )
        response = fail("BAD_REQUEST");
      else if (rev && (rev.length !== 1 || !/^[1-9]\d{0,9}$/.test(rev[0]!) || Number(rev[0]) > 0xffffffff))
        response = fail("BAD_REQUEST");
      else {
        const uiValid = full && (raw === "/" || (req.method === "POST" && raw === "/v1/auth/exchange"))
          ? this.checkUi()
          : true;
        if (!uiValid && raw === "/") response = fail("CONFLICT");
        else if (raw.startsWith("/assets/"))
          response = req.method === "GET" ? (this.ui.serve(raw) ?? fail("NOT_FOUND")) : fail("METHOD");
        else if (raw === "/" && req.method === "GET" && full) response = this.ui.serve("/") ?? fail("CONFLICT");
        else {
          const init = {
            method: req.method!,
            signal,
            headers: req.headers as Record<string, string>,
            ...(req.method === "POST"
              ? {
                  body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>,
                  duplex: "half" as const,
                }
              : {}),
          };
          const request = new Request(this.origin + req.url, init);
          response = await application(request, {
            ...this.context,
            events: this.events,
            credentials: this.credentials,
            clientErrors: this.clientErrors,
            passiveUpdateCheck: force => this.passiveUpdateCheck(force),
          }, this.revisions).catch(() => fail("EXEC_FAILED"));
          if (!req.complete) res.shouldKeepAlive = false;
        }
      }
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (response.status !== 200 || !raw.startsWith("/assets/") || !response.headers.has("cache-control"))
        res.setHeader("Cache-Control", "no-store");
      if (response.status >= 500) diagnostic("daemon.http", "request_failed", "ERROR", { status: response.status });
      res.statusCode = response.status;
      if (response.body)
        await pipeline(Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]), res, {
          signal,
        });
      else res.end();
    } finally {
      this.active--;
    }
  }

  drain() {
    if (this.state === "draining" || this.state === "closed") return;
    // Closing before listen completes can suppress its callback and strand ensure().
    // start() checks the state before publication and closes its own late listener.
    const starting = this.state === "starting";
    this.state = "draining";
    if (this.server && !starting) this.server.close(() => this.transport.resolve());
    else this.transport.resolve();
    clearInterval(this.cleanup);
    void this.events.drain();
    this.credentials.tickets.clear();
    for (const token of this.credentials.sessions.keys()) this.credentials.revoke(token);
  }

  async finish() {
    await this.starting?.catch(() => {});
    const timer = setTimeout(() => this.transport.resolve(), 300);
    await Promise.all([this.events.drain(), this.transport.promise]);
    if (this.origin) diagnostic("daemon.http", "stopped");
    clearTimeout(timer);
    this.server?.closeAllConnections();
    this.state = "closed";
  }
}
