import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { ThemeMode } from "../src/hooks";

export type PreviewPlatform = "macos" | "windows";
export type PreviewHostMode = "desktop" | "browser-rw" | "browser-ro";
export type PreviewSurface = "main" | "settings";
export type PreviewScenario =
  | "active-workspace"
  | "zero-vault"
  | "onboarding-edge"
  | "channel-skew"
  | "disconnected";
export type PreviewAutostartMode = "enabled" | "disabled" | "pending_approval";
export type PreviewViewport = "desktop" | "standard" | "narrow" | "settings" | "fluid";
export type PreviewDisconnectMode = "expired" | "sse-429";
export type PreviewChannelSkewMode = "not_published" | "unavailable" | "available";

export type PreviewConfig = {
  platform: PreviewPlatform;
  host: PreviewHostMode;
  surface: PreviewSurface;
  scenario: PreviewScenario;
  theme: ThemeMode;
  viewport: PreviewViewport;
  slow: boolean;
  frame: boolean;
  autostart: PreviewAutostartMode;
  disconnectMode: PreviewDisconnectMode;
  channelSkewMode: PreviewChannelSkewMode;
  nonce: number;
};

export const DEFAULT_PREVIEW_CONFIG: PreviewConfig = {
  platform: "macos",
  host: "desktop",
  surface: "main",
  scenario: "active-workspace",
  theme: "light",
  viewport: "desktop",
  slow: false,
  frame: true,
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
  fluid: { label: "自适应撑满", width: null, height: null },
};

const VALID_PLATFORMS = new Set<string>(["macos", "windows"]);
const VALID_HOSTS = new Set<string>(["desktop", "browser-rw", "browser-ro"]);
const VALID_SURFACES = new Set<string>(["main", "settings"]);
const VALID_SCENARIOS = new Set<string>([
  "active-workspace",
  "zero-vault",
  "onboarding-edge",
  "channel-skew",
  "disconnected",
]);
const VALID_THEMES = new Set<string>(["light", "dark", "system"]);
const VALID_VIEWPORTS = new Set<string>(["desktop", "standard", "narrow", "settings", "fluid"]);
const VALID_AUTOSTART = new Set<string>(["enabled", "disabled", "pending_approval"]);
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
  if (config.scenario === "channel-skew") {
    if (config.channelSkewMode === "unavailable") {
      return { state: "unavailable", channel: "preview" };
    }
    if (config.channelSkewMode === "available") {
      return { state: "available", channel: "preview" };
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

  return {
    platform,
    host: VALID_HOSTS.has(rawHost) ? (rawHost as PreviewHostMode) : DEFAULT_PREVIEW_CONFIG.host,
    surface: VALID_SURFACES.has(rawSurface)
      ? (rawSurface as PreviewSurface)
      : DEFAULT_PREVIEW_CONFIG.surface,
    scenario: VALID_SCENARIOS.has(rawScenario)
      ? (rawScenario as PreviewScenario)
      : DEFAULT_PREVIEW_CONFIG.scenario,
    theme: VALID_THEMES.has(rawTheme) ? (rawTheme as ThemeMode) : DEFAULT_PREVIEW_CONFIG.theme,
    viewport: VALID_VIEWPORTS.has(rawViewport)
      ? (rawViewport as PreviewViewport)
      : DEFAULT_PREVIEW_CONFIG.viewport,
    slow: params.get("slow") === "1",
    frame: rawFrame === "0" || rawFrame === "false" ? false : true,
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
  params.set("scenario", config.scenario);
  params.set("theme", config.theme);
  params.set("viewport", config.viewport);
  if (config.slow) params.set("slow", "1");
  if (!config.frame) {
    params.set("frame", "0");
  }
  if (config.host === "desktop") {
    params.set("autostart", normalizeAutostartMode(config.platform, config.autostart));
  }
  if (config.scenario === "disconnected") {
    params.set("disconnectMode", config.disconnectMode);
  }
  if (config.scenario === "channel-skew") {
    params.set("channelSkewMode", config.channelSkewMode);
  }
  if (includeNonce && config.nonce > 0) {
    params.set("nonce", String(config.nonce));
  }
  return params.toString();
}

export type ParentToIframeMessage =
  | { type: "qbase-preview:set-theme"; theme: ThemeMode }
  | { type: "qbase-preview:set-autostart"; autostart: PreviewAutostartMode };

export type IframeToParentMessage =
  | { type: "qbase-preview:theme-changed"; theme: ThemeMode }
  | { type: "qbase-preview:open-settings" }
  | { type: "qbase-preview:autostart-changed"; autostart: PreviewAutostartMode };
