import { createContext, useContext } from "react";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import type { ThemeMode } from "../hooks";

export function syncNativeWindowTheme(
  desktop: boolean,
  invoke: ((command: string, args: { theme: ThemeMode }) => Promise<unknown>) | undefined,
  theme: ThemeMode,
): void {
  if (desktop && invoke) void invoke("set_window_theme", { theme }).catch(() => {});
}

export type { Client };
export type Surface = "main" | "settings";
export type SettingsSection = "about" | "cli";
export type AutostartStatus = {
  supported: boolean;
  enabled: boolean;
  pending_approval?: boolean;
  reason?: string;
};

export type CliLauncherStatus = { supported: false } | {
  supported: true;
  state: "enabled" | "disabled" | "conflict";
  path: string;
  in_path?: boolean;
  reason?: string;
};
export type ServiceAction = "restart" | "repair" | "uninstall" | "update_core" | "update_gui" | "update_all";

export type HostCliLauncherBridge = {
  readonly supported: boolean;
  readonly getStatus: () => Promise<CliLauncherStatus>;
  readonly ensure: () => Promise<CliLauncherStatus>;
};

export type HostServiceLifecycleBridge = {
  readonly result?: "restart" | "update_core" | "update_all_gui_failed" | "update_all_gui_alternate_or_mounted_running" | "update_all_gui_target_missing" | "update_all_gui_version_mismatch" | "update_all_gui_duplicate_app" | "failed" | undefined;
  readonly supported: boolean;
  readonly supportsUpdateAll?: boolean;
  readonly run: (action: ServiceAction) => Promise<{ supported: boolean; started?: boolean }>;
};

export type HostPlatform = "macos" | "windows" | "linux" | "unknown";

export function detectHostPlatform(nav?: {
  userAgentData?: { platform?: string };
  platform?: string;
  userAgent?: string;
}): HostPlatform {
  const source =
    nav ??
    (typeof navigator !== "undefined"
      ? (navigator as { userAgentData?: { platform?: string }; platform?: string; userAgent?: string })
      : undefined);
  const raw = `${source?.userAgentData?.platform ?? ""} ${source?.platform ?? ""} ${source?.userAgent ?? ""}`.toLowerCase();
  if (raw.includes("win")) return "windows";
  if (raw.includes("mac") || raw.includes("darwin")) return "macos";
  if (raw.includes("linux")) return "linux";
  return "unknown";
}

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
  readonly platform: HostPlatform;
  readonly initialSurface: Surface;
  readonly initialSettingsSection?: SettingsSection | undefined;
  readonly guiUpdate: GuiUpdate;
  readonly guiVersion?: string;
  readonly runtimeLocation?: "app_translocation" | "mounted_volume";
  readonly expiredMessage: string;
  readonly openSurface: (surface: Surface, options?: { section?: SettingsSection }) => void;
  readonly syncWindowTheme?: (theme: ThemeMode) => void;
  readonly cliLauncher: HostCliLauncherBridge;
  readonly serviceLifecycle: HostServiceLifecycleBridge;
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
