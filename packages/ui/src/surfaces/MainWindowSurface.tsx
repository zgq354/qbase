import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { decodeVaults, type GuiUpdate, type Outcome } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { useRead } from "../hooks";
import { describe } from "../result";
import type { WriteFeedback } from "../modules/OverviewHealthModule";

const OverviewHealthModule = lazy(() => import("../modules/OverviewHealthModule"));
const SnapshotsModule = lazy(() => import("../modules/SnapshotsModule"));
const BackupSyncModule = lazy(() => import("../modules/BackupSyncModule"));
const AssetsPlaceholderModule = lazy(() => import("../modules/AssetsPlaceholderModule"));
const IntegrationsPlaceholderModule = lazy(() => import("../modules/IntegrationsPlaceholderModule"));

type NavKey = "overview" | "assets" | "versions" | "backup" | "integrations";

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
  onOpenSettings: () => void;
};

export function MainWindowSurface({
  client,
  guiUpdate,
  desktop,
  sessionExpired,
  expiredMessage,
  onOpenSettings,
}: MainWindowSurfaceProps) {
  const [revision, bump] = useState(0);
  const refresh = () => {
    if (!sessionExpired && client.isActive()) bump((n) => n + 1);
  };
  const [subscription, restart] = useState(0);
  const [selected, select] = useState("");
  const [activeNav, setActiveNav] = useState<NavKey>("overview");
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connection, setConnection] = useState("连接中");
  const [degraded, degrade] = useState(false);
  const [feedbacks, setFeedbacks] = useState<Record<string, WriteFeedback | undefined>>({});
  const [pending, setPending] = useState("");
  const busy = useRef(false);
  const switcherRef = useRef<HTMLDivElement>(null);

  const list = useRead(client, "vaults", decodeVaults, revision);
  const vault = list.data?.find((v) => v.vaultKey === selected) ?? list.data?.[0];
  const key = vault?.status === "ready" ? vault.vaultKey : "";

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
    function queue() {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        bump((n) => n + 1);
      }, 180);
    }
    window.addEventListener("focus", queue, { signal: c.signal });
    void client.events(
      key,
      c.signal,
      (e) => {
        if (e.type === "ready") {
          setConnection("已连接");
          degrade(["disabled", "os_limit", "preempted"].includes(String(e.payload.watch)));
        }
        if (e.type === "watch.degraded") degrade(true);
        if (!e.vaultKey || e.vaultKey === key) queue();
      },
      () => setConnection("重新连接中"),
    );
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [client, key, subscription, sessionExpired]);

  async function submit(
    op: "snapshot" | "backup/sync",
    fingerprint: string,
    options: object,
  ): Promise<Outcome | undefined> {
    if (sessionExpired || !client.isActive() || busy.current || !key) return undefined;
    busy.current = true;
    setPending(key);
    try {
      const outcome = await client.write(key, op, fingerprint, options);
      const message = describe(outcome);
      setFeedbacks((prev) => ({ ...prev, [key]: { op, outcome, message } }));
      return outcome;
    } finally {
      busy.current = false;
      setPending("");
      refresh();
    }
  }

  function dismissFeedback() {
    if (!key) return;
    setFeedbacks((prev) => ({ ...prev, [key]: undefined }));
  }

  const activeTitle = navItems.find((n) => n.key === activeNav)?.label ?? "概览";
  const effectiveConnection = sessionExpired ? "已断开" : connection;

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
                <span className={vault?.status === "ready" ? "dot dot-ok" : "dot dot-warn"} />
                <span className="switcher-name">{vault ? vault.name : list.data ? "暂无知识库" : "正在读取…"}</span>
              </span>
              <span className="switcher-caret" aria-hidden="true">
                {switcherOpen ? "▴" : "▾"}
              </span>
            </button>

            {switcherOpen && (
              <div className="switcher-menu" role="listbox" aria-label="切换知识库">
                {list.data?.length ? (
                  list.data.map((item) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={item === vault}
                      className={item === vault ? "switcher-item active" : "switcher-item"}
                      key={item.vaultKey}
                      onClick={() => {
                        select(item.vaultKey);
                        setSwitcherOpen(false);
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
                  <div className="switcher-empty">{list.error ?? "暂无已登记知识库"}</div>
                )}
              </div>
            )}
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="主导航">
          {navItems.map((item) => (
            <button
              type="button"
              key={item.key}
              className={activeNav === item.key ? "nav-item active" : "nav-item"}
              aria-current={activeNav === item.key ? "page" : undefined}
              onClick={() => {
                setActiveNav(item.key);
                setDrawerOpen(false);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDrawerOpen(false);
              onOpenSettings();
            }}
          >
            设置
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

        <main className="content-scroll">
          {!vault ? (
            <div className="module-stack">
              <section className="card empty-card">
                <h2>{list.error ? "读取仓库失败" : list.data ? "暂无已登记知识库" : "正在读取知识库…"}</h2>
                <p className="muted-copy">
                  {list.error ?? (list.data ? "可通过引导窗口或命令行创建与接入本地知识库。" : "请稍候…")}
                </p>
              </section>
            </div>
          ) : !key ? (
            <div className="module-stack">
              <section className="card empty-card">
                <h2>{vault.name}</h2>
                <p className="muted-copy">当前状态：{statusLabels[vault.status]}，请检查仓库目录与登记信息。</p>
              </section>
            </div>
          ) : (
            <Suspense fallback={<div className="module-loading">正在加载模块…</div>}>
              {activeNav === "overview" && (
                <OverviewHealthModule
                  key={key}
                  client={client}
                  vault={vault}
                  revision={revision}
                  connection={effectiveConnection}
                  saving={pending === key}
                  feedback={feedbacks[vault.vaultKey]}
                  showHeader={false}
                  onDismissFeedback={dismissFeedback}
                  onRefresh={refresh}
                  onSubmit={submit}
                  onNavigateVersions={() => setActiveNav("versions")}
                  onNavigateBackupSync={() => setActiveNav("backup")}
                />
              )}
              {activeNav === "versions" && (
                <SnapshotsModule key={key} client={client} vault={vault} revision={revision} showHeader={false} />
              )}
              {activeNav === "backup" && (
                <BackupSyncModule
                  key={key}
                  client={client}
                  vault={vault}
                  revision={revision}
                  connection={effectiveConnection}
                  saving={pending === key}
                  feedback={feedbacks[vault.vaultKey]}
                  showHeader={false}
                  onDismissFeedback={dismissFeedback}
                  onSubmit={submit}
                />
              )}
              {activeNav === "assets" && <AssetsPlaceholderModule vaultName={vault.name} showHeader={false} />}
              {activeNav === "integrations" && (
                <IntegrationsPlaceholderModule vaultName={vault.name} showHeader={false} />
              )}
            </Suspense>
          )}
        </main>
      </div>
    </div>
  );
}
