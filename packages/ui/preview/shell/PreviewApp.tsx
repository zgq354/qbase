import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPreviewPreferences, type PreviewFrameElement } from "../mocks/preferences";
import { AppRoot } from "../../src/AppRoot";
import { toast } from "../../src/components/Toaster";
import { BootScreen } from "../../src/components/ModuleSkeleton";
import { preloadMain, isNavKey } from "../../src/surfaces/MainWindowSurface";
import { hydrateBootstrap } from "../../src/data/bootstrap";
import { createDaemonQueryClient, qbaseKeys } from "../../src/data/queries";
import { useTheme, type ThemeMode } from "../../src/hooks";
import { createAppRouter } from "../../src/router";
import { useAppStore } from "../../src/store/app-store";
import {
  matchesDirectoryResult,
  parsePreviewSettingsSection,
  VALID_AUTOSTART,
  VALID_THEMES,
  type IframeToParentMessage,
  type ParentToIframeMessage,
  type PreviewConfig,
  type VaultChange,
} from "../config";
import { MockDirectoryPicker } from "../mocks/MockDirectoryPicker";
import { createMockClient } from "../mocks/mock-client";
import { createMockHost, getMockDirectoryPresets } from "../mocks/mock-host";
import "./preview.css";

export type PreviewAppProps = {
  config: PreviewConfig;
};

function postToParent(message: IframeToParentMessage): void {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, window.location.origin);
  }
}

// The same-origin desktop must see the selection before its next tray paint.
// postMessage would queue it behind an immediate tray click.
function publishVaultChange(detail: VaultChange) {
  window.frameElement?.dispatchEvent(new CustomEvent("qbase-preview:vaults-changed", { detail, bubbles: true }));
}

export function PreviewApp({ config }: PreviewAppProps) {
  const [theme, setTheme] = useTheme(false);
  const [preferences] = useState(() =>
    (window.frameElement as PreviewFrameElement | null)?.previewPreferences ?? createPreviewPreferences(config.theme));
  const [standalonePicker, setStandalonePicker] = useState(false);
  const initialSettingsSection =
    parsePreviewSettingsSection(window.location.search) ??
    (config.scenario === "manual-gui-update" && config.surface === "settings" ? "about" : undefined);
  const pending = useRef<{ requestId: string; resolve: (path: string | null) => void } | null>(null);

  const queryClient = useMemo(() => createDaemonQueryClient(), []);
  const router = useMemo(() => createAppRouter(), []);

  const resolvePicker = useCallback((path: string | null) => {
    pending.current?.resolve(path);
    pending.current = null;
    setStandalonePicker(false);
  }, []);

  useEffect(
    () => () => {
      pending.current?.resolve(null);
      pending.current = null;
    },
    [],
  );

  const requestDirectoryPick = useCallback((): Promise<string | null> => {
    if (pending.current) return Promise.resolve(null);
    return new Promise((resolve) => {
      const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-");
      pending.current = { requestId, resolve };
      if (window.parent === window) setStandalonePicker(true);
      else postToParent({ type: "qbase-preview:pick-directory-request", requestId });
    });
  }, []);

  const previewHost = useMemo(
    () =>
      createMockHost({
        config,
        ...(initialSettingsSection && { initialSettingsSection }),
        onInstall: () => postToParent({ type: "qbase-preview:navigate-surface", surface: "shell-install" }),
        onCliReady: () => postToParent({ type: "qbase-preview:cli-ready" }),
        onOpenSettings: (section) => {
          postToParent({ type: "qbase-preview:open-settings", ...(section && { section }) });
        },
        onAutostartChanged: (nextMode) => {
          postToParent({ type: "qbase-preview:autostart-changed", autostart: nextMode });
        },
        onPickDirectory: requestDirectoryPick,
      }),
    [config, initialSettingsSection, requestDirectoryPick],
  );

  const client = useMemo(
    () =>
      createMockClient({
        config,
        preferences,
        getUpgradeRequired: () => useAppStore.getState().upgradeRequired,
        onVaultChange: publishVaultChange,
        onNativeAction: (event) => {
          toast.info(event.message);
        },
        onDisconnect: () => {
          void queryClient.cancelQueries();
          useAppStore.getState().markSessionExpired();
        },
      }),
    [config, preferences, queryClient],
  );

  useEffect(() => {
    if (config.surface !== "main") return;
    client.publishVaultSnapshot();
    return useAppStore.subscribe(({ watchedVaultKey }, previous) => {
      if (watchedVaultKey && watchedVaultKey !== previous.watchedVaultKey) {
        publishVaultChange({ action: "activate", vaultKey: watchedVaultKey });
      }
    });
  }, [client, config.surface]);

  const [hydrated, setHydrated] = useState(config.surface !== "main");
  useEffect(() => {
    queryClient.setQueryData(qbaseKeys.health, client.initialHealth);
    if (config.surface !== "main" || config.scenario === "upgrade-required") return;
    const [, , key = "", section = ""] = router.history.location.pathname.split("/");
    preloadMain(client.shellHint, isNavKey(section) ? section : "overview");
    const controller = new AbortController();
    void hydrateBootstrap(queryClient, client, client.initialHealth, key, controller.signal).then(() => {
      if (!controller.signal.aborted) setHydrated(true);
    });
    return () => controller.abort();
  }, [client, config.surface, config.scenario, queryClient, router]);

  const runtime = useMemo(
    () => ({
      client,
      host: previewHost.host,
    }),
    [client, previewHost],
  );

  // 新窗口使用工作台的最新偏好。
  useEffect(() => {
    setTheme(preferences.read().theme);
  }, [preferences]);

  // Listen to parent toolbar messages (theme & autostart updates)
  useEffect(() => {
    const onMessage = (event: MessageEvent<ParentToIframeMessage>) => {
      if (event.origin !== window.location.origin || event.source !== window.parent) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (
        window.parent !== window &&
        pending.current &&
        matchesDirectoryResult(data, pending.current.requestId)
      ) {
        resolvePicker(data.path);
      } else if (data.type === "qbase-preview:settings-section" && (data.section === "about" || data.section === "cli")) {
        window.dispatchEvent(new CustomEvent("qbase:settings-section", { detail: { section: data.section } }));
      } else if (data.type === "qbase-preview:set-theme" && VALID_THEMES.has(data.theme)) {
        setTheme(preferences.read().theme);
      } else if (data.type === "qbase-preview:set-autostart" && VALID_AUTOSTART.has(data.autostart)) {
        previewHost.setAutostartMode(data.autostart);
        window.dispatchEvent(new Event("focus"));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [preferences, previewHost, resolvePicker, setTheme]);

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

  const handleThemeChange = useCallback(
    (next: ThemeMode) => {
      setTheme(next);
      postToParent({ type: "qbase-preview:theme-changed", theme: next });
    },
    [setTheme],
  );

  if (!hydrated && config.scenario !== "upgrade-required") return <BootScreen />;
  return (
    <AppRoot
      runtime={runtime}
      hostFallback={previewHost.host}
      queryClient={queryClient}
      router={router}
      theme={theme}
      onThemeChange={handleThemeChange}
    >
      {standalonePicker && window.parent === window && (
        <MockDirectoryPicker
          open
          platform={config.platform}
          presets={getMockDirectoryPresets(config.platform)}
          onSelect={resolvePicker}
          onCancel={() => resolvePicker(null)}
        />
      )}
    </AppRoot>
  );
}
