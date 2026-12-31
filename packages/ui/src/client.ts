import type { UpgradeRequired } from "./store/app-store";
import {
  checkHttpProtocolAlignment,
  UI_API_REV,
  MIN_DAEMON_API_REV,
  decodeDaemonHealth,
  decodeBootstrap,
  decodePreferences, type UserPreferencesPatch,
  type ShellHint,
  type BootstrapPayload,
  decodeReply,
  decodeEvent,
  isKnownDaemonEventType,
  decodeOutcome,
  decodeUpdateCheck,
  isAllowedGuiDownloadUrl,
  decodePassiveUpdateCheck,
  decodeVersionNotice,
  decodeVaultProbe,
  decodeVaultCreate,
  decodeVaultUnregister,
  decodeVaultAttach,
  decodeIntegrationsStatus, decodeSkillBatch,
  type DaemonHealth,
  parseReleaseNotes,
  type GuiUpdate,
  type Scope,
  type Outcome,
  type DaemonEvent,
  type UpdateCheckReport,
  type PassiveUpdateCheckResponse,
  type VaultProbeResult,
  type VaultCreateLayout,
  type VaultCreateResult,
  type VaultAttachResult,
  type VaultOpenMode,
  type VaultOpenTarget,
  type SkillClientTarget,
  type IntegrationsStatus,
  hasDaemonCapability,
} from "@qbase/core/daemon-protocol";
import { CAPABILITIES } from "@qbase/core/capabilities";
import type { ClientErrorReport } from "./platform/error-reporting";

export type { DaemonHealth };
export type Surface = "main" | "settings";
export type SettingsSection = "about" | "cli";
export function parseSettingsSection(value: unknown): SettingsSection | undefined {
  return value === "about" || value === "cli" ? value : undefined;
}

export type HostCapabilities = {
  cli_launcher?: boolean;
  service_lifecycle?: boolean;
  service_update_all?: boolean;
  autostart?: boolean;
  directory_picker?: boolean;
  settings_section_anchor?: boolean;
};

export type AutostartStatus = {
  supported: boolean;
  enabled: boolean;
  pending_approval?: boolean;
  reason?: string;
};

type Grant = {
  token: string;
  scope: Scope;
  expiresAt?: number;
  shell_hint?: ShellHint;
  gui_update?: GuiUpdate;
  gui_version?: string;
  runtime_location?: "app_translocation" | "mounted_volume";
  surface?: Surface;
  settings_section?: string;
  service_result?: "restart" | "update_core" | "update_all_gui_failed" | "update_all_gui_alternate_or_mounted_running" | "update_all_gui_target_missing" | "update_all_gui_version_mismatch" | "update_all_gui_duplicate_app" | "failed";
  host_capabilities?: HostCapabilities;
};

declare global {
  interface Window {
    qbaseSession?: string | Grant;
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

function parseSurfaceFromHash(hash: string): Surface {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (trimmed === "/settings" || trimmed.startsWith("/settings?") || trimmed === "surface=settings") {
    return "settings";
  }
  const params = new URLSearchParams(trimmed);
  return params.get("surface") === "settings" ? "settings" : "main";
}

export const BROWSER_SESSION_STORAGE_KEY = "qbase:browser-session:v1";

export type StoredBrowserSession = {
  instanceId: string;
  token: string;
  scope: Scope;
  expiresAt: number;
};

function isValidToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isValidScope(value: unknown): value is Scope {
  return value === "read" || value === "read_write";
}

function parseStoredBrowserSession(raw: string | null): StoredBrowserSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredBrowserSession>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.instanceId === "string" &&
      parsed.instanceId.length > 0 &&
      isValidToken(parsed.token) &&
      isValidScope(parsed.scope) &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return {
        instanceId: parsed.instanceId,
        token: parsed.token,
        scope: parsed.scope,
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {}
  return null;
}

function readBrowserSession(): StoredBrowserSession | null {
  if (desktop) return null;
  try {
    if (typeof localStorage === "undefined") return null;
    return parseStoredBrowserSession(localStorage.getItem(BROWSER_SESSION_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeBrowserSession(session: StoredBrowserSession): void {
  if (desktop) return;
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(BROWSER_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {}
}

function clearBrowserSession(expectedInstance?: string, expectedToken?: string): void {
  if (desktop) return;
  try {
    if (typeof localStorage === "undefined") return;
    if (expectedInstance !== undefined || expectedToken !== undefined) {
      const current = parseStoredBrowserSession(localStorage.getItem(BROWSER_SESSION_STORAGE_KEY));
      if (
        current &&
        ((expectedInstance !== undefined && current.instanceId !== expectedInstance) ||
          (expectedToken !== undefined && current.token !== expectedToken))
      ) {
        return;
      }
    }
    localStorage.removeItem(BROWSER_SESSION_STORAGE_KEY);
  } catch {}
}

function parseGuiUpdate(raw: unknown): GuiUpdate {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "unavailable" };
  }
  const obj = raw as Record<string, unknown>;
  const channel = typeof obj.channel === "string" && obj.channel ? obj.channel : undefined;
  if (
    obj.state === "available" ||
    obj.state === "up_to_date" ||
    obj.state === "not_published_on_channel" ||
    obj.state === "unavailable"
  ) {
    const available = typeof obj.available === "string" && obj.available.trim();
    const releaseNotes = parseReleaseNotes(obj.release_notes ?? obj.releaseNotes);
    if (obj.delivery !== undefined && obj.delivery !== "auto" && obj.delivery !== "manual") return { state: "unavailable" };
    const delivery = obj.delivery === "manual" || obj.delivery === "auto" ? obj.delivery : undefined;
    const rawDownloadUrl = obj.download_url ?? obj.downloadUrl;
    const downloadUrl = isAllowedGuiDownloadUrl(rawDownloadUrl) ? rawDownloadUrl : undefined;
    if (delivery === "manual" && !downloadUrl || rawDownloadUrl !== undefined && !downloadUrl) return { state: "unavailable" };
    return { state: obj.state, ...(channel && { channel }), ...(available && { available }),
      ...(delivery && { delivery }), ...(downloadUrl && { downloadUrl }), ...(releaseNotes && { releaseNotes }) };
  }
  return { state: "unavailable" };
}

function parseHostCapabilities(raw: unknown): HostCapabilities {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  return {
    ...(obj.cli_launcher === true ? { cli_launcher: true } : {}),
    ...(obj.service_lifecycle === true ? { service_lifecycle: true } : {}),
    ...(obj.service_update_all === true ? { service_update_all: true } : {}),
    ...(typeof obj.autostart === "boolean" ? { autostart: obj.autostart } : {}),
    ...(typeof obj.directory_picker === "boolean" ? { directory_picker: obj.directory_picker } : {}),
    ...(obj.settings_section_anchor === true ? { settings_section_anchor: true } : {}),
  };
}

function parseAutostartStatus(raw: unknown): AutostartStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { supported: false, enabled: false };
  }
  const obj = raw as {
    supported?: unknown;
    enabled?: unknown;
    pending_approval?: unknown;
    reason?: unknown;
  };
  return {
    supported: obj.supported === true,
    enabled: obj.enabled === true,
    ...(obj.pending_approval === true ? { pending_approval: true } : {}),
    ...(typeof obj.reason === "string" && obj.reason ? { reason: obj.reason } : {}),
  };
}

let injected = window.qbaseSession;
delete window.qbaseSession;

const hint = typeof injected === "object" && injected?.surface === "main" ? injected.shell_hint : undefined;
export const shellHint: ShellHint | undefined = hint === "welcome" || hint === "workspace" ? hint : undefined;
export const desktop = !!injected;
// Best-effort foreground handoff for external GUI launches (runtime-and-ipc.md §9.2).
async function yieldNativeForeground(isDesktop = desktop, invoke = window.__TAURI_INTERNALS__?.invoke): Promise<void> {
  if (isDesktop && invoke) await invoke("yield_foreground", {}).catch(() => {});
}
export const guiVersion = typeof injected === "object" && typeof injected?.gui_version === "string"
  ? injected.gui_version.trim() || undefined : undefined;
export const runtimeLocation = typeof injected === "object" && (injected?.runtime_location === "app_translocation" || injected?.runtime_location === "mounted_volume")
  ? injected.runtime_location : undefined;
export const guiUpdate: GuiUpdate =
  typeof injected === "object" ? parseGuiUpdate(injected?.gui_update) : { state: "unavailable" };
export const serviceResult = typeof injected === "object" && injected?.surface === "settings"
  ? injected.service_result : undefined;
export const hostCapabilities: HostCapabilities =
  typeof injected === "object" ? parseHostCapabilities(injected?.host_capabilities) : {};

export type CliLauncherStatus = { supported: false } | {
  supported: true;
  state: "enabled" | "disabled" | "conflict";
  path: string;
  in_path?: boolean;
  reason?: string;
};
export type ServiceAction = "restart" | "repair" | "uninstall" | "update_core" | "update_gui" | "update_all";

export async function cliLauncher(ensure?: true): Promise<CliLauncherStatus> {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (initialSurface !== "settings" || !desktop || !hostCapabilities.cli_launcher || !invoke) return { supported: false };
  const result = await (ensure !== true
    ? invoke("get_cli_launcher_status", {})
    : invoke("ensure_cli_launcher", {})) as Partial<CliLauncherStatus> | null;
  if (result?.supported !== true || typeof result.path !== "string" ||
      !["enabled", "disabled", "conflict"].includes(result.state ?? "")) return { supported: false };
  return result as CliLauncherStatus;
}

export async function runServiceAction(action: ServiceAction) {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (initialSurface !== "settings" || !desktop || !hostCapabilities.service_lifecycle || !invoke) return { supported: false };
  const result = await invoke("run_service_action", { request: { action } }) as Record<string, unknown>;
  if (result?.started !== true && result?.completed !== true) throw new Error("未收到操作结果");
  return { supported: true, started: result.started === true };
}

export async function getAutostartStatus(): Promise<AutostartStatus> {
  if (!desktop || !hostCapabilities.autostart) {
    return { supported: false, enabled: false };
  }
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") {
    return { supported: false, enabled: false };
  }
  try {
    return parseAutostartStatus(await invoke("get_autostart_status", {}));
  } catch {
    return { supported: false, enabled: false };
  }
}

export async function setAutostartEnabled(enabled: boolean): Promise<AutostartStatus> {
  if (!desktop || !hostCapabilities.autostart) {
    return { supported: false, enabled: false };
  }
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") {
    throw new Error("当前桌面端版本暂不支持开机自动启动配置");
  }
  return parseAutostartStatus(await invoke("set_autostart_enabled", { enabled }));
}

export async function pickVaultDirectory(): Promise<string | null> {
  if (!desktop || !hostCapabilities.directory_picker) {
    return null;
  }
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") {
    throw new Error("当前桌面端版本暂不支持原生目录选择");
  }
  const result = await invoke("pick_vault_directory", {});
  if (result === null || result === undefined) return null;
  if (typeof result === "string" && result.trim()) return result;
  return null;
}

const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
let ticket = new URLSearchParams(rawHash).get("ticket");

export const initialSettingsSection: SettingsSection | undefined = typeof injected === "object"
  ? parseSettingsSection(injected?.settings_section)
  : parseSettingsSection(new URLSearchParams(rawHash.startsWith("/") ? rawHash.split("?")[1] ?? "" : rawHash).get("section"));

export const initialSurface: Surface =
  typeof injected === "object" && injected?.surface === "settings"
    ? "settings"
    : desktop
      ? "main"
      : parseSurfaceFromHash(location.hash);

function resolveInitialBrowserUrl(): string {
  if (desktop) return "/";
  if (initialSurface === "settings") return initialSettingsSection ? `#/settings?section=${initialSettingsSection}` : "#/settings";
  if (!ticket && rawHash.startsWith("/")) return "#" + rawHash;
  return "/";
}

history.replaceState(null, "", resolveInitialBrowserUrl());

export function subscribeBrowserSurface(onChange: (surface: Surface) => void): () => void {
  if (desktop) return () => {};
  const handler = () => onChange(parseSurfaceFromHash(location.hash));
  window.addEventListener("hashchange", handler);
  return () => window.removeEventListener("hashchange", handler);
}

export function openSurface(surface: Surface, options?: { section?: SettingsSection }): void {
  if (desktop) {
    if (surface === "settings") {
      const section = parseSettingsSection(options?.section);
      const anchor = section && hostCapabilities.settings_section_anchor ? `&section=${section}` : "";
      window.open(location.origin + `/#surface=settings${anchor}`, "_blank");
    }
    return;
  }
  const section = parseSettingsSection(options?.section);
  location.hash = surface === "settings" ? (section ? `#/settings?section=${section}` : "#/settings") : "";
}

export const expired = desktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui";

export class UpgradeRefusal extends Error { override name = "UpgradeRefusal"; }

export type BootstrapReader = {
  requireSession?: () => void;
  readBootstrap(vaultKey?: string, signal?: AbortSignal): Promise<BootstrapPayload>;
};

function onWake(wake: () => void) {
  const visible = () => {
    if (document.visibilityState === "visible") wake();
  };
  globalThis.window?.addEventListener("focus", wake);
  globalThis.document?.addEventListener("visibilitychange", visible);
  return () => {
    globalThis.window?.removeEventListener("focus", wake);
    globalThis.document?.removeEventListener("visibilitychange", visible);
  };
}

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const stop = onWake(finish);
    const timer = setTimeout(finish, delay);
    function finish() {
      clearTimeout(timer);
      stop();
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function connect(
  stop: () => void,
  onUpgrade?: (state: UpgradeRequired) => void,
  onHealth?: (reader: BootstrapReader, health: DaemonHealth, signal: AbortSignal) => Promise<void>,
) {
  const terminal = new AbortController();
  let token = "";
  let unsubscribeStorage: (() => void) | undefined;
  let verifiedInstance: string | undefined;
  let halted = false;

  function upgrade(target: UpgradeRequired["target"], message: string, minUiRev?: number): never {
    if (!halted) {
      halted = true;
      const stored = target === "ui" && verifiedInstance ? readBrowserSession() : null;
      const canReload = stored !== null && stored.instanceId === verifiedInstance &&
        stored.token === token && stored.expiresAt > Date.now();
      token = "";
      unsubscribeStorage?.();
      terminal.abort();
      onUpgrade?.({
        ...(target && { target }),
        message,
        canReload,
        ...(minUiRev !== undefined && { minUiRev }),
        ...(verifiedInstance && { instanceId: verifiedInstance }),
      });
    }
    throw new UpgradeRefusal(message);
  }

  async function send(url: string, init: RequestInit) {
    const response = await fetch(url, init);
    if (response.status === 409) {
      const reply = decodeReply(await response.clone().text());
      if (!reply.ok && reply.code === "UPGRADE_REQUIRED") {
        upgrade(reply.target, reply.error, reply.min_ui_rev);
      }
    }
    return response;
  }

  async function identity(signal: AbortSignal) {
    const r = await send("/v1/health", { redirect: "error", signal });
    const id = (await r.json()).data.instance_id;
    if (!r.ok || typeof id !== "string" || !id) throw Error();
    return id;
  }

  const instance = await identity(AbortSignal.timeout(5000));
  let grant: Grant | undefined = typeof injected === "string" ? { token: injected, scope: "read" } : injected;
  injected = undefined;
  const currentTicket = ticket;
  ticket = null;
  if (!desktop) {
    if (currentTicket) {
      const r = await send("/v1/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket: currentTicket }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) {
        throw Error();
      }
      const data = (await r.json()).data as {
        session_token?: unknown;
        scope?: unknown;
        expires_at?: unknown;
      };
      if (
        !isValidToken(data?.session_token) ||
        typeof data.expires_at !== "number" ||
        !Number.isFinite(data.expires_at) ||
        data.expires_at <= Date.now()
      ) {
        throw Error();
      }
      const scope: Scope = isValidScope(data.scope) ? data.scope : "read";
      const expiresAt = data.expires_at;
      writeBrowserSession({ instanceId: instance, token: data.session_token, scope, expiresAt });
      grant = { token: data.session_token, scope, expiresAt };
    } else {
      const stored = readBrowserSession();
      if (!stored || stored.instanceId !== instance || stored.expiresAt <= Date.now() || !isValidToken(stored.token)) {
        clearBrowserSession();
        throw Error();
      }
      grant = { token: stored.token, scope: stored.scope, expiresAt: stored.expiresAt };
    }
  }
  if (!grant || !isValidToken(grant.token)) throw Error();
  token = grant.token;
  const expiresAt = !desktop ? grant.expiresAt : undefined;
  const end = (opts?: { clearStorage?: boolean }) => {
    const activeToken = token;
    if (!activeToken) return;
    token = "";
    terminal.abort();
    if (!desktop && opts?.clearStorage !== false) {
      clearBrowserSession(instance, activeToken);
    }
    unsubscribeStorage?.();
    unsubscribeStorage = undefined;
    stop();
  };
  if (!desktop && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== BROWSER_SESSION_STORAGE_KEY) return;
      if (!token) return;
      const next = parseStoredBrowserSession(event.newValue);
      if (!next || next.instanceId !== instance || next.expiresAt <= Date.now() || next.token !== token) {
        end({ clearStorage: false });
      }
    };
    window.addEventListener("storage", onStorage);
    unsubscribeStorage = () => window.removeEventListener("storage", onStorage);
  }
  function requireSession() {
    if (!token) throw Error(expired);
    if (expiresAt !== undefined && Date.now() >= expiresAt) {
      end();
      throw Error(expired);
    }
  }

  let startingBootstrap = false;
  async function request(path: string, signal: AbortSignal, body?: unknown) {
    requireSession();
    // Manual checks outlive their tab, but no read may outlive the connection.
    if (!body || path === "vaults/probe") signal = AbortSignal.any([signal, terminal.signal]);
    const bootstrap = path === "bootstrap" || path.startsWith("bootstrap?");
    // 仅同步紧跟认证健康检查的首次预注可复用刚核验的实例，后续请求仍逐次核验。
    const verified = bootstrap && startingBootstrap;
    startingBootstrap = false;
    if (!verified && (await identity(signal)) !== instance) {
      end();
      throw Error(expired);
    }
    requireSession();
    const res = await send("/v1/" + path, {
      signal,
      redirect: "error",
      headers: {
        "X-Qbase-Api-Rev": String(UI_API_REV),
        Authorization: "Bearer " + token,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    requireSession();
    if (res.status === 401 || (res.status === 503 && !bootstrap)) {
      end();
      throw Error(expired);
    }
    return res;
  }

  async function readSessionReply(response: Response) {
    let body: string;
    try {
      body = await response.text();
    } finally {
      requireSession();
    }
    return decodeReply(body);
  }

  async function readHealth(signal: AbortSignal): Promise<DaemonHealth> {
    const res = await request("health", AbortSignal.any([signal, AbortSignal.timeout(15000)]));
    const reply = await readSessionReply(res);
    if (!res.ok || !reply.ok || reply.exitCode !== 0) throw Error("Invalid handshake");
    const health = decodeDaemonHealth(reply.data);
    if (health.instance_id !== instance) {
      end();
      throw Error(expired);
    }
    verifiedInstance = health.instance_id;
    const alignment = checkHttpProtocolAlignment(UI_API_REV, MIN_DAEMON_API_REV, health);
    if (alignment !== "aligned") {
      upgrade(alignment === "upgrade_service" ? "service" : "ui", alignment, health.min_ui_rev);
    }
    return health;
  }

  async function readBootstrap(vaultKey?: string, signal = new AbortController().signal) {
    const path = "bootstrap" + (vaultKey ? "?vaultKey=" + encodeURIComponent(vaultKey) : "");
    const res = await request(path, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
    const reply = await readSessionReply(res);
    if (!reply.ok) throw Error(reply.code);
    const data = decodeBootstrap(reply.data);
    requireSession();
    return data;
  }

  let initialHealth: DaemonHealth;
  try {
    initialHealth = await readHealth(AbortSignal.timeout(5000));
    if (onHealth) {
      startingBootstrap = true;
      const hydration = onHealth({ readBootstrap, requireSession }, initialHealth, terminal.signal);
      startingBootstrap = false;
      await hydration;
    }
    requireSession();
  } catch (error) {
    unsubscribeStorage?.();
    throw error;
  }
  return {
    initialHealth,
    async preferences(signal: AbortSignal, patch?: UserPreferencesPatch) {
      const reply = await readSessionReply(await request("preferences", signal, patch));
      if (!reply.ok) throw Error(reply.code);
      requireSession();
      return decodePreferences(reply.data);
    },
    shellHint,
    readBootstrap,
    scope: grant.scope,
    isActive: () => Boolean(token),
    async disconnect(): Promise<void> {
      const currentToken = token;
      end({ clearStorage: true });
      if (!currentToken || desktop) return;
      try {
        if ((await identity(AbortSignal.timeout(5000))) !== instance) return;
        await send("/v1/auth/logout", {
          method: "POST",
          redirect: "error",
          headers: {
            "X-Qbase-Api-Rev": String(UI_API_REV),
            Authorization: "Bearer " + currentToken,
            "Content-Type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
      } catch {}
    },
    async read<T>(path: string, decode: (value: unknown) => T, signal: AbortSignal) {
      const res = await request(path, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      const reply = await readSessionReply(res);
      if (!reply.ok) throw Error(reply.code);
      return decode(reply.data);
    },
    async integrationsStatus(
      signal: AbortSignal,
      options: { checkSkillUpdates?: boolean } = {},
    ): Promise<IntegrationsStatus> {
      // Only the explicit check reaches the network; a plain read must stay offline-first.
      const query = options.checkSkillUpdates ? "?checkSkillUpdates=1" : "";
      const res = await request(
        "integrations/status" + query,
        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      );
      const reply = await readSessionReply(res);
      if (!reply.ok) {
        // Older services reject the unknown query with BAD_REQUEST; callers map that to
        // "this service cannot check yet" instead of a generic failure.
        throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      }
      return decodeIntegrationsStatus(reply.data);
    },
    readHealth,
    async checkUpdates(signal: AbortSignal): Promise<UpdateCheckReport> {
      const reply = decodeReply(
        await (await request("update/check", AbortSignal.any([signal, AbortSignal.timeout(20000)]))).text(),
      );
      if (!reply.ok) throw Error(reply.code);
      const data = reply.data;
      if (!data || typeof data !== "object") return decodeUpdateCheck(data);
      const { releaseNotes, gui, ...report } = data as Record<string, any>;
      const notes = parseReleaseNotes(releaseNotes);
      let cleanGui = gui;
      if (gui && typeof gui === "object" && gui.published === true) {
        const guiNotes = parseReleaseNotes(gui.releaseNotes);
        const { releaseNotes: _discarded, ...guiWithoutNotes } = gui;
        cleanGui = guiNotes ? { ...guiWithoutNotes, releaseNotes: guiNotes } : guiWithoutNotes;
      }
      return decodeUpdateCheck({ ...report, ...(notes && { releaseNotes: notes }), ...(gui !== undefined && { gui: cleanGui }) });
    },
    async checkUpdatesPassive(signal: AbortSignal): Promise<PassiveUpdateCheckResponse> {
      const reply = decodeReply(await (await request("update/check?mode=passive", AbortSignal.any([signal, AbortSignal.timeout(20000)]) )).text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodePassiveUpdateCheck(reply.data);
    },
    async openBackupDir(key: string, targetName: string): Promise<void> {
      await yieldNativeForeground();
      const res = await request("vaults/" + key + "/backup/open", AbortSignal.timeout(10000), { targetName });
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Error(reply.code);
    },
    async registerObsidianVault(key: string, options: { open?: boolean } = {}): Promise<ObsidianRegistration> {
      if (options.open !== false) await yieldNativeForeground();
      const res = await request("vaults/" + key + "/obsidian/register", AbortSignal.timeout(15000), options);
      const reply = await readSessionReply(res);
      if (!reply.ok) throw Error(reply.code);
      const data = reply.data as Partial<ObsidianRegistration> | null;
      if (!data || typeof data.opened !== "boolean" ||
          (data.status !== "registered" && data.status !== "already_registered" && data.status !== "obsidian_running")) {
        throw Error("Invalid Obsidian registration response");
      }
      return { status: data.status, opened: data.opened };
    },
    async openVault(
      key: string,
      target: VaultOpenTarget = "folder",
      options?: { mode?: VaultOpenMode },
    ): Promise<void> {
      await yieldNativeForeground();
      const payload = options?.mode ? { target, mode: options.mode } : { target };
      const res = await request("vaults/" + key + "/open", AbortSignal.timeout(10000), payload);
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
    },
    async probeVault(path: string, signal?: AbortSignal): Promise<VaultProbeResult> {
      const res = await request(
        "vaults/probe",
        signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        { path },
      );
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeVaultProbe(reply.data);
    },
    async createVault(payload: {
      name: string;
      parentDir?: string;
      layout: VaultCreateLayout;
    }): Promise<VaultCreateResult> {
      const body = payload.parentDir
        ? { name: payload.name, parentDir: payload.parentDir, layout: payload.layout }
        : { name: payload.name, layout: payload.layout };
      const res = await request("vaults/create", AbortSignal.timeout(60000), body);
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeVaultCreate(reply.data);
    },
    async versionNotice(input: { guiVersion?: string | null }) {
      const response = await request("update/version-notice", AbortSignal.timeout(5000), input);
      const reply = await readSessionReply(response);
      if (!reply.ok) throw Error(reply.code);
      return { ...decodeVersionNotice(reply.data), serviceNoticeDelivered: response.headers.get("X-Qbase-Service-Notice") === "delivered" };
    },
    async openLogs() {
      await yieldNativeForeground();
      const reply = await readSessionReply(await request("diagnostics/open-logs", AbortSignal.timeout(10000), {}));
      if (!reply.ok) throw Error(reply.code);
    },
    // Fire-and-forget diagnostics. Older services never see the request at all.
    reportClientError(payload: ClientErrorReport) {
      if (!token || !hasDaemonCapability(initialHealth, CAPABILITIES.DIAGNOSTICS_CLIENT_ERROR)) return;
      try {
        void fetch("/v1/diagnostics/client-error", {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Qbase-Api-Rev": String(UI_API_REV),
            Authorization: "Bearer " + token,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      } catch {
        // Reporting must never disturb the caller.
      }
    },
    async unregisterVault(key: string) {
      const res = await request("vaults/" + key + "/unregister", AbortSignal.timeout(30000), {});
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeVaultUnregister(reply.data);
    },
    async attachVault(payload: { path: string; confirmCodeRepo?: boolean }): Promise<VaultAttachResult> {
      const body =
        payload.confirmCodeRepo !== undefined
          ? { path: payload.path, confirmCodeRepo: payload.confirmCodeRepo }
          : { path: payload.path };
      const res = await request("vaults/attach", AbortSignal.timeout(60000), body);
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeVaultAttach(reply.data);
    },
    async updateAllSkills() {
      const res = await request("integrations/skills/update-all", AbortSignal.timeout(60000), {});
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeSkillBatch(reply.data);
    },
    async installIntegrationSkill(target: SkillClientTarget): Promise<IntegrationsStatus> {
      const res = await request("integrations/skill/install", AbortSignal.timeout(30000), { target });
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeIntegrationsStatus(reply.data);
    },

    async uninstallIntegrationSkill(target: SkillClientTarget): Promise<IntegrationsStatus> {
      const res = await request("integrations/skill/uninstall", AbortSignal.timeout(30000), { target });
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Object.assign(new Error(reply.error || reply.code), { code: reply.code });
      return decodeIntegrationsStatus(reply.data);
    },
    async write(
      key: string,
      op: "snapshot" | "backup/sync",
      expectedVaultFingerprint: string,
      options: object,
    ): Promise<Outcome> {
      const requestId = crypto.randomUUID();
      try {
        const res = await request("vaults/" + key + "/" + op, AbortSignal.timeout(60000), {
          requestId,
          expectedVaultFingerprint,
          ...options,
        });
        const source = await res.text();
        return token ? decodeOutcome(res.status, source, op) : { outcome: "unknown" };
      } catch (error) {
        if (error instanceof UpgradeRefusal)
          return { outcome: "failed", code: "UPGRADE_REQUIRED", error: error.message };
        // A lost response may follow a completed commit. Only look up this session's receipt.
        if (token)
          try {
            const r = await request("requests/" + requestId, AbortSignal.timeout(4000));
            const source = await r.text();
            if (token) return decodeOutcome(r.status, source, op, true);
          } catch {}
        return { outcome: "unknown" };
      }
    },
    async events(
      key: string,
      signal: AbortSignal,
      onEvent: (e: DaemonEvent) => void,
      reconnect: () => void,
      onLimit?: () => void,
    ) {
      const retrySignal = AbortSignal.any([signal, terminal.signal]);
      const conflictDelays = [100, 200, 400];
      let conflicts = 0;
      while (token && !retrySignal.aborted) {
        const attemptAbort = new AbortController();
        const attempt = AbortSignal.any([retrySignal, attemptAbort.signal]);
        let lastActivityAt = Date.now();
        const stop = onWake(() => {
          if (Date.now() - lastActivityAt > 35_000) attemptAbort.abort();
        });
        let watchdog = setTimeout(checkHeartbeat, 45_001);
        function checkHeartbeat() {
          const idle = Date.now() - lastActivityAt;
          if (idle > 45_000) attemptAbort.abort();
          else watchdog = setTimeout(checkHeartbeat, 45_001 - Math.max(0, idle));
        }
        try {
          const watchKey = conflicts > conflictDelays.length ? "" : key;
          const res = await request("events" + (watchKey ? "?vaultKey=" + watchKey : ""), attempt);
          if (watchKey && res.status === 409) {
            // send() has already handled UPGRADE_REQUIRED. A stale watch needs a fresh vault list.
            const reply = decodeReply(await res.text());
            if (!reply.ok && reply.code === "CONFLICT" && token && !signal.aborted) {
              if (!conflicts) onEvent({ v: 1, type: "vaults.changed", ts: Date.now(), payload: {} });
              // A changed selection aborts this watch. The same key may become ready again.
              const delay = conflictDelays[conflicts++];
              if (delay !== undefined) await waitForRetry(delay, retrySignal);
              continue;
            }
          }
          if (res.status === 429) {
            onLimit?.();
            return;
          }
          if (!res.ok || !res.body) throw Error();
          attempt.throwIfAborted();
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          lastActivityAt = Date.now();
          const cancel = () => { void reader.cancel().catch(() => {}); };
          attempt.addEventListener("abort", cancel, { once: true });
          try {
            while (token && !attempt.aborted) {
              const { done, value } = await reader.read();
              if (done || attempt.aborted) break;
              lastActivityAt = Date.now();
              buffer += decoder.decode(value, { stream: true });
              const frames = buffer.split("\n\n");
              buffer = frames.pop()!;
              for (const frame of frames) {
                const data = frame.split("\n").find((l) => l.startsWith("data: "));
                if (!data) continue;
                const e = decodeEvent(data.slice(6));
                if (!isKnownDaemonEventType(e.type)) continue;
                if (e.type === "daemon.draining" || (e.type === "ready" && e.payload.instance_id !== instance)) {
                  end();
                  return;
                }
                if (e.type === "ready") conflicts = 0;
                if (!signal.aborted) onEvent(e);
              }
            }
          } finally {
            attempt.removeEventListener("abort", cancel);
            if (!attempt.aborted) cancel();
          }
        } catch {
          // 网络错误走重试等待，超时中止则立即重连。
        } finally {
          clearTimeout(watchdog);
          stop();
        }
        if (!retrySignal.aborted && token) {
          reconnect();
          if (!attemptAbort.signal.aborted) await waitForRetry(1500, retrySignal);
        }
      }
    },
  };
}
export type ObsidianRegistration = {
  status: "registered" | "already_registered" | "obsidian_running";
  opened: boolean;
};

export type Client = Awaited<ReturnType<typeof connect>>;
