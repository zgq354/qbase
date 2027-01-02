import { detectHostPlatform, type HostBridge, type AutostartStatus,
  type CliLauncherStatus, type ServiceAction, type Surface, type SettingsSection } from "../runtime.ts";
import { parseSettingsSection, type HostPresentation } from "./host-session.ts";
import {
  desktopCommands, hasDesktopInvoke, openDesktopSettings, subscribeDesktopSettingsSection, syncNativeWindowTheme,
} from "./desktop-shell.ts";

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
    if (initialSurface !== "settings" || !desktop || !hostCapabilities.cli_launcher || !hasDesktopInvoke()) return { supported: false };
    const result = await desktopCommands.cliLauncher(ensure === true);
    if (result?.supported !== true || typeof result.path !== "string" ||
        !["enabled", "disabled", "conflict"].includes(result.state ?? "")) return { supported: false };
    return result;
  }

  async function runServiceAction(action: ServiceAction) {
    if (initialSurface !== "settings" || !desktop || !hostCapabilities.service_lifecycle || !hasDesktopInvoke()) return { supported: false };
    const result = await desktopCommands.runServiceAction(action);
    if (result?.started !== true && result?.completed !== true) throw new Error("未收到操作结果");
    return { supported: true, started: result.started === true };
  }

  async function getAutostartStatus(): Promise<AutostartStatus> {
    if (!desktop || !hostCapabilities.autostart) {
      return { supported: false, enabled: false };
    }
    if (!hasDesktopInvoke()) {
      return { supported: false, enabled: false };
    }
    try {
      return parseAutostartStatus(await desktopCommands.getAutostartStatus());
    } catch {
      return { supported: false, enabled: false };
    }
  }

  async function setAutostartEnabled(enabled: boolean): Promise<AutostartStatus> {
    if (!desktop || !hostCapabilities.autostart) {
      return { supported: false, enabled: false };
    }
    if (!hasDesktopInvoke()) {
      throw new Error("当前桌面端版本暂不支持开机自动启动配置");
    }
    return parseAutostartStatus(await desktopCommands.setAutostartEnabled(enabled));
  }

  async function pickVaultDirectory(): Promise<string | null> {
    if (!desktop || !hostCapabilities.directory_picker) {
      return null;
    }
    if (!hasDesktopInvoke()) {
      throw new Error("当前桌面端版本暂不支持原生目录选择");
    }
    const result = await desktopCommands.pickVaultDirectory();
    if (result === null || result === undefined) return null;
    if (typeof result === "string" && result.trim()) return result;
    return null;
  }

  function openSurface(surface: Surface, options?: { section?: SettingsSection }): void {
    if (desktop) {
      if (surface === "settings") {
        openDesktopSettings(hostCapabilities.settings_section_anchor ? options?.section : undefined);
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
    ...(desktop && {
      subscribeSettingsSection: subscribeDesktopSettingsSection,
      syncWindowTheme: syncNativeWindowTheme,
    }),
    cliLauncher: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.cli_launcher && hasDesktopInvoke()),
      getStatus: () => cliLauncher(),
      ensure: () => cliLauncher(true),
    },
    serviceLifecycle: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.service_lifecycle && hasDesktopInvoke()),
      supportsUpdateAll: desktop && initialSurface === "settings" && Boolean(hostCapabilities.service_lifecycle && hostCapabilities.service_update_all && hasDesktopInvoke()),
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
