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
import type { HostBridge } from "./runtime";

export function createProductionHost(): HostBridge {
  return {
    desktop,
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
