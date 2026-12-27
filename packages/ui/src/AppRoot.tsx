import { UpgradeScreen } from "./components/UpgradeScreen";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { createClientErrorReporter, type ClientErrorSurface } from "./platform/error-reporting";
import { writePreferredAiLauncher } from "./data/launcher-cache";
import { connectPreferences, supportsPreferences } from "./data/preferences";
import { toast } from "./components/Toaster";
import { useRef, useLayoutEffect, useEffect, useMemo, useCallback, type ReactNode } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { CAPABILITIES } from "@qbase/core/capabilities";
import { hasDaemonCapability } from "@qbase/core/daemon-protocol";
import { RouterProvider } from "@tanstack/react-router";
import { CopyCommandButton } from "./components/CopyCommandButton";
import { AppToaster } from "./components/Toaster";
import { AppTooltipProvider } from "./components/Tooltip";
import { createDaemonQueryClient } from "./data/queries";
import { useResolvedTheme, useTheme, type ThemeMode } from "./hooks";
import { LayerProvider } from "./platform/layers/LayerProvider";
import { WindowProvider, WindowSlot } from "./platform/windows/WindowProvider";
import { AppRuntimeContext, type AppRuntime, type HostBridge } from "./platform/runtime";
import {
  AppShellContext,
  RouteErrorRecoveryContext,
  createAppRouter,
  setRouteErrorReporter,
  type RouteErrorRecovery,
} from "./router";
import { useAppStore } from "./store/app-store";
import { detectHostPlatform } from "./platform/runtime";
import "sonner/dist/styles.css";
import "./style.css";

function ExpiredScreen({ desktop, expiredMessage }: Pick<HostBridge, "desktop" | "expiredMessage">) {
  return (
    <main className="expired-screen">
      <div className="card empty-card">
        <h2>无法建立会话</h2>
        <p className="muted-copy">{expiredMessage}。</p>
        {!desktop && (
          <div className="expired-command-row">
            <code>qbase ui</code>
            <CopyCommandButton command="qbase ui" idleLabel="复制命令" />
          </div>
        )}
      </div>
    </main>
  );
}

// Module label for diagnostics: the settings surface, or the active main-window tab.
function activeModule(surface: ClientErrorSurface, pathname: string): string {
  const segments = pathname.split("/").filter(Boolean);
  if (surface === "settings" || segments[0] === "settings") return "settings";
  const section = segments[2] ?? "";
  return /^[a-z0-9_-]{1,32}$/.test(section) ? section : "overview";
}

export type AppRootProps = {
  runtime: AppRuntime | null;
  hostFallback?: Pick<HostBridge, "desktop" | "expiredMessage">;
  queryClient?: QueryClient;
  router?: ReturnType<typeof createAppRouter>;
  theme?: ThemeMode;
  onThemeChange?: (mode: ThemeMode) => void;
  children?: ReactNode;
};

export function AppRoot({
  runtime,
  hostFallback,
  queryClient: externalQueryClient,
  router: externalRouter,
  theme: controlledTheme,
  onThemeChange: controlledOnThemeChange,
  children,
}: AppRootProps) {
  const client = runtime?.client;
  const [internalTheme, setInternalTheme] = useTheme(!supportsPreferences(client));
  const theme = controlledTheme ?? internalTheme;
  const sync = useRef<ReturnType<typeof connectPreferences>>(undefined);
  const setTheme = controlledOnThemeChange ?? setInternalTheme;
  const current = useRef({ theme, setTheme });
  current.current = { theme, setTheme };
  function onThemeChange(next: ThemeMode) {
    setTheme(next, !supportsPreferences(client));
    void sync.current?.save({ theme: next });
  }
  const resolvedTheme = useResolvedTheme(theme);
  const hostPlatform = runtime?.host.platform ?? detectHostPlatform();
  useLayoutEffect(() => {
    document.documentElement.dataset.platform = hostPlatform === "macos"
      ? "mac"
      : hostPlatform === "windows" ? "windows" : "other";
  }, [hostPlatform]);
  const upgrade = useAppStore((s) => s.upgradeRequired);
  const sessionExpired = useAppStore((s) => s.sessionExpired);

  const queryClient = useMemo(
    () => externalQueryClient ?? createDaemonQueryClient(),
    [externalQueryClient],
  );
  useLayoutEffect(() => {
    if (!client || sessionExpired || upgrade) return;
    let applying = false;
    const connection = connectPreferences(client, queryClient, {
      theme: current.current.theme, preferredAiLauncher: useAppStore.getState().preferredAiLauncher,
      autoCheckUpdates: useAppStore.getState().autoCheckUpdates,
    }, data => {
      applying = true;
      current.current.setTheme(data.theme);
      writePreferredAiLauncher(data.preferredAiLauncher);
      useAppStore.getState().setPreferredAiLauncher(data.preferredAiLauncher);
      useAppStore.getState().setAutoCheckUpdates(data.autoCheckUpdates);
      applying = false;
    }, () => toast.error("界面偏好保存失败，已恢复之前的设置。"));
    sync.current = connection;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (applying || state.preferredAiLauncher === previous.preferredAiLauncher) return;
      if (connection) void connection.save({ preferredAiLauncher: state.preferredAiLauncher });
      else writePreferredAiLauncher(state.preferredAiLauncher);
    });
    return () => {
      unsubscribe();
      connection?.close();
      sync.current = undefined;
    };
  }, [client, queryClient, sessionExpired, upgrade]);

  const router = useMemo(() => externalRouter ?? createAppRouter(), [externalRouter]);

  useEffect(() => {
    runtime?.host.syncWindowTheme?.(theme);
  }, [runtime, theme]);

  useEffect(() => {
    if (sessionExpired || upgrade) {
      void queryClient.cancelQueries();
    }
  }, [sessionExpired, upgrade, queryClient]);

  const fallbackHost = hostFallback ?? {
    desktop: false,
    expiredMessage: "会话失效，请重新运行 qbase ui",
  };
  const desktop = runtime?.host.desktop ?? fallbackHost.desktop;
  const surface: ClientErrorSurface = desktop ? (runtime?.host.initialSurface ?? "main") : "browser";
  const reporter = useMemo(
    () =>
      client
        ? createClientErrorReporter({
            surface,
            getModule: () => activeModule(surface, router.state.location.pathname),
            report: (payload) => client.reportClientError?.(payload),
          })
        : undefined,
    [client, router, surface],
  );
  useEffect(() => {
    if (!reporter) return;
    return reporter.installGlobal();
  }, [reporter]);
  // 路由内层错误边界可能在任何 effect 之前触发，登记必须发生在 render 阶段。
  useMemo(() => setRouteErrorReporter(reporter), [reporter]);
  useEffect(() => () => setRouteErrorReporter(undefined), []);
  const openLogs = useCallback(() => {
    void client?.openLogs().catch(() => undefined);
  }, [client]);
  const canOpenLogs = Boolean(
    client && client.scope === "read_write" &&
      hasDaemonCapability(client.initialHealth, CAPABILITIES.DIAGNOSTICS_OPEN_LOGS),
  );
  const errorRecovery = useMemo<RouteErrorRecovery>(
    () => ({ onOpenLogs: canOpenLogs ? openLogs : undefined }),
    [canOpenLogs, openLogs],
  );

  if (upgrade) {
    return <UpgradeScreen desktop={runtime?.host.desktop ?? fallbackHost.desktop} state={upgrade} />;
  }

  return (
    <LayerProvider>
      <WindowProvider>
        <AppTooltipProvider>
          <ErrorBoundary
            surface={surface}
            onError={(input) => reporter?.report(input)}
            onOpenLogs={errorRecovery.onOpenLogs}
          >
            {runtime ? (
              <AppRuntimeContext.Provider value={runtime}>
                <QueryClientProvider client={queryClient}>
                  <AppShellContext.Provider
                    value={{
                      theme,
                      onThemeChange,
                    }}
                  >
                    <RouteErrorRecoveryContext.Provider value={errorRecovery}>
                      <RouterProvider router={router} />
                      {children}
                    </RouteErrorRecoveryContext.Provider>
                  </AppShellContext.Provider>
                </QueryClientProvider>
              </AppRuntimeContext.Provider>
            ) : (
              <ExpiredScreen
                desktop={fallbackHost.desktop}
                expiredMessage={fallbackHost.expiredMessage}
              />
            )}
            {/* 命令式窗口经 WindowSlot 渲染，必须在恢复边界内，否则抛错会掀掉整个应用。 */}
            <WindowSlot />
          </ErrorBoundary>
          <AppToaster theme={resolvedTheme} />
        </AppTooltipProvider>
      </WindowProvider>
    </LayerProvider>
  );
}
