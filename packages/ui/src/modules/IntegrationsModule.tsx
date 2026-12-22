import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  SkillClientTarget,
  Vault,
  VaultOpenMode,
} from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { CopyCommandButton } from "../components/CopyCommandButton";
import { StableCopyLabel } from "../components/StableCopyLabel";
import { toast } from "../components/Toaster";
import {
  qbaseKeys,
  useInstallSkillMutation,
  useIntegrationsStatusQuery,
  useOpenVaultMutation,
  useVaultSummaryQuery,
} from "../data/queries";
import { useAppStore } from "../store/app-store";
import {
  AI_STARTER_PROMPT,
  buildCodexTerminalCommand,
  hasCopyLaunchCommandCapability,
  obsidianStatusPillInfo,
  partitionAiAssistantItems,
  statusPillInfo,
  type AiAssistantViewItem,
} from "./integrations-helpers";

export {
  AI_STARTER_PROMPT,
  aiAssistantPriority,
  buildCodexTerminalCommand,
  hasCopyLaunchCommandCapability,
  obsidianStatusPillInfo,
  partitionAiAssistantItems,
  PREFERRED_AI_LAUNCHER_STORAGE_KEY,
  readPreferredAiLauncher,
  resolveOverviewAiLaunchers,
  sortAiAssistantItems,
  statusPillInfo,
  writePreferredAiLauncher,
  type AiAssistantViewItem,
  type OverviewAiLauncher,
} from "./integrations-helpers";

export type IntegrationsModuleProps = {
  client: Client;
  vault: Vault;
  showHeader?: boolean;
};

const LINKED_EXTERNAL_FALLBACK_COPY = "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。";

function fallbackCopyText(text: string): boolean {
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return fallbackCopyText(text);
  } catch {
    return fallbackCopyText(text);
  }
}

export default function IntegrationsModule({ client, vault, showHeader = true }: IntegrationsModuleProps) {
  const queryClient = useQueryClient();
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => (s.sessionExpired ? "已断开" : s.connection));
  const setPreferredAiLauncher = useAppStore((s) => s.setPreferredAiLauncher);
  const active = !sessionExpired && client.isActive();
  const isDisconnected = connection !== "已连接";
  const writable = client.scope === "read_write" && active;
  const canOpenVault = writable && vault.writable && !isDisconnected;

  const status = useIntegrationsStatusQuery(client, active);
  const summary = useVaultSummaryQuery(client, vault.vaultKey, active);
  const installMutation = useInstallSkillMutation(client);
  const openVaultMutation = useOpenVaultMutation(client, vault.vaultKey);

  const [installingTarget, setInstallingTarget] = useState<SkillClientTarget | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const flashCopied = async (id: string, text: string, toastTitle: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      toast.error("复制失败，请手动复制");
      return;
    }
    setCopiedId(id);
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1800);
    toast.success(toastTitle);
  };

  // Strictly distinguish new daemon (`connectors !== undefined`, even if `[]`) from legacy daemon (`connectors === undefined`).
  const hasConnectors = status.data?.connectors !== undefined;

  const connectorById = useMemo(() => {
    const map = new Map<string, ExternalAppConnectorStatus>();
    for (const c of status.data?.connectors ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [status.data?.connectors]);

  const clientByTarget = useMemo(() => {
    const map = new Map<string, IntegrationClientStatus>();
    for (const c of status.data?.clients ?? []) {
      map.set(c.target, c);
    }
    return map;
  }, [status.data?.clients]);

  const aiItems = useMemo<AiAssistantViewItem[]>(() => {
    if (hasConnectors) {
      return (status.data?.connectors ?? [])
        .filter((c) => c.kind === "ai_agent")
        .map((c) => {
          const clientInfo = clientByTarget.get(c.id);
          return {
            id: c.id,
            label: c.label,
            detected: c.detected,
            connector: c,
            ...(clientInfo ? { client: clientInfo } : {}),
          };
        });
    }
    return (status.data?.clients ?? []).map((c) => ({
      id: c.target,
      label: c.label,
      detected: c.detected,
      client: c,
    }));
  }, [hasConnectors, status.data?.connectors, status.data?.clients, clientByTarget]);

  const { detectedClients, otherClients } = useMemo(() => partitionAiAssistantItems(aiItems), [aiItems]);

  const obsidianConnector = connectorById.get("obsidian");
  const obsidianInstalled = hasConnectors
    ? Boolean(obsidianConnector?.detected)
    : Boolean(status.data?.obsidian.installed);
  const canOpenObsidian = hasConnectors ? Boolean(obsidianConnector?.capabilities.includes("open_vault")) : true;

  const canonicalVaultPath = summary.data?.canonicalPath ?? "";
  const vaultDisplayPath = summary.data?.displayPath ?? "";
  const canCopyLaunchCommand = useMemo(
    () => hasCopyLaunchCommandCapability(status.data),
    [status.data],
  );
  const codexTerminalCmd = useMemo(
    () => buildCodexTerminalCommand(canonicalVaultPath, summary.data?.platform),
    [canonicalVaultPath, summary.data?.platform],
  );

  const handleInstallSkill = async (item: IntegrationClientStatus) => {
    setInstallingTarget(item.target);
    try {
      const updated = await installMutation.mutateAsync(item.target);
      queryClient.setQueryData(qbaseKeys.integrationsStatus, updated);
      void queryClient.invalidateQueries({ queryKey: qbaseKeys.summary(vault.vaultKey) });
      toast.success(item.skillInstalled ? `${item.label} Skill 已更新` : `${item.label} Skill 已安装`);
    } catch (err) {
      toast.error(`安装 ${item.label} Skill 失败`, {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setInstallingTarget(null);
    }
  };

  const handleOpen = async (
    target: "obsidian" | "codex" | "workbuddy",
    label: string,
    mode?: VaultOpenMode,
  ) => {
    if (!canOpenVault || openVaultMutation.isPending) return;
    try {
      await openVaultMutation.mutateAsync(mode ? { target, mode } : target);
      if (target === "codex" || target === "workbuddy") {
        setPreferredAiLauncher(target);
      }
    } catch (err) {
      toast.error(`无法打开 ${label}`, {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const renderClientRow = (item: AiAssistantViewItem) => {
    const clientInfo = item.client;
    const connector = item.connector;
    const pill = statusPillInfo(item);
    const isLinkedExternal = connector?.state === "linked_external" || Boolean(clientInfo?.linkedExternal);
    const isUnknown = connector?.state === "unknown";
    const canInstallSkill = hasConnectors
      ? Boolean(connector?.capabilities.includes("install_skill") && clientInfo)
      : Boolean(!isLinkedExternal && clientInfo);
    const openTarget = item.id === "codex" || item.id === "workbuddy" ? item.id : null;
    const canOpenItem = Boolean(
      openTarget &&
        (hasConnectors
          ? connector?.capabilities.includes("open_vault")
          : item.id === "codex" && status.data?.codexApp.installed),
    );
    const canNewChatItem = Boolean(openTarget && hasConnectors && connector?.supportsNewChat);
    const isInstalling = clientInfo ? installingTarget === clientInfo.target : false;
    const actionLabel = isInstalling
      ? "处理中…"
      : isLinkedExternal
        ? "其他目录管理"
        : clientInfo?.skillInstalled
          ? clientInfo.outdated
            ? "同步更新"
            : "重新校验"
          : "安装 Skill";

    const copyCommand = clientInfo?.installCommand ?? connector?.guidance?.command;

    return (
      <div className="integration-row" key={item.id}>
        <div className="integration-row-main">
          <div className="integration-row-title">
            <strong>{item.label}</strong>
            <span className={pill.className}>{pill.label}</span>
          </div>
          <span className="muted-copy integration-row-meta">
            {isLinkedExternal
              ? (connector?.guidance?.summary ?? LINKED_EXTERNAL_FALLBACK_COPY)
              : isUnknown
                ? (connector?.detail ?? "暂时无法读取此工具状态，请稍后重试")
                : clientInfo?.skillInstalled
                  ? `当前版本 ${clientInfo.installedVersion ?? "未知"}${
                      clientInfo.outdated
                        ? clientInfo.expectedVersion
                          ? ` · 可更新至 ${clientInfo.expectedVersion}`
                          : " · 有可用更新"
                        : ""
                    }`
                  : item.detected
                    ? (connector?.guidance?.summary ?? "已检测到客户端，点击右侧一键安装 qbase-vault Skill")
                    : (connector?.guidance?.summary ?? "未检测到本机配置目录，可按需安装或复制命令")}
          </span>
        </div>
        <div className="integration-row-actions">
          {canOpenItem && openTarget && (
            <button
              type="button"
              className="mini-btn"
              disabled={!canOpenVault || openVaultMutation.isPending}
              onClick={() => void handleOpen(openTarget, item.label)}
            >
              打开
            </button>
          )}
          {canNewChatItem && openTarget && (
            <button
              type="button"
              className="mini-btn"
              disabled={!canOpenVault || openVaultMutation.isPending}
              onClick={() => void handleOpen(openTarget, item.label, "new")}
            >
              新建对话
            </button>
          )}
          {(canInstallSkill || isLinkedExternal) && (
            <button
              type="button"
              className={
                isLinkedExternal || (clientInfo?.skillInstalled && !clientInfo.outdated)
                  ? "mini-btn"
                  : "btn-primary btn-sm"
              }
              disabled={!writable || !canInstallSkill || !clientInfo || isInstalling || installMutation.isPending}
              onClick={() => {
                if (clientInfo) void handleInstallSkill(clientInfo);
              }}
            >
              {actionLabel}
            </button>
          )}
          {!isLinkedExternal && copyCommand && (
            <button
              type="button"
              className="mini-btn"
              onClick={() => void flashCopied(`cmd:${item.id}`, copyCommand, `已复制 ${item.label} 安装命令`)}
            >
              <StableCopyLabel copied={copiedId === `cmd:${item.id}`} idleLabel="复制命令" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const obsidianState = summary.data?.obsidian.state;
  const obsidianPill = obsidianStatusPillInfo(obsidianState, obsidianInstalled);

  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>应用接入</h1>
        </div>
      )}

      {status.error && (
        <div className="session-notice" role="status">
          <span>
            无法刷新接入状态：{String(status.error)}
            {status.data ? "（当前显示上次结果）" : ""}
          </span>
          <button type="button" className="mini-btn" onClick={() => void status.refetch()}>
            重试
          </button>
        </div>
      )}

      {/* Section 1: AI Assistants & Skill */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>AI 助手与 Skill 接入</h2>
            <p className="muted-copy">
              安装 <code>qbase-vault</code> Skill 后，AI 助手进入你的知识库即可遵循统一约定整理笔记、存快照与管理素材。
            </p>
          </div>
          {!writable && <span className="status-pill status-pill-muted">只读模式</span>}
        </div>

        {status.isPending && !status.data ? (
          <p className="muted-copy">正在检测本机已安装的 AI 助手客户端…</p>
        ) : (
          <>
            {detectedClients.length > 0 ? (
              <div className="integration-group">
                <div className="integration-group-label">本机已检测到</div>
                <div className="integration-list">{detectedClients.map(renderClientRow)}</div>
              </div>
            ) : (
              <p className="muted-copy">暂未检测到已安装的 AI 助手配置目录，你也可以直接为常用客户端预装 Skill。</p>
            )}

            {otherClients.length > 0 && (
              <div className="integration-group integration-group-secondary">
                <div className="integration-group-label">其他支持的客户端</div>
                <div className="integration-list">{otherClients.map(renderClientRow)}</div>
              </div>
            )}
          </>
        )}

        {/* Generic Terminal & Starter Prompt Helper Sub-card */}
        <div className="codex-quick-card">
          <div className="codex-quick-head">
            <div>
              <strong>终端与开场提示词</strong>
              <p className="muted-copy">
                复制终端启动命令进入当前知识库目录，或复制推荐开场提示词让 AI 助手先了解目录约定。
              </p>
            </div>
          </div>
          <div className="action-row">
            {canCopyLaunchCommand && (
              <button
                type="button"
                className="mini-btn"
                disabled={!codexTerminalCmd}
                onClick={() => void flashCopied("codex-cli", codexTerminalCmd, "已复制 Codex 终端命令")}
              >
                <StableCopyLabel copied={copiedId === "codex-cli"} idleLabel="复制 Codex 终端命令" />
              </button>
            )}
            <button
              type="button"
              className="mini-btn"
              onClick={() => void flashCopied("codex-prompt", AI_STARTER_PROMPT, "已复制首次对话引导提示词")}
            >
              <StableCopyLabel copied={copiedId === "codex-prompt"} idleLabel="复制首次对话提示词" />
            </button>
          </div>
        </div>
      </section>

      {/* Section 2: Obsidian Collaboration */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Obsidian 协作</h2>
            <p className="muted-copy">
              qbase 知识库本身就是标准的本地 Markdown 目录，在 Obsidian 中无需安装任何专属插件即可双向编辑。
            </p>
          </div>
          <span className={obsidianPill.className}>{obsidianPill.label}</span>
        </div>

        {obsidianState === "registered" && canOpenObsidian ? (
          <div className="action-row">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!canOpenVault || openVaultMutation.isPending}
              onClick={() => void handleOpen("obsidian", "Obsidian")}
            >
              用 Obsidian 打开当前知识库
            </button>
          </div>
        ) : obsidianInstalled ? (
          <div className="obsidian-guide-inline">
            <p className="muted-copy">
              两步将当前知识库添加到 Obsidian：① 打开 Obsidian 选择「打开本地仓库（Open folder as vault）」；② 选中目录{" "}
              <code>{vaultDisplayPath || "正在读取…"}</code>。
            </p>
            <div className="action-row">
              <button
                type="button"
                className="mini-btn"
                disabled={!canonicalVaultPath}
                onClick={() => void flashCopied("vault-path", canonicalVaultPath, "已复制知识库绝对路径")}
              >
                <StableCopyLabel copied={copiedId === "vault-path"} idleLabel="复制目录路径" />
              </button>
            </div>
          </div>
        ) : (
          <p className="muted-copy">
            如需双链浏览与图形化编辑，可随时安装 Obsidian 并直接打开此本地目录；不装 Obsidian 也不影响日常使用。
          </p>
        )}
      </section>

      {/* Section 3: Open Folder & CLI */}
      <section className="card">
        <h2>开放目录与命令行</h2>
        <p className="muted-copy">
          所有笔记均以明文 Markdown 保存在本地文件夹中，可随时使用 VS Code、Typora、系统文件管理器或终端 <code>qbase</code> 命令配合操作，数据始终完全归你所有。
        </p>
        <div className="action-row">
          <CopyCommandButton command="qbase snapshot status" idleLabel="复制查看状态命令" />
        </div>
      </section>
    </div>
  );
}
