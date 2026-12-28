import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { ThemeMode } from "../src/hooks";

export type PreviewPlatform = "macos" | "windows";
export type PreviewHostMode = "desktop" | "browser-rw" | "browser-ro";
export const SHELL_PAGES = {
  "shell-install": { label: "安装与修复", title: "安装 qbase", viewport: "aux-install" },
  "shell-wait": { label: "等待连接", title: "qbase", viewport: "aux-notice" },
  "shell-retry": { label: "连接重试", title: "qbase", viewport: "aux-retry" },
  "shell-upgrade": { label: "升级指引", title: "升级指引 · qbase", viewport: "aux-upgrade" },
} as const;
export type PreviewSurface = "main" | "settings" | keyof typeof SHELL_PAGES;

export function shellPage(surface: PreviewSurface) {
  return surface === "main" || surface === "settings" ? undefined : SHELL_PAGES[surface];
}

export function defaultViewport(surface: PreviewSurface): PreviewViewport {
  return shellPage(surface)?.viewport ?? (surface === "settings" ? "settings" : "desktop");
}

export type PreviewScenario =
  | "active-workspace"
  | "zero-vault"
  | "onboarding-edge"
  | "channel-skew"
  | "manual-gui-update"
  | "upgrade-required"
  | "disconnected";
export type PreviewAutostartMode = "enabled" | "disabled" | "pending_approval";
export type PreviewViewport = "desktop" | "standard" | "narrow" | "settings" | "aux-retry" | "aux-upgrade" | "aux-install" | "aux-notice" | "fluid";
export type PreviewDisconnectMode = "expired" | "sse-429";
export type PreviewChannelSkewMode = "not_published" | "unavailable" | "available";

export const TOOL_ENVS = {
  full: "完整桌面 AI（已装 Skill）",
  "no-skill": "桌面 AI 未装 Skill",
  "cli-only": "仅 CLI/IDE 工具",
  "no-ai": "未装任何 AI 助手",
  "obsidian-running": "Obsidian 运行中",
} as const;

export type PreviewConfig = {
  env: keyof typeof TOOL_ENVS;
  platform: PreviewPlatform;
  host: PreviewHostMode;
  surface: PreviewSurface;
  shellInstallOutcome: "success" | "error" | "slow";
  upgradeTarget: "ui" | "daemon";
  scenario: PreviewScenario;
  theme: ThemeMode;
  viewport: PreviewViewport;
  slow: boolean;
  frame: boolean;
  cli: "enabled" | "disabled" | "conflict" | "legacy";
  autostart: PreviewAutostartMode;
  disconnectMode: PreviewDisconnectMode;
  channelSkewMode: PreviewChannelSkewMode;
  nonce: number;
};

export const DEFAULT_PREVIEW_CONFIG: PreviewConfig = {
  env: "full",
  platform: "macos",
  host: "desktop",
  surface: "main",
  shellInstallOutcome: "success",
  upgradeTarget: "ui",
  scenario: "active-workspace",
  theme: "light",
  viewport: "desktop",
  slow: false,
  frame: true,
  cli: "enabled",
  autostart: "enabled",
  disconnectMode: "expired",
  channelSkewMode: "not_published",
  nonce: 0,
};

export const VIEWPORT_PRESETS: Record<
  PreviewViewport,
  { label: string; width: number | null; height: number | null }
> = {
  desktop: { label: "桌面 1200×780", width: 1200, height: 780 },
  standard: { label: "标准 1040×720", width: 1040, height: 720 },
  narrow: { label: "窄屏抽屉 430×780", width: 430, height: 780 },
  settings: { label: "设置窗 680×560", width: 680, height: 560 },
  "aux-install": { label: "安装窗 520×332", width: 520, height: 332 },
  "aux-retry": { label: "恢复窗 520×441", width: 520, height: 441 },
  "aux-upgrade": { label: "恢复窗 520×441", width: 520, height: 441 },
  "aux-notice": { label: "提示窗 520×252", width: 520, height: 252 },
  fluid: { label: "自适应撑满", width: null, height: null },
};

const VALID_PLATFORMS = new Set<string>(["macos", "windows"]);
const VALID_HOSTS = new Set<string>(["desktop", "browser-rw", "browser-ro"]);
const VALID_SURFACES = new Set<string>(["main", "settings", ...Object.keys(SHELL_PAGES)]);
const VALID_SCENARIOS = new Set<string>([
  "active-workspace",
  "zero-vault",
  "onboarding-edge",
  "channel-skew",
  "manual-gui-update",
  "upgrade-required",
  "disconnected",
]);
export const VALID_THEMES: ReadonlySet<string> = new Set(["light", "dark", "system"]);
const VALID_VIEWPORTS = new Set<string>(Object.keys(VIEWPORT_PRESETS));
export const VALID_AUTOSTART: ReadonlySet<string> = new Set(["enabled", "disabled", "pending_approval"]);
const VALID_DISCONNECT = new Set<string>(["expired", "sse-429"]);
const VALID_CHANNEL_SKEW = new Set<string>(["not_published", "unavailable", "available"]);

export function normalizeAutostartMode(
  platform: PreviewPlatform,
  mode: PreviewAutostartMode,
): PreviewAutostartMode {
  if (platform === "windows" && mode === "pending_approval") {
    return "enabled";
  }
  return mode;
}

export function resolveGuiUpdateForConfig(config: PreviewConfig): GuiUpdate {
  if (config.host !== "desktop") {
    return { state: "unavailable" };
  }
  if (config.scenario === "manual-gui-update") {
    return {
      state: "available",
      channel: "preview",
      available: "0.2.0-preview.6",
      delivery: "manual",
      downloadUrl: "https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-0.2.0-preview.6.exe",
      releaseNotes: {
        summary: "更新桌面端启动体验。",
        items: ["支持应用内提示 Windows 安装包更新并一键下载。", "覆盖安装不影响本地知识库与既有设置。"],
        url: "https://qbase.zgq.me/changelog.md",
      },
    };
  }
  if (config.scenario === "channel-skew") {
    if (config.channelSkewMode === "unavailable") {
      return { state: "unavailable", channel: "preview" };
    }
    if (config.channelSkewMode === "available") {
      return {
        state: "available", channel: "preview", available: "0.2.1",
        releaseNotes: {
          summary: "桌面端启动更快，切换窗口也更顺畅。",
          items: ["从托盘打开设置时，窗口会自动置前。", "修复了退出后偶尔残留托盘图标的问题。"],
          url: "https://qbase.zgq.me/changelog.md",
        },
      };
    }
    return { state: "not_published_on_channel", channel: "preview" };
  }
  return { state: "up_to_date", channel: "preview" };
}

export function parsePreviewConfig(search: string): PreviewConfig {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawPlatform = params.get("platform") ?? "";
  const rawHost = params.get("host") ?? "";
  const rawSurface = params.get("surface") ?? "";
  const rawScenario = params.get("scenario") ?? "";
  const rawTheme = params.get("theme") ?? "";
  const rawViewport = params.get("viewport") ?? "";
  const rawFrame = params.get("frame");
  const rawAutostart = params.get("autostart") ?? "";
  const rawDisconnect = params.get("disconnectMode") ?? "";
  const rawChannelSkew = params.get("channelSkewMode") ?? "";
  const rawNonce = Number(params.get("nonce") ?? "0");

  const platform: PreviewPlatform = VALID_PLATFORMS.has(rawPlatform)
    ? (rawPlatform as PreviewPlatform)
    : DEFAULT_PREVIEW_CONFIG.platform;
  const autostartRaw: PreviewAutostartMode = VALID_AUTOSTART.has(rawAutostart)
    ? (rawAutostart as PreviewAutostartMode)
    : DEFAULT_PREVIEW_CONFIG.autostart;

  const surface = VALID_SURFACES.has(rawSurface) ? rawSurface as PreviewSurface : DEFAULT_PREVIEW_CONFIG.surface;
  const outcome = params.get("shellInstallOutcome");
  return {
    platform,
    host: VALID_HOSTS.has(rawHost) ? (rawHost as PreviewHostMode) : DEFAULT_PREVIEW_CONFIG.host,
    surface,
    shellInstallOutcome: outcome === "error" || outcome === "slow" ? outcome : "success",
    upgradeTarget: params.get("upgradeTarget") === "daemon" ? "daemon" : "ui",
    env: (Object.keys(TOOL_ENVS) as PreviewConfig["env"][]).find(key => key === params.get("env")) ?? "full",
    scenario: VALID_SCENARIOS.has(rawScenario)
      ? (rawScenario as PreviewScenario)
      : DEFAULT_PREVIEW_CONFIG.scenario,
    theme: VALID_THEMES.has(rawTheme) ? (rawTheme as ThemeMode) : DEFAULT_PREVIEW_CONFIG.theme,
    viewport: VALID_VIEWPORTS.has(rawViewport)
      ? (rawViewport as PreviewViewport)
      : shellPage(surface)?.viewport ?? DEFAULT_PREVIEW_CONFIG.viewport,
    slow: params.get("slow") === "1",
    frame: rawFrame === "0" || rawFrame === "false" ? false : true,
    cli: params.get("cli") === "legacy" ? "legacy" : params.get("cli") === "conflict" ? "conflict" :
      params.get("cli") === "disabled" ? "disabled" : "enabled",
    autostart: normalizeAutostartMode(platform, autostartRaw),
    disconnectMode: VALID_DISCONNECT.has(rawDisconnect)
      ? (rawDisconnect as PreviewDisconnectMode)
      : DEFAULT_PREVIEW_CONFIG.disconnectMode,
    channelSkewMode: VALID_CHANNEL_SKEW.has(rawChannelSkew)
      ? (rawChannelSkew as PreviewChannelSkewMode)
      : DEFAULT_PREVIEW_CONFIG.channelSkewMode,
    nonce: Number.isFinite(rawNonce) && rawNonce >= 0 ? Math.floor(rawNonce) : 0,
  };
}

export function serializePreviewConfig(config: PreviewConfig, includeNonce = false): string {
  const params = new URLSearchParams();
  params.set("platform", config.platform);
  params.set("host", config.host);
  params.set("surface", config.surface);
  if (config.surface === "shell-install") params.set("shellInstallOutcome", config.shellInstallOutcome);
  if (config.scenario === "upgrade-required") params.set("upgradeTarget", config.upgradeTarget);
  params.set("env", config.env);
  params.set("scenario", config.scenario);
  params.set("theme", config.theme);
  params.set("viewport", config.viewport);
  if (config.slow) params.set("slow", "1");
  if (!config.frame) {
    params.set("frame", "0");
  }
  if (config.host === "desktop") {
    params.set("cli", config.cli);
    params.set("autostart", normalizeAutostartMode(config.platform, config.autostart));
  }
  if (config.scenario === "disconnected") {
    params.set("disconnectMode", config.disconnectMode);
  }
  if (config.scenario === "manual-gui-update") {
    return {
      state: "available",
      channel: "preview",
      available: "0.2.0-preview.6",
      delivery: "manual",
      downloadUrl: "https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-0.2.0-preview.6.exe",
      releaseNotes: {
        summary: "更新桌面端启动体验。",
        items: ["支持应用内提示 Windows 安装包更新并一键下载。", "覆盖安装不影响本地知识库与既有设置。"],
        url: "https://qbase.zgq.me/changelog.md",
      },
    };
  }
  if (config.scenario === "channel-skew") {
    params.set("channelSkewMode", config.channelSkewMode);
  }
  if (includeNonce && config.nonce > 0) {
    params.set("nonce", String(config.nonce));
  }
  return params.toString();
}

export type TrayVault = { vaultKey: string; name: string };
export type PreviewSettingsSection = "about" | "cli";

export function parsePreviewSettingsSection(search: string): PreviewSettingsSection | undefined {
  const values = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).getAll("section");
  if (values.length !== 1) return undefined;
  const [value] = values;
  return value === "about" || value === "cli" ? value : undefined;
}

export type VaultChange =
  | { action: "snapshot"; vaults: TrayVault[] }
  | { action: "register"; vaultKey: string; name: string }
  | { action: "remove" | "activate"; vaultKey: string };

export type DirectoryRequest = { type: "qbase-preview:pick-directory-request"; requestId: string };
export type DirectoryResult = { type: "qbase-preview:pick-directory-result"; requestId: string; path: string | null };

export function isDirectoryRequest(data: IframeToParentMessage): data is DirectoryRequest {
  return data.type === "qbase-preview:pick-directory-request" &&
    typeof data.requestId === "string" && data.requestId.length > 0;
}

export function matchesDirectoryResult(data: ParentToIframeMessage, requestId: string): data is DirectoryResult {
  return data.type === "qbase-preview:pick-directory-result" && data.requestId === requestId &&
    (data.path === null || typeof data.path === "string");
}

export type ParentToIframeMessage =
  | { type: "qbase-preview:window-content-sized"; width: number; height: number }
  | DirectoryResult
  | { type: "qbase-preview:set-shell-install-outcome"; outcome: PreviewConfig["shellInstallOutcome"] }
  | { type: "qbase-preview:set-theme"; theme: ThemeMode }
  | { type: "qbase-preview:set-autostart"; autostart: PreviewAutostartMode }
  | { type: "qbase-preview:settings-section"; section: "about" | "cli" };

export type IframeToParentMessage =
  | { type: "qbase-preview:fit-window-content"; height: number }
  | DirectoryRequest
  | { type: "qbase-preview:navigate-surface"; surface: "shell-wait" | "shell-install" }
  | { type: "qbase-preview:theme-changed"; theme: ThemeMode }
  | { type: "qbase-preview:cli-ready" }
  | { type: "qbase-preview:open-settings"; section?: "about" | "cli" }
  | { type: "qbase:settings-surface-ready" }
  | { type: "qbase-preview:autostart-changed"; autostart: PreviewAutostartMode };
