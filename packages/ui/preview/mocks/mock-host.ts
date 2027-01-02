import { resolveGuiUpdateForConfig, type ParentToIframeMessage, type IframeToParentMessage, type PreviewAutostartMode, type PreviewConfig, type PreviewPlatform } from "../config.ts";
import type { AutostartStatus, HostBridge, SettingsSection, Surface } from "../../src/platform/runtime";

export type MockDirectoryPreset = {
  id: string;
  title: string;
  badge: string;
  description: string;
  path: string;
};

export function getMockDirectoryPresets(platform: PreviewPlatform): MockDirectoryPreset[] {
  if (platform === "windows") {
    return [
      {
        id: "existing-qbase",
        title: "已有 qbase 知识库",
        badge: "零改动接入",
        description: "包含 .qbase/config.yaml，直接登记到列表不改动任何文件",
        path: "C:\\Users\\demo\\qbase-archive\\existing-qbase",
      },
      {
        id: "plain-obsidian",
        title: "普通 Obsidian 笔记库",
        badge: "无损接入",
        description: "包含 .obsidian/ 目录，仅写入极简内核并保留原有笔记",
        path: "C:\\Users\\demo\\Obsidian\\ReadingNotes",
      },
      {
        id: "code-repo",
        title: "代码工程仓库",
        badge: "二次确认",
        description: "包含 .git 与 package.json，触发代码仓库保护提示",
        path: "C:\\Users\\demo\\code\\app",
      },
      {
        id: "cloud-sync",
        title: "OneDrive 云盘同步目录",
        badge: "云盘风险",
        description: "位于 OneDrive 同步区内，展示云盘冲突风险提示",
        path: "C:\\Users\\demo\\OneDrive\\Notes",
      },
    ];
  }

  return [
    {
      id: "existing-qbase",
      title: "已有 qbase 知识库",
      badge: "零改动接入",
      description: "包含 .qbase/config.yaml，直接登记到列表不改动任何文件",
      path: "/Users/demo/Documents/existing-qbase",
    },
    {
      id: "plain-obsidian",
      title: "普通 Obsidian 笔记库",
      badge: "无损接入",
      description: "包含 .obsidian/ 目录，仅写入极简内核并保留原有笔记",
      path: "/Users/demo/Obsidian/ReadingNotes",
    },
    {
      id: "code-repo",
      title: "代码工程仓库",
      badge: "二次确认",
      description: "包含 .git 与 package.json，触发代码仓库保护提示",
      path: "/Users/demo/code/web-app",
    },
    {
      id: "cloud-sync",
      title: "iCloud Drive 云盘目录",
      badge: "云盘风险",
      description: "位于 iCloud Drive 同步区内，展示云盘冲突风险提示",
      path: "/Users/demo/Library/Mobile Documents/com~apple~CloudDocs/Notes",
    },
  ];
}

export function createMockAutostartController(
  platform: PreviewPlatform,
  initialMode: PreviewAutostartMode,
  onChange?: (nextMode: PreviewAutostartMode) => void,
) {
  let mode: PreviewAutostartMode =
    platform === "windows" && initialMode === "pending_approval" ? "enabled" : initialMode;

  const toStatus = (): AutostartStatus => {
    if (platform === "windows") {
      return {
        supported: true,
        enabled: mode === "enabled",
      };
    }
    if (mode === "pending_approval") {
      return {
        supported: true,
        enabled: false,
        pending_approval: true,
        reason: "已在系统注册登录项，请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动。",
      };
    }
    return {
      supported: true,
      enabled: mode === "enabled",
    };
  };

  return {
    getStatus: (): AutostartStatus => toStatus(),
    setEnabled: (enabled: boolean): AutostartStatus => {
      mode = enabled ? "enabled" : "disabled";
      onChange?.(mode);
      return toStatus();
    },
    setMode: (nextMode: PreviewAutostartMode): AutostartStatus => {
      mode = platform === "windows" && nextMode === "pending_approval" ? "enabled" : nextMode;
      return toStatus();
    },
  };
}

export type MockHostController = {
  readonly host: HostBridge;
  readonly setAutostartMode: (mode: PreviewAutostartMode) => void;
};

function subscribePreviewSettings(frame: Window, onSection: (section: SettingsSection) => void) {
  const parent = frame.parent;
  const origin = frame.location.origin;
  const receive = (event: MessageEvent<ParentToIframeMessage>) => {
    if (event.origin !== origin || event.source !== parent) return;
    const data = event.data;
    if (data?.type === "qbase-preview:settings-section" && (data.section === "about" || data.section === "cli")) {
      onSection(data.section);
    }
  };
  frame.addEventListener("message", receive);
  parent.postMessage({ type: "qbase:settings-surface-ready" } satisfies IframeToParentMessage, origin);
  return () => frame.removeEventListener("message", receive);
}

export type CreateMockHostOptions = {
  frame?: Window;
  config: PreviewConfig;
  initialSettingsSection?: SettingsSection;
  onCliReady?: () => void;
  onOpenSettings?: (section?: "about" | "cli") => void;
  onInstall?: () => void;
  onAutostartChanged?: (nextMode: PreviewAutostartMode) => void;
  onPickDirectory?: () => Promise<string | null>;
};

export function createMockHost({
  frame,
  config,
  initialSettingsSection,
  onCliReady,
  onOpenSettings,
  onInstall,
  onAutostartChanged,
  onPickDirectory,
}: CreateMockHostOptions): MockHostController {
  const isDesktop = config.host === "desktop";
  const autostartController = createMockAutostartController(
    config.platform,
    config.autostart,
    onAutostartChanged,
  );

  const guiUpdate = resolveGuiUpdateForConfig(config);
  const settings = isDesktop && config.surface === "settings";
  const main = isDesktop && config.surface === "main";
  const supported = settings && config.cli !== "legacy";
  let state = config.cli;
  const cliStatus = (): Awaited<ReturnType<HostBridge["cliLauncher"]["getStatus"]>> =>
    !supported || state === "legacy" ? { supported: false } : {
      supported: true, state,
      path: config.platform === "windows" ? "%LOCALAPPDATA%\\Programs\\qbase\\managed\\bin\\qbase.cmd" : "~/.local/bin/qbase",
      in_path: config.platform === "windows",
    };

  const host: HostBridge = {
    desktop: isDesktop,
    platform: config.platform,
    initialSurface: config.surface === "settings" ? "settings" : "main",
    ...(initialSettingsSection && { initialSettingsSection }),
    ...(settings && frame && frame.parent !== frame && {
      subscribeSettingsSection: onSection => subscribePreviewSettings(frame, onSection),
    }),
    guiUpdate,
    ...(isDesktop && config.scenario === "manual-gui-update" && { runtimeLocation: "mounted_volume" as const }),
    ...(isDesktop && config.cli !== "legacy" && { guiVersion: config.scenario === "channel-skew" ? "0.2.0" : "0.2.0-preview.3" }),
    expiredMessage: isDesktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui",
    openSurface(surface: Surface, options?: { section?: "about" | "cli" }) {
      if (isDesktop) {
        if (surface === "settings") onOpenSettings?.(options?.section === "about" || options?.section === "cli" ? options.section : undefined);
        return;
      }
      if (typeof location !== "undefined") {
        const section = options?.section === "about" || options?.section === "cli" ? options.section : undefined;
        location.hash = surface === "settings" ? (section ? `#/settings?section=${section}` : "#/settings") : "";
      }
    },
    cliLauncher: {
      supported,
      async getStatus() { return cliStatus(); },
      async ensure() {
        if (supported && state === "disabled") {
          state = "enabled";
          onCliReady?.();
        }
        return cliStatus();
      },
    },
    serviceLifecycle: {
      supported,
      supportsUpdateAll: supported,
      async run(action) {
        if (!supported) return { supported };
        await new Promise(resolve => setTimeout(resolve, 650));
        if (action === "repair" || action === "uninstall") onInstall?.();
        return { supported };
      },
    },
    autostart: {
      supported: settings,
      async getStatus() {
        if (!settings) return { supported: false, enabled: false };
        return autostartController.getStatus();
      },
      async setEnabled(enabled: boolean) {
        if (!settings) return { supported: false, enabled: false };
        await new Promise(resolve => setTimeout(resolve, 350));
        return autostartController.setEnabled(enabled);
      },
    },
    directoryPicker: {
      supported: main,
      async pick() {
        if (!main || !onPickDirectory) return null;
        return onPickDirectory();
      },
    },
  };

  return {
    host,
    setAutostartMode(mode: PreviewAutostartMode) {
      autostartController.setMode(mode);
    },
  };
}
