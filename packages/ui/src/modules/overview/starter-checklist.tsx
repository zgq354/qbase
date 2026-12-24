import { useRef, type RefObject } from "react";
import type { IntegrationsStatus, VaultSummary } from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { CopyTextButton } from "../../components/CopyTextButton";
import { toast } from "../../components/Toaster";
import { useInstallSkillMutation, useOpenVaultMutation } from "../../data/queries";
import { useAppStore } from "../../store/app-store";
import { AI_STARTER_PROMPT, resolveStarterAction } from "../integrations/integration-clients";
import { ObsidianGuide } from "../integrations/obsidian-guide";

type Props = {
  client: Client;
  vaultKey: string;
  summary: VaultSummary;
  integrations: IntegrationsStatus | undefined;
  canOpen: boolean;
  detectionFailed: boolean;
  obsidianStep: RefObject<HTMLDivElement | null>;
  onNavigateIntegrations: (() => void) | undefined;
};

export function StarterChecklist({
  client, vaultKey, summary, integrations, canOpen, onNavigateIntegrations, detectionFailed, obsidianStep,
}: Props) {
  const install = useInstallSkillMutation(client, vaultKey);
  const open = useOpenVaultMutation(client, vaultKey);
  const preferred = useAppStore(s => s.preferredAiLauncher);
  const started = useAppStore(s => s.aiStartedByVault[vaultKey]);
  const markStarted = () => useAppStore.getState().markVaultAiStarted(vaultKey);
  const dismiss = () => useAppStore.getState().dismissVaultHandoff(vaultKey);
  const action = integrations && resolveStarterAction(integrations, preferred);
  const needsObsidian = summary.obsidian.state === "installed_unregistered";
  const offeredObsidian = useRef(needsObsidian);
  const complete = started && !needsObsidian;

  function assistantActions() {
    if (!action) return <p className="muted-copy">{detectionFailed ? "请重试上方的应用接入检测。" : "正在检测 AI 助手…"}</p>;
    switch (action.kind) {
      case "install":
        return (
          <button type="button" className="mini-btn btn-primary" disabled={!canOpen || install.isPending}
            aria-busy={install.isPending}
            onClick={() => install.mutate(action.target, {
              onError: () => toast.error("安装 Skill 失败，请在应用接入中检查安装状态。"),
            })}>
            {install.isPending ? "正在安装…" : `为 ${action.label} 安装 Skill`}
          </button>
        );
      case "open":
        return (
          <button type="button" className="mini-btn btn-primary" disabled={!canOpen || open.isPending}
            onClick={() => open.mutate(action.primary.supportsNewChat
              ? { target: action.primary.id, mode: "new" } : action.primary.id, {
              onSuccess() {
                useAppStore.getState().setPreferredAiLauncher(action.primary.id);
                markStarted();
              },
              onError: () => toast.error(`无法打开 ${action.label}，请检查应用是否就绪。`),
            })}>
            {open.isPending ? "正在打开…" : `用 ${action.label} 开始首次对话`}
          </button>
        );
      case "copy":
        return (
          <>
            <p className="muted-copy">在 {action.label} 中打开此目录并粘贴首句即可开始</p>
            <div className="action-row">
              <CopyTextButton text={summary.canonicalPath ?? summary.displayPath} label="复制目录路径" onCopied={markStarted} />
              <CopyTextButton text={AI_STARTER_PROMPT} label="复制首次对话提示词" onCopied={markStarted} />
            </div>
          </>
        );
      default:
        return (
          <>
            <p className="muted-copy">{action.kind === "manual"
              ? `请在应用接入中查看 ${action.label} 的 Skill 配置。`
              : "未检测到 AI 助手。支持 Codex、WorkBuddy、Claude Code、Antigravity 等工具。"}</p>
            {onNavigateIntegrations && (
              <button className="link-btn" type="button" onClick={onNavigateIntegrations}>前往应用接入查看</button>
            )}
          </>
        );
    }
  }

  return (
    <section className="card starter-checklist" aria-label="起步清单">
      <div className="handoff-head">
        <h2>起步清单</h2>
        <button type="button" className="icon-btn" aria-label="关闭起步清单" onClick={dismiss}>×</button>
      </div>
      <div className="starter-step">
        <strong>{started ? "✓" : "1."} AI 助手协作</strong>
        {(!started || action?.kind === "copy") && assistantActions()}
      </div>
      {needsObsidian && (
        <div className="starter-step" ref={obsidianStep}>
          <strong>2. Obsidian 浏览</strong>
          <ObsidianGuide client={client} vaultKey={vaultKey} summary={summary} canOpen={canOpen} />
        </div>
      )}
      {offeredObsidian.current && summary.obsidian.state === "registered" && (
        <strong role="status">✓ 已添加到 Obsidian</strong>
      )}
      {complete && (
        <div className="action-row" role="status">
          <span>已完成起步配置</span>
          <button type="button" className="link-btn" onClick={dismiss}>收起引导</button>
        </div>
      )}
    </section>
  );
}
