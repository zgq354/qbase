import { useRef, useState } from "react";
import type { VaultSummary } from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { CopyTextButton } from "../../components/CopyTextButton";
import { Dialog, DialogBody, DialogHeader } from "../../components/Dialog";
import { toast } from "../../components/Toaster";
import { useOpenVaultMutation, useRegisterObsidianMutation } from "../../data/queries";

type Props = {
  client: Client;
  vaultKey: string;
  summary: VaultSummary;
  canOpen: boolean;
  label: string;
  className: string;
};

export function ObsidianRegisterButton({ client, vaultKey, summary, canOpen, label, className }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"manual" | "running" | null>(null);
  const [stillRunning, setStillRunning] = useState(false);
  const { supported, mutation, busy } = useRegisterObsidianMutation(client, vaultKey);
  const folder = useOpenVaultMutation(client, vaultKey);
  const automatic = mode === "running" && supported && canOpen;

  async function register(retry: boolean) {
    setStillRunning(false);
    if (!supported || !canOpen) {
      setMode("manual");
      return;
    }
    try {
      const result = await mutation.mutateAsync();
      if (result.status === "obsidian_running") {
        if (retry) setStillRunning(true);
        else setMode("running");
        return;
      }
      setMode(null);
      if (result.opened) toast.success("已添加到 Obsidian 并打开");
      else toast.warning("已添加到 Obsidian，请手动打开应用。");
    } catch {
      setMode("manual");
      toast.error("未能自动添加到 Obsidian，请手动打开。");
    }
  }

  return (
    <>
      <button ref={trigger} type="button" className={className} disabled={busy} aria-busy={busy}
        onClick={() => void register(false)}>
        {busy ? "正在添加…" : label}
      </button>
      {mode && (
        <Dialog open onOpenChange={next => { if (!next) setMode(null); }} returnFocusTo={trigger} className="obsidian-register">
          <DialogHeader title="添加到 Obsidian"
            {...(automatic ? { description: "检测到 Obsidian 正在运行，直接写入配置会被其内存状态覆盖。" } : {})} />
          <DialogBody>
            {automatic && (
              <section className="obsidian-option recommended">
                <h3>方式一 · 退出后一键添加（推荐）</h3>
                <p>退出 Obsidian 后点击下方按钮，<wbr />自动登记并打开当前知识库</p>
                <button type="button" className="mini-btn btn-primary" disabled={busy} aria-busy={busy}
                  onClick={() => void register(true)}>
                  {busy ? "正在添加…" : "已退出，立即添加"}
                </button>
                {stillRunning && <p role="status">仍检测到 Obsidian 正在运行，请完全退出后重试</p>}
              </section>
            )}
            <section className="obsidian-option">
              <h3>{automatic ? "方式二 · 不退出，在 Obsidian 中手动打开" : "在 Obsidian 中手动打开"}</h3>
              <p>点击左下角「仓库切换器 → 管理仓库 → <wbr />打开本地仓库」，选择目录：</p>
              <code>{summary.displayPath}</code>
              <div className="action-row">
                <CopyTextButton text={summary.canonicalPath ?? summary.displayPath} label="复制路径" />
                {canOpen && (
                  <button type="button" className="mini-btn" disabled={folder.isPending}
                    onClick={() => folder.mutate("folder", { onError: () => toast.error("无法打开文件夹") })}>
                    {summary.platform === "darwin" ? "在访达中定位" : "打开文件夹"}
                  </button>
                )}
              </div>
            </section>
          </DialogBody>
        </Dialog>
      )}
    </>
  );
}
