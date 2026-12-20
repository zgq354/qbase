import { Suspense, lazy } from "react";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import type { ThemeMode } from "../hooks";
import { useAppStore } from "../store/app-store";

const SettingsModule = lazy(() => import("../modules/SettingsModule"));

export type SettingsWindowSurfaceProps = {
  client: Client;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  guiUpdate: GuiUpdate;
  desktop: boolean;
  expiredMessage: string;
  onBackToMain?: (() => void) | undefined;
};

export function SettingsWindowSurface({
  client,
  theme,
  onThemeChange,
  guiUpdate,
  desktop,
  expiredMessage,
  onBackToMain,
}: SettingsWindowSurfaceProps) {
  const sessionExpired = useAppStore((s) => s.sessionExpired);

  return (
    <div className="settings-shell">
      {!desktop && onBackToMain && (
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="mini-btn" onClick={onBackToMain}>
              ← 返回主界面
            </button>
          </div>
          <div className="topbar-actions">
            <span className="muted-copy">浏览器调试 · Settings Surface</span>
          </div>
        </header>
      )}
      {sessionExpired && (
        <div className="session-notice" role="status">
          <span>{expiredMessage}</span>
          {!desktop && (
            <button type="button" className="mini-btn" onClick={() => window.location.reload()}>
              重新加载
            </button>
          )}
        </div>
      )}
      <main className="content-scroll">
        <div className="settings-content">
          <Suspense fallback={<div className="module-loading">正在加载设置…</div>}>
            <SettingsModule
              client={client}
              active={!sessionExpired}
              theme={theme}
              onThemeChange={onThemeChange}
              guiUpdate={guiUpdate}
              desktop={desktop}
            />
          </Suspense>
        </div>
      </main>
    </div>
  );
}
