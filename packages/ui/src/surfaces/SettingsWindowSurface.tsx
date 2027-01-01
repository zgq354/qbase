import { supportsPreferences } from "../data/preferences";
import { ModuleSkeleton } from "../components/ModuleSkeleton";
import { useQueryClient } from "@tanstack/react-query";
import { prefetchSectionQueries, qbaseKeys, refreshPreferences } from "../data/queries";
import { loadLazyModule, startLazyModule } from "../platform/module-loader";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type { SettingsSection } from "../platform/runtime";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import { useHostBridge, type Client } from "../platform/runtime";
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
  section?: SettingsSection | undefined;
  onClearSection?: (() => void) | undefined;
  desktop: boolean;
  expiredMessage: string;
  onBackToMain?: (() => void) | undefined;
};

export function SettingsWindowSurface({
  client,
  theme,
  onThemeChange,
  guiUpdate,
  section,
  onClearSection,
  desktop,
  expiredMessage,
  onBackToMain,
}: SettingsWindowSurfaceProps) {
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const queryClient = useQueryClient();
  const host = useHostBridge();
  const active = !sessionExpired && client.isActive();
  const sectionNonce = useRef(0);
  const suppressedInitialSection = useRef<SettingsSection | undefined>(undefined);
  const [requestedSection, setRequestedSection] = useState<{ section: SettingsSection; nonce: number }>();
  useEffect(() => {
    const applySection = (value: unknown) => {
      if (value !== "about" && value !== "cli") return;
      setRequestedSection({ section: value, nonce: ++sectionNonce.current });
    };
    const receive = (event: Event) => {
      const value = (event as CustomEvent<{ section?: unknown }>).detail?.section;
      delete (window as any).__qbasePendingSettingsSection;
      applySection(value);
    };
    window.addEventListener("qbase:settings-section", receive);
    const pending = (window as any).__qbasePendingSettingsSection;
    delete (window as any).__qbasePendingSettingsSection;
    if (pending === "about" || pending === "cli") {
      suppressedInitialSection.current = section;
      applySection(pending);
    }
    if (window.parent !== window) {
      window.parent.postMessage({ type: "qbase:settings-surface-ready" }, window.location.origin);
    }
    return () => window.removeEventListener("qbase:settings-section", receive);
  }, []);
  useEffect(() => {
    if (section !== "about" && section !== "cli") {
      suppressedInitialSection.current = undefined;
      return;
    }
    if (suppressedInitialSection.current === section) return;
    suppressedInitialSection.current = undefined;
    setRequestedSection({ section, nonce: ++sectionNonce.current });
  }, [section]);
  useEffect(() => {
    if (!active) return;
    startLazyModule(loadSettingsModule);
    prefetchSectionQueries(queryClient, client, "", "settings");
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = () => {
      if (!signal.aborted && client.isActive()) {
        void queryClient.invalidateQueries({ queryKey: qbaseKeys.vaults });
      }
    };
    const onFocus = () => {
      if (supportsPreferences(client)) refreshPreferences(queryClient);
      refresh();
    };
    window.addEventListener("focus", onFocus);
    void client.events("", signal, event => {
      if (event.type === "ready" || event.type === "preferences.changed")
        refreshPreferences(queryClient);
      if (event.type === "ready" || event.type === "vaults.changed") refresh();
    }, () => {});
    return () => {
      controller.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [active, client, queryClient]);

  return (
    <div className={desktop ? "settings-shell surface-desktop" : "settings-shell"}>
      {!desktop && onBackToMain && (
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="mini-btn" onClick={onBackToMain}>
              ← 返回主界面
            </button>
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
          <div className="module-head"><h1>设置</h1></div>
          <Suspense fallback={<ModuleSkeleton preset="settings" showAutostart={desktop && host.autostart.supported} label="正在加载设置" />}>
            <SettingsModule
              showHeader={false}
              client={client}
              active={active}
              theme={theme}
              onThemeChange={onThemeChange}
              guiUpdate={guiUpdate}
              sectionRequest={requestedSection}
              onClearSection={onClearSection}
              desktop={desktop}
            />
          </Suspense>
        </div>
      </main>
    </div>
  );
}
