import type { Outcome } from "@qbase/core/daemon-protocol";
const errors: Record<string, string> = {
  LOCK_BUSY: "仓库忙，请稍后再试",
  BINARY_GUARD_BLOCKED: "检测到二进制或过大文件，请先用 qbase asset add 管理附件",
  VAULT_IDENTITY_UNAVAILABLE: "无法确认仓库身份，请检查目录",
  VAULT_IDENTITY_MISMATCH: "仓库已更换，请重新核对改动",
  BACKUP_TARGET_NOT_FOUND: "目标已移除，请重新选择",
  EXEC_FAILED: "执行失败，磁盘可能已变化，请核对历史和备份",
};
export function describe(result: Outcome) {
  if (result.outcome === "unknown") return "OUTCOME_UNKNOWN · 结果未知，请核对历史与备份后再操作";
  if (result.outcome === "failed") return result.code + " · " + (errors[result.code] ?? "操作失败，请刷新核对");
  const d = result.data;
  const summary =
    "created" in d
      ? (d.created ? "已创建快照 " + d.commit?.slice(0, 10) : "未创建新快照") + " · " + d.changedFiles + " 个文件"
      : "备份同步结果";
  const targets = "backups" in d ? d.backups : d.targets;
  return [
    (result.outcome === "partial_success" ? "部分操作失败 · " : "") + summary,
    ...targets.map((t) => t.name + " · " + t.detail),
    ...("warnings" in d ? d.warnings.map((w) => w.code + " · " + w.message) : []),
  ].join("\n");
}
