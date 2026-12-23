import type {
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  IntegrationsStatus,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";

export const PREFERRED_AI_LAUNCHER_STORAGE_KEY = "qbase:preferred-ai-launcher:v1";

export const AI_STARTER_PROMPT =
  "请先阅读当前知识库的 AGENTS.md 了解目录结构与协作约定，然后帮我看看有哪些待整理的内容或记录今天的笔记。";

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
        (c) => c.kind === "ai_agent" && (c.detected || c.capabilities.includes("open_vault")),
      ) || hasActiveClient
    );
  }
  return status.codexApp.installed || hasActiveClient;
}

export function hasCopyLaunchCommandCapability(status: IntegrationsStatus | undefined): boolean {
  if (!status) return false;
  if (status.connectors !== undefined) {
    return status.connectors.some(
      (c) => c.kind === "ai_agent" && c.detected && c.capabilities.includes("copy_launch_command"),
    );
  }
  return (
    status.codexApp.installed ||
    status.clients.some((c) => c.target === "codex" && (c.detected || c.skillInstalled))
  );
}

export function readPreferredAiLauncher(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writePreferredAiLauncher(id: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (id && id.trim()) {
      localStorage.setItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY, id.trim());
    } else {
      localStorage.removeItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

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

  const clientByTarget = new Map<string, IntegrationClientStatus>();
  for (const c of status.clients) {
    clientByTarget.set(c.target, c);
  }

  let viewItems: AiAssistantViewItem[] = [];
  if (status.connectors !== undefined) {
    viewItems = status.connectors
      .filter(
        (c) =>
          c.kind === "ai_agent" &&
          c.capabilities.includes("open_vault") &&
          isSupportedAiOpenTarget(c.id),
      )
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
  } else if (status.codexApp.installed) {
    const codexClient = clientByTarget.get("codex");
    viewItems = [
      {
        id: "codex",
        label: codexClient?.label ?? "Codex",
        detected: true,
        ...(codexClient ? { client: codexClient } : {}),
      },
    ];
  }

  const sorted = sortAiAssistantItems(viewItems);
  const launchers: OverviewAiLauncher[] = sorted
    .filter((item): item is AiAssistantViewItem & { id: "codex" | "workbuddy" } =>
      isSupportedAiOpenTarget(item.id),
    )
    .map((item) => ({
      id: item.id,
      label: item.label,
      supportsNewChat: Boolean(item.connector?.supportsNewChat),
    }));

  const preferred = preferredId ? launchers.find((l) => l.id === preferredId) ?? null : null;
  const primary = preferred ?? launchers[0] ?? null;
  return { primary, launchers };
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
