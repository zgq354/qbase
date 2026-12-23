import { ModuleSkeleton } from "../components/ModuleSkeleton";
import { useQueryClient } from "@tanstack/react-query";
import { prefetchSectionQueries } from "../data/queries";
import { loadLazyModule, startLazyModule } from "../platform/module-loader";
import { Suspense, lazy, useEffect } from "react";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { CopyCommandButton } from "../components/CopyCommandButton";
import type { ThemeMode } from "../hooks";
import { useAppStore } from "../store/app-store";

export const loadSettingsModule = () => import("../modules/settings/settings");
const SettingsModule = lazy(() => loadLazyModule(loadSettingsModule));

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
  const queryClient = useQueryClient();
  useEffect(() => {
    if (sessionExpired || !client.isActive()) return;
    startLazyModule(loadSettingsModule);
    prefetchSectionQueries(queryClient, client, "", "settings");
  }, [sessionExpired, client, queryClient]);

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
            <span className="muted-copy">浏览器工作台 · 设置</span>
          </div>
        </header>
      )}
      {sessionExpired && (
        <div className="session-notice" role="status">
          <span>{expiredMessage}（当前页面内容保持只读可见）</span>
          {!desktop && (
            <div className="action-row">
              <CopyCommandButton command="qbase ui" idleLabel="复制 qbase ui" />
              <button type="button" className="mini-btn" onClick={() => window.location.reload()}>
                重新加载
              </button>
            </div>
          )}
        </div>
      )}
      <main className="content-scroll">
        <div className="settings-content">
          <Suspense fallback={<ModuleSkeleton preset="settings" label="正在加载设置" />}>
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
