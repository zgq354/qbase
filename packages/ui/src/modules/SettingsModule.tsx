import { useEffect, useState } from "react";
import type { GuiUpdate, UpdateCheckReport } from "@qbase/core/daemon-protocol";
import type { Client, DaemonHealth } from "../client";
import type { ThemeMode } from "../hooks";

export type SettingsProps = {
  client: Client;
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

export default function SettingsModule({ client, theme, onThemeChange, guiUpdate, desktop }: SettingsProps) {
  const [health, setHealth] = useState<{ data?: DaemonHealth; error?: string }>({});
  const [releaseExpanded, setReleaseExpanded] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [updateCheck, setUpdateCheck] = useState<{
    state: "idle" | "checking" | "done" | "error";
    report?: UpdateCheckReport;
    error?: string;
  }>({ state: "idle" });

  useEffect(() => {
    const controller = new AbortController();
    client.readHealth(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setHealth({ data });
      },
      (err) => {
        if (!controller.signal.aborted) setHealth({ error: String(err) });
      },
    );
    return () => controller.abort();
  }, [client]);

  function copyText(key: string, text: string) {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
      },
      () => {},
    );
  }

  async function handleCheckUpdates() {
    if (updateCheck.state === "checking") return;
    setUpdateCheck({ state: "checking" });
    try {
      const report = await client.checkUpdates(AbortSignal.timeout(15000));
      setUpdateCheck({ state: "done", report });
    } catch (err) {
      setUpdateCheck({ state: "error", error: String(err) });
    }
  }

  const info = health.data;
  const releaseId = info?.release_id ?? "";
  const isLongRelease = releaseId.length > 18;
  const hasCoreUpdate = updateCheck.state === "done" && Boolean(updateCheck.report?.needsUpdate);
  const hasGuiUpdate = guiUpdate.state === "available";

  return (
    <div className="module-stack">
      <div className="module-head">
        <div>
          <h1>设置</h1>
          <p className="muted-copy">{desktop ? "偏好设置、运行环境与版本更新" : "浏览器调试 · 偏好设置与运行环境"}</p>
        </div>
      </div>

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
        {!info ? (
          <p className="muted-copy">{health.error ?? "正在读取服务信息…"}</p>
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
                  <code title={releaseId}>{releaseExpanded ? releaseId : truncateId(releaseId)}</code>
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
                    {copiedKey === "release" ? "已复制" : "复制"}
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
            <p className="muted-copy">检查受管核心、桌面端与已安装 Skill 的版本状态</p>
          </div>
          <button type="button" disabled={updateCheck.state === "checking"} onClick={handleCheckUpdates}>
            {updateCheck.state === "checking" ? "检查中…" : "检查更新"}
          </button>
        </div>

        {updateCheck.state === "error" && (
          <div className="status-banner banner-error">
            <div className="banner-body">
              <strong className="banner-title">检查更新失败</strong>
              <div className="banner-detail">无法获取远端版本清单，请确认网络连接后重试。</div>
            </div>
          </div>
        )}

        {updateCheck.state === "done" && updateCheck.report && !hasCoreUpdate && !hasGuiUpdate && (
          <div className="status-banner banner-ok">
            <div className="banner-body">
              <strong className="banner-title">已是最新版本</strong>
              <div className="banner-detail">
                当前版本 {updateCheck.report.version}（{updateCheck.report.channel} 通道）
                {updateCheck.report.outdatedSkills.length > 0
                  ? ` · 检测到待同步 Skill：${updateCheck.report.outdatedSkills.join(", ")}`
                  : ""}
              </div>
            </div>
          </div>
        )}

        {(hasCoreUpdate || hasGuiUpdate) && (
          <div className="update-result-box">
            {hasCoreUpdate && updateCheck.report && (
              <div className="update-action-row">
                <div className="list-main">
                  <span className="list-title">
                    发现核心新版本：{updateCheck.report.available}
                  </span>
                  <span className="muted-copy">
                    当前 {updateCheck.report.version} · {updateCheck.report.channel} 通道
                    {updateCheck.report.outdatedSkills.length > 0
                      ? ` · 需同步 Skill：${updateCheck.report.outdatedSkills.join(", ")}`
                      : ""}
                  </span>
                </div>
                <div className="action-row">
                  <code>qbase update</code>
                  <button type="button" className="mini-btn" onClick={() => copyText("core", "qbase update")}>
                    {copiedKey === "core" ? "已复制" : "复制命令"}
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
                    {copiedKey === "gui" ? "已复制" : "复制命令"}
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
