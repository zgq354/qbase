import { supportsPassiveUpdateCheck, supportsPreferences } from "../data/preferences";
import { useUnregisterVault } from "../data/useUnregisterVault";
import { Brand } from "../components/Brand";
import { BootScreen, DEFAULT_SKELETON_REVEAL_DELAY_MS, ModuleSkeleton } from "../components/ModuleSkeleton";
import { loadLazyModule, preloadLazyModule, startLazyModule } from "../platform/module-loader";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isKnownDaemonEventType, vaultKeyPattern, type GuiUpdate, type Outcome } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { useHostBridge } from "../platform/runtime";
import { CopyCommandButton } from "../components/CopyCommandButton";
import { Dialog, DialogBody, DialogHeader } from "../components/Dialog";
import { KeepAliveTabs, type KeepAliveTab } from "../components/KeepAliveTabs";
import { toast } from "../components/Toaster";
import {
  invalidateAllOperational,
  invalidateForDaemonEvent,
  invalidateVaultOperational,
  prefetchSectionQueries,
  qbaseKeys,
  refreshPreferences,
  useDaemonHealthQuery,
  useVaultWriteMutation,
  useVaultsQuery,
} from "../data/queries";
import { classifySucceededToast, describe } from "../result";
import { useAppStore } from "../store/app-store";
import { loadSettingsModule } from "./SettingsWindowSurface";
import { showVersionNotice, updateNoticeTarget } from "../data/update-notice";

const loaders = {
  overview: () => import("../modules/overview/overview"),
  assets: () => import("../modules/assets/assets"),
  versions: () => import("../modules/snapshots/snapshots"),
  backup: () => import("../modules/backup-sync/backup-sync"),
  integrations: () => import("../modules/integrations/integrations"),
  settings: loadSettingsModule,
  onboarding: () => import("../modules/onboarding/onboarding"),
};

export async function prepareFirstOverview(queryClient: ReturnType<typeof useQueryClient>, client: Client, key: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      Promise.allSettled([
        queryClient.refetchQueries({ queryKey: qbaseKeys.vaults }),
        loadLazyModule(loaders.overview),
        prefetchSectionQueries(queryClient, client, key, "overview"),
      ]),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, 1800); }),
    ]);
    const chunk = results?.[1];
    return chunk?.status === "fulfilled" ? chunk.value.default : undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function preloadMain(hint: Client["shellHint"], routeNav: NavKey) {
  if (hint === "welcome") startLazyModule(loaders.onboarding);
  else startLazyModule(loaders[routeNav]);
}

const lazyModules = {
  overview: lazy(() => loadLazyModule(loaders.overview)),
  assets: lazy(() => loadLazyModule(loaders.assets)),
  versions: lazy(() => loadLazyModule(loaders.versions)),
  backup: lazy(() => loadLazyModule(loaders.backup)),
  integrations: lazy(() => loadLazyModule(loaders.integrations)),
  onboarding: lazy(() => loadLazyModule(loaders.onboarding)),
};

type Modules = {
  [K in keyof typeof lazyModules]: (typeof lazyModules)[K] | Awaited<ReturnType<(typeof loaders)[K]>>["default"];
};

export type NavKey = "overview" | "assets" | "versions" | "backup" | "integrations";

const validNavKeys = new Set<string>(["overview", "assets", "versions", "backup", "integrations"]);

export function isNavKey(value: string): value is NavKey {
  return validNavKeys.has(value);
}

const statusLabels = {
  ready: "正常",
  missing: "目录缺失",
  conflict: "身份冲突",
  unavailable: "不可用",
};

const navItems: Array<{ key: NavKey; label: string }> = [
  { key: "overview", label: "概览" },
  { key: "assets", label: "素材库" },
  { key: "versions", label: "版本历史" },
  { key: "backup", label: "备份与同步" },
  { key: "integrations", label: "应用接入" },
];

export type MainWindowSurfaceProps = {
  client: Client;
  guiUpdate: GuiUpdate;
  desktop: boolean;
  expiredMessage: string;
  routeVaultKey: string;
  routeNav: NavKey;
  onNavigate: (vaultKey: string, section: NavKey, replace?: boolean) => void;
  onOpenSettings: (section?: import("../platform/runtime").SettingsSection) => void;
};

function SwitcherActionIcon({ kind }: { kind: "plus" | "minus" }) {
  return (
    <svg
      className="switcher-action-icon"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 7h10" />
      {kind === "plus" && <path d="M7 2v10" />}
    </svg>
  );
}

export function MainWindowSurface({
  client,
  guiUpdate,
  desktop,
  expiredMessage,
  routeVaultKey,
  routeNav: requestedNav,
  onNavigate,
  onOpenSettings,
}: MainWindowSurfaceProps) {
  const host = useHostBridge();
  const hideSidebarBrand = host.desktop && host.platform === "windows";
  const queryClient = useQueryClient();
  const passiveReport = useQuery({
    queryKey: qbaseKeys.passiveUpdateCheck,
    queryFn: ({ signal }) => client.checkUpdatesPassive(signal),
    enabled: false,
  }).data?.report;
  const autoCheckUpdates = useAppStore((s) => s.autoCheckUpdates);
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => s.connection);
  const degraded = useAppStore((s) => s.degraded);
  const sseLimited = useAppStore((s) => s.sseLimited);
  const subscription = useAppStore((s) => s.subscriptionNonce);
  const drawerOpen = useAppStore((s) => s.drawerOpen);
  const switcherOpen = useAppStore((s) => s.switcherOpen);
  const onboardingDialogOpen = useAppStore((s) => s.onboardingDialogOpen);

  const drawerToggle = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement>(null);
  const [pendingVault, setPendingVault] = useState<{ key: string; fromWelcome: boolean } | null>(null);

  const activeSession = !sessionExpired && client.isActive();
  useEffect(() => {
    if (activeSession) void showVersionNotice(client, desktop ? host.guiVersion ?? null : undefined, toast);
  }, [activeSession, client, desktop, host.guiVersion]);
  const passiveSupported = supportsPassiveUpdateCheck(client);
  useEffect(() => {
    if (!activeSession || !passiveSupported || !autoCheckUpdates) return;
    let cancelled = false;
    let lastTriggeredAt: number | undefined;
    const run = () => {
      if (document.visibilityState !== "visible" || !client.isActive() || useAppStore.getState().sessionExpired) return;
      const now = Date.now();
      if (lastTriggeredAt !== undefined && now - lastTriggeredAt < 1500) return;
      lastTriggeredAt = now;
      void queryClient.fetchQuery({
        queryKey: qbaseKeys.passiveUpdateCheck,
        queryFn: ({ signal }) => client.checkUpdatesPassive(signal),
        staleTime: 1500,
      }).then(result => {
        if (!cancelled && (result.report?.skillUpdate || result.status === "error" || result.status === "backoff"))
          void queryClient.invalidateQueries({ queryKey: qbaseKeys.integrationsStatus });
      }).catch(() => {});
    };
    run();
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [activeSession, passiveSupported, autoCheckUpdates, client, queryClient]);
  const list = useVaultsQuery(client, activeSession);
  const writeMutation = useVaultWriteMutation(client);

  const vault = list.data?.find((v) => v.vaultKey === routeVaultKey) ?? list.data?.[0];
  const health = useDaemonHealthQuery(client, activeSession && client.scope === "read_write");
  const unregister = useUnregisterVault(client, activeSession, list.data, health.data, routeVaultKey);
  const [enteringVault, setEnteringVault] = useState(false);
  const isZeroVaultWelcome = Boolean(list.data && list.data.length === 0 && !list.error);
  const routeNav = routeVaultKey && list.data && routeVaultKey !== vault?.vaultKey ? "overview" : requestedNav;
  useEffect(() => {
    if (!isZeroVaultWelcome) startLazyModule(loaders[routeNav]);
  }, [routeNav, isZeroVaultWelcome]);
  const key = vault?.status === "ready" ? vault.vaultKey : "";

  const previousVault = useRef(vault);
  useEffect(() => {
    const previous = previousVault.current;
    previousVault.current = vault;
    if (vault && previous?.vaultKey === vault.vaultKey &&
        (previous.status !== vault.status || previous.vaultFingerprint !== vault.vaultFingerprint)) {
      invalidateVaultOperational(queryClient, vault.vaultKey);
    }
  }, [queryClient, vault]);

  const effectiveVaultKey = key || (!list.data && vaultKeyPattern.test(routeVaultKey) ? routeVaultKey : "");

  // 首屏直接使用已就绪的组件，避免首次渲染 React.lazy 时再次挂起。
  const [bootModules, setBootModules] = useState<Modules | null>(() => activeSession ? null : lazyModules);
  const modules = bootModules ?? lazyModules;
  const skipBoot = !activeSession || Boolean(list.error) || Boolean(vault && !key);
  const bootPending = !bootModules && !skipBoot;
  const target = isZeroVaultWelcome ? "onboarding" : routeNav;

  useLayoutEffect(() => {
    if (skipBoot) {
      if (!bootModules) setBootModules(lazyModules);
      return;
    }
    const queries = prefetchSectionQueries(queryClient, client, effectiveVaultKey, target);
    if (bootModules || (!key && target !== "onboarding")) return;

    let cancelled = false;
    const chunk = loadLazyModule<{ default: Modules[typeof target] }>(loaders[target]);
    void Promise.allSettled([chunk, queries]).then(([result]) => {
      if (cancelled) return;
      setBootModules(result.status === "fulfilled" ? { ...lazyModules, [target]: result.value.default } : lazyModules);
    });
    return () => { cancelled = true; };
  }, [skipBoot, bootModules, key, effectiveVaultKey, target, queryClient, client]);

  useEffect(() => {
    if (!activeSession || !onboardingDialogOpen) return;
    startLazyModule(loaders.onboarding);
    void prefetchSectionQueries(queryClient, client, "", "onboarding");
  }, [activeSession, queryClient, client, onboardingDialogOpen]);

  const waitingForVault = pendingVault && activeSession && !list.error &&
    !list.data?.some(v => v.vaultKey === pendingVault.key);
  useEffect(() => {
    if (pendingVault && !waitingForVault) setPendingVault(null);
  }, [pendingVault, waitingForVault]);

  useEffect(() => {
    if (pendingVault || enteringVault) return;
    if (list.data && routeVaultKey !== (vault?.vaultKey ?? "")) {
      onNavigate(vault?.vaultKey ?? "", routeNav, true);
    }
  }, [list.data, vault, routeVaultKey, routeNav, onNavigate, pendingVault, enteringVault]);

  const refresh = useCallback(() => {
    if (!useAppStore.getState().sessionExpired && client.isActive()) {
      invalidateAllOperational(queryClient, key);
    }
  }, [client, queryClient, key]);

  useEffect(() => {
    if (!drawerOpen) return;
    const narrow = window.matchMedia("(max-width: 720px)");
    const closeDrawer = () => useAppStore.getState().setDrawerOpen(false);
    if (!narrow.matches) return closeDrawer();
    narrow.addEventListener("change", closeDrawer);
    drawerClose.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDrawer();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      narrow.removeEventListener("change", closeDrawer);
      drawerToggle.current?.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  const prefetchOnboarding = useCallback(() => {
    preloadLazyModule(loaders.onboarding);
    if (!useAppStore.getState().sessionExpired && client.isActive()) {
      prefetchSectionQueries(queryClient, client, "", "onboarding");
    }
  }, [client, queryClient]);

  useEffect(() => {
    if (!switcherOpen) return;
    prefetchOnboarding();
    const onPointerDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        useAppStore.getState().setSwitcherOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") useAppStore.getState().setSwitcherOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [switcherOpen, prefetchOnboarding]);

  useLayoutEffect(() => {
    useAppStore.getState().setWatchedVault(key);
  }, [key, subscription]);

  useEffect(() => {
    if (sessionExpired) return;
    const c = new AbortController();
    let timer: number | undefined;
    let pendingEvent: Parameters<typeof invalidateForDaemonEvent>[1] | null = null;
    let pendingFull = false;
    let lastFocusAt = 0;

    function flush() {
      timer = undefined;
      if (!client.isActive() || useAppStore.getState().sessionExpired) return;
      if (pendingFull || !pendingEvent) {
        invalidateAllOperational(queryClient, key);
      } else {
        invalidateForDaemonEvent(queryClient, pendingEvent, key);
      }
      pendingEvent = null;
      pendingFull = false;
    }

    function queue(event?: Parameters<typeof invalidateForDaemonEvent>[1]) {
      if (!event || !event.vaultKey) pendingFull = true;
      else if (!pendingFull) pendingEvent = event;
      timer ??= window.setTimeout(flush, 180);
    }

    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusAt < 4_000) return;
      lastFocusAt = now;
      if (supportsPreferences(client)) refreshPreferences(queryClient);
      queue();
    };
    window.addEventListener("focus", onFocus, { signal: c.signal });
    void client.events(
      key,
      c.signal,
      (e) => {
        if (!isKnownDaemonEventType(e.type)) return;
        useAppStore.getState().recordDaemonEvent(e, key);
        if (e.type === "preferences.changed") {
          invalidateForDaemonEvent(queryClient, e, key);
          return;
        }
        if (e.type === "vaults.changed") {
          void queryClient.invalidateQueries({ queryKey: qbaseKeys.vaults });
          return;
        }
        if (e.type === "ready") {
          refreshPreferences(queryClient);
          // SSE has no replay. Even the first watch can miss changes after bootstrap.
          queue();
          return;
        }
        if (!e.vaultKey || e.vaultKey === key) queue(e);
      },
      () => useAppStore.getState().setConnection("重新连接中"),
      () => useAppStore.getState().setSseLimited(true),
    );
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [client, key, subscription, sessionExpired, queryClient]);

  const submit = useCallback(
    async (op: "snapshot" | "backup/sync", fingerprint: string, options: object): Promise<Outcome | undefined> => {
      if (useAppStore.getState().sessionExpired || !client.isActive() || !key) return undefined;
      const token = useAppStore.getState().beginWrite(key);
      if (!token) return undefined;
      try {
        const outcome = await writeMutation.mutateAsync({ vaultKey: key, op, fingerprint, options });
        // Removing a vault retires its token, even if the same key has since been reattached.
        if (useAppStore.getState().pendingWrites[key] !== token) return undefined;
        const message = describe(outcome);
        if (outcome.outcome === "succeeded") {
          const existing = useAppStore.getState().feedbacksByVault[key];
          if (existing?.op === op) {
            useAppStore.getState().dismissVaultFeedback(key);
          }
          const spec = classifySucceededToast(op, outcome);
          toast[spec.level](spec.title, spec.description ? { description: spec.description } : undefined);
        } else {
          useAppStore.getState().setVaultFeedback(key, { op, outcome, message });
        }
        return outcome;
      } finally {
        const state = useAppStore.getState();
        if (state.pendingWrites[key] === token) {
          state.finishWrite(key, token);
          if (!state.sessionExpired && client.isActive()) invalidateVaultOperational(queryClient, key);
        }
      }
    },
    [client, key, queryClient, writeMutation],
  );

  const handleOnboardingCompleted = useCallback(
    async (result: { vaultKey: string; name: string; path: string; alreadyRegistered?: boolean }) => {
      setPendingVault({ key: result.vaultKey, fromWelcome: isZeroVaultWelcome });
      useAppStore.getState().setOnboardingDialogOpen(false);
      if (result.alreadyRegistered) toast.success("已切换至已有知识库");
      else useAppStore.getState().markVaultHandoffPending(result.vaultKey);
      try {
        if (isZeroVaultWelcome) {
          setEnteringVault(true);
          const overview = await prepareFirstOverview(queryClient, client, result.vaultKey);
          if (overview) setBootModules(current => ({ ...(current ?? lazyModules), overview }));
        } else {
          await queryClient.refetchQueries({ queryKey: qbaseKeys.vaults });
        }
      } catch {
        // Fallback: SSE or next query will reconcile.
      }
      void queryClient.invalidateQueries({ queryKey: qbaseKeys.onboardingContext });
      onNavigate(result.vaultKey, "overview");
      setEnteringVault(false);
    },
    [queryClient, client, isZeroVaultWelcome, onNavigate],
  );

  const activeTitle = navItems.find((n) => n.key === routeNav)?.label ?? "概览";
  const effectiveConnection = sessionExpired ? "已断开" : sseLimited ? "手动刷新" : connection;
  const unhealthy = effectiveConnection !== "已连接" || degraded;
  const readOnly = client.scope === "read";
  const connectionStatus = unhealthy ? (
    <>
      <span className="conn-pill" role="status">
        {effectiveConnection === "已连接" ? "自动监视受限" : effectiveConnection}
        {readOnly && " · 只读"}
      </span>
      <button
        type="button"
        className="mini-btn"
        disabled={sessionExpired && desktop}
        onClick={() => {
          if (sessionExpired) return window.location.reload();
          refresh();
          if (degraded && !sseLimited) useAppStore.getState().requestResubscribe();
        }}
      >
        刷新
      </button>
    </>
  ) : readOnly ? (
    <span className="conn-pill read-only">只读模式</span>
  ) : null;

  const tabs = useMemo<ReadonlyArray<KeepAliveTab<NavKey>>>(() => {
    if (!vault || !key) return [];
    return [
      {
        key: "overview",
        fallback: <ModuleSkeleton preset="overview" label="正在加载概览" />,
        render: () => (
          <modules.overview
            client={client}
            vault={vault}
            showHeader={false}
            onRefresh={refresh}
            onSubmit={submit}
            onNavigateVersions={() => onNavigate(vault.vaultKey, "versions")}
            onNavigateBackupSync={() => onNavigate(vault.vaultKey, "backup")}
            onNavigateIntegrations={() => onNavigate(vault.vaultKey, "integrations")}
          />
        ),
      },
      {
        key: "assets",
        render: () => <modules.assets vaultName={vault.name} showHeader={false} />,
      },
      {
        key: "versions",
        fallback: <ModuleSkeleton preset="cards" section="versions" label="正在加载版本历史" />,
        render: () => <modules.versions client={client} vault={vault} showHeader={false} />,
      },
      {
        key: "backup",
        fallback: <ModuleSkeleton preset="cards" section="backup" label="正在加载备份与同步" />,
        render: () => <modules.backup client={client} vault={vault} showHeader={false} onSubmit={submit} />,
      },
      {
        key: "integrations",
        fallback: <ModuleSkeleton preset="cards" section="integrations" label="正在加载应用接入" />,
        render: () => <modules.integrations client={client} vault={vault} showHeader={false} />,
      },
    ];
  }, [vault, key, client, refresh, submit, onNavigate, modules]);

  if (enteringVault || (pendingVault?.fromWelcome && waitingForVault)) {
    return <BootScreen label="正在进入知识库…" revealDelayMs={DEFAULT_SKELETON_REVEAL_DELAY_MS} />;
  }
  if (bootPending) return <BootScreen />;

  if (isZeroVaultWelcome) {
    return (
      <div className={host.desktop ? "welcome-shell surface-desktop" : "welcome-shell"}>
        <main className="welcome-main">
          <div className="topbar-actions welcome-actions">
            {connectionStatus}
            <button type="button" className="mini-btn" onClick={() => onOpenSettings()}>
              设置
            </button>
            {!desktop && !sessionExpired && (
              <button type="button" className="mini-btn" onClick={() => void client.disconnect()}>
                断开会话
              </button>
            )}
          </div>
          {sessionExpired && (
            <div className="session-notice" role="status">
              <span>{expiredMessage}</span>
              {!desktop && <CopyCommandButton command="qbase ui" idleLabel="复制 qbase ui" />}
            </div>
          )}
          <Suspense fallback={<ModuleSkeleton preset="onboarding" label="正在加载引导页" />}>
            <modules.onboarding client={client} mode="welcome" onCompleted={handleOnboardingCompleted} />
          </Suspense>
        </main>
      </div>
    );
  }

  const noticeTarget = updateNoticeTarget(passiveReport, guiUpdate, host.guiVersion, autoCheckUpdates, passiveSupported, desktop);
  const showUpdate = noticeTarget && noticeTarget !== routeNav;
  const pageHeader = (
    <>
      <header className="page-header">
        <div className="page-heading">
          <button
            ref={drawerToggle}
            type="button"
            className="drawer-toggle mini-btn"
            aria-label="打开导航栏"
            aria-expanded={drawerOpen}
            onClick={() => useAppStore.getState().setDrawerOpen(true)}
          >
            ☰
          </button>
          <h1>{activeTitle}</h1>
        </div>
        {(connectionStatus || showUpdate) && (
          <div className="topbar-actions">
            {showUpdate && (
              <button type="button" className="update-hint update-hint-btn"
                onClick={() => noticeTarget === "integrations"
                  ? onNavigate(vault?.vaultKey ?? "", "integrations")
                  : onOpenSettings("about")}>
                {noticeTarget === "integrations" ? "Skill 有新版本 · 前往更新" : "有新版本可用 · 前往更新"}
              </button>
            )}
            {connectionStatus}
          </div>
        )}
      </header>

      {sessionExpired && (
        <div className="session-notice" role="status">
          <span>{expiredMessage}（当前页面内容保持只读可见）</span>
          {!desktop && <CopyCommandButton command="qbase ui" idleLabel="复制 qbase ui" />}
        </div>
      )}

      {sseLimited && !sessionExpired && (
        <div className="session-notice" role="status">
          <span>实时刷新已达上限（最多 4 个标签页）</span>
          <button
            type="button"
            className="mini-btn"
            onClick={() => useAppStore.getState().requestResubscribe()}
          >
            重试连接
          </button>
        </div>
      )}

      {list.error && vault && !sessionExpired && (
        <div className="session-notice" role="status">
          <span>无法刷新知识库列表：{String(list.error)}（当前显示上次结果）</span>
          <button type="button" className="mini-btn" onClick={refresh}>
            重试
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className={host.desktop ? "desk desk-desktop" : "desk"}>
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => useAppStore.getState().setDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside className={drawerOpen ? "sidebar open" : "sidebar"}>
        <div className="sidebar-inner">
          <div className="sidebar-top">
          <div className={hideSidebarBrand ? "brand-row brand-row-drawer-only" : "brand-row"}>
            {!hideSidebarBrand && <Brand />}
            <span className="drawer-control">
              <button
                type="button"
                ref={drawerClose}
                className="drawer-close icon-btn"
                aria-label="关闭导航栏"
                onClick={() => useAppStore.getState().setDrawerOpen(false)}
              >
                ×
              </button>
            </span>
          </div>

          <div className="sidebar-switcher-slot">
            <div className="vault-switcher" ref={switcherRef}>
            <button
              ref={switcherTriggerRef}
              type="button"
              className="switcher-trigger"
              aria-expanded={switcherOpen}
              aria-haspopup="listbox"
              onClick={() => useAppStore.getState().toggleSwitcher()}
            >
              <span className="switcher-info">
                <span className={vault?.status === "ready" ? "dot dot-ok" : "dot dot-warn"} />
                <span className="switcher-name">{vault ? vault.name : list.data ? "暂无知识库" : "正在读取…"}</span>
              </span>
              <span className="switcher-caret" aria-hidden="true">
                {switcherOpen ? "▴" : "▾"}
              </span>
            </button>

            {switcherOpen && (
              <div className="switcher-menu">
                <div className="switcher-listbox" role="listbox" aria-label="切换知识库">
                  {list.data?.length ? (
                    list.data.map((item) => (
                      <button
                        type="button"
                        role="option"
                        aria-selected={item.vaultKey === vault?.vaultKey}
                        className={item.vaultKey === vault?.vaultKey ? "switcher-item active" : "switcher-item"}
                        key={item.vaultKey}
                        onClick={() => {
                          onNavigate(item.vaultKey, routeNav);
                          useAppStore.getState().setSwitcherOpen(false);
                          useAppStore.getState().setDrawerOpen(false);
                        }}
                      >
                        <span className="switcher-item-title">{item.name}</span>
                        {(item.status !== "ready" || !item.writable || item.warnings.length > 0) && (
                          <span className="switcher-item-meta">
                            {[item.status !== "ready" && statusLabels[item.status], !item.writable && "只读",
                              ...item.warnings.map(w => w.code)].filter(Boolean).join(" · ")}
                          </span>
                        )}
                      </button>
                    ))
                  ) : (
                    <div className="switcher-empty">{list.error ? String(list.error) : "暂无已登记知识库"}</div>
                  )}
                </div>
                <div className="switcher-divider" role="separator" />
                <button
                  type="button"
                  className="switcher-action"
                  onMouseEnter={prefetchOnboarding}
                  onFocus={prefetchOnboarding}
                  onClick={() => {
                    useAppStore.getState().setSwitcherOpen(false);
                    useAppStore.getState().setDrawerOpen(false);
                    useAppStore.getState().setOnboardingDialogOpen(true);
                  }}
                >
                  <SwitcherActionIcon kind="plus" />
                  <span>新建或接入知识库</span>
                </button>
                {vault && unregister.allowed && (
                  <button
                    type="button"
                    className="switcher-action switcher-action-subtle"
                    disabled={unregister.busy}
                    onClick={() => {
                      useAppStore.getState().setSwitcherOpen(false);
                      useAppStore.getState().setDrawerOpen(false);
                      void unregister.request(vault);
                    }}
                  >
                    <SwitcherActionIcon kind="minus" />
                    <span>取消跟踪当前知识库</span>
                  </button>
                )}
              </div>
            )}
          </div>
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="主导航">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              onMouseEnter={() => preloadLazyModule(loaders[item.key])}
              onFocus={() => preloadLazyModule(loaders[item.key])}
              aria-current={routeNav === item.key ? "page" : undefined}
              className={routeNav === item.key ? "nav-item active" : "nav-item"}
              onClick={() => {
                startLazyModule(loaders[item.key]);
                if (activeSession) prefetchSectionQueries(queryClient, client, key, item.key);
                onNavigate(vault?.vaultKey ?? "", item.key);
                useAppStore.getState().setDrawerOpen(false);
              }}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            onMouseEnter={() => preloadLazyModule(loaders.settings)}
            onFocus={() => preloadLazyModule(loaders.settings)}
            className="nav-item"
            onClick={() => {
              useAppStore.getState().setDrawerOpen(false);
              onOpenSettings();
            }}
          >
            <span>设置</span>
          </button>
          {!desktop && !sessionExpired && (
            <button
              type="button"
              className="nav-item nav-item-subtle"
              onClick={() => {
                useAppStore.getState().setDrawerOpen(false);
                void client.disconnect();
              }}
            >
              <span>断开会话</span>
            </button>
          )}
        </div>
        </div>
      </aside>

      <div className="workspace-pane" inert={drawerOpen}>
        <main className="content-region">
          {!vault ? (
            <div className="tab-pane-scroll">
              {pageHeader}
              <div className="module-stack">
                <section className="card empty-card">
                  <h2>{list.error ? "读取仓库失败" : !activeSession ? "已断开连接" : "暂无已登记知识库"}</h2>
                  {(list.error || activeSession) && (
                    <p className="muted-copy">
                      {list.error ? String(list.error) : "可通过引导窗口或命令行创建与接入本地知识库。"}
                    </p>
                  )}
                </section>
              </div>
            </div>
          ) : !key ? (
            <div className="tab-pane-scroll">
              {pageHeader}
              <div className="module-stack">
                <section className="card empty-card">
                  <h2>{vault.name}</h2>
                  <p className="muted-copy">当前状态：{statusLabels[vault.status]}，请检查仓库目录与登记信息。</p>
                  {unregister.allowed && (
                    <button type="button" className="mini-btn" disabled={unregister.busy}
                      onClick={() => void unregister.request(vault)}>取消跟踪此知识库</button>
                  )}
                </section>
              </div>
            </div>
          ) : (
            <KeepAliveTabs key={key} activeKey={routeNav} tabs={tabs} header={pageHeader} />
          )}
        </main>
      </div>

      <Dialog
        open={onboardingDialogOpen}
        onOpenChange={(open) => useAppStore.getState().setOnboardingDialogOpen(open)}
        size="lg"
        returnFocusTo={switcherTriggerRef}
      >
        <DialogHeader
          title="新建或接入知识库"
          description="新建一个独立本机知识库，或无损接入已有文件夹与 Obsidian 仓库。"
        />
        <DialogBody>
          <Suspense
            fallback={<ModuleSkeleton preset="onboarding" mode="dialog" label="正在准备知识库引导" />}
          >
            <modules.onboarding
              client={client}
              mode="dialog"
              onCompleted={handleOnboardingCompleted}
              onCancel={() => useAppStore.getState().setOnboardingDialogOpen(false)}
            />
          </Suspense>
        </DialogBody>
      </Dialog>
    </div>
  );
}
