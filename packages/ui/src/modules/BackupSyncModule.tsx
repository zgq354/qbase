import { useState } from "react";
import type { Outcome, Vault } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { useOpenBackupDirMutation, useVaultBackupsQuery, useVaultStatusQuery } from "../data/queries";
import { compactPath, formatBytes, formatRelativeTime } from "../format";
import { useAppStore } from "../store/app-store";

export type BackupSyncProps = {
  client: Client;
  vault: Vault;
  showHeader?: boolean;
  onSubmit: (op: "snapshot" | "backup/sync", fingerprint: string, options: object) => Promise<Outcome | undefined>;
};

export default function BackupSyncModule({
  client,
  vault,
  showHeader = true,
  onSubmit,
}: BackupSyncProps) {
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => (s.sessionExpired ? "已断开" : s.connection));
  const saving = useAppStore((s) => s.pendingVaultKey === vault.vaultKey);
  const feedback = useAppStore((s) => s.feedbacksByVault[vault.vaultKey]);

  const active = !sessionExpired && client.isActive();
  const status = useVaultStatusQuery(client, vault.vaultKey, active);
  const backups = useVaultBackupsQuery(client, vault.vaultKey, active);
  const openDirMutation = useOpenBackupDirMutation(client, vault.vaultKey);
  const [dirFeedback, setDirFeedback] = useState<{ target: string; text: string } | null>(null);

  function onDismissFeedback() {
    useAppStore.getState().dismissVaultFeedback(vault.vaultKey);
  }

  const fp = status.data?.vaultFingerprint;
  const statusError = status.error ? String(status.error) : "";
  const backupsError = backups.error ? String(backups.error) : "";
  const isWritable =
    client.scope === "read_write" &&
    vault.writable &&
    connection === "已连接" &&
    !statusError &&
    !!fp &&
    fp === vault.vaultFingerprint;
  const items = backups.data ?? [];
  const onlineCount = items.filter((b) => b.online).length;

  async function handleOpenDir(targetName: string) {
    try {
      await openDirMutation.mutateAsync(targetName);
      setDirFeedback({ target: targetName, text: "已打开目录" });
      window.setTimeout(() => setDirFeedback((cur) => (cur?.target === targetName ? null : cur)), 2000);
    } catch {
      setDirFeedback({ target: targetName, text: "目录不可用或无法打开" });
      window.setTimeout(() => setDirFeedback((cur) => (cur?.target === targetName ? null : cur)), 2600);
    }
  }

  function handleCopyPath(targetName: string, displayPath: string) {
    navigator.clipboard?.writeText(displayPath).then(
      () => {
        setDirFeedback({ target: targetName, text: "已复制路径" });
        window.setTimeout(() => setDirFeedback((cur) => (cur?.target === targetName ? null : cur)), 1800);
      },
      () => {},
    );
  }

  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>备份与同步</h1>
        </div>
      )}

      {feedback && feedback.op === "backup/sync" && (
        <output
          className={
            feedback.outcome.outcome === "succeeded"
              ? "status-banner banner-ok"
              : feedback.outcome.outcome === "failed"
                ? "status-banner banner-error"
                : "status-banner banner-warn"
          }
          aria-live="polite"
        >
          <div className="banner-body">
            <strong className="banner-title">
              {feedback.outcome.outcome === "succeeded"
                ? "备份已完成"
                : feedback.outcome.outcome === "partial_success"
                  ? "部分备份目标失败"
                  : "备份失败"}
            </strong>
            <div className="banner-detail">{feedback.message}</div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭提示" onClick={onDismissFeedback}>
            ×
          </button>
        </output>
      )}

      <section className="card">
        <div className="card-head">
          <div>
            <h2>本地镜像备份</h2>
            <p className="muted-copy">
              {backupsError
                ? backups.data
                  ? `上次读取共 ${items.length} 个目标（刷新失败，可能已过期）`
                  : "读取备份目标失败"
                : backups.data
                  ? `共 ${items.length} 个目标 · 当前 ${onlineCount} 个在线`
                  : "正在读取备份目标…"}
            </p>
          </div>
          {isWritable && items.length > 0 && (
            <button
              type="button"
              className="primary"
              disabled={saving || onlineCount === 0}
              onClick={() => fp && onSubmit("backup/sync", fp, {})}
            >
              {saving ? "备份中…" : items.length === 1 ? "立即备份" : "全部备份"}
            </button>
          )}
        </div>

        {backupsError && (
          <div className="inline-alert">
            <span className="muted-copy">
              {backups.data
                ? `无法刷新备份目标：${backupsError}（以下为上次读取结果，可能已过期）`
                : `无法读取备份目标：${backupsError}`}
            </span>
            <button type="button" className="mini-btn" onClick={() => void backups.refetch()}>
              重试
            </button>
          </div>
        )}

        {!backups.data ? (
          !backupsError ? (
            <div className="skeleton-stack" aria-busy="true">
              <div className="skeleton-bar narrow" />
              <div className="skeleton-bar wide" />
            </div>
          ) : null
        ) : items.length === 0 ? (
          <p className="muted-copy">
            尚未配置本地备份目标。可通过命令行添加本地目录或外接硬盘（D4b 将支持桌面端可视化配置）。
          </p>
        ) : (
          <>
            <div className="backup-subcard-list">
              {items.map((b) => {
                const st = b.stats;
                const canOpen = isWritable && b.online && Boolean(st?.initialized);
                const rowNotice = dirFeedback?.target === b.name ? dirFeedback.text : "";
                return (
                  <div className="backup-subcard" key={b.name}>
                    <div className="backup-flat-head">
                      <div className="summary-strip">
                        <span className={b.online ? "dot dot-ok" : "dot dot-warn"} />
                        <span className="list-title">{b.name}</span>
                        {b.isDefault && <span className="pill pill-subtle">默认</span>}
                        <span className="muted-copy">
                          {b.autoOnSnapshot ? "保存版本后自动备份" : "仅手动备份"}
                        </span>
                      </div>
                      <div className="action-row">
                        {rowNotice && <span className="muted-copy">{rowNotice}</span>}
                        {canOpen && (
                          <button type="button" className="mini-btn" onClick={() => handleOpenDir(b.name)}>
                            打开目录
                          </button>
                        )}
                        {isWritable && items.length > 1 && (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={saving || !b.online}
                            onClick={() => fp && onSubmit("backup/sync", fp, { targetName: b.name })}
                          >
                            立即备份
                          </button>
                        )}
                      </div>
                    </div>

                    {b.displayPath && (
                      <div className="backup-path-box">
                        <span className="path-label">保存位置</span>
                        {canOpen ? (
                          <button
                            type="button"
                            className="path-btn"
                            title={`${b.displayPath}（点击打开目录）`}
                            onClick={() => handleOpenDir(b.name)}
                          >
                            <code>{compactPath(b.displayPath)}</code>
                          </button>
                        ) : (
                          <code className="path-text" title={b.displayPath}>
                            {compactPath(b.displayPath)}
                          </code>
                        )}
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => handleCopyPath(b.name, b.displayPath!)}
                        >
                          复制
                        </button>
                      </div>
                    )}

                    {!b.online ? (
                      <p className="muted-copy">目标离线，接入存储设备后即可恢复备份。</p>
                    ) : !st || !st.initialized ? (
                      <p className="muted-copy">目标在线，尚未执行首次备份。</p>
                    ) : (
                      <>
                        <div className="backup-split-grid">
                          <div className="backup-split-col subcard-split">
                            <span className="split-title">版本历史</span>
                            <div className="split-stat">
                              <strong>{formatBytes(st.repoBytes)}</strong>
                              <span className="muted-copy">
                                {st.snapshotCount ?? "—"} 个版本 · {st.noteFileCount ?? "—"} 份文档
                              </span>
                            </div>
                          </div>
                          <div className="backup-split-col subcard-split">
                            <span className="split-title">素材库</span>
                            <div className="split-stat">
                              <strong>{formatBytes(st.blobBytes)}</strong>
                              <span className="muted-copy">
                                {st.blobCount !== null ? `${st.blobCount} 个素材文件` : "文件数统计超限"}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div className="backup-card-foot muted-copy">
                          <span>
                            最近备份：{st.truncated ? "统计超限" : formatRelativeTime(st.lastBackupAt)}
                          </span>
                          <span>总占用：{formatBytes(st.totalBytes)}</span>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>

            {!isWritable && (
              <div className="readonly-note">
                {connection !== "已连接"
                  ? "服务连接中断，正在重新连接…"
                  : statusError
                    ? `工作区状态刷新失败：${statusError}，请稍后重试刷新。`
                    : "当前为只读模式，请在桌面端触发备份或直接打开本地目录。"}
              </div>
            )}
          </>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>备份内容说明</h2>
        </div>
        <ol className="plain-list">
          <li>
            <strong>工作区笔记与版本历史</strong>：保存全部 Markdown 文档、目录结构与历史版本，可独立还原。
          </li>
          <li>
            <strong>素材库大文件</strong>：只增不删地镜像图片、PDF、音视频等已入库素材，防止误删丢失。
          </li>
        </ol>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>跨设备同步</h2>
          <span className="pill">规划中</span>
        </div>
        <p className="muted-copy">将支持基于版本与素材对象的多设备增量同步。</p>
      </section>
    </div>
  );
}
