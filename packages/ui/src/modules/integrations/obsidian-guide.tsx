import type { VaultSummary } from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { CopyTextButton } from "../../components/CopyTextButton";
import { toast } from "../../components/Toaster";
import { useOpenVaultMutation, useRegisterObsidianMutation } from "../../data/queries";

export function ObsidianGuide({ client, vaultKey, summary, canOpen, checklist = false }: {
  client: Client;
  vaultKey: string;
  summary: VaultSummary;
  canOpen: boolean;
  checklist?: boolean;
}) {
  const { supported, mutation } = useRegisterObsidianMutation(client, vaultKey);
  const folder = useOpenVaultMutation(client, vaultKey);
  const running = mutation.data?.status === "obsidian_running";
  const automatic = supported && canOpen;
  async function register() {
    try {
      const result = await mutation.mutateAsync();
      if (result.status !== "obsidian_running" && !result.opened) {
        toast.warning("已添加到 Obsidian，请手动打开应用。");
      }
    } catch {
      // The manual path remains available when the service cannot safely write.
    }
  }
  const manual = !automatic || running || mutation.isError;
  return (
    <div className={checklist && manual ? "obsidian-guide-inline starter-manual" : "obsidian-guide-inline"}>
      {running && <p role="status">Obsidian 正在运行。请退出应用后重试，或直接在应用中手动添加。</p>}
      {mutation.isError && <p role="alert">未能添加到 Obsidian，请重试或手动添加。</p>}
      {automatic && (
        <div className="action-row">
          <button type="button" className={checklist ? "mini-btn" : "mini-btn btn-primary"} disabled={mutation.isPending}
            aria-busy={mutation.isPending} onClick={() => void register()}>
            {mutation.isPending ? "正在添加…" : running ? "已关闭 Obsidian，重新添加并打开" : checklist ? "添加并打开" : "一键添加到 Obsidian 并打开"}
          </button>
        </div>
      )}
      {manual && (
        <>
          <p>打开 Obsidian，点击左下角「仓库切换器 → 管理仓库 → 打开本地仓库」，选择目录 <code>{summary.displayPath}</code></p>
          <div className="action-row">
            <CopyTextButton text={summary.canonicalPath ?? summary.displayPath} label="复制路径" />
            {canOpen && (
              <button type="button" className="mini-btn" disabled={folder.isPending}
                onClick={() => folder.mutate("folder", { onError: () => toast.error("无法打开文件夹") })}>
                打开文件夹
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
