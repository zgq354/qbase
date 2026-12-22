import {
  desktop,
  expired,
  getAutostartStatus,
  guiUpdate,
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
    expiredMessage: expired,
    openSurface,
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
