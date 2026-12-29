import {
  cliLauncher,
  runServiceAction,
  serviceResult,
  desktop,
  expired,
  getAutostartStatus,
  guiUpdate,
  guiVersion,
  runtimeLocation,
  hostCapabilities,
  initialSurface,
  initialSettingsSection,
  openSurface,
  pickVaultDirectory,
  setAutostartEnabled,
} from "../client";
import { detectHostPlatform, syncNativeWindowTheme, type HostBridge } from "./runtime";
import type { ThemeMode } from "../hooks";

export function createProductionHost(): HostBridge {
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
