import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useResolvedTheme, type ThemeMode } from "../../src/hooks";
import {
  normalizeAutostartMode,
  parsePreviewConfig,
  serializePreviewConfig,
  VIEWPORT_PRESETS,
  SHELL_PAGES,
  shellPage,
  type IframeToParentMessage,
  type ParentToIframeMessage,
  type PreviewAutostartMode,
  type PreviewChannelSkewMode,
  type PreviewConfig,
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
  { value: "upgrade-required", label: "升级拉平屏", shortLabel: "需要升级" },
  { value: "disconnected", label: "会话断开 / SSE 429", shortLabel: "会话断开" },
];

const HOST_OPTIONS: Array<{ value: PreviewHostMode; label: string }> = [
  { value: "desktop", label: "桌面壳（Tauri）" },
  { value: "browser-rw", label: "浏览器可写（qbase ui）" },
  { value: "browser-ro", label: "浏览器只读（--read-only）" },
];

const VIEWPORT_KEYS: PreviewViewport[] = Object.keys(VIEWPORT_PRESETS) as PreviewViewport[];

function readInitialConfig(): PreviewConfig {
  return parsePreviewConfig(window.location.search);
}

export function PreviewShell() {
  const [config, setConfig] = useState<PreviewConfig>(readInitialConfig);
  const page = shellPage(config.surface);
  const desktop = Boolean(page) || config.host === "desktop";
  const [copiedUrl, setCopiedUrl] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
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

  // Listen for iframe-to-parent sync messages
  useEffect(() => {
    const onMessage = (event: MessageEvent<IframeToParentMessage>) => {
      if (event.origin !== location.origin || event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "qbase-preview:navigate-surface" && data.surface === "shell-retry") {
        setConfig(prev => ({ ...prev, surface: "shell-retry", viewport: SHELL_PAGES["shell-retry"].viewport }));
      } else if (data.type === "qbase-preview:theme-changed") {
        setConfig((prev) => (prev.theme === data.theme ? prev : { ...prev, theme: data.theme }));
      } else if (data.type === "qbase-preview:open-settings") {
        setConfig((prev) => ({ ...prev, surface: "settings" }));
      } else if (data.type === "qbase-preview:autostart-changed") {
        setConfig((prev) => ({
          ...prev,
          autostart: normalizeAutostartMode(prev.platform, data.autostart),
        }));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const postToIframe = useCallback((message: ParentToIframeMessage) => {
    iframeRef.current?.contentWindow?.postMessage(message, location.origin);
  }, []);

  // Build iframe URL excluding theme/viewport/autostart changes that can be synced live via postMessage
  const iframeKeyConfig = useMemo(
    () => ({
      platform: config.platform,
      host: config.host,
      surface: config.surface,
      scenario: config.scenario,
      upgradeTarget: config.upgradeTarget,
      disconnectMode: config.disconnectMode,
      channelSkewMode: config.channelSkewMode,
      slow: config.slow,
      nonce: config.nonce,
    }),
    [
      config.platform,
      config.host,
      config.surface,
      config.scenario,
      config.upgradeTarget,
      config.disconnectMode,
      config.channelSkewMode,
      config.slow,
      config.nonce,
    ],
  );

  // Only reload for changes to iframeKeyConfig. Other controls update the live frame.
  const liveRefs = useRef(config);
  liveRefs.current = config;
  const iframeSrc = useMemo(() => {
    const full = { ...liveRefs.current, ...iframeKeyConfig };
    if (shellPage(full.surface)) {
      const query = new URLSearchParams({
        theme: full.theme,
        shellInstallOutcome: full.shellInstallOutcome,
        nonce: String(full.nonce),
      });
      return `./shell-pages/${full.surface.slice(6)}.html?${query}`;
    }
    const hash = window.location.hash;
    const route = /^#\/(vault|v)\//.test(hash) ? hash : "";
    return `./app.html?${serializePreviewConfig(full, true)}${route}`;
  }, [iframeKeyConfig]);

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

  const handleSurfaceChange = (surface: PreviewSurface) => {
    setConfig((prev) => ({
      ...prev,
      surface,
      viewport: shellPage(surface)?.viewport ?? (shellPage(prev.surface)
        ? surface === "settings" ? "settings" : "desktop"
        : prev.viewport),
    }));
  };

  const handleScenarioChange = (scenario: PreviewScenario) => {
    setConfig((prev) => {
      const next: PreviewConfig = { ...prev, scenario };
      if (scenario === "channel-skew") {
        next.surface = "settings";
      } else if (scenario === "zero-vault" || scenario === "onboarding-edge") {
        next.surface = "main";
      }
      if (scenario === "disconnected" && prev.host === "desktop") {
        next.host = "browser-rw";
      }
      return next;
    });
  };

  const handleThemeChange = (theme: ThemeMode) => {
    setConfig((prev) => ({ ...prev, theme }));
    postToIframe({ type: "qbase-preview:set-theme", theme });
  };

  const handleAutostartChange = (autostart: PreviewAutostartMode) => {
    const normalized = normalizeAutostartMode(config.platform, autostart);
    setConfig((prev) => ({ ...prev, autostart: normalized }));
    postToIframe({ type: "qbase-preview:set-autostart", autostart: normalized });
  };

  const handleReset = () => {
    setConfig((prev) => ({ ...prev, nonce: prev.nonce + 1 }));
  };

  const handleCopyShareUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1600);
    } catch {}
  };

  const viewportSpec = VIEWPORT_PRESETS[config.viewport];
  const isFluid = config.viewport === "fluid";
  const showWindowFrame = config.frame && !isFluid;
  const windowTitle = page?.title ?? (config.surface === "settings" ? "qbase · 设置" : "qbase");
  const browserAddress =
    config.surface === "settings" ? "http://127.0.0.1:54321/#/settings" : "http://127.0.0.1:54321/";
  const frameStyleClass = !showWindowFrame
    ? ""
    : !desktop
      ? " preview-frame-browser"
      : config.platform === "macos"
        ? " preview-frame-macos"
        : " preview-frame-windows";

  return (
    <div className="preview-workbench" data-shell-theme={resolvedTheme}>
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
            <select className="preview-select" value={config.surface}
              onChange={e => handleSurfaceChange(e.target.value as PreviewSurface)}>
              <optgroup label="核心工作台">
                <option value="main">主窗口</option>
                <option value="settings">独立设置窗</option>
              </optgroup>
              <optgroup label="桌面壳静态页">
                {Object.entries(SHELL_PAGES).map(([key, spec]) => (
                  <option key={key} value={key}>{spec.label}</option>
                ))}
              </optgroup>
            </select>
          </label>

          {config.surface === "shell-install" && (
            <label className="preview-control-group">
              <span className="preview-label">安装结果</span>
              <select className="preview-select" value={config.shellInstallOutcome}
                onChange={e => {
                  const outcome = e.target.value as PreviewConfig["shellInstallOutcome"];
                  setConfig(prev => ({ ...prev, shellInstallOutcome: outcome }));
                  postToIframe({ type: "qbase-preview:set-shell-install-outcome", outcome });
                }}>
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
                    <option value="available">有新版本</option>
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
                  <select className="preview-select" value={config.upgradeTarget}
                    onChange={e => setConfig(prev => ({
                      ...prev, upgradeTarget: e.target.value as PreviewConfig["upgradeTarget"],
                    }))}>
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
              value={config.viewport}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, viewport: e.target.value as PreviewViewport }))
              }
            >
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
              onChange={(e) => setConfig((prev) => ({ ...prev, frame: e.target.checked }))}
            />
            <span>显示窗口框</span>
          </label>

          {!page && <label className="preview-toggle-label">
            <input
              type="checkbox"
              checked={config.slow}
              onChange={(e) => setConfig((prev) => ({ ...prev, slow: e.target.checked }))}
            />
            <span>慢加载模拟</span>
          </label>}

          <div className="preview-toolbar-actions">
            <button type="button" className="preview-action-btn" onClick={handleReset}>
              重置场景
            </button>
            <button type="button" className="preview-action-btn" onClick={() => void handleCopyShareUrl()}>
              {copiedUrl ? "已复制链接" : "复制链接"}
            </button>
          </div>
        </div>
      </header>

      <main className={isFluid ? "preview-stage preview-stage-fluid" : "preview-stage"}>
        <div
          className={
            isFluid
              ? "preview-frame-wrap preview-frame-fluid"
              : `preview-frame-wrap${frameStyleClass}`
          }
          style={
            isFluid
              ? undefined
              : {
                  width: `${viewportSpec.width}px`,
                }
          }
        >
          {showWindowFrame && desktop && config.platform === "macos" && (
            <div className="preview-chrome preview-chrome-macos" aria-label="模拟 macOS 窗口标题栏">
              <div className="preview-macos-lights" aria-hidden="true">
                <span className="preview-light preview-light-close" />
                <span className="preview-light preview-light-min" />
                <span className="preview-light preview-light-max" />
              </div>
              <div className="preview-macos-title">{windowTitle}</div>
              <div className="preview-macos-spacer" aria-hidden="true" />
            </div>
          )}

          {showWindowFrame && desktop && config.platform === "windows" && (
            <div className="preview-chrome preview-chrome-windows" aria-label="模拟 Windows 11 窗口标题栏">
              <div className="preview-win-brand">
                <svg width="14" height="11" viewBox="3 5.5 18 14" fill="none" aria-hidden="true">
                  <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
                  <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
                  <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
                  <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
                </svg>
                <span className="preview-win-title">{windowTitle}</span>
              </div>
              <div className="preview-win-controls" aria-hidden="true">
                <span className="preview-win-btn">
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                    <path d="M1 5h8" stroke="currentColor" strokeWidth="1" />
                  </svg>
                </span>
                <span className="preview-win-btn">
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                    <rect x="1.5" y="1.5" width="7" height="7" rx="0.75" stroke="currentColor" strokeWidth="1" />
                  </svg>
                </span>
                <span className="preview-win-btn preview-win-btn-close">
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                    <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.1" />
                  </svg>
                </span>
              </div>
            </div>
          )}

          {showWindowFrame && !desktop && (
            <div className="preview-chrome preview-chrome-browser" aria-label="模拟浏览器地址栏">
              <div className="preview-browser-nav" aria-hidden="true">
                <span className="preview-browser-icon">←</span>
                <span className="preview-browser-icon">→</span>
                <span className="preview-browser-icon">↻</span>
              </div>
              <div className="preview-browser-omnibox">
                <span className="preview-browser-host-dot" aria-hidden="true" />
                <code className="preview-browser-url">{browserAddress}</code>
                <span
                  className={
                    config.host === "browser-ro"
                      ? "preview-browser-mode preview-browser-mode-ro"
                      : "preview-browser-mode preview-browser-mode-rw"
                  }
                >
                  {config.host === "browser-ro" ? "浏览器只读" : "浏览器可写"}
                </span>
              </div>
            </div>
          )}

          <iframe
            ref={iframeRef}
            className="preview-iframe"
            style={
              isFluid
                ? undefined
                : {
                    height: `${viewportSpec.height}px`,
                  }
            }
            src={iframeSrc}
            title="qbase UI Fixture Preview"
          />
        </div>
      </main>
    </div>
  );
}
