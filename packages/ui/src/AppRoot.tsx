import { UpgradeScreen } from "./components/UpgradeScreen";
import { useEffect, useMemo, type ReactNode } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { CopyCommandButton } from "./components/CopyCommandButton";
import { AppToaster } from "./components/Toaster";
import { AppTooltipProvider } from "./components/Tooltip";
import { createDaemonQueryClient } from "./data/queries";
import { useResolvedTheme, useTheme, type ThemeMode } from "./hooks";
import { LayerProvider } from "./platform/layers/LayerProvider";
import { WindowProvider, WindowSlot } from "./platform/windows/WindowProvider";
import { AppRuntimeContext, type AppRuntime, type HostBridge } from "./platform/runtime";
import { AppShellContext, createAppRouter } from "./router";
import { useAppStore } from "./store/app-store";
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
  const [internalTheme, setInternalTheme] = useTheme();
  const theme = controlledTheme ?? internalTheme;
  const onThemeChange = controlledOnThemeChange ?? setInternalTheme;
  const resolvedTheme = useResolvedTheme(theme);
  const upgrade = useAppStore((s) => s.upgradeRequired);
  const sessionExpired = useAppStore((s) => s.sessionExpired);

  const queryClient = useMemo(
    () => externalQueryClient ?? createDaemonQueryClient(),
    [externalQueryClient],
  );
  const router = useMemo(() => externalRouter ?? createAppRouter(), [externalRouter]);

  useEffect(() => {
    if (sessionExpired || upgrade) {
      void queryClient.cancelQueries();
    }
  }, [sessionExpired, upgrade, queryClient]);

  const fallbackHost = hostFallback ?? {
    desktop: false,
    expiredMessage: "会话失效，请重新运行 qbase ui",
  };

  if (upgrade) {
    return <UpgradeScreen desktop={runtime?.host.desktop ?? fallbackHost.desktop} state={upgrade} />;
  }

  return (
    <LayerProvider>
      <WindowProvider>
        <AppTooltipProvider>
          {runtime ? (
            <AppRuntimeContext.Provider value={runtime}>
              <QueryClientProvider client={queryClient}>
                <AppShellContext.Provider
                  value={{
                    theme,
                    onThemeChange,
                  }}
                >
                  <RouterProvider router={router} />
                  {children}
                </AppShellContext.Provider>
              </QueryClientProvider>
            </AppRuntimeContext.Provider>
          ) : (
            <ExpiredScreen
              desktop={fallbackHost.desktop}
              expiredMessage={fallbackHost.expiredMessage}
            />
          )}
          <WindowSlot />
          <AppToaster theme={resolvedTheme} />
        </AppTooltipProvider>
      </WindowProvider>
    </LayerProvider>
  );
}
