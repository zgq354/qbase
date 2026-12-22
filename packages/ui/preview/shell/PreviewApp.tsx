import { useCallback, useEffect, useMemo, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { desktop, expired, guiUpdate, initialSurface } from "../../src/client";
import { AppToaster, toast } from "../../src/components/Toaster";
import { AppTooltipProvider } from "../../src/components/Tooltip";
import { createDaemonQueryClient } from "../../src/data/queries";
import { useResolvedTheme, useTheme, type ThemeMode } from "../../src/hooks";
import { AppShellContext, createAppRouter } from "../../src/router";
import { useAppStore } from "../../src/store/app-store";
import {
  resolveGuiUpdateForConfig,
  type IframeToParentMessage,
  type ParentToIframeMessage,
  type PreviewAutostartMode,
  type PreviewConfig,
} from "../config";
import { MockDirectoryPicker } from "../mocks/MockDirectoryPicker";
import { createMockClient, getMockDirectoryPresets } from "../mocks/mock-client";
import "sonner/dist/styles.css";
import "../../src/style.css";
import "./preview.css";

export type PreviewHostBridge = {
  setAutostartMode: (mode: PreviewAutostartMode) => void;
  subscribePickerRequest: (handler: (resolve: (picked: string | null) => void) => void) => () => void;
};

export type PreviewAppProps = {
  config: PreviewConfig;
  bridge: PreviewHostBridge;
};

function postToParent(message: IframeToParentMessage): void {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, "*");
  }
}

export function PreviewApp({ config, bridge }: PreviewAppProps) {
  const [theme, setTheme] = useTheme();
  const resolvedTheme = useResolvedTheme(theme);
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const [pickerResolver, setPickerResolver] = useState<((picked: string | null) => void) | null>(null);

  const queryClient = useMemo(() => createDaemonQueryClient(), []);
  const router = useMemo(() => createAppRouter(), []);
  const directoryPresets = useMemo(() => getMockDirectoryPresets(config.platform), [config.platform]);

  const client = useMemo(
    () =>
      createMockClient({
        config,
        onNativeAction: (event) => {
          toast.info(event.message);
        },
        onDisconnect: () => {
          void queryClient.cancelQueries();
          useAppStore.getState().markSessionExpired();
        },
      }),
    [config, queryClient],
  );

  // Sync initial theme from URL config
  useEffect(() => {
    setTheme(config.theme);
  }, [config.theme]);

  // Listen to parent toolbar messages (theme & autostart updates)
  useEffect(() => {
    const onMessage = (event: MessageEvent<ParentToIframeMessage>) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "qbase-preview:set-theme") {
        setTheme(data.theme);
      } else if (data.type === "qbase-preview:set-autostart") {
        bridge.setAutostartMode(data.autostart);
        window.dispatchEvent(new Event("focus"));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridge, setTheme]);

  // Subscribe to simulated OS directory picker requests from mock Tauri invoke
  useEffect(() => {
    return bridge.subscribePickerRequest((resolve) => {
      setPickerResolver(() => resolve);
    });
  }, [bridge]);

  // Scenario-specific initial state triggers
  useEffect(() => {
    if (config.scenario === "onboarding-edge" && config.surface === "main") {
      useAppStore.getState().setOnboardingDialogOpen(true);
    }
    if (config.scenario === "disconnected" && config.disconnectMode === "expired") {
      const timer = window.setTimeout(() => {
        void client.disconnect();
      }, 260);
      return () => window.clearTimeout(timer);
    }
  }, [config.scenario, config.surface, config.disconnectMode, client]);

  useEffect(() => {
    if (sessionExpired) {
      void queryClient.cancelQueries();
    }
  }, [sessionExpired, queryClient]);

  const handleThemeChange = useCallback(
    (next: ThemeMode) => {
      setTheme(next);
      postToParent({ type: "qbase-preview:theme-changed", theme: next });
    },
    [setTheme],
  );

  const handleOpenDesktopSettings = useCallback(() => {
    postToParent({ type: "qbase-preview:open-settings" });
  }, []);

  const effectiveGuiUpdate = config.host === "desktop" ? resolveGuiUpdateForConfig(config) : guiUpdate;

  return (
    <AppTooltipProvider>
      <QueryClientProvider client={queryClient}>
        <AppShellContext.Provider
          value={{
            client,
            guiUpdate: effectiveGuiUpdate,
            desktop,
            initialSurface,
            expiredMessage: expired,
            theme,
            onThemeChange: handleThemeChange,
            onOpenDesktopSettings: handleOpenDesktopSettings,
          }}
        >
          <RouterProvider router={router} />
        </AppShellContext.Provider>
      </QueryClientProvider>

      <MockDirectoryPicker
        open={Boolean(pickerResolver)}
        platform={config.platform}
        presets={directoryPresets}
        onSelect={(picked) => {
          const resolve = pickerResolver;
          setPickerResolver(null);
          resolve?.(picked);
        }}
        onCancel={() => {
          const resolve = pickerResolver;
          setPickerResolver(null);
          resolve?.(null);
        }}
      />

      <AppToaster theme={resolvedTheme} />
    </AppTooltipProvider>
  );
}
