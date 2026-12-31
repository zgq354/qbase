import { createPreviewPreferences, type PreviewFrameElement, type PreviewPreferences } from "../mocks/preferences";
import { initialTrayVaults, updateTrayVaults } from "../tray-vaults";
import { createDesktopWindowStore, frontWindow } from "../desktop/desktop-window-store";
import { DesktopWindow } from "../desktop/DesktopWindow";
import { OsDirectoryPicker } from "../desktop/OsDirectoryPicker";
import { OsDesktopChrome } from "../desktop/OsDesktopChrome";
import { useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, useRef, useState } from "react";
import { useResolvedTheme, type ThemeMode } from "../../src/hooks";
import {
  TOOL_ENVS,
  defaultViewport,
  isDirectoryRequest,
  type DirectoryResult,
  VALID_THEMES,
  VALID_AUTOSTART,
  normalizeAutostartMode,
  parsePreviewConfig,
  serializePreviewConfig,
  VIEWPORT_PRESETS,
  SHELL_PAGES,
  shellPage,
  type IframeToParentMessage,
  type VaultChange,
  type ParentToIframeMessage,
  type PreviewAutostartMode,
  type PreviewChannelSkewMode,
  type PreviewConfig,
  type PreviewSettingsSection,
  type PreviewDisconnectMode,
  type PreviewHostMode,
  type PreviewPlatform,
  type PreviewScenario,
  type PreviewSurface,
  type PreviewViewport,
} from "../config";

const SCENARIO_OPTIONS: Array<{ value: PreviewScenario; label: string; shortLabel: string }> = [
  { value: "active-workspace", label: "多仓活跃工作台", shortLabel: "活跃工作台" },
  { value: "zero-vault", label: "0 仓冷启动欢迎页", shortLabel: "0 仓冷启动" },
  { value: "onboarding-edge", label: "接入边角态与目录选择", shortLabel: "接入边角态" },
  { value: "channel-skew", label: "跨通道兼容态", shortLabel: "跨通道兼容" },
  { value: "manual-gui-update", label: "Windows 桌面安装包下载", shortLabel: "手动桌面更新" },
  { value: "upgrade-required", label: "升级拉平屏", shortLabel: "需要升级" },
  { value: "disconnected", label: "会话断开 / SSE 429", shortLabel: "会话断开" },
];

const HOST_OPTIONS: Array<{ value: PreviewHostMode; label: string }> = [
  { value: "desktop", label: "桌面应用" },
  { value: "browser-rw", label: "浏览器可写（qbase ui）" },
  { value: "browser-ro", label: "浏览器只读（--read-only）" },
];

const VIEWPORT_KEYS: PreviewViewport[] = Object.keys(VIEWPORT_PRESETS) as PreviewViewport[];

function readInitialConfig(): PreviewConfig {
  const config = parsePreviewConfig(window.location.search);
  if (config.surface === "settings" && !new URLSearchParams(window.location.search).has("viewport")) {
    config.viewport = "settings";
  }
  return config;
}

type PickerOwner = { source: Window; frame: HTMLIFrameElement; requestId: string };

function replyToPicker({ source, frame, requestId }: PickerOwner, path: string | null) {
  if (!frame.isConnected || frame.contentWindow !== source) return;
  const result: DirectoryResult = { type: "qbase-preview:pick-directory-result", requestId, path };
  source.postMessage(result, window.location.origin);
}

export function PreviewShell() {
  const [config, setConfig] = useState<PreviewConfig>(readInitialConfig);
  const [initialSettingsSection, setInitialSettingsSection] = useState<PreviewSettingsSection>();
  const pendingSettingsSection = useRef<PreviewSettingsSection | undefined>(undefined);
  const settingsReadyFrame = useRef<Window | null>(null);
  const page = shellPage(config.surface);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [store] = useState(createDesktopWindowStore);
  const windows = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const active = frontWindow(windows);
  const front = active?.surface;
  useEffect(() => {
    if (windows.some((entry) => entry.surface === "settings")) return;
    settingsReadyFrame.current = null;
    pendingSettingsSection.current = undefined;
    setInitialSettingsSection(undefined);
  }, [windows]);
  const preset = active?.preset;

  const area = useRef<HTMLDivElement>(null);
  const isFluid = config.viewport === "fluid";
  const showWindowFrame = config.frame && !isFluid;

  useLayoutEffect(() => {
    const node = area.current;
    if (!node) return;
    const measure = () => store.setBounds(node.clientWidth, node.clientHeight);
    measure();
    if (!store.getSnapshot().length) store.open(config.surface, config.viewport);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [store, showWindowFrame]);

  useLayoutEffect(() => {
    if (!showWindowFrame) return;
    if (front && (front !== config.surface || (preset && preset !== config.viewport))) {
      setConfig((prev) => ({ ...prev, surface: front, viewport: preset ?? prev.viewport }));
    }
  }, [front, preset, config.surface, config.viewport, showWindowFrame]);

  const handleSurfaceChange = useCallback(
    (surface: PreviewSurface) => {
      if (showWindowFrame) store.open(surface);
      setConfig((prev) => ({
        ...prev,
        surface,
        viewport: showWindowFrame || prev.viewport === "fluid" ? prev.viewport : defaultViewport(surface),
      }));
    },
    [store, showWindowFrame],
  );

  function changeViewport(viewport: PreviewViewport) {
    if (config.frame && viewport !== "fluid") {
      if (showWindowFrame) store.applyPreset(viewport, config.surface);
      else store.open(config.surface, viewport);
    }
    setConfig((prev) => ({ ...prev, viewport }));
  }

  const shortcut = useCallback((e: KeyboardEvent) => {
    if (e.altKey && e.code === "KeyP" && !e.repeat) {
      e.preventDefault();
      setCollapsed((v) => !v);
    }
  }, []);
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [shortcut]);
  const resolvedTheme = useResolvedTheme(config.theme);

  // Sync URL query params so any scenario link is shareable
  useEffect(() => {
    const query = serializePreviewConfig(config, false);
    const nextUrl = `${window.location.pathname}?${query}${window.location.hash}`;
    window.history.replaceState(null, "", nextUrl);
  }, [config]);

  // Sync browser tab title with active platform and scenario
  useEffect(() => {
    const platformLabel = config.platform === "macos" ? "macOS" : "Windows";
    const scenarioShort =
      SCENARIO_OPTIONS.find((opt) => opt.value === config.scenario)?.shortLabel ?? "活跃工作台";
    document.title = `qbase · 界面预览 · ${platformLabel} · ${page?.label ?? scenarioShort}`;
  }, [config.platform, config.scenario, page]);

  const { platform, host, scenario, upgradeTarget, disconnectMode, channelSkewMode, slow, nonce } = config;
  const fixtureKey = [
    platform,
    host,
    config.env,
    scenario,
    upgradeTarget,
    disconnectMode,
    config.cli,
    channelSkewMode,
    slow,
    nonce,
  ].join("/");
  const [installHandoff, setInstallHandoff] = useState<string | null>(null);
  const visibleSurface = showWindowFrame ? front : config.surface;
  useLayoutEffect(() => {
    if (installHandoff === null) return;
    if (installHandoff !== fixtureKey || visibleSurface !== "shell-wait") {
      setInstallHandoff(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setInstallHandoff(null);
      store.close("shell-wait");
      handleSurfaceChange("main");
    }, 700);
    return () => window.clearTimeout(timer);
  }, [installHandoff, fixtureKey, visibleSurface, store, handleSurfaceChange]);

  const preferences = useMemo(() => createPreviewPreferences(config.theme), [fixtureKey]);
  const [vaults, setVaults] = useState(() => initialTrayVaults(config.scenario));
  useLayoutEffect(() => {
    setVaults(initialTrayVaults(config.scenario));
  }, [fixtureKey, config.scenario]);

  const [owner, setOwner] = useState<PickerOwner | null>(null);
  // A keyed frame is removed on close, reset or fixture changes. Reload also
  // invalidates the request even though the browser reuses its WindowProxy.
  useLayoutEffect(() => {
    if (!owner) return;
    if (!owner.frame.isConnected || owner.frame.contentWindow !== owner.source) setOwner(null);
  });
  useLayoutEffect(() => {
    if (!owner) return;
    const dismiss = () => setOwner(null);
    owner.source.addEventListener("pagehide", dismiss);
    return () => owner.source.removeEventListener("pagehide", dismiss);
  }, [owner]);

  const restoreFocus = useRef<HTMLIFrameElement | null>(null);
  useLayoutEffect(() => {
    if (owner || !restoreFocus.current) return;
    restoreFocus.current.focus();
    restoreFocus.current = null;
  }, [owner]);

  const picker = owner && (
    <OsDirectoryPicker
      platform={config.platform}
      zIndex={store.z("directory")}
      onResult={(path) => {
        replyToPicker(owner, path);
        restoreFocus.current = owner.frame;
        setOwner(null);
      }}
    />
  );

  useLayoutEffect(() => {
    const onChange = (event: Event) => {
      const frame = event.target;
      if (!(frame instanceof window.HTMLIFrameElement) || !frame.matches(".preview-iframe")) return;
      const change = (event as CustomEvent<VaultChange>).detail;
      if (frame.dataset.previewSurface !== "main" && change?.action !== "register" && change?.action !== "remove") return;
      setVaults((previous) => updateTrayVaults(previous, change));
    };
    document.addEventListener("qbase-preview:vaults-changed", onChange);
    return () => document.removeEventListener("qbase-preview:vaults-changed", onChange);
  }, []);

  // Listen for iframe-to-parent sync messages
  useEffect(() => {
    const onMessage = (event: MessageEvent<IframeToParentMessage>) => {
      if (event.origin !== window.location.origin || !event.source) return;
      const frame = Array.from(document.querySelectorAll<HTMLIFrameElement>(".preview-iframe")).find(
        (candidate) => candidate.contentWindow === event.source,
      );
      const source = frame?.contentWindow;
      if (!source || !frame) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "qbase:settings-surface-ready" && frame.dataset.previewSurface === "settings") {
        settingsReadyFrame.current = source;
        setInitialSettingsSection(undefined);
        if (pendingSettingsSection.current) {
          source.postMessage({ type: "qbase-preview:settings-section", section: pendingSettingsSection.current }, window.location.origin);
          pendingSettingsSection.current = undefined;
        }
      } else if (data.type === "qbase-preview:fit-window-content") {
        const surface = frame.dataset.previewSurface;
        if (!surface || !Object.hasOwn(SHELL_PAGES, surface) ||
            !Number.isFinite(data.height) || data.height <= 0) return;
        if (showWindowFrame) {
          store.fitContentHeight(surface as keyof typeof SHELL_PAGES, data.height);
        } else if (config.viewport.startsWith("aux-")) {
          frame.style.height = Math.max(200, Math.min(760, data.height)) + "px";
        }
        // Read the iframe after React has committed the new outer rect.
        requestAnimationFrame(() => {
          if (!frame.isConnected || frame.contentWindow !== source) return;
          source.postMessage({
            type: "qbase-preview:window-content-sized",
            width: frame.clientWidth,
            height: frame.clientHeight,
          } satisfies ParentToIframeMessage, window.location.origin);
        });
      } else if (isDirectoryRequest(data)) {
        const request = { frame, source, requestId: data.requestId };
        if (!owner) setOwner(request);
        else if (owner.source !== source || owner.requestId !== request.requestId)
          replyToPicker(request, null);
      } else if (data.type === "qbase-preview:navigate-surface" &&
        (data.surface === "shell-wait" || data.surface === "shell-install")) {
        const from = frame.dataset.previewSurface;
        if (from === "settings" && config.host === "desktop" && data.surface === "shell-install") {
          store.close("main");
          store.close("settings");
          handleSurfaceChange("shell-install");
          return;
        }
        if (from !== "shell-upgrade" && from !== "shell-retry" &&
            !(from === "shell-install" && data.surface === "shell-wait")) return;
        if (from === "shell-install") setInstallHandoff(fixtureKey);
        store.close(from);
        handleSurfaceChange(data.surface);
      } else if (data.type === "qbase-preview:theme-changed" && VALID_THEMES.has(data.theme)) {
        const { theme } = preferences.read();
        setConfig(prev => prev.theme === theme ? prev : { ...prev, theme });
      } else if (data.type === "qbase-preview:cli-ready" && frame.dataset.previewSurface === "settings") {
        setConfig(prev => prev.cli === "disabled" ? { ...prev, cli: "enabled" } : prev);
      } else if (data.type === "qbase-preview:open-settings") {
        const section = data.section === "about" || data.section === "cli" ? data.section : undefined;
        const alreadyOpen = config.surface === "settings" || store.getSnapshot().some((entry) => entry.surface === "settings");
        if (section && alreadyOpen) {
          const settingsFrame = document.querySelector<HTMLIFrameElement>('.preview-iframe[data-preview-surface="settings"]');
          if (settingsFrame?.contentWindow && settingsReadyFrame.current === settingsFrame.contentWindow) {
            settingsFrame.contentWindow.postMessage({ type: "qbase-preview:settings-section", section }, window.location.origin);
          } else {
            pendingSettingsSection.current = section;
          }
        } else if (section) {
          pendingSettingsSection.current = undefined;
          settingsReadyFrame.current = null;
          setInitialSettingsSection(section);
        }
        handleSurfaceChange("settings");
      } else if (data.type === "qbase-preview:autostart-changed" && VALID_AUTOSTART.has(data.autostart)) {
        setConfig((prev) => ({
          ...prev,
          autostart: normalizeAutostartMode(prev.platform, data.autostart),
        }));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fixtureKey, handleSurfaceChange, owner, store, showWindowFrame, config.viewport, config.host, preferences]);

  function postToIframe(message: Exclude<ParentToIframeMessage, DirectoryResult>) {
    document
      .querySelectorAll<HTMLIFrameElement>(".preview-iframe")
      .forEach((frame) => frame.contentWindow?.postMessage(message, window.location.origin));
  }
  useEffect(() => postToIframe({ type: "qbase-preview:set-theme", theme: config.theme }), [config.theme]);
  useEffect(
    () => postToIframe({ type: "qbase-preview:set-autostart", autostart: config.autostart }),
    [config.autostart],
  );

  function frame(surface: PreviewSurface) {
    return (
      <PreviewFrame
        preferences={preferences}
        active={!owner && (!showWindowFrame || front === surface)}
        key={surface + "/" + fixtureKey}
        config={{ ...config, surface }}
        {...(surface === "settings" && initialSettingsSection && { initialSettingsSection })}
        shortcut={shortcut}
      />
    );
  }

  const handlePlatformChange = (platform: PreviewPlatform) => {
    setConfig((prev) => ({
      ...prev,
      platform,
      autostart: normalizeAutostartMode(platform, prev.autostart),
    }));
  };

  const handleHostChange = (host: PreviewHostMode) => {
    setConfig((prev) => ({ ...prev, host }));
  };

  const handleScenarioChange = (scenario: PreviewScenario) => {
    if (scenario === "channel-skew" || scenario === "manual-gui-update") handleSurfaceChange("settings");
    if (scenario === "zero-vault" || scenario === "onboarding-edge") handleSurfaceChange("main");
    setConfig((prev) => {
      const next: PreviewConfig = { ...prev, scenario };
      if (scenario === "manual-gui-update") {
        next.platform = "windows";
        next.host = "desktop";
        next.autostart = normalizeAutostartMode("windows", prev.autostart);
      }
      if (scenario === "disconnected" && prev.host === "desktop") {
        next.host = "browser-rw";
      }
      return next;
    });
  };

  const handleThemeChange = (theme: ThemeMode) => {
    preferences.update({ theme });
    setConfig((prev) => ({ ...prev, theme }));
  };

  const handleAutostartChange = (autostart: PreviewAutostartMode) => {
    const normalized = normalizeAutostartMode(config.platform, autostart);
    setConfig((prev) => ({ ...prev, autostart: normalized }));
  };

  const handleReset = () => {
    try {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith("qbase:vault-handoff:v1:")) window.localStorage.removeItem(key);
      }
    } catch {
      // Storage may be disabled in private browsing.
    }
    const viewport = defaultViewport(config.surface);
    store.reset(config.surface, viewport);
    setOwner(null);
    setBusy(false);
    setConfig((prev) => ({
      ...prev,
      viewport: prev.viewport === "fluid" ? "fluid" : viewport,
      nonce: prev.nonce + 1,
    }));
  };

  const handleCopyShareUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1600);
    } catch {}
  };

  return (
    <div className="preview-workbench" data-shell-theme={resolvedTheme}>
      {collapsed ? (
        <button className="expand-bar preview-action-btn" onClick={() => setCollapsed(false)}>
          展开控制栏
        </button>
      ) : (
        <header className="preview-toolbar" aria-label="界面预览控制栏">
          <div className="preview-toolbar-row">
            <div className="preview-brand">
              <svg width="16" height="13" viewBox="3 5.5 18 14" fill="none" aria-hidden="true">
                <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
                <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
                <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
                <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
              </svg>
              <strong>qbase 预览</strong>
            </div>

            <div className="preview-control-group">
              <span className="preview-label">平台</span>
              <div className="preview-segmented" role="group" aria-label="操作系统平台">
                <button
                  type="button"
                  className={config.platform === "macos" ? "preview-seg active" : "preview-seg"}
                  onClick={() => handlePlatformChange("macos")}
                >
                  macOS
                </button>
                <button
                  type="button"
                  className={config.platform === "windows" ? "preview-seg active" : "preview-seg"}
                  onClick={() => handlePlatformChange("windows")}
                >
                  Windows
                </button>
              </div>
            </div>

            <label className="preview-control-group">
              <span className="preview-label">窗口</span>
              <select
                className="preview-select"
                value={showWindowFrame ? (front ?? "") : config.surface}
                onChange={(e) => handleSurfaceChange(e.target.value as PreviewSurface)}
              >
                {showWindowFrame && !front && (
                  <option disabled value="">
                    选择窗口
                  </option>
                )}
                <optgroup label="核心工作台">
                  <option value="main">主窗口</option>
                  <option value="settings">独立设置窗</option>
                </optgroup>
                <optgroup label="桌面壳静态页">
                  {Object.entries(SHELL_PAGES).map(([key, spec]) => (
                    <option key={key} value={key}>
                      {spec.label}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>

            {config.surface === "shell-install" && (
              <label className="preview-control-group">
                <span className="preview-label">安装结果</span>
                <select
                  className="preview-select"
                  value={config.shellInstallOutcome}
                  onChange={(e) => {
                    const outcome = e.target.value as PreviewConfig["shellInstallOutcome"];
                    setConfig((prev) => ({ ...prev, shellInstallOutcome: outcome }));
                    postToIframe({ type: "qbase-preview:set-shell-install-outcome", outcome });
                  }}
                >
                  <option value="success">成功</option>
                  <option value="error">失败可重试</option>
                  <option value="slow">慢速下载</option>
                </select>
              </label>
            )}

            {!page && (
              <>
                <label className="preview-control-group">
                  <span className="preview-label">宿主</span>
                  <select
                    className="preview-select"
                    value={config.host}
                    onChange={(e) => handleHostChange(e.target.value as PreviewHostMode)}
                  >
                    {HOST_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="preview-control-group">
                  <span className="preview-label">场景</span>
                  <select
                    className="preview-select"
                    value={config.scenario}
                    onChange={(e) => handleScenarioChange(e.target.value as PreviewScenario)}
                  >
                    {SCENARIO_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="preview-control-group">
                  <span className="preview-label">工具环境</span>
                  <select className="preview-select" style={{ maxWidth: 154 }} value={config.env}
                    onChange={e => {
                      const env = e.target.value as PreviewConfig["env"];
                      setConfig(prev => ({ ...prev, env }));
                    }}>
                    {Object.entries(TOOL_ENVS).map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </select>
                </label>

                {config.host === "desktop" && (
                  <label className="preview-control-group">
                    <span className="preview-label">自启</span>
                    <select
                      className="preview-select"
                      value={config.autostart}
                      onChange={(e) => handleAutostartChange(e.target.value as PreviewAutostartMode)}
                    >
                      <option value="enabled">已开启</option>
                      <option value="disabled">已关闭</option>
                      {config.platform === "macos" && <option value="pending_approval">待系统批准</option>}
                    </select>
                  </label>
                )}

                {config.host === "desktop" && (
                  <label className="preview-control-group">
                    <span className="preview-label">命令行</span>
                    <select className="preview-select" value={config.cli}
                      onChange={e => {
                        const cli = e.target.value as PreviewConfig["cli"];
                        setConfig(prev => ({ ...prev, cli }));
                      }}>
                      <option value="enabled">已就绪</option>
                      <option value="disabled">未配置</option>
                      <option value="conflict">路径冲突</option>
                      <option value="legacy">旧版桌面端</option>
                    </select>
                  </label>
                )}

                {config.scenario === "channel-skew" && config.host === "desktop" && (
                  <label className="preview-control-group">
                    <span className="preview-label">桌面壳</span>
                    <select
                      className="preview-select"
                      value={config.channelSkewMode}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          channelSkewMode: e.target.value as PreviewChannelSkewMode,
                        }))
                      }
                    >
                      <option value="not_published">当前通道未发布</option>
                      <option value="unavailable">检查不可用</option>
                      <option value="available">有新版本（含更新说明）</option>
                    </select>
                  </label>
                )}

                {config.scenario === "disconnected" && (
                  <label className="preview-control-group">
                    <span className="preview-label">断开态</span>
                    <select
                      className="preview-select"
                      value={config.disconnectMode}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          disconnectMode: e.target.value as PreviewDisconnectMode,
                        }))
                      }
                    >
                      <option value="expired">会话过期只读</option>
                      <option value="sse-429">SSE 429 降级</option>
                    </select>
                  </label>
                )}

                {config.scenario === "upgrade-required" && (
                  <label className="preview-control-group">
                    <span className="preview-label">升级目标</span>
                    <select
                      className="preview-select"
                      value={config.upgradeTarget}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          upgradeTarget: e.target.value as PreviewConfig["upgradeTarget"],
                        }))
                      }
                    >
                      <option value="ui">界面</option>
                      <option value="daemon">本地服务</option>
                    </select>
                  </label>
                )}
              </>
            )}

            <div className="preview-control-group">
              <span className="preview-label">主题</span>
              <div className="preview-segmented" role="group" aria-label="界面主题">
                <button
                  type="button"
                  className={config.theme === "light" ? "preview-seg active" : "preview-seg"}
                  onClick={() => handleThemeChange("light")}
                >
                  浅色
                </button>
                <button
                  type="button"
                  className={config.theme === "dark" ? "preview-seg active" : "preview-seg"}
                  onClick={() => handleThemeChange("dark")}
                >
                  深色
                </button>
                <button
                  type="button"
                  className={config.theme === "system" ? "preview-seg active" : "preview-seg"}
                  onClick={() => handleThemeChange("system")}
                >
                  系统
                </button>
              </div>
            </div>

            <label className="preview-control-group">
              <span className="preview-label">视口</span>
              <select
                className="preview-select"
                value={showWindowFrame && preset === null ? "" : config.viewport}
                onChange={(e) => changeViewport(e.target.value as PreviewViewport)}
              >
                {showWindowFrame && preset === null && (
                  <option disabled value="">
                    自定义尺寸
                  </option>
                )}
                {VIEWPORT_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {VIEWPORT_PRESETS[k].label}
                  </option>
                ))}
              </select>
            </label>

            <label
              className={isFluid ? "preview-toggle-label disabled" : "preview-toggle-label"}
              title={isFluid ? "自适应撑满模式下自动隐藏窗口框" : "切换是否显示模拟窗口标题栏 / 浏览器地址栏"}
            >
              <input
                type="checkbox"
                checked={showWindowFrame}
                disabled={isFluid}
                onChange={(e) => {
                  if (e.target.checked) store.open(config.surface, config.viewport);
                  setConfig((prev) => ({ ...prev, frame: e.target.checked }));
                }}
              />
              <span>显示窗口框</span>
            </label>

            {!page && (
              <label className="preview-toggle-label">
                <input
                  type="checkbox"
                  checked={config.slow}
                  onChange={(e) => setConfig((prev) => ({ ...prev, slow: e.target.checked }))}
                />
                <span>慢加载模拟</span>
              </label>
            )}

            <div className="preview-toolbar-actions">
              <button type="button" className="preview-action-btn" onClick={handleReset}>
                重置场景
              </button>
              <button type="button" className="preview-action-btn" onClick={() => void handleCopyShareUrl()}>
                {copiedUrl ? "已复制链接" : "复制链接"}
              </button>
              <button className="preview-action-btn" onClick={() => setCollapsed(true)} title="Alt+P">
                隐藏控制栏
              </button>
            </div>
          </div>
        </header>
      )}
      {showWindowFrame ? (
        <main className="os-desktop" data-platform={config.platform}>
          <div className="wallpaper" style={{ zIndex: store.z("wallpaper") }} />
          <div className="work-area" ref={area} inert={Boolean(owner)}>
            {windows.map((entry) => (
              <DesktopWindow
                key={entry.surface}
                config={config}
                store={store}
                entry={entry}
                active={front === entry.surface}
                shield={busy || Boolean(owner)}
                onGesture={setBusy}
              >
                {frame(entry.surface)}
              </DesktopWindow>
            ))}
          </div>
          <OsDesktopChrome
            vaults={vaults}
            onActivate={(vaultKey) => setVaults((previous) => updateTrayVaults(previous, { action: "activate", vaultKey }))}
            config={config}
            windows={windows}
            store={store}
            open={handleSurfaceChange}
          />
          {picker}
        </main>
      ) : (
        <main className={isFluid ? "preview-frame-fluid" : "preview-frame-fixed"} data-platform={config.platform}>
          {frame(config.surface)}
          {picker}
        </main>
      )}
    </div>
  );
}

function PreviewFrame({
  preferences,
  config,
  initialSettingsSection,
  shortcut,
  active,
}: {
  preferences: PreviewPreferences;
  active: boolean;
  config: PreviewConfig;
  initialSettingsSection?: PreviewSettingsSection;
  shortcut: (e: KeyboardEvent) => void;
}) {
  // The parent key changes only for options requiring a new document.
  const [src] = useState(() => {
    if (shellPage(config.surface)) {
      const query = new URLSearchParams({
        theme: config.theme,
        shellInstallOutcome: config.shellInstallOutcome,
        nonce: String(config.nonce),
      });
      return `./shell-pages/${config.surface.slice(6)}.html?${query}`;
    }
    const hash = window.location.hash;
    const route = /^#\/(vault|v)\//.test(hash) ? hash : "";
    const query = new URLSearchParams(serializePreviewConfig(config, true));
    if (initialSettingsSection && config.surface === "settings") query.set("section", initialSettingsSection);
    return `./app.html?${query}${route}`;
  });
  const preset = !config.frame && config.viewport !== "fluid" ? VIEWPORT_PRESETS[config.viewport] : null;
  return (
    <iframe
      ref={(frame: PreviewFrameElement | null) => { if (frame) frame.previewPreferences = preferences; }}
      inert={!active}
      tabIndex={active ? 0 : -1}
      data-preview-surface={config.surface}
      className="preview-iframe"
      style={preset ? { width: preset.width ?? "100%", height: preset.height ?? "100%" } : undefined}
      src={src}
      title={"qbase UI Fixture Preview · " + config.surface}
      onLoad={(e) => {
        const target = e.currentTarget.contentWindow;
        if (!target || target.location.origin !== window.location.origin) return;
        target.addEventListener("keydown", shortcut, true);
        target.postMessage({ type: "qbase-preview:set-theme", theme: config.theme }, window.location.origin);
        target.postMessage(
          { type: "qbase-preview:set-autostart", autostart: config.autostart },
          window.location.origin,
        );
        target.postMessage(
          { type: "qbase-preview:set-shell-install-outcome", outcome: config.shellInstallOutcome },
          window.location.origin,
        );
      }}
    />
  );
}
