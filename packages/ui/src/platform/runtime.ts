import { createContext, useContext } from "react";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { AutostartStatus, Client, Surface } from "../client";

export type { AutostartStatus, Client, Surface };

export type HostAutostartBridge = {
  readonly supported: boolean;
  readonly getStatus: () => Promise<AutostartStatus>;
  readonly setEnabled: (enabled: boolean) => Promise<AutostartStatus>;
};

export type HostDirectoryPickerBridge = {
  readonly supported: boolean;
  readonly pick: () => Promise<string | null>;
};

export type HostBridge = {
  readonly desktop: boolean;
  readonly initialSurface: Surface;
  readonly guiUpdate: GuiUpdate;
  readonly expiredMessage: string;
  readonly openSurface: (surface: Surface) => void;
  readonly autostart: HostAutostartBridge;
  readonly directoryPicker: HostDirectoryPickerBridge;
};

export type AppRuntime = {
  readonly client: Client;
  readonly host: HostBridge;
};

export const AppRuntimeContext = createContext<AppRuntime | null>(null);

export function useAppRuntime(): AppRuntime {
  const runtime = useContext(AppRuntimeContext);
  if (!runtime) {
    throw new Error("useAppRuntime must be used within AppRuntimeContext.Provider");
  }
  return runtime;
}

export function useHostBridge(): HostBridge {
  return useAppRuntime().host;
}
