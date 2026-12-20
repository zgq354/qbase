import { createContext, useCallback, useContext } from "react";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import type { Client, Surface } from "./client";
import type { ThemeMode } from "./hooks";
import { MainWindowSurface, isNavKey, type NavKey } from "./surfaces/MainWindowSurface";
import { SettingsWindowSurface } from "./surfaces/SettingsWindowSurface";

export type AppShellContextValue = {
  client: Client;
  guiUpdate: GuiUpdate;
  desktop: boolean;
  initialSurface: Surface;
  sessionExpired: boolean;
  expiredMessage: string;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  onOpenDesktopSettings: () => void;
};

export const AppShellContext = createContext<AppShellContextValue | null>(null);

function RootShell() {
  const props = useContext(AppShellContext);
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
    if (!props) return;
    if (props.desktop) {
      props.onOpenDesktopSettings();
    } else {
      void router.navigate({ to: "/settings" });
    }
  }, [props, router]);

  if (!props) return null;

  const isSettingsSurface =
    (props.desktop && props.initialSurface === "settings") || (!props.desktop && routeMatch.pathname === "/settings");

  if (isSettingsSurface) {
    return (
      <SettingsWindowSurface
        client={props.client}
        theme={props.theme}
        onThemeChange={props.onThemeChange}
        guiUpdate={props.guiUpdate}
        desktop={props.desktop}
        sessionExpired={props.sessionExpired}
        expiredMessage={props.expiredMessage}
        onBackToMain={
          props.desktop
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
      client={props.client}
      guiUpdate={props.guiUpdate}
      desktop={props.desktop}
      sessionExpired={props.sessionExpired}
      expiredMessage={props.expiredMessage}
      routeVaultKey={routeMatch.vaultKey}
      routeNav={routeMatch.section}
      onNavigate={handleNavigate}
      onOpenSettings={handleOpenSettings}
    />
  );
}

const rootRoute = createRootRoute({
  component: RootShell,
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

const vaultSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/v/$vaultKey/$section",
  component: () => null,
});

const routeTree = rootRoute.addChildren([indexRoute, settingsRoute, vaultSectionRoute]);

export function createAppRouter() {
  return createRouter({
    routeTree,
    history: createHashHistory(),
    defaultPreload: false,
  });
}
