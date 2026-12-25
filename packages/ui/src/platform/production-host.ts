import {
  cliLauncher,
  runServiceAction,
  serviceResult,
  desktop,
  expired,
  getAutostartStatus,
  guiUpdate,
  guiVersion,
  hostCapabilities,
  initialSurface,
  openSurface,
  pickVaultDirectory,
  setAutostartEnabled,
} from "../client";
import { detectHostPlatform, type HostBridge } from "./runtime";

export function createProductionHost(): HostBridge {
  return {
    desktop,
    platform: detectHostPlatform(),
    initialSurface,
    guiUpdate,
    ...(guiVersion && { guiVersion }),
    expiredMessage: expired,
    openSurface,
    cliLauncher: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.cli_launcher && window.__TAURI_INTERNALS__?.invoke),
      getStatus: () => cliLauncher(),
      ensure: () => cliLauncher(true),
    },
    serviceLifecycle: {
      supported: desktop && initialSurface === "settings" && Boolean(hostCapabilities.service_lifecycle && window.__TAURI_INTERNALS__?.invoke),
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
