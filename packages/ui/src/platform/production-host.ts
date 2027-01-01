import { detectHostPlatform, syncNativeWindowTheme, type HostBridge, type AutostartStatus,
  type CliLauncherStatus, type ServiceAction, type Surface, type SettingsSection } from "./runtime.ts";
import { parseSettingsSection, type HostPresentation } from "./host-session.ts";
import type { ThemeMode } from "../hooks";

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

export function createProductionHost({
  desktop, initialSurface, initialSettingsSection, hostCapabilities, guiUpdate,
  guiVersion, runtimeLocation, serviceResult, expired,
}: HostPresentation): HostBridge {
  async function cliLauncher(ensure?: true): Promise<CliLauncherStatus> {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (initialSurface !== "settings" || !desktop || !hostCapabilities.cli_launcher || !invoke) return { supported: false };
    const result = await (ensure !== true
      ? invoke("get_cli_launcher_status", {})
      : invoke("ensure_cli_launcher", {})) as Partial<CliLauncherStatus> | null;
    if (result?.supported !== true || typeof result.path !== "string" ||
        !["enabled", "disabled", "conflict"].includes(result.state ?? "")) return { supported: false };
    return result as CliLauncherStatus;
  }

  async function runServiceAction(action: ServiceAction) {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (initialSurface !== "settings" || !desktop || !hostCapabilities.service_lifecycle || !invoke) return { supported: false };
    const result = await invoke("run_service_action", { request: { action } }) as Record<string, unknown>;
    if (result?.started !== true && result?.completed !== true) throw new Error("未收到操作结果");
    return { supported: true, started: result.started === true };
  }

  async function getAutostartStatus(): Promise<AutostartStatus> {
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

  async function setAutostartEnabled(enabled: boolean): Promise<AutostartStatus> {
    if (!desktop || !hostCapabilities.autostart) {
      return { supported: false, enabled: false };
    }
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke !== "function") {
      throw new Error("当前桌面端版本暂不支持开机自动启动配置");
    }
    return parseAutostartStatus(await invoke("set_autostart_enabled", { enabled }));
  }

  async function pickVaultDirectory(): Promise<string | null> {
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

  function openSurface(surface: Surface, options?: { section?: SettingsSection }): void {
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

  return {
    desktop,
    platform: detectHostPlatform(),
    initialSurface,
    ...(initialSettingsSection && { initialSettingsSection }),
    guiUpdate,
    ...(guiVersion && { guiVersion }),
    ...(runtimeLocation && { runtimeLocation }),
    expiredMessage: expired,
    openSurface,
    syncWindowTheme: (theme: ThemeMode) => {
      syncNativeWindowTheme(desktop, window.__TAURI_INTERNALS__?.invoke, theme);
    },
    cliLauncher: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.cli_launcher && window.__TAURI_INTERNALS__?.invoke),
      getStatus: () => cliLauncher(),
      ensure: () => cliLauncher(true),
    },
    serviceLifecycle: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.service_lifecycle && window.__TAURI_INTERNALS__?.invoke),
      supportsUpdateAll: desktop && initialSurface === "settings" && Boolean(hostCapabilities.service_lifecycle && hostCapabilities.service_update_all && window.__TAURI_INTERNALS__?.invoke),
      run: runServiceAction,
      result: serviceResult,
    },
    autostart: {
      supported: desktop && Boolean(hostCapabilities.autostart),
      getStatus: getAutostartStatus,
      setEnabled: setAutostartEnabled,
    },
    directoryPicker: {
      supported: desktop && Boolean(hostCapabilities.directory_picker),
      pick: pickVaultDirectory,
    },
  };
}
