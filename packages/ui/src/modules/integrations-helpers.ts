import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
} from "@qbase/core/daemon-protocol";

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

/**
 * Three-tier priority for AI assistant list ordering:
 * - 0: Skill installed / connected (including outdated or linked_external, or connector-only ready)
 * - 1: Client detected on this machine, but Skill not yet installed
 * - 2: Client not detected and Skill not installed
 */
export function aiAssistantPriority(item: AiAssistantViewItem): 0 | 1 | 2 {
  const hasInstalledSkill = Boolean(
    item.client?.skillInstalled ||
      item.client?.linkedExternal ||
      item.connector?.state === "skill_outdated" ||
      item.connector?.state === "linked_external" ||
      (!item.client && item.connector?.state === "ready"),
  );
  if (hasInstalledSkill) return 0;
  if (item.detected) return 1;
  return 2;
}

export function sortAiAssistantItems<T extends AiAssistantViewItem>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index, priority: aiAssistantPriority(item) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.item);
}

export function partitionAiAssistantItems<T extends AiAssistantViewItem>(
  items: readonly T[],
): { detectedClients: T[]; otherClients: T[] } {
  const sorted = sortAiAssistantItems(items);
  const detectedClients: T[] = [];
  const otherClients: T[] = [];
  for (const item of sorted) {
    if (aiAssistantPriority(item) < 2) {
      detectedClients.push(item);
    } else {
      otherClients.push(item);
    }
  }
  return { detectedClients, otherClients };
}

export function statusPillInfo(item: AiAssistantViewItem): StatusPillInfo {
  if (item.connector?.state === "linked_external" || item.client?.linkedExternal) {
    return { label: "由其他目录管理", className: "status-pill status-pill-warn" };
  }
  if (item.connector?.state === "unknown") {
    return { label: "状态未知", className: "status-pill status-pill-muted" };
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
