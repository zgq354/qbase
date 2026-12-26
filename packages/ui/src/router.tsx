import { createContext, useCallback, useContext } from "react";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouter,
  useRouterState,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { ErrorFallbackCard } from "./components/ErrorFallbackCard";
import type { ClientErrorReporter } from "./platform/error-reporting";
import type { ThemeMode } from "./hooks";
import { useAppRuntime } from "./platform/runtime";
import { MainWindowSurface, isNavKey, type NavKey } from "./surfaces/MainWindowSurface";
import { SettingsWindowSurface } from "./surfaces/SettingsWindowSurface";

export type AppShellContextValue = {
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
};

export const AppShellContext = createContext<AppShellContextValue | null>(null);

export type RouteErrorRecovery = { readonly onOpenLogs?: (() => void) | undefined };

// 路由内层错误边界可用的恢复动作。Provider 位于 RouterProvider 之上，故内层兜底仍能读到它。
export const RouteErrorRecoveryContext = createContext<RouteErrorRecovery>({});

// 每个页面只有一个应用根：内层边界在首次渲染期间就可能触发，因此上报指针在 render 阶段幂等登记。
let routeErrorReporter: ClientErrorReporter | undefined;

export function setRouteErrorReporter(reporter: ClientErrorReporter | undefined) {
  routeErrorReporter = reporter;
}

export function reportRouteError(error: unknown) {
  try {
    const value = error instanceof Error ? error : new Error(String(error));
    routeErrorReporter?.report({
      kind: "react_boundary",
      name: value.name,
      message: value.message,
      stack: value.stack,
    });
  } catch {
    // Reporting must never block the fallback.
  }
}

function RouteErrorFallback({ reset }: ErrorComponentProps) {
  const { onOpenLogs } = useContext(RouteErrorRecoveryContext);
  return <ErrorFallbackCard onReload={reset} onOpenLogs={onOpenLogs} />;
}

function RootShell() {
  const props = useContext(AppShellContext);
  const { client, host } = useAppRuntime();
  const router = useRouter();
  const routeMatch = useRouterState({
    select: (state) => {
      const pathname = state.location.pathname;
      const last = state.matches[state.matches.length - 1];
      const params = (last?.params ?? {}) as { vaultKey?: string; section?: string };
      return {
        pathname,
        vaultKey: typeof params.vaultKey === "string" ? params.vaultKey : "",
        section: typeof params.section === "string" && isNavKey(params.section) ? params.section : ("overview" as NavKey),
      };
    },
  });

  const handleNavigate = useCallback(
    (vaultKey: string, section: NavKey, replace = false) => {
      if (vaultKey) {
        void router.navigate({
          to: "/v/$vaultKey/$section",
          params: { vaultKey, section },
          replace,
        });
      } else {
        void router.navigate({ to: "/", replace });
      }
    },
    [router],
  );

  const handleOpenSettings = useCallback(() => {
    if (host.desktop) {
      host.openSurface("settings");
    } else {
      void router.navigate({ to: "/settings" });
    }
  }, [host, router]);

  if (!props) return null;

  const isSettingsSurface =
    (host.desktop && host.initialSurface === "settings") || (!host.desktop && routeMatch.pathname === "/settings");

  if (isSettingsSurface) {
    return (
      <SettingsWindowSurface
        client={client}
        theme={props.theme}
        onThemeChange={props.onThemeChange}
        guiUpdate={host.guiUpdate}
        desktop={host.desktop}
        expiredMessage={host.expiredMessage}
        onBackToMain={
          host.desktop
            ? undefined
            : () => {
                void router.navigate({ to: "/" });
              }
        }
      />
    );
  }

  return (
    <MainWindowSurface
      client={client}
      guiUpdate={host.guiUpdate}
      desktop={host.desktop}
      expiredMessage={host.expiredMessage}
      routeVaultKey={routeMatch.vaultKey}
      routeNav={routeMatch.section}
      onNavigate={handleNavigate}
      onOpenSettings={handleOpenSettings}
    />
  );
}

const rootRoute = createRootRoute({
  component: RootShell,
  // 路由内层边界：主窗与设置窗的渲染错误先在这里收口。
  errorComponent: RouteErrorFallback,
  onCatch: reportRouteError,
  notFoundComponent: () => null,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => null,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: () => null,
});

const vaultOverviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/vault/$vaultKey",
  component: () => null,
});

const vaultSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/v/$vaultKey/$section",
  component: () => null,
});

const routeTree = rootRoute.addChildren([indexRoute, settingsRoute, vaultOverviewRoute, vaultSectionRoute]);

export function createAppRouter() {
  return createRouter({
    routeTree,
    history: createHashHistory(),
    defaultPreload: false,
  });
}
