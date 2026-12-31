import { CAPABILITIES } from "@qbase/core/capabilities";
import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  IntegrationsStatus,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";

export { PREFERRED_AI_LAUNCHER_STORAGE_KEY, readPreferredAiLauncher, writePreferredAiLauncher } from "../../data/launcher-cache.ts";

export const AI_STARTER_PROMPT =
  "请先阅读当前知识库的 AGENTS.md 了解约定；如果这是新建的知识库，直接带我记今天第一条想法；如果已有笔记，帮我看看有哪些待整理的内容。";

export type AiAssistantViewItem = {
  id: string;
  label: string;
  detected: boolean;
  connector?: ExternalAppConnectorStatus;
  client?: IntegrationClientStatus;
};

export type StatusPillInfo = {
  label: string;
  className: string;
};

export type OverviewAiLauncher = {
  id: "codex" | "workbuddy";
  label: string;
  supportsNewChat: boolean;
};

function quotePowerShellLiteral(value: string): string {
  // PowerShell treats Unicode curly single quotes (U+2018..U+201B) as string delimiters too.
  if (!/[\u2018\u2019\u201A\u201B]/.test(value)) {
    return `'${value.replace(/'/g, "''")}'`;
  }
  const parts: string[] = [];
  let last = 0;
  for (const match of value.matchAll(/[\u2018\u2019\u201A\u201B]/g)) {
    const idx = match.index!;
    if (idx > last) {
      parts.push(`'${value.slice(last, idx).replace(/'/g, "''")}'`);
    }
    const code = match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    parts.push(`[char]0x${code}`);
    last = idx + match[0].length;
  }
  if (last < value.length) {
    parts.push(`'${value.slice(last).replace(/'/g, "''")}'`);
  }
  return `(${parts.join(" + ")})`;
}

export function buildCodexTerminalCommand(
  canonicalPath: string,
  platform?: VaultSummaryPlatform,
): string {
  if (!canonicalPath) return "";
  if (platform === "win32") {
    return `Set-Location -LiteralPath ${quotePowerShellLiteral(canonicalPath)} -ErrorAction Stop; if ($?) { codex }`;
  }
  const escaped = canonicalPath.replace(/'/g, "'\\''");
  return `cd '${escaped}' && codex`;
}

export function hasDetectedAiAgent(status: IntegrationsStatus | undefined): boolean {
  if (!status) return false;
  const hasActiveClient = status.clients.some(
    (c) => c.detected || c.skillInstalled || Boolean(c.linkedExternal),
  );
  if (status.connectors !== undefined) {
    return (
      status.connectors.some(
        (c) => c.kind === "ai_agent" && (c.detected || c.capabilities.includes(CAPABILITIES.OPEN_VAULT)),
      ) || hasActiveClient
    );
  }
  return status.codexApp.installed || hasActiveClient;
}

export function hasCopyLaunchCommandCapability(status: IntegrationsStatus | undefined): boolean {
  if (!status) return false;
  if (status.connectors !== undefined) {
    return status.connectors.some(
      (c) => c.kind === "ai_agent" && c.detected && c.capabilities.includes(CAPABILITIES.COPY_LAUNCH_COMMAND),
    );
  }
  return (
    status.codexApp.installed ||
    status.clients.some((c) => c.target === "codex" && (c.detected || c.skillInstalled))
  );
}

export function partitionAiAssistantItems<T extends AiAssistantViewItem>(
  items: readonly T[],
): { detectedClients: T[]; otherClients: T[] } {
  const detectedClients: T[] = [];
  const otherClients: T[] = [];
  for (const item of items) {
    if (
      item.detected ||
      item.client?.skillInstalled ||
      item.client?.linkedExternal ||
      item.connector?.state === "linked_external" ||
      (!item.client && item.connector?.state === "ready")
    ) {
      detectedClients.push(item);
    } else {
      otherClients.push(item);
    }
  }
  return { detectedClients, otherClients };
}

function isSupportedAiOpenTarget(id: string): id is "codex" | "workbuddy" {
  return id === "codex" || id === "workbuddy";
}

export function resolveOverviewAiLaunchers(
  status: IntegrationsStatus | undefined,
  preferredId?: string | null,
): { primary: OverviewAiLauncher | null; launchers: OverviewAiLauncher[] } {
  if (!status) {
    return { primary: null, launchers: [] };
  }

  const launchers: OverviewAiLauncher[] = [];
  if (status.connectors !== undefined) {
    for (const connector of status.connectors) {
      if (
        connector.kind === "ai_agent" &&
        connector.capabilities.includes(CAPABILITIES.OPEN_VAULT) &&
        isSupportedAiOpenTarget(connector.id)
      ) {
        launchers.push({
          id: connector.id,
          label: connector.label,
          supportsNewChat: Boolean(connector.supportsNewChat),
        });
      }
    }
  } else if (status.codexApp.installed) {
    const codex = status.clients.find(client => client.target === "codex");
    launchers.push({ id: "codex", label: codex?.label ?? "Codex", supportsNewChat: false });
  }

  const preferred = preferredId ? launchers.find((l) => l.id === preferredId) ?? null : null;
  const primary = preferred ?? launchers[0] ?? null;
  return { primary, launchers };
}

export function isUnknownConnectorState(connector?: ExternalAppConnectorStatus): boolean {
  return connector !== undefined &&
    !["ready", "installed_unregistered", "not_installed", "skill_outdated", "linked_external"].includes(connector.state);
}

export function serviceUpdateRequired(status?: string) {
  return status === "requires_cli_update" || status === "installed_skill_incompatible";
}

export function overviewSkillActions(status: IntegrationsStatus | undefined, primary?: OverviewAiLauncher | null) {
  if (!status || serviceUpdateRequired(status.skillUpdate?.status)) return [];
  return status.clients.flatMap(client => {
    if (client.skillOwnership && client.skillOwnership !== "managed") return [];
    const connector = status.connectors?.find(c => c.id === client.target);
    if (primary ? client.target !== primary.id : !client.detected && !connector?.detected) return [];
    if (client.linkedExternal || connector?.state === "linked_external" || isUnknownConnectorState(connector) ||
        (status.connectors && !connector?.capabilities.includes(CAPABILITIES.INSTALL_SKILL))) return [];
    const update = (client.skillInstalled && client.outdated) || connector?.state === "skill_outdated";
    if (client.skillInstalled && !update) return [];
    const label = primary?.label ?? client.label;
    return [{
      target: client.target,
      title: update ? `更新 ${label} Skill` : `为 ${label} 安装 Skill`,
      success: update ? `已更新 ${label} 的 qbase-vault Skill` : `已为 ${label} 安装 qbase-vault Skill`,
      failure: update ? `更新 ${label} 的 qbase-vault Skill 失败` : `为 ${label} 安装 qbase-vault Skill 失败`,
    }];
  });
}

/**
 * Second line of an installed client row. `checkedRemote` marks that a remote Skill
 * reference was applied, so an identical version can still report "已是最新" even when
 * the published Skill carries no version string.
 */
export function skillVersionSubtitle(client: IntegrationClientStatus, checkedRemote = false, state?: string): string {
  const current = `当前版本 ${client.installedVersion ?? "未知"}`;
  if (client.skillOwnership === "local_changes") return current + " · 本地文件已修改，请先备份并恢复原文件";
  if (client.skillOwnership === "unmanaged") return current + " · 没有安装记录";
  if (client.skillOwnership === "unavailable") return current + " · 无法确认安装状态";
  if (serviceUpdateRequired(state)) return current + " · 请先更新本地服务";
  if (state === "unavailable") return current + " · 暂时无法确认更新";
  if (client.outdated) {
    return client.expectedVersion && client.expectedVersion !== client.installedVersion
      ? `${current} · 可更新至 ${client.expectedVersion}`
      : `${current} · 发现内容更新`;
  }
  return client.expectedVersion || checkedRemote ? `${current} · 已是最新` : current;
}

export function statusPillInfo(item: AiAssistantViewItem): StatusPillInfo {
  if (isUnknownConnectorState(item.connector)) {
    return { label: "状态未知", className: "status-pill status-pill-muted" };
  }
  if (item.connector?.state === "linked_external" || item.client?.linkedExternal) {
    return { label: "由其他目录管理", className: "status-pill status-pill-warn" };
  }
  if (item.client?.skillOwnership === "local_changes") return { label: "本地有改动", className: "status-pill status-pill-warn" };
  if (item.client?.skillOwnership === "unmanaged") return { label: "未由 qbase 管理", className: "status-pill status-pill-muted" };
  if (item.client?.skillOwnership === "unavailable") return { label: "状态未知", className: "status-pill status-pill-muted" };
  if (item.client && !item.client.skillInstalled && item.connector?.state !== "skill_outdated" &&
      (item.detected || item.connector?.detected || item.client.detected)) {
    return { label: "未装 Skill", className: "status-pill status-pill-muted" };
  }
  if (item.connector) {
    if (item.connector.state === "skill_outdated") {
      return { label: "待更新", className: "status-pill status-pill-warn" };
    }
    if (item.client && !item.client.skillInstalled) {
      return { label: "未安装", className: "status-pill status-pill-muted" };
    }
    if (item.client?.skillInstalled) {
      return item.client.outdated
        ? { label: "待更新", className: "status-pill status-pill-warn" }
        : { label: "已接入", className: "status-pill status-pill-ok" };
    }
    if (item.connector.state === "ready") {
      return { label: "已接入", className: "status-pill status-pill-ok" };
    }
    return { label: "未安装", className: "status-pill status-pill-muted" };
  }
  if (item.client?.skillInstalled && !item.client.outdated) {
    return { label: "已接入", className: "status-pill status-pill-ok" };
  }
  if (item.client?.skillInstalled && item.client.outdated) {
    return { label: "待更新", className: "status-pill status-pill-warn" };
  }
  return { label: "未安装", className: "status-pill status-pill-muted" };
}

export function obsidianStatusPillInfo(
  obsidianState: string | undefined,
  obsidianInstalled: boolean,
): StatusPillInfo {
  if (obsidianState === "registered") {
    return { label: "已关联", className: "status-pill status-pill-ok" };
  }
  if (obsidianInstalled) {
    return { label: "未关联", className: "status-pill status-pill-warn" };
  }
  return { label: "未安装", className: "status-pill status-pill-muted" };
}

export function resolveStarterAction(status: IntegrationsStatus, preferredId: string | null) {
  const { primary } = resolveOverviewAiLaunchers(status, preferredId);
  const assistant = primary
    ? status.clients.find(c => c.target === primary.id)
    : status.clients.find(c => c.detected || status.connectors?.some(
        item => item.kind === "ai_agent" && item.id === c.target && item.detected,
      ));
  if (!assistant) return primary ? { kind: "manual", label: primary.label } as const : { kind: "none" } as const;
  const label = primary?.label ?? assistant.label;
  if (!assistant.skillInstalled) {
    const connector = status.connectors?.find(c => c.id === assistant.target);
    if (assistant.linkedExternal || connector?.state === "linked_external" ||
        (status.connectors && !connector?.capabilities.includes(CAPABILITIES.INSTALL_SKILL))) {
      return { kind: "manual", label } as const;
    }
    return { kind: "install", label, target: assistant.target } as const;
  }
  return primary ? { kind: "open", label, primary } as const : { kind: "copy", label } as const;
}
