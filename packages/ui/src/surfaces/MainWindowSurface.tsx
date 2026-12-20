import { lazy, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { GuiUpdate, Outcome } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { KeepAliveTabs, type KeepAliveTab } from "../components/KeepAliveTabs";
import {
  invalidateAllOperational,
  invalidateForDaemonEvent,
  invalidateVaultOperational,
  useVaultWriteMutation,
  useVaultsQuery,
} from "../data/queries";
import { describe } from "../result";
import type { WriteFeedback } from "../modules/OverviewHealthModule";

const OverviewHealthModule = lazy(() => import("../modules/OverviewHealthModule"));
const SnapshotsModule = lazy(() => import("../modules/SnapshotsModule"));
const BackupSyncModule = lazy(() => import("../modules/BackupSyncModule"));
const AssetsPlaceholderModule = lazy(() => import("../modules/AssetsPlaceholderModule"));
const IntegrationsPlaceholderModule = lazy(() => import("../modules/IntegrationsPlaceholderModule"));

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
  sessionExpired: boolean;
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
  sessionExpired,
  expiredMessage,
  routeVaultKey,
  routeNav,
  onNavigate,
  onOpenSettings,
}: MainWindowSurfaceProps) {
  const queryClient = useQueryClient();
  const [subscription, restart] = useState(0);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connection, setConnection] = useState("连接中");
  const [degraded, degrade] = useState(false);
  const [feedbacks, setFeedbacks] = useState<Record<string, WriteFeedback | undefined>>({});
  const [pending, setPending] = useState("");
  const busy = useRef(false);
  const switcherRef = useRef<HTMLDivElement>(null);

  const activeSession = !sessionExpired && client.isActive();
  const list = useVaultsQuery(client, activeSession);
  const writeMutation = useVaultWriteMutation(client);

  const vault = list.data?.find((v) => v.vaultKey === routeVaultKey) ?? list.data?.[0];
  const key = vault?.status === "ready" ? vault.vaultKey : "";

  useEffect(() => {
    if (vault && routeVaultKey !== vault.vaultKey) {
      onNavigate(vault.vaultKey, routeNav, true);
    }
  }, [vault, routeVaultKey, routeNav, onNavigate]);

  const refresh = () => {
    if (!sessionExpired && client.isActive()) {
      invalidateAllOperational(queryClient, key);
    }
  };

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  useEffect(() => {
    if (!switcherOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSwitcherOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [switcherOpen]);

  useEffect(() => {
    if (sessionExpired) return;
    const c = new AbortController();
    let timer: number | undefined;
    let pendingEvent: Parameters<typeof invalidateForDaemonEvent>[1] | null = null;
    let pendingFull = false;

    function flush() {
      timer = undefined;
      if (!client.isActive()) return;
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

    let connectedOnce = false;
    const onFocus = () => queue();
    window.addEventListener("focus", onFocus, { signal: c.signal });
    void client.events(
      key,
      c.signal,
      (e) => {
        if (e.type === "ready") {
          setConnection("已连接");
          degrade(["disabled", "os_limit", "preempted"].includes(String(e.payload.watch)));
          if (connectedOnce) queue();
          connectedOnce = true;
          return;
        }
        if (e.type === "watch.degraded") degrade(true);
        if (!e.vaultKey || e.vaultKey === key) queue(e);
      },
      () => setConnection("重新连接中"),
    );
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [client, key, subscription, sessionExpired, queryClient]);

  async function submit(
    op: "snapshot" | "backup/sync",
    fingerprint: string,
    options: object,
  ): Promise<Outcome | undefined> {
    if (sessionExpired || !client.isActive() || busy.current || !key) return undefined;
    busy.current = true;
    setPending(key);
    try {
      const outcome = await writeMutation.mutateAsync({ vaultKey: key, op, fingerprint, options });
      const message = describe(outcome);
      setFeedbacks((prev) => ({ ...prev, [key]: { op, outcome, message } }));
      return outcome;
    } finally {
      busy.current = false;
      setPending("");
      if (!sessionExpired && client.isActive()) {
        invalidateVaultOperational(queryClient, key);
      }
    }
  }

  function dismissFeedback() {
    if (!key) return;
    setFeedbacks((prev) => ({ ...prev, [key]: undefined }));
  }

  const activeTitle = navItems.find((n) => n.key === routeNav)?.label ?? "概览";
  const effectiveConnection = sessionExpired ? "已断开" : connection;
  const activeVaultFeedback = vault ? feedbacks[vault.vaultKey] : undefined;

  const tabs = useMemo<ReadonlyArray<KeepAliveTab<NavKey>>>(() => {
    if (!vault || !key) return [];
    return [
      {
        key: "overview",
        render: () => (
          <OverviewHealthModule
            client={client}
            vault={vault}
            active={activeSession}
            connection={effectiveConnection}
            saving={pending === key}
            feedback={activeVaultFeedback}
            showHeader={false}
            onDismissFeedback={dismissFeedback}
            onRefresh={refresh}
            onSubmit={submit}
            onNavigateVersions={() => onNavigate(vault.vaultKey, "versions")}
            onNavigateBackupSync={() => onNavigate(vault.vaultKey, "backup")}
          />
        ),
      },
      {
        key: "assets",
        render: () => <AssetsPlaceholderModule vaultName={vault.name} showHeader={false} />,
      },
      {
        key: "versions",
        render: () => <SnapshotsModule client={client} vault={vault} active={activeSession} showHeader={false} />,
      },
      {
        key: "backup",
        render: () => (
          <BackupSyncModule
            client={client}
            vault={vault}
            active={activeSession}
            connection={effectiveConnection}
            saving={pending === key}
            feedback={activeVaultFeedback}
            showHeader={false}
            onDismissFeedback={dismissFeedback}
            onSubmit={submit}
          />
        ),
      },
      {
        key: "integrations",
        render: () => <IntegrationsPlaceholderModule vaultName={vault.name} showHeader={false} />,
      },
    ];
  }, [vault, key, client, activeSession, effectiveConnection, pending, activeVaultFeedback, onNavigate]);

  return (
    <div className="desk">
      {drawerOpen && <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />}
      <aside className={drawerOpen ? "sidebar open" : "sidebar"}>
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand">
              <strong>qbase</strong>
            </div>
            <button
              type="button"
              className="drawer-close icon-btn"
              aria-label="关闭导航栏"
              onClick={() => setDrawerOpen(false)}
            >
              ×
            </button>
          </div>

          <div className="vault-switcher" ref={switcherRef}>
            <button
              type="button"
              className="switcher-trigger"
              aria-expanded={switcherOpen}
              aria-haspopup="listbox"
              onClick={() => setSwitcherOpen((open) => !open)}
            >
              <span className="switcher-info">
                <span className="switcher-name">
                  {vault?.name ?? (list.data ? "未登记知识库" : "正在读取…")}
                </span>
                {vault && (
                  <span className="switcher-meta">
                    <span className={vault.status === "ready" ? "dot dot-ok" : "dot dot-warn"} />
                    {statusLabels[vault.status]}
                  </span>
                )}
              </span>
              <span className="switcher-caret" aria-hidden="true">
                ▾
              </span>
            </button>

            {switcherOpen && (
              <div className="switcher-popover" role="listbox" aria-label="切换知识库">
                {list.data?.length ? (
                  list.data.map((item) => (
                    <button
                      key={item.vaultKey}
                      type="button"
                      role="option"
                      aria-selected={item.vaultKey === vault?.vaultKey}
                      className={item.vaultKey === vault?.vaultKey ? "switcher-option active" : "switcher-option"}
                      onClick={() => {
                        onNavigate(item.vaultKey, routeNav);
                        setSwitcherOpen(false);
                        setDrawerOpen(false);
                      }}
                    >
                      <span className={item.status === "ready" ? "dot dot-ok" : "dot dot-warn"} />
                      <span className="switcher-option-name">{item.name}</span>
                      <span className="switcher-option-status">{statusLabels[item.status]}</span>
                    </button>
                  ))
                ) : (
                  <div className="switcher-empty">{list.error ? String(list.error) : "暂无已登记知识库"}</div>
                )}
              </div>
            )}
          </div>

          <nav className="sidebar-nav" aria-label="主导航">
            {navItems.map((item) => (
              <button
                key={item.key}
                type="button"
                aria-current={routeNav === item.key ? "page" : undefined}
                className={routeNav === item.key ? "nav-item active" : "nav-item"}
                onClick={() => {
                  onNavigate(vault?.vaultKey ?? "", item.key);
                  setDrawerOpen(false);
                }}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDrawerOpen(false);
              onOpenSettings();
            }}
          >
            <span>设置</span>
          </button>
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
              onClick={() => setDrawerOpen(true)}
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
                {effectiveConnection}
                {client.scope === "read" ? " · 只读" : ""}
              </span>
            </span>
            {degraded && !sessionExpired && (
              <>
                <span className="muted-copy">自动监视受限</span>
                <button type="button" className="mini-btn" onClick={() => restart((n) => n + 1)}>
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
              <button type="button" className="mini-btn" onClick={() => window.location.reload()}>
                重新加载
              </button>
            )}
          </div>
        )}

        <main className="content-region">
          {!vault ? (
            <div className="tab-pane-scroll">
              <div className="module-stack">
                <section className="card empty-card">
                  <h2>{list.error ? "读取仓库失败" : list.data ? "暂无已登记知识库" : "正在读取知识库…"}</h2>
                  <p className="muted-copy">
                    {list.error ? String(list.error) : list.data ? "可通过引导窗口或命令行创建与接入本地知识库。" : "请稍候…"}
                  </p>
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
    </div>
  );
}
