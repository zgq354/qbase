import { useEffect, useState } from "react";
import type { GuiUpdate } from "@qbase/core/daemon-protocol";
import { useHostBridge, type AutostartStatus, type Client } from "../../platform/runtime";
import { StableCopyLabel } from "../../components/StableCopyLabel";
import { toast } from "../../components/Toaster";
import { Tooltip } from "../../components/Tooltip";
import { useUnregisterVault } from "../../data/useUnregisterVault";
import { useVaultsQuery, useDaemonHealthQuery, useUpdateCheckQuery } from "../../data/queries";
import type { ThemeMode } from "../../hooks";

export type SettingsProps = {
  client: Client;
  active: boolean;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  guiUpdate: GuiUpdate;
  desktop: boolean;
};

const themeOptions: Array<{ value: ThemeMode; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

function truncateId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

export default function SettingsModule({ client, active, theme, onThemeChange, guiUpdate, desktop }: SettingsProps) {
  const host = useHostBridge();
  const vaults = useVaultsQuery(client, active);
  const health = useDaemonHealthQuery(client, active);
  const unregister = useUnregisterVault(client, active, vaults.data, health.data);
  const updateCheck = useUpdateCheckQuery(client);
  const [releaseExpanded, setReleaseExpanded] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);

  useEffect(() => {
    if (!desktop || !host.autostart.supported) {
      setAutostart(null);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void host.autostart.getStatus().then((status) => {
        if (!cancelled) setAutostart(status);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [desktop, host]);

  async function handleToggleAutostart() {
    if (!active || !autostart?.supported || autostartBusy) return;
    const next = !(autostart.enabled || autostart.pending_approval);
    setAutostartBusy(true);
    try {
      const updated = await host.autostart.setEnabled(next);
      setAutostart(updated);
      if (updated.pending_approval) {
        toast.info(updated.reason || "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动");
      } else {
        toast.success(updated.enabled ? "已开启开机自动启动" : "已关闭开机自动启动");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(message || "切换开机自动启动失败");
    } finally {
      setAutostartBusy(false);
    }
  }

  function copyText(key: "release" | "core" | "gui", text: string) {
    if (!navigator.clipboard?.writeText) {
      toast.error("复制失败");
      return;
    }
    const successMessages = {
      release: "已复制 Release ID",
      core: "已复制命令",
      gui: "已复制命令",
    } as const;
    navigator.clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        toast.success(successMessages[key]);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
      },
      () => {
        toast.error("复制失败");
      },
    );
  }

  function handleCheckUpdates() {
    if (!active || !client.isActive() || updateCheck.isFetching) return;
    void updateCheck.refetch();
  }

  const info = health.data;
  const releaseId = info?.release_id ?? "";
  const isLongRelease = releaseId.length > 18;
  const updateReport = updateCheck.data;
  const hasCoreUpdate = !updateCheck.isError && Boolean(updateReport?.needsUpdate);
  // Ignore cached shell GUI hint if its channel disagrees with authenticated daemon health.
  const effectiveGuiUpdate: GuiUpdate =
    guiUpdate.channel && info?.channel && guiUpdate.channel !== info.channel
      ? { state: "unavailable" }
      : guiUpdate;
  const hasGuiUpdate = effectiveGuiUpdate.state === "available";
  const guiNotPublishedOnChannel = desktop && effectiveGuiUpdate.state === "not_published_on_channel";
  const guiCheckUnavailable = desktop && effectiveGuiUpdate.state === "unavailable";
  const guiChannelName = effectiveGuiUpdate.channel ?? info?.channel ?? "当前";
  const showAutostartRow = desktop && Boolean(autostart?.supported);

  return (
    <div className="module-stack">
      <div className="module-head">
        <div>
          <h1>设置</h1>
          <p className="muted-copy">{desktop ? "偏好设置、运行环境与版本更新" : "浏览器工作台 · 偏好设置与运行环境"}</p>
        </div>
      </div>

      <section className="card">
        <div className="card-head"><h2>已跟踪的知识库</h2></div>
        {vaults.error && (
          <div className="setting-row">
            <span className="muted-copy">无法读取知识库列表</span>
            <button type="button" className="mini-btn" disabled={!active || vaults.isFetching}
              onClick={() => void vaults.refetch()}>重试</button>
          </div>
        )}
        {vaults.data?.length === 0 && <p className="muted-copy">暂无已跟踪的知识库</p>}
        {vaults.data?.map(vault => (
          <div key={vault.vaultKey} className="setting-row">
            <div className="list-title">{vault.name} <span className="pill">
              {{ ready: "就绪", missing: "目录不可达", conflict: "配置冲突", unavailable: "暂不可用" }[vault.status]}
            </span></div>
            {unregister.allowed && (
              <button type="button" className="mini-btn" disabled={unregister.busy}
                onClick={() => void unregister.request(vault)}>
                {unregister.pendingKey === vault.vaultKey
                  ? <><span className="btn-spinner" aria-hidden="true" />取消中…</>
                  : "取消跟踪"}
              </button>
            )}
          </div>
        ))}
      </section>

      {showAutostartRow && autostart && (
        <section className="card">
          <div className="card-head">
            <h2>通用</h2>
          </div>
          <div className="setting-row">
            <div>
              <div className="list-title">开机自动启动</div>
              <p className="muted-copy">登录系统后自动静默驻留托盘并按需拉起后台服务。</p>
              {autostart.reason && <p className="muted-copy">{autostart.reason}</p>}
            </div>
            <Tooltip
              content={
                autostart.pending_approval
                  ? "等待系统批准，点击可取消开机自动启动"
                  : autostart.reason && !autostart.enabled
                    ? autostart.reason
                    : autostart.enabled
                      ? "点击关闭开机自动启动"
                      : "点击开启开机自动启动"
              }
            >
              <button
                type="button"
                role="switch"
                aria-checked={autostart.enabled}
                aria-label="开机自动启动"
                className={autostart.enabled ? "switch-btn checked" : "switch-btn"}
                disabled={
                  !active ||
                  autostartBusy ||
                  (Boolean(autostart.reason) && !autostart.enabled && !autostart.pending_approval)
                }
                onClick={() => void handleToggleAutostart()}
              >
                <span className="switch-thumb" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <h2>外观</h2>
        </div>
        <div className="setting-row">
          <div>
            <div className="list-title">界面主题</div>
            <p className="muted-copy">在主窗口与设置窗口之间自动同步。</p>
          </div>
          <div className="segmented" role="radiogroup" aria-label="界面主题">
            {themeOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={theme === opt.value}
                className={theme === opt.value ? "seg-btn active" : "seg-btn"}
                onClick={() => onThemeChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>运行状态与版本</h2>
          <span className="pill">{client.scope === "read_write" ? "可读写会话" : "只读会话"}</span>
        </div>
        {health.error && (
          <div className="inline-alert">
            <span className="muted-copy">
              {info
                ? `无法刷新服务信息：${String(health.error)}（以下为上次读取结果）`
                : `无法读取服务信息：${String(health.error)}`}
            </span>
            <button type="button" className="mini-btn" onClick={() => void health.refetch()}>
              重试
            </button>
          </div>
        )}
        {!info ? (
          !health.error ? <p className="muted-copy">正在读取服务信息…</p> : null
        ) : (
          <dl className="kv-grid">
            <dt>Daemon 版本</dt>
            <dd>{info.daemon_version ?? "—"}</dd>
            <dt>UI 版本</dt>
            <dd>{info.ui_version ?? "—"}</dd>
            <dt>更新通道</dt>
            <dd>{info.channel ?? "—"}</dd>
            <dt>Release ID</dt>
            <dd>
              {releaseId ? (
                <div className="release-id-row">
                  <Tooltip content={isLongRelease && !releaseExpanded ? releaseId : undefined}>
                    <code>{releaseExpanded ? releaseId : truncateId(releaseId)}</code>
                  </Tooltip>
                  {isLongRelease && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => setReleaseExpanded((v) => !v)}
                    >
                      {releaseExpanded ? "收起" : "展开"}
                    </button>
                  )}
                  <button type="button" className="mini-btn" onClick={() => copyText("release", releaseId)}>
                    <StableCopyLabel copied={copiedKey === "release"} idleLabel="复制" />
                  </button>
                </div>
              ) : (
                "—"
              )}
            </dd>
            <dt>服务进程</dt>
            <dd>{info.pid ? `PID ${info.pid}` : "—"}</dd>
            <dt>宿主模式</dt>
            <dd>{desktop ? "桌面壳（Tauri）" : "浏览器（Loopback Web）"}</dd>
          </dl>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>关于与更新</h2>
            <p className="muted-copy">检查本地服务、桌面端与已安装 Skill 的版本状态</p>
          </div>
          <button type="button" disabled={!active || updateCheck.isFetching} onClick={handleCheckUpdates}>
            {updateCheck.isFetching ? "检查中…" : "检查更新"}
          </button>
        </div>

        {updateCheck.isError && (
          <div className="status-banner banner-error">
            <div className="banner-body">
              <strong className="banner-title">检查更新失败</strong>
              <div className="banner-detail">无法获取远端版本清单，请确认网络连接后重试。</div>
            </div>
          </div>
        )}

        {!updateCheck.isError && updateReport && !hasCoreUpdate && !hasGuiUpdate && (
          <div className="status-banner banner-ok">
            <div className="banner-body">
              <strong className="banner-title">
                {guiNotPublishedOnChannel || guiCheckUnavailable ? "核心与界面已是最新版本" : "已是最新版本"}
              </strong>
              <div className="banner-detail">
                当前版本 {updateReport.version}（{updateReport.channel} 通道）
                {updateReport.outdatedSkills.length > 0
                  ? ` · 检测到待同步 Skill：${updateReport.outdatedSkills.join(", ")}`
                  : ""}
              </div>
            </div>
          </div>
        )}

        {guiNotPublishedOnChannel && (
          <div className="status-banner" role="status">
            <div className="banner-body">
              <strong className="banner-title">桌面壳以兼容模式运行</strong>
              <div className="banner-detail">
                当前位于 {guiChannelName} 通道，桌面壳暂未在该通道发布更新，现有桌面壳可继续正常使用。
              </div>
            </div>
          </div>
        )}

        {guiCheckUnavailable && (
          <div className="status-banner" role="status">
            <div className="banner-body">
              <strong className="banner-title">暂时无法检查桌面壳更新</strong>
              <div className="banner-detail">
                无法获取当前通道的桌面壳版本信息，请确认网络连接后稍后重试。
              </div>
            </div>
          </div>
        )}

        {(hasCoreUpdate || hasGuiUpdate) && (
          <div className="update-result-box">
            {hasCoreUpdate && updateReport && (
              <div className="update-action-row">
                <div className="list-main">
                  <span className="list-title">
                    发现核心新版本：{updateReport.available}
                  </span>
                  <span className="muted-copy">
                    当前 {updateReport.version} · {updateReport.channel} 通道
                    {updateReport.outdatedSkills.length > 0
                      ? ` · 需同步 Skill：${updateReport.outdatedSkills.join(", ")}`
                      : ""}
                  </span>
                </div>
                <div className="action-row">
                  <code>qbase update</code>
                  <button type="button" className="mini-btn" onClick={() => copyText("core", "qbase update")}>
                    <StableCopyLabel copied={copiedKey === "core"} idleLabel="复制命令" />
                  </button>
                </div>
              </div>
            )}
            {hasGuiUpdate && (
              <div className="update-action-row">
                <div className="list-main">
                  <span className="list-title">桌面端外壳有新版本</span>
                  <span className="muted-copy">将自动完成校验与原子替换</span>
                </div>
                <div className="action-row">
                  <code>qbase gui update</code>
                  <button type="button" className="mini-btn" onClick={() => copyText("gui", "qbase gui update")}>
                    <StableCopyLabel copied={copiedKey === "gui"} idleLabel="复制命令" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <p className="muted-copy">
          qbase 桌面壳仅为可选视图层。即使关闭或卸载桌面端，本地知识库文件、版本历史与 CLI 仍完全独立可用。
        </p>
      </section>
    </div>
  );
}
