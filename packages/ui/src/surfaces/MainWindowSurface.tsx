import { ModuleSkeleton } from "../components/ModuleSkeleton";
import { loadLazyModule, preloadLazyModule, startLazyModule } from "../platform/module-loader";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { vaultKeyPattern, type GuiUpdate, type Outcome } from "@qbase/core/daemon-protocol";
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
  useVaultWriteMutation,
  useVaultsQuery,
} from "../data/queries";
import { classifySucceededToast, describe } from "../result";
import { useAppStore } from "../store/app-store";
import { loadSettingsModule } from "./SettingsWindowSurface";

const loaders = {
  overview: () => import("../modules/overview/overview"),
  assets: () => import("../modules/assets/assets"),
  versions: () => import("../modules/snapshots/snapshots"),
  backup: () => import("../modules/backup-sync/backup-sync"),
  integrations: () => import("../modules/integrations/integrations"),
  settings: loadSettingsModule,
  onboarding: () => import("../modules/onboarding/onboarding"),
};

const LazyOverview = lazy(() => loadLazyModule(loaders.overview));
const AssetsPlaceholderModule = lazy(() => loadLazyModule(loaders.assets));
const SnapshotsModule = lazy(() => loadLazyModule(loaders.versions));
const BackupSyncModule = lazy(() => loadLazyModule(loaders.backup));
const IntegrationsModule = lazy(() => loadLazyModule(loaders.integrations));
const OnboardingPanel = lazy(() => loadLazyModule(loaders.onboarding));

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

export type ConnectionDisplayState = "连接中" | "已连接" | "重新连接中" | "已断开" | "手动刷新";

const connectionDisplayLabels: Record<ConnectionDisplayState, string> = {
  已连接: "服务已连接",
  连接中: "服务连接中",
  重新连接中: "服务重连中",
  已断开: "服务已断开",
  手动刷新: "手动刷新",
};

export function formatConnectionPillLabel(state: ConnectionDisplayState): string {
  return connectionDisplayLabels[state];
}

export type MainWindowSurfaceProps = {
  client: Client;
  guiUpdate: GuiUpdate;
  desktop: boolean;
  expiredMessage: string;
  routeVaultKey: string;
  routeNav: NavKey;
  onNavigate: (vaultKey: string, section: NavKey, replace?: boolean) => void;
  onOpenSettings: () => void;
};

export function MainWindowSurface({
  client,
  guiUpdate,
  desktop,
  expiredMessage,
  routeVaultKey,
  routeNav,
  onNavigate,
  onOpenSettings,
}: MainWindowSurfaceProps) {
  const host = useHostBridge();
  const hideSidebarBrand = host.desktop && host.platform === "windows";
  const queryClient = useQueryClient();
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => s.connection);
  const degraded = useAppStore((s) => s.degraded);
  const sseLimited = useAppStore((s) => s.sseLimited);
  const subscription = useAppStore((s) => s.subscriptionNonce);
  const drawerOpen = useAppStore((s) => s.drawerOpen);
  const switcherOpen = useAppStore((s) => s.switcherOpen);
  const onboardingDialogOpen = useAppStore((s) => s.onboardingDialogOpen);

  const busy = useRef(false);
  const switcherRef = useRef<HTMLDivElement>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement>(null);
  const [pendingNavigateVaultKey, setPendingNavigateVaultKey] = useState<string | null>(null);

  const activeSession = !sessionExpired && client.isActive();
  const [overviewModule, setOverviewModule] = useState<Awaited<ReturnType<typeof loaders.overview>>>();
  const OverviewHealthModule = overviewModule?.default ?? LazyOverview;

  useEffect(() => {
    startLazyModule(loaders[routeNav]);
    if (routeNav === "overview") {
      // 首次渲染 React.lazy 即使命中已完成的 Promise 也会挂起。模块先到时直接渲染，
      // 加载失败则仍由 React.lazy 在渲染时处理。
      void loadLazyModule(loaders.overview).then(setOverviewModule, () => {});
    }
  }, [routeNav]);

  const list = useVaultsQuery(client, activeSession);
  const writeMutation = useVaultWriteMutation(client);

  const vault = list.data?.find((v) => v.vaultKey === routeVaultKey) ?? list.data?.[0];
  const key = vault?.status === "ready" ? vault.vaultKey : "";

  const isZeroVaultWelcome = Boolean(list.data && list.data.length === 0 && !list.error);
  const effectiveVaultKey = key || (!list.data && vaultKeyPattern.test(routeVaultKey) ? routeVaultKey : "");

  const [bootSettled, setBootSettled] = useState(() => !activeSession || Boolean(vault));
  const skipBoot = !activeSession || Boolean(list.error) || isZeroVaultWelcome || Boolean(vault && !key);
  const bootPending = !bootSettled && !skipBoot;

  // 深链接可先预取，但必须等列表确认当前知识库可用后才能结束首次加载。
  useLayoutEffect(() => {
    if (skipBoot) {
      setBootSettled(true);
      return;
    }
    const queries = prefetchSectionQueries(queryClient, client, effectiveVaultKey, routeNav);
    if (!bootPending || !key) return;

    let cancelled = false;
    const chunk = loadLazyModule<unknown>(loaders[routeNav]);
    void Promise.allSettled([chunk, queries]).then(() => {
      if (!cancelled) setBootSettled(true);
    });
    return () => {
      cancelled = true;
    };
  }, [skipBoot, bootPending, key, effectiveVaultKey, routeNav, queryClient, client]);

  useEffect(() => {
    if (!activeSession || (!isZeroVaultWelcome && !onboardingDialogOpen)) return;
    startLazyModule(loaders.onboarding);
    prefetchSectionQueries(queryClient, client, "", "onboarding");
  }, [activeSession, queryClient, client, isZeroVaultWelcome, onboardingDialogOpen]);

  useEffect(() => {
    if (pendingNavigateVaultKey && list.data?.some((v) => v.vaultKey === pendingNavigateVaultKey)) {
      setPendingNavigateVaultKey(null);
    }
  }, [pendingNavigateVaultKey, list.data]);

  useEffect(() => {
    if (pendingNavigateVaultKey) return;
    if (vault && routeVaultKey !== vault.vaultKey) {
      onNavigate(vault.vaultKey, routeNav, true);
    }
  }, [vault, routeVaultKey, routeNav, onNavigate, pendingNavigateVaultKey]);

  const refresh = useCallback(() => {
    if (!useAppStore.getState().sessionExpired && client.isActive()) {
      invalidateAllOperational(queryClient, key);
    }
  }, [client, queryClient, key]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") useAppStore.getState().setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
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

  useEffect(() => {
    useAppStore.getState().setWatchedVault(key);
    if (sessionExpired) return;
    const c = new AbortController();
    let timer: number | undefined;
    let pendingEvent: Parameters<typeof invalidateForDaemonEvent>[1] | null = null;
    let pendingFull = false;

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

    const onFocus = () => queue();
    window.addEventListener("focus", onFocus, { signal: c.signal });
    void client.events(
      key,
      c.signal,
      (e) => {
        useAppStore.getState().recordDaemonEvent(e, key);
        if (e.type === "ready") {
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
      if (useAppStore.getState().sessionExpired || !client.isActive() || busy.current || !key) return undefined;
      busy.current = true;
      useAppStore.getState().setPendingVault(key);
      try {
        const outcome = await writeMutation.mutateAsync({ vaultKey: key, op, fingerprint, options });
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
        busy.current = false;
        useAppStore.getState().setPendingVault("");
        if (!useAppStore.getState().sessionExpired && client.isActive()) {
          invalidateVaultOperational(queryClient, key);
        }
      }
    },
    [client, key, queryClient, writeMutation],
  );

  const handleOnboardingCompleted = useCallback(
    async (result: { vaultKey: string; name: string; path: string }) => {
      setPendingNavigateVaultKey(result.vaultKey);
      useAppStore.getState().setOnboardingDialogOpen(false);
      useAppStore.getState().markVaultHandoffPending(result.vaultKey);
      try {
        await queryClient.refetchQueries({ queryKey: qbaseKeys.vaults });
      } catch {
        // Fallback: SSE or next query will reconcile.
      }
      void queryClient.invalidateQueries({ queryKey: qbaseKeys.onboardingContext });
      onNavigate(result.vaultKey, "overview");
    },
    [queryClient, onNavigate],
  );

  const activeTitle = navItems.find((n) => n.key === routeNav)?.label ?? "概览";
  const effectiveConnection: ConnectionDisplayState = sessionExpired ? "已断开" : sseLimited ? "手动刷新" : connection;
  const connectionLabel = formatConnectionPillLabel(effectiveConnection);

  const tabs = useMemo<ReadonlyArray<KeepAliveTab<NavKey>>>(() => {
    if (!vault || !key) return [];
    return [
      {
        key: "overview",
        fallback: <ModuleSkeleton preset="overview" label="正在加载概览" />,
        render: () => (
          <OverviewHealthModule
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
        render: () => <AssetsPlaceholderModule vaultName={vault.name} showHeader={false} />,
      },
      {
        key: "versions",
        render: () => <SnapshotsModule client={client} vault={vault} showHeader={false} />,
      },
      {
        key: "backup",
        render: () => <BackupSyncModule client={client} vault={vault} showHeader={false} onSubmit={submit} />,
      },
      {
        key: "integrations",
        render: () => <IntegrationsModule client={client} vault={vault} showHeader={false} />,
      },
    ];
  }, [vault, key, client, refresh, submit, onNavigate, OverviewHealthModule]);

  if (isZeroVaultWelcome) {
    return (
      <div className="welcome-shell">
        <header className="welcome-topbar">
          <div className="brand">
            <svg className="brand-mark" width="18" height="14" viewBox="3 5.5 18 14" fill="none" aria-hidden="true">
              <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
              <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
              <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
              <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
            </svg>
            <strong>qbase</strong>
          </div>
          <div className="topbar-actions">
            <span className="conn-pill">
              <span className={effectiveConnection === "已连接" ? "dot dot-ok" : "dot dot-warn"} />
              <span>
                {connectionLabel}
                {client.scope === "read" ? " · 只读" : ""}
              </span>
            </span>
            <button type="button" className="mini-btn" onClick={onOpenSettings}>
              设置
            </button>
            {!desktop && !sessionExpired && (
              <button type="button" className="mini-btn" onClick={() => void client.disconnect()}>
                断开会话
              </button>
            )}
          </div>
        </header>
        {sessionExpired && (
          <div className="session-notice" role="status">
            <span>{expiredMessage}</span>
            {!desktop && <CopyCommandButton command="qbase ui" idleLabel="复制 qbase ui" />}
          </div>
        )}
        <main className="welcome-main">
          <Suspense fallback={<ModuleSkeleton preset="onboarding" label="正在加载引导页" />}>
            <OnboardingPanel client={client} mode="welcome" onCompleted={handleOnboardingCompleted} />
          </Suspense>
        </main>
      </div>
    );
  }

  return (
    <div className="desk">
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => useAppStore.getState().setDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside className={drawerOpen ? "sidebar open" : "sidebar"}>
        <div className={hideSidebarBrand ? "sidebar-inner sidebar-inner-compact-top" : "sidebar-inner"}>
          <div className="sidebar-top">
          <div className={hideSidebarBrand ? "brand-row brand-row-drawer-only" : "brand-row"}>
            {!hideSidebarBrand && (
              <div className="brand">
                <svg className="brand-mark" width="18" height="14" viewBox="3 5.5 18 14" fill="none" aria-hidden="true">
                  <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
                  <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
                  <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
                  <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
                </svg>
                <strong>qbase</strong>
              </div>
            )}
            <button
              type="button"
              className="drawer-close icon-btn"
              aria-label="关闭导航栏"
              onClick={() => useAppStore.getState().setDrawerOpen(false)}
            >
              ×
            </button>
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
                        <span className="switcher-item-meta">
                          {statusLabels[item.status]} · {item.writable ? "可写" : "只读"}
                          {item.warnings.length > 0 ? ` · ${item.warnings.map((w) => w.code).join(", ")}` : ""}
                        </span>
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
                  + 新建或接入知识库
                </button>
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

      <div className="workspace-pane">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="drawer-toggle mini-btn"
              aria-label="打开导航栏"
              aria-expanded={drawerOpen}
              onClick={() => useAppStore.getState().setDrawerOpen(true)}
            >
              ☰
            </button>
            <h1 className="topbar-title">{activeTitle}</h1>
            {guiUpdate.state === "available" && (
              <span className="update-hint" role="status">
                桌面端有新版本，运行 <code>qbase gui update</code> 更新
              </span>
            )}
          </div>
          <div className="topbar-actions">
            <span className="conn-pill">
              <span className={effectiveConnection === "已连接" ? "dot dot-ok" : "dot dot-warn"} />
              <span>
                {connectionLabel}
                {client.scope === "read" ? " · 只读" : ""}
              </span>
            </span>
            {degraded && !sessionExpired && (
              <>
                <span className="muted-copy">自动监视受限</span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => useAppStore.getState().requestResubscribe()}
                >
                  重新订阅
                </button>
              </>
            )}
            <button type="button" className="mini-btn" disabled={sessionExpired} onClick={refresh}>
              刷新
            </button>
          </div>
        </header>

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

        {sseLimited && !sessionExpired && (
          <div className="session-notice" role="status">
            <span>实时刷新已达标签页上限（最多 4 个），可手动刷新</span>
            <div className="action-row">
              <button
                type="button"
                className="mini-btn"
                onClick={() => useAppStore.getState().requestResubscribe()}
              >
                重试连接
              </button>
              <button type="button" className="mini-btn" onClick={refresh}>
                手动刷新
              </button>
            </div>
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

        <main className="content-region">
          {bootPending ? (
            <div className="tab-pane-scroll">
              <ModuleSkeleton preset="overview" label="正在读取知识库" />
            </div>
          ) : !vault ? (
            <div className="tab-pane-scroll">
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
              <div className="module-stack">
                <section className="card empty-card">
                  <h2>{vault.name}</h2>
                  <p className="muted-copy">当前状态：{statusLabels[vault.status]}，请检查仓库目录与登记信息。</p>
                </section>
              </div>
            </div>
          ) : (
            <KeepAliveTabs key={key} activeKey={routeNav} tabs={tabs} />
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
            <OnboardingPanel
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
