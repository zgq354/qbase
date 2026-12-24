import { SkeletonRows } from "../../components/ModuleSkeleton";
import { useState } from "react";
import type { Vault } from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { StableCopyLabel } from "../../components/StableCopyLabel";
import { toast } from "../../components/Toaster";
import { Tooltip } from "../../components/Tooltip";
import { useVaultSnapshotsQuery } from "../../data/queries";
import { formatRelativeTime } from "../../format";
import { useAppStore } from "../../store/app-store";

export type SnapshotsProps = {
  client: Client;
  vault: Vault;
  showHeader?: boolean;
};

export default function SnapshotsModule({ client, vault, showHeader = true }: SnapshotsProps) {
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const history = useVaultSnapshotsQuery(client, vault.vaultKey, !sessionExpired && client.isActive(), true);
  const [copiedCommit, setCopiedCommit] = useState("");

  function handleCopyCommit(commit: string) {
    if (!navigator.clipboard?.writeText) {
      toast.error("复制版本号失败");
      return;
    }
    navigator.clipboard.writeText(commit).then(
      () => {
        setCopiedCommit(commit);
        toast.success("已复制版本号");
        window.setTimeout(() => setCopiedCommit((cur) => (cur === commit ? "" : cur)), 1800);
      },
      () => {
        toast.error("复制版本号失败");
      },
    );
  }

  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>版本历史</h1>
          {history.data && <span className="muted-copy">共 {history.data.length} 条记录</span>}
        </div>
      )}

      <section className="card">
        <div className="card-head">
          <h2>最近版本</h2>
          {history.data && <span className="muted-copy">共 {history.data.length} 条</span>}
        </div>
        {history.error && (
          <div className="inline-alert">
            <span className="muted-copy">
              {history.data
                ? `无法刷新版本历史：${String(history.error)}（以下为上次读取结果，可能已过期）`
                : `无法读取版本历史：${String(history.error)}`}
            </span>
            <button type="button" className="mini-btn" onClick={() => void history.refetch()}>
              重试
            </button>
          </div>
        )}
        {history.data?.length ? (
          <div className="list-stack">
            {history.data.map((item) => (
              <div className="list-row" key={item.commit}>
                <Tooltip content={item.commit}>
                  <code className="commit-hash">{item.commit.slice(0, 8)}</code>
                </Tooltip>
                <div className="list-main">
                  <Tooltip content={item.message || "（无备注）"}>
                    <span className="list-title snapshot-msg">{item.message || "（无备注）"}</span>
                  </Tooltip>
                </div>
                <Tooltip content={new Date(item.date).toLocaleString()}>
                  <time className="muted-copy">{formatRelativeTime(item.date)}</time>
                </Tooltip>
                <Tooltip content={`复制完整版本号 ${item.commit}`}>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => handleCopyCommit(item.commit)}
                  >
                    <StableCopyLabel copied={copiedCommit === item.commit} idleLabel="复制版本号" />
                  </button>
                </Tooltip>
              </div>
            ))}
          </div>
        ) : history.data ? (
          <p className="muted-copy">暂无历史版本</p>
        ) : !history.error ? (
          <SkeletonRows layout="versions" label="正在加载版本历史" />
        ) : null}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>版本控制说明</h2>
        </div>
        <ol className="plain-list">
          <li>
            <strong>基础版本控制</strong>：本页提供日常够用的保存版本与历史浏览（后续将补充变更文件预览与单文件安全恢复）。
          </li>
          <li>
            <strong>进阶只读查看</strong>：底层兼容标准 Git 格式，如需逐行对比或按关键词检索历史改动，可使用任意 Git 工具或交由 AI 助手进行<strong>只读查看</strong>。
          </li>
          <li>
            <strong>操作边界提醒</strong>：进阶工具仅建议用于只读查看，请勿直接在库内切换分支、改写历史或绕过 qbase 手动提交，以免影响素材守卫或导致自动备份分叉。
          </li>
        </ol>
      </section>
    </div>
  );
}
