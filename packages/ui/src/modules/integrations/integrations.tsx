import { useHostBridge } from "../../platform/runtime";
import { SkeletonRows } from "../../components/ModuleSkeleton";
import { CAPABILITIES } from "@qbase/core/capabilities";
import { hasDaemonCapability } from "@qbase/core/daemon-protocol";
import { useMemo } from "react";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  IntegrationsStatus,
  Vault,
  VaultOpenMode,
} from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { ActionLabel } from "../../components/ActionLabel";
import { CopyCommandButton } from "../../components/CopyCommandButton";
import { ObsidianRegisterButton } from "./obsidian-guide";
import { toast } from "../../components/Toaster";
import {
  useCheckSkillUpdatesMutation, useBatchSkillMutation,
  useInstallSkillMutation,
  useUninstallSkillMutation,
  useIntegrationsStatusQuery,
  useOpenVaultMutation,
  useVaultSummaryQuery,
} from "../../data/queries";
import { useConfirmDialog } from "../../components/windows/ConfirmDialog";
import { useAppStore } from "../../store/app-store";
import {
  isUnknownConnectorState,
  obsidianStatusPillInfo,
  partitionAiAssistantItems,
  skillVersionSubtitle, serviceUpdateRequired,
  statusPillInfo,
  type AiAssistantViewItem,
} from "./integration-clients";

export {
  AI_STARTER_PROMPT,
  buildCodexTerminalCommand,
  hasCopyLaunchCommandCapability,
  hasDetectedAiAgent,
  obsidianStatusPillInfo,
  partitionAiAssistantItems,
  PREFERRED_AI_LAUNCHER_STORAGE_KEY,
  resolveOverviewAiLaunchers,
  skillVersionSubtitle,
  statusPillInfo,
  type AiAssistantViewItem,
  type OverviewAiLauncher,
} from "./integration-clients";

export type IntegrationsModuleProps = {
  client: Client;
  vault: Vault;
  showHeader?: boolean;
};

const LINKED_EXTERNAL_FALLBACK_COPY = "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。";

export default function IntegrationsModule({ client, vault, showHeader = true }: IntegrationsModuleProps) {
  const confirm = useConfirmDialog();
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => (s.sessionExpired ? "已断开" : s.connection));
  const setPreferredAiLauncher = useAppStore((s) => s.setPreferredAiLauncher);
  const active = !sessionExpired && client.isActive();
  const isDisconnected = connection !== "已连接";
  const writable = client.scope === "read_write" && active;
  const canOpenVault = writable && vault.writable && !isDisconnected;

  const status = useIntegrationsStatusQuery(client, active);
  const host = useHostBridge();
  const launcher = status.data?.cliLauncherState;
  const summary = useVaultSummaryQuery(client, vault.vaultKey, active);
  const installMutation = useInstallSkillMutation(client, vault.vaultKey);
  const uninstallMutation = useUninstallSkillMutation(client, vault.vaultKey);
  const openVaultMutation = useOpenVaultMutation(client, vault.vaultKey);
  const checkSkillUpdates = useCheckSkillUpdatesMutation(client);
  const batch = useBatchSkillMutation(client, vault.vaultKey);
  const supportsBatch = hasDaemonCapability(client.initialHealth, CAPABILITIES.INTEGRATIONS_SKILL_BUNDLE_V1);
  const skill = status.data?.skillUpdate;
  const blocked = serviceUpdateRequired(skill?.status);
  const unknown = !!status.error || checkSkillUpdates.isError || skill?.status === "unavailable";
  const countBatchTargets = ({ clients, skillUpdate }: IntegrationsStatus) =>
    writable && supportsBatch && skillUpdate?.status === "update_available"
      ? clients.filter(c => c.skillInstalled && !c.linkedExternal &&
        (!c.skillOwnership || c.skillOwnership === "managed") && skillUpdate.outdatedClients.includes(c.target)).length
      : 0;
  const batchCount = !unknown && status.data ? countBatchTargets(status.data) : 0;
  const canBatch = batchCount >= 2;
  const updateAll = async () => {
    try {
      const { results } = await batch.mutateAsync();
      const updatedCount = results.filter(r => r.status === "updated").length;
      const details = results.filter(r => r.status === "failed" ||
        (r.status === "skipped" && r.reason !== "未安装" && r.reason !== "无需更新"))
        .map(r => (status.data?.clients.find(c => c.target === r.target)?.label ?? r.target) +
          (r.status === "failed" ? " 更新失败" : " 已跳过") + (r.reason ? "（" + r.reason + "）" : ""));
      const title = updatedCount ? `已更新 ${updatedCount} 个助手的 qbase-vault Skill` : "未更新任何助手的 qbase-vault Skill";
      if (details.length) toast.info(title, { description: details.join("、") });
      else if (updatedCount) toast.success(title);
      else toast.info(title);
    } catch (error) {
      toast.error("更新 qbase-vault Skill 失败", { description: String(error) });
    }
  };
  const checkedRemoteSkill = status.data?.skillUpdateCheck !== undefined;
  const supportsSkillUpdateCheck = hasDaemonCapability(client.initialHealth, CAPABILITIES.INTEGRATIONS_SKILL_UPDATE_CHECK);
  const canCheckSkillUpdates =
    (status.data?.clients ?? []).some((c) => c.skillInstalled) && !sessionExpired && client.isActive();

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
  const canOpenObsidian = hasConnectors ? Boolean(obsidianConnector?.capabilities.includes(CAPABILITIES.OPEN_VAULT)) : true;

  const handleSkill = async (item: IntegrationClientStatus, uninstall = false) => {
    const action = uninstall ? "卸载" : item.skillInstalled ? "更新" : "安装";
    if (uninstall) {
      const handle = confirm({
        title: `卸载 ${item.label} 的 qbase-vault Skill？`,
        description: `将移除 ${item.label} 目录中由 qbase 安装的 qbase-vault Skill 文件，不会影响你的知识库或本地笔记；之后可随时在此页面重新安装。`,
        confirmLabel: "确认卸载",
        cancelLabel: "取消",
        destructive: true,
      });
      if (!(await handle.result.catch(() => false))) return;
    }
    try {
      if (uninstall) await uninstallMutation.mutateAsync(item.target);
      else await installMutation.mutateAsync(item.target);
      checkSkillUpdates.reset();
      toast.success(`已${action} ${item.label} 的 qbase-vault Skill`);
    } catch (err) {
      toast.error(`${action} ${item.label} 的 qbase-vault Skill 失败`, {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const skillUpdateCheckUnsupported = () =>
    toast.info("当前本地服务版本暂不支持检查 qbase-vault Skill 更新");

  const handleCheckSkillUpdates = async () => {
    // Older services advertise no capability and reject the query with 400 BAD_REQUEST;
    // both mean "update the local service", not "the check failed".
    if (!supportsSkillUpdateCheck) {
      skillUpdateCheckUnsupported();
      return;
    }
    try {
      const checked = await checkSkillUpdates.mutateAsync();
      if (serviceUpdateRequired(checked.skillUpdate?.status)) return;
      if (checked.skillUpdate?.status === "unavailable") {
        toast.info("无法确认所有助手的 qbase-vault Skill 版本，请检查网络或本地文件");
        return;
      }
      if (!checked.skillUpdateCheck) {
        skillUpdateCheckUnsupported();
        return;
      }
      if (checked.clients.some((c) => c.skillInstalled && c.outdated)) {
        const description = countBatchTargets(checked) >= 2
          ? "可点击「一键更新」批量同步，或逐个更新。"
          : "请点击对应助手的「更新 Skill」完成同步。";
        toast.info("发现 qbase-vault Skill 更新", { description });
        return;
      }
      toast.success("已安装的 qbase-vault Skill 均为最新版本");
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "BAD_REQUEST") {
        skillUpdateCheckUnsupported();
        return;
      }
      toast.error("检查 qbase-vault Skill 更新失败", {
        description: err instanceof Error ? err.message : String(err),
      });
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
    const isUnknown = isUnknownConnectorState(connector);
    const isClientAvailable = item.detected || Boolean(clientInfo?.skillInstalled);
    const canInstallSkill =
      !blocked && (!clientInfo?.skillOwnership || clientInfo.skillOwnership === "managed") &&
      !isLinkedExternal &&
      isClientAvailable &&
      (!clientInfo?.skillInstalled || clientInfo.outdated) &&
      (!hasConnectors || connector?.capabilities.includes(CAPABILITIES.INSTALL_SKILL));
    const canUninstallSkill = Boolean(
      !isLinkedExternal && hasConnectors && connector?.supportsUninstallSkill && clientInfo &&
      (!clientInfo.skillOwnership || clientInfo.skillOwnership === "managed"),
    );
    const openTarget = item.id === "codex" || item.id === "workbuddy" ? item.id : null;
    const canOpenItem = Boolean(
      openTarget &&
        (hasConnectors
          ? connector?.capabilities.includes(CAPABILITIES.OPEN_VAULT)
          : item.id === "codex" && status.data?.codexApp.installed),
    );
    const canNewChatItem = Boolean(openTarget && hasConnectors && connector?.supportsNewChat);
    const busy = batch.isPending || checkSkillUpdates.isPending || installMutation.isPending || uninstallMutation.isPending;
    const isInstalling = installMutation.isPending && installMutation.variables === clientInfo?.target;
    const isUninstalling = uninstallMutation.isPending && uninstallMutation.variables === clientInfo?.target;

    return (
      <div className="integration-row" key={item.id}>
        <div className="integration-row-main">
          <div className="integration-row-title">
            <strong>{item.label}</strong>
            <span className={pill.className}>{pill.label}</span>
          </div>
          <span className="muted-copy integration-row-meta">
            {isLinkedExternal && !isUnknown
              ? (connector?.guidance?.summary ?? LINKED_EXTERNAL_FALLBACK_COPY)
              : isUnknown
                ? (connector?.detail ?? "暂时无法读取此工具状态，请稍后重试")
                : clientInfo?.skillInstalled
                  ? skillVersionSubtitle(clientInfo, checkedRemoteSkill, unknown ? "unavailable" : skill?.status)
                  : item.detected
                    ? (connector?.guidance?.summary ?? "已检测到此助手，点击右侧一键安装 qbase-vault Skill")
                    : (connector?.guidance?.summary ?? "未检测到本机安装，安装后即可一键接入")}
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
          {canInstallSkill && clientInfo && (
            <button
              type="button"
              className="mini-btn btn-primary"
              aria-busy={isInstalling || undefined}
              disabled={!writable || busy}
              onClick={() => void handleSkill(clientInfo)}
            >
              {isInstalling && <span className="btn-spinner" aria-hidden="true" />}
              {isInstalling
                ? (clientInfo.skillInstalled ? "更新中…" : "安装中…")
                : (clientInfo.skillInstalled ? "更新 Skill" : "安装 Skill")}
            </button>
          )}
          {canUninstallSkill && clientInfo?.skillInstalled && (
            <button
              type="button"
              className="mini-btn"
              aria-busy={isUninstalling || undefined}
              disabled={!writable || busy}
              onClick={() => void handleSkill(clientInfo, true)}
            >
              {isUninstalling && <span className="btn-spinner" aria-hidden="true" />}
              {isUninstalling ? "卸载中…" : "卸载 Skill"}
            </button>
          )}
        </div>
      </div>
    );
  };

  const obsidianState = summary.data?.obsidian.state;
  const detectingObsidian = (status.isPending && !status.data) || (summary.isPending && !summary.data);
  const obsidianPill = obsidianStatusPillInfo(obsidianState, obsidianInstalled);

  // The remote check lives on the detected group head so the section copy keeps the full width.
  const checkSkillUpdatesButton = canCheckSkillUpdates && (
    <button
      type="button"
      className="mini-btn"
      aria-label={checkSkillUpdates.isPending ? "检查中…" : "检查更新"}
      disabled={batch.isPending || checkSkillUpdates.isPending || isDisconnected || installMutation.isPending || uninstallMutation.isPending}
      onClick={() => void handleCheckSkillUpdates()}
    >
      <ActionLabel idle="检查更新" pending="检查中…" loading={checkSkillUpdates.isPending} />
    </button>
  );

  const skillVersion = skill?.latestVersion ? `（${skill.latestVersion}）` : "";
  const incompatible = skill?.status === "installed_skill_incompatible";
  const showSkillBanner = blocked || (skill?.status === "update_available" && (canBatch || skill.summary));
  const skillBanner = showSkillBanner && (
    <div className={blocked ? "status-banner banner-warn" : "status-banner"} role="status">
      <div className="banner-body">
        <strong className="banner-title">
          {incompatible ? "本地服务版本过低，无法使用已安装的 Skill"
            : blocked ? `有新版 Skill${skillVersion}，需先更新本地服务` : `发现新版 Skill${skillVersion}`}
        </strong>
        <span className="banner-detail">
          {incompatible ? "更新本地服务后即可恢复使用。"
            : skill?.summary || (blocked ? "更新本地服务后再同步新版 Skill。" : `当前有 ${batchCount} 个助手待更新。`)}
        </span>
      </div>
      {(blocked || canBatch) && (
        <div className="banner-actions">
          {blocked ? (
            <button type="button" className="mini-btn" onClick={() => host.openSurface("settings", { section: "about" })}>
              更新本地服务
            </button>
          ) : (
            <button type="button" className="mini-btn" onClick={() => void updateAll()}
              disabled={isDisconnected || batch.isPending || installMutation.isPending || uninstallMutation.isPending || checkSkillUpdates.isPending}>
              <ActionLabel idle="一键更新" pending="更新中…" loading={batch.isPending} />
            </button>
          )}
        </div>
      )}
    </div>
  );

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

        {host.desktop && (launcher === "disabled" || launcher === "conflict") && (
          <div className="setting-row">
            <span className="muted-copy">{launcher === "conflict" ? "命令行路径冲突，AI 助手仍可使用内置入口。" : "命令行入口尚未配置，可能影响 AI 助手调用。"}</span>
            <button type="button" className="mini-btn" onClick={() => host.openSurface("settings", { section: "cli" })}>前往设置补齐</button>
          </div>
        )}
        {status.isPending && !status.data ? (
          <SkeletonRows layout="integrations" label="正在检测 AI 助手" />
        ) : (
          <>
            {detectedClients.length > 0 ? (
              <div className="integration-group">
                <div className="integration-group-head">
                  <div className="integration-group-label">本机已检测到</div>
                  {checkSkillUpdatesButton}
                </div>
                {skillBanner}
                <div className="integration-list">{detectedClients.map(renderClientRow)}</div>
              </div>
            ) : (
              <div className="integration-group">
                <div className="integration-group-head">
                  <p className="muted-copy">暂未检测到本机已安装的 AI 助手。Codex、WorkBuddy、Antigravity 等桌面客户端和 Claude Code 等终端工具均可协作；任选一款安装后点击「刷新」，即可一键安装 qbase-vault Skill。</p>
                  <button type="button" className="mini-btn" disabled={status.isFetching} onClick={() => void status.refetch()}>
                    {status.isFetching ? "刷新中…" : "刷新"}
                  </button>
                </div>
              </div>
            )}

            {otherClients.length > 0 && (
              <div className="integration-group integration-group-secondary">
                <div className="integration-group-label">其他支持的助手</div>
                <div className="integration-list">{otherClients.map(renderClientRow)}</div>
              </div>
            )}
          </>
        )}
      </section>

      {/* Section 2: Obsidian Collaboration */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Obsidian 协作</h2>
            <p className="muted-copy">
              qbase 知识库本身就是标准的本地 Markdown 目录，目前无需安装任何插件即可直接在 Obsidian 中双向编辑；后续还将规划更深入的 Obsidian 插件集成。
            </p>
          </div>
          {!detectingObsidian && <span className={obsidianPill.className}>{obsidianPill.label}</span>}
        </div>

        {detectingObsidian ? (
          <SkeletonRows layout="action" label="正在检测 Obsidian" />
        ) : obsidianState === "registered" && canOpenObsidian ? (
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
        ) : obsidianState === "installed_unregistered" && summary.data ? (
          <div className="action-row">
            <ObsidianRegisterButton key={vault.vaultKey} client={client} vaultKey={vault.vaultKey}
              summary={summary.data} canOpen={canOpenVault} className="btn-primary btn-sm" label="添加到 Obsidian 并打开" />
          </div>
        ) : obsidianInstalled ? (
          <p className="muted-copy">请刷新知识库状态后重试。</p>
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
