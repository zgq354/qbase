import { isAllowedGuiDownloadUrl, parseReleaseNotes, type GuiUpdate, type ShellHint, type Scope } from "@qbase/core/daemon-protocol";
import { parseStoredBrowserSession, type ConnectionHost, type StoredBrowserSession } from "../client.ts";
import type { Surface, SettingsSection } from "./runtime";
import { prepareUpgradeReload } from "./upgrade-reload.ts";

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
  if (trimmed.startsWith("/")) return "main";
  const params = new URLSearchParams(trimmed);
  return params.get("surface") === "settings" ? "settings" : "main";
}

const BROWSER_SESSION_STORAGE_KEY = "qbase:browser-session:v1";

// null 表示确实没有记录，undefined 表示无法读取，后者不得授权覆盖或清除。
function readRawSession(): string | null | undefined {
  try {
    return localStorage.getItem(BROWSER_SESSION_STORAGE_KEY);
  } catch {
    return undefined;
  }
}

function readBrowserSession(): StoredBrowserSession | null {
  return parseStoredBrowserSession(readRawSession() ?? null);
}

// 比对等待网络期间的变更。localStorage 没有跨标签的原子比较交换。
function snapshotBrowserSession() {
  const raw = readRawSession();
  const isCurrent = () => raw !== undefined && readRawSession() === raw;
  return {
    session: parseStoredBrowserSession(raw ?? null),
    isCurrent,
    publish(session: StoredBrowserSession): "saved" | "changed" | "unavailable" {
      const current = readRawSession();
      if (current === undefined || raw === undefined) return "unavailable";
      if (current !== raw) return "changed";
      try {
        localStorage.setItem(BROWSER_SESSION_STORAGE_KEY, JSON.stringify(session));
        return "saved";
      } catch {
        return "unavailable";
      }
    },
    discard() {
      if (raw !== null && isCurrent()) {
        try { localStorage.removeItem(BROWSER_SESSION_STORAGE_KEY); } catch {}
      }
    },
  };
}

function clearBrowserSession(expectedInstance: string, expectedToken: string): void {
  const current = readBrowserSession();
  if (current?.instanceId !== expectedInstance || current.token !== expectedToken) return;
  try { localStorage.removeItem(BROWSER_SESSION_STORAGE_KEY); } catch {}
}

function subscribeStorage(change: (session: StoredBrowserSession | null) => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === BROWSER_SESSION_STORAGE_KEY) {
      change(parseStoredBrowserSession(event.newValue));
    }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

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

const initializedDocuments = new WeakSet<Document>();

// 在入口第一次读路由前执行。即使清理失败，同一文档也不能降级为浏览器重新启动。
export function initializeHostSession() {
  if (initializedDocuments.has(document)) throw Error("宿主会话已初始化");
  initializedDocuments.add(document);
  return createHostSession();
}

export function createHostSession() {
  let injected = window.qbaseSession;
  delete window.qbaseSession;

  const hint = typeof injected === "object" && injected?.surface === "main" ? injected.shell_hint : undefined;
  const shellHint: ShellHint | undefined = hint === "welcome" || hint === "workspace" ? hint : undefined;
  const desktop = !!injected;
  const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
  const route = rawHash.startsWith("/");
  const queryStart = rawHash.indexOf("?");
  const params = new URLSearchParams(route ? (queryStart < 0 ? "" : rawHash.slice(queryStart + 1)) : rawHash);
  let ticket = route ? null : params.get("ticket");

  const initialSettingsSection: SettingsSection | undefined = typeof injected === "object"
    ? parseSettingsSection(injected?.settings_section)
    : parseSettingsSection(params.get("section"));

  const initialSurface: Surface =
    typeof injected === "object" && injected?.surface === "settings"
      ? "settings"
      : desktop
        ? "main"
        : parseSurfaceFromHash(location.hash);

  function resolveInitialBrowserUrl(): string {
    if (desktop) return "/";
    if (initialSurface === "settings") return initialSettingsSection ? `#/settings?section=${initialSettingsSection}` : "#/settings";
    if (route) {
      if (!params.has("ticket")) return "#" + rawHash;
      // 只剥离保留键，避免重编码其余路由参数。
      const remaining = rawHash.slice(queryStart + 1).split("&")
        .filter(part => !new URLSearchParams(part).has("ticket")).join("&");
      return "#" + rawHash.slice(0, queryStart) + (remaining ? "?" + remaining : "");
    }
    return "/";
  }

  history.replaceState(null, "", resolveInitialBrowserUrl());

  const guiVersion = typeof injected === "object" && typeof injected?.gui_version === "string"
    ? injected.gui_version.trim() || undefined : undefined;
  const runtimeLocation = typeof injected === "object" && (injected?.runtime_location === "app_translocation" || injected?.runtime_location === "mounted_volume")
    ? injected.runtime_location : undefined;
  const guiUpdate: GuiUpdate =
    typeof injected === "object" ? parseGuiUpdate(injected?.gui_update) : { state: "unavailable" };
  const serviceResult = typeof injected === "object" && injected?.surface === "settings"
    ? injected.service_result : undefined;
  const hostCapabilities: HostCapabilities =
    typeof injected === "object" ? parseHostCapabilities(injected?.host_capabilities) : {};

  const expired = desktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui";

  function subscribeBrowserSurface(onChange: (surface: Surface) => void): () => void {
    if (desktop) return () => {};
    const handler = () => onChange(parseSurfaceFromHash(location.hash));
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }

  const connection: ConnectionHost = {
    shellHint, expired, onWake,
    browser: desktop ? undefined : {
      readBrowserSession, snapshotBrowserSession, clearBrowserSession, subscribeStorage, prepareUpgradeReload,
    },
    takeCredentials() {
      const current = injected;
      const currentTicket = ticket;
      injected = undefined;
      ticket = null;
      const grant = typeof current === "string" ? { token: current, scope: "read" as const }
        : current && { token: current.token, scope: current.scope };
      return { grant, ticket: currentTicket };
    },
    // Best-effort foreground handoff for external GUI launches (runtime-and-ipc.md §9.2).
    async yieldForeground() {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (desktop && invoke) await invoke("yield_foreground", {}).catch(() => {});
    },
  };
  return {
    connection, subscribeBrowserSurface,
    presentation: {
      desktop, initialSurface, initialSettingsSection, hostCapabilities, guiUpdate,
      guiVersion, runtimeLocation, serviceResult, expired,
    },
  };
}

export type HostPresentation = ReturnType<typeof initializeHostSession>["presentation"];
