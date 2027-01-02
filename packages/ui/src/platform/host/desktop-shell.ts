import type { GuiUpdate, Scope, ShellHint } from "@qbase/core/daemon-protocol";
import type { ThemeMode } from "../../hooks";
import type { AutostartStatus, CliLauncherStatus, ServiceAction, SettingsSection, Surface } from "../runtime";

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
    __qbasePendingSettingsSection?: unknown;
    __TAURI_INTERNALS__?: {
      invoke?: DesktopInvoke;
    };
  }
}

type EmptyArgs = Record<string, never>;
type Command<Args, Result> = { args: Args; result: Result };
export type DesktopCommandMap = {
  set_window_theme: Command<{ theme: ThemeMode }, void>;
  yield_foreground: Command<EmptyArgs, void>;
  get_cli_launcher_status: Command<EmptyArgs, CliLauncherStatus>;
  ensure_cli_launcher: Command<EmptyArgs, CliLauncherStatus>;
  run_service_action: Command<{ request: { action: ServiceAction } }, { started?: boolean; completed?: boolean }>;
  get_autostart_status: Command<EmptyArgs, AutostartStatus>;
  set_autostart_enabled: Command<{ enabled: boolean }, AutostartStatus>;
  pick_vault_directory: Command<EmptyArgs, string | null>;
};

type DesktopInvoke = <K extends keyof DesktopCommandMap>(
  cmd: K, args: DesktopCommandMap[K]["args"],
) => Promise<DesktopCommandMap[K]["result"]>;

export function consumeDesktopSession() {
  try {
    return window.qbaseSession;
  } finally {
    delete window.qbaseSession;
  }
}

export function hasDesktopInvoke(): boolean {
  return typeof window.__TAURI_INTERNALS__?.invoke === "function";
}

export const invokeDesktopCommand: DesktopInvoke = async (cmd, args) => {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (!invoke) throw Error("当前桌面端不支持此操作");
  return invoke(cmd, args);
};

export function syncNativeWindowTheme(theme: ThemeMode): void {
  if (hasDesktopInvoke()) void invokeDesktopCommand("set_window_theme", { theme }).catch(() => {});
}

export async function yieldNativeForeground(): Promise<void> {
  if (hasDesktopInvoke()) await invokeDesktopCommand("yield_foreground", {}).catch(() => {});
}

export const desktopCommands = {
  cliLauncher: (ensure: boolean) =>
    invokeDesktopCommand(ensure ? "ensure_cli_launcher" : "get_cli_launcher_status", {}),
  runServiceAction: (action: ServiceAction) => invokeDesktopCommand("run_service_action", { request: { action } }),
  getAutostartStatus: () => invokeDesktopCommand("get_autostart_status", {}),
  setAutostartEnabled: (enabled: boolean) => invokeDesktopCommand("set_autostart_enabled", { enabled }),
  pickVaultDirectory: () => invokeDesktopCommand("pick_vault_directory", {}),
};

export function openDesktopSettings(section?: SettingsSection): void {
  const anchor = section === "about" || section === "cli" ? `&section=${section}` : "";
  window.open(location.origin + `/#surface=settings${anchor}`, "_blank");
}

export function subscribeDesktopSettingsSection(onSection: (section: SettingsSection) => void) {
  // 壳先写待处理区段，再派发事件。实时投递也要清空槽位，避免下次挂载重复处理。
  const consume = (value: unknown) => {
    delete window.__qbasePendingSettingsSection;
    if (value === "about" || value === "cli") onSection(value);
  };
  const receive = (event: Event) => consume((event as CustomEvent<{ section?: unknown }>).detail?.section);
  window.addEventListener("qbase:settings-section", receive);
  consume(window.__qbasePendingSettingsSection);
  return () => window.removeEventListener("qbase:settings-section", receive);
}
