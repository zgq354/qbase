import { createPreviewPreferences, type PreviewPreferences } from "./preferences.ts";
import { resolveGuiUpdateForConfig } from "../config.ts";
import { seedVaults } from "../tray-vaults.ts";
import type { UpgradeRequired } from "../../src/store/app-store";
import { CAPABILITIES } from "@qbase/core/capabilities";
import {
  decodeBootstrap,
  decodeIntegrationsStatus,
  decodeUpdateCheck,
  decodeVaultAttach,
  decodeVaultCreate,
  decodeVaultProbe,
  type BackupTarget,
  type BackupTargetSyncResult,
  type CheckResult,
  type DaemonEvent,
  type DaemonHealth,
  type ExternalAppConnectorStatus,
  type IntegrationsStatus,
  type ObsidianDiscoveredVault,
  type OnboardingContext,
  type Outcome,
  type Scope,
  type SkillClientTarget,
  type Snapshot,
  type Status,
  type UpdateCheckReport,
  type PassiveUpdateCheckResponse,
  type Vault,
  type VaultAttachResult,
  type VaultCreateLayout,
  type VaultCreateResult,
  type VaultProbeResult,
  type VaultSummary,
  type VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";
import type {
  AutostartStatus,
  Client,
  HostBridge,
  SettingsSection,
  Surface,
} from "../../src/platform/runtime";
import type { ClientErrorReport } from "../../src/platform/error-reporting";
import type {
  VaultChange,
  PreviewAutostartMode,
  PreviewConfig,
  PreviewPlatform,
} from "../config";

export type MockDirectoryPreset = {
  id: string;
  title: string;
  badge: string;
  description: string;
  path: string;
};

export type MockNativeActionEvent = {
  kind: "open-vault" | "open-backup" | "open-logs";
  target: string;
  platform: PreviewPlatform;
  vaultName: string;
  path: string;
  message: string;
};

export type CreateMockClientOptions = {
  preferences?: PreviewPreferences;
  config: PreviewConfig;
  now?: () => Date;
  isObsidianRunning?: () => boolean;
  onVaultChange?: (change: VaultChange) => void;
  onNativeAction?: (event: MockNativeActionEvent) => void;
  onDisconnect?: () => void;
  getUpgradeRequired?: () => UpgradeRequired | null;
};

type VaultFixtureState = {
  vault: Vault;
  status: Status;
  summary: VaultSummary;
  snapshots: Snapshot[];
  backups: BackupTarget[];
  check: CheckResult;
};

function makeFingerprint(seedHex: string): string {
  return `vfp1_${seedHex.padEnd(64, "0").slice(0, 64)}`;
}

function makeCommitHash(counter: number): string {
  return `${counter.toString(16).padStart(8, "0")}a7c9e2f4b8103d5a9e124c68f0b3a1d7e94c2015`.slice(0, 40);
}

function isoDaysAgo(now: Date, days: number, offsetMinutes = 0): string {
  return new Date(now.getTime() - days * 86_400_000 - offsetMinutes * 60_000).toISOString();
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "my-qbase";
}

function joinPlatformPath(platform: PreviewPlatform, parent: string, name: string): string {
  const sep = platform === "windows" ? "\\" : "/";
  const cleanParent = parent.replace(/[\\/]+$/, "");
  return `${cleanParent}${sep}${name}`;
}

function toCanonicalPath(platform: PreviewPlatform, rawPath: string): string {
  if (platform === "macos" && rawPath.startsWith("~/")) {
    return `/Users/demo/${rawPath.slice(2)}`;
  }
  if (platform === "macos" && rawPath === "~") {
    return "/Users/demo";
  }
  return rawPath;
}

function pathKey(platform: PreviewPlatform, path: string): string {
  return toCanonicalPath(platform, path.trim().replaceAll("\\", "/")).replace(/\/+$/, "").toLowerCase();
}

function toDisplayPath(platform: PreviewPlatform, rawPath: string): string {
  if (platform === "macos" && rawPath.startsWith("/Users/demo/")) {
    return `~/${rawPath.slice("/Users/demo/".length)}`;
  }
  return rawPath;
}

export function getMockDirectoryPresets(platform: PreviewPlatform): MockDirectoryPreset[] {
  if (platform === "windows") {
    return [
      {
        id: "existing-qbase",
        title: "已有 qbase 知识库",
        badge: "零改动接入",
        description: "包含 .qbase/config.yaml，直接登记到列表不改动任何文件",
        path: "C:\\Users\\demo\\qbase-archive\\existing-qbase",
      },
      {
        id: "plain-obsidian",
        title: "普通 Obsidian 笔记库",
        badge: "无损接入",
        description: "包含 .obsidian/ 目录，仅写入极简内核并保留原有笔记",
        path: "C:\\Users\\demo\\Obsidian\\ReadingNotes",
      },
      {
        id: "code-repo",
        title: "代码工程仓库",
        badge: "二次确认",
        description: "包含 .git 与 package.json，触发代码仓库保护提示",
        path: "C:\\Users\\demo\\code\\app",
      },
      {
        id: "cloud-sync",
        title: "OneDrive 云盘同步目录",
        badge: "云盘风险",
        description: "位于 OneDrive 同步区内，展示云盘冲突风险提示",
        path: "C:\\Users\\demo\\OneDrive\\Notes",
      },
    ];
  }

  return [
    {
      id: "existing-qbase",
      title: "已有 qbase 知识库",
      badge: "零改动接入",
      description: "包含 .qbase/config.yaml，直接登记到列表不改动任何文件",
      path: "/Users/demo/Documents/existing-qbase",
    },
    {
      id: "plain-obsidian",
      title: "普通 Obsidian 笔记库",
      badge: "无损接入",
      description: "包含 .obsidian/ 目录，仅写入极简内核并保留原有笔记",
      path: "/Users/demo/Obsidian/ReadingNotes",
    },
    {
      id: "code-repo",
      title: "代码工程仓库",
      badge: "二次确认",
      description: "包含 .git 与 package.json，触发代码仓库保护提示",
      path: "/Users/demo/code/web-app",
    },
    {
      id: "cloud-sync",
      title: "iCloud Drive 云盘目录",
      badge: "云盘风险",
      description: "位于 iCloud Drive 同步区内，展示云盘冲突风险提示",
      path: "/Users/demo/Library/Mobile Documents/com~apple~CloudDocs/Notes",
    },
  ];
}

export function createMockAutostartController(
  platform: PreviewPlatform,
  initialMode: PreviewAutostartMode,
  onChange?: (nextMode: PreviewAutostartMode) => void,
) {
  let mode: PreviewAutostartMode =
    platform === "windows" && initialMode === "pending_approval" ? "enabled" : initialMode;

  const toStatus = (): AutostartStatus => {
    if (platform === "windows") {
      return {
        supported: true,
        enabled: mode === "enabled",
      };
    }
    if (mode === "pending_approval") {
      return {
        supported: true,
        enabled: false,
        pending_approval: true,
        reason: "已在系统注册登录项，请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动。",
      };
    }
    return {
      supported: true,
      enabled: mode === "enabled",
    };
  };

  return {
    getStatus: (): AutostartStatus => toStatus(),
    setEnabled: (enabled: boolean): AutostartStatus => {
      mode = enabled ? "enabled" : "disabled";
      onChange?.(mode);
      return toStatus();
    },
    setMode: (nextMode: PreviewAutostartMode): AutostartStatus => {
      mode = platform === "windows" && nextMode === "pending_approval" ? "enabled" : nextMode;
      return toStatus();
    },
  };
}

export type PreviewHostController = {
  readonly host: HostBridge;
  readonly setAutostartMode: (mode: PreviewAutostartMode) => void;
};

export type CreatePreviewHostOptions = {
  config: PreviewConfig;
  initialSettingsSection?: SettingsSection;
  onCliReady?: () => void;
  onOpenSettings?: (section?: "about" | "cli") => void;
  onInstall?: () => void;
  onAutostartChanged?: (nextMode: PreviewAutostartMode) => void;
  onPickDirectory?: () => Promise<string | null>;
};

export function createPreviewHost({
  config,
  initialSettingsSection,
  onCliReady,
  onOpenSettings,
  onInstall,
  onAutostartChanged,
  onPickDirectory,
}: CreatePreviewHostOptions): PreviewHostController {
  const isDesktop = config.host === "desktop";
  const autostartController = createMockAutostartController(
    config.platform,
    config.autostart,
    onAutostartChanged,
  );

  const guiUpdate = resolveGuiUpdateForConfig(config);
  const supported = isDesktop && config.surface === "settings" && config.cli !== "legacy";
  let state = config.cli;
  const cliStatus = (): Awaited<ReturnType<HostBridge["cliLauncher"]["getStatus"]>> =>
    !supported || state === "legacy" ? { supported: false } : {
      supported: true, state,
      path: config.platform === "windows" ? "%LOCALAPPDATA%\\Programs\\qbase\\managed\\bin\\qbase.cmd" : "~/.local/bin/qbase",
      in_path: config.platform === "windows",
    };

  const host: HostBridge = {
    desktop: isDesktop,
    platform: config.platform,
    initialSurface: config.surface === "settings" ? "settings" : "main",
    ...(initialSettingsSection && { initialSettingsSection }),
    guiUpdate,
    ...(isDesktop && config.scenario === "manual-gui-update" && { runtimeLocation: "mounted_volume" as const }),
    ...(isDesktop && config.cli !== "legacy" && { guiVersion: config.scenario === "channel-skew" ? "0.2.0" : "0.2.0-preview.3" }),
    expiredMessage: isDesktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui",
    openSurface(surface: Surface, options?: { section?: "about" | "cli" }) {
      if (isDesktop) {
        if (surface === "settings") onOpenSettings?.(options?.section === "about" || options?.section === "cli" ? options.section : undefined);
        return;
      }
      if (typeof location !== "undefined") {
        const section = options?.section === "about" || options?.section === "cli" ? options.section : undefined;
        location.hash = surface === "settings" ? (section ? `#/settings?section=${section}` : "#/settings") : "";
      }
    },
    cliLauncher: {
      supported,
      async getStatus() { return cliStatus(); },
      async ensure() {
        if (supported && state === "disabled") {
          state = "enabled";
          onCliReady?.();
        }
        return cliStatus();
      },
    },
    serviceLifecycle: {
      supported,
      supportsUpdateAll: supported && config.host === "desktop" && config.cli !== "legacy",
      async run(action) {
        if (!supported) return { supported };
        await new Promise(resolve => setTimeout(resolve, 650));
        if (action === "repair" || action === "uninstall") onInstall?.();
        return { supported };
      },
    },
    autostart: {
      supported: isDesktop,
      async getStatus() {
        if (!isDesktop) return { supported: false, enabled: false };
        return autostartController.getStatus();
      },
      async setEnabled(enabled: boolean) {
        if (!isDesktop) return { supported: false, enabled: false };
        await new Promise(resolve => setTimeout(resolve, 350));
        return autostartController.setEnabled(enabled);
      },
    },
    directoryPicker: {
      supported: isDesktop,
      async pick() {
        if (!isDesktop || !onPickDirectory) return null;
        return onPickDirectory();
      },
    },
  };

  return {
    host,
    setAutostartMode(mode: PreviewAutostartMode) {
      autostartController.setMode(mode);
    },
  };
}

function buildPlatformPaths(platform: PreviewPlatform) {
  if (platform === "windows") {
    return {
      summaryPlatform: "win32" as VaultSummaryPlatform,
      defaultRoot: "C:\\Users\\demo\\qbase",
      defaultRootCanonical: "C:\\Users\\demo\\qbase",
      mainDisplay: "C:\\Users\\demo\\qbase\\my-qbase",
      mainCanonical: "C:\\Users\\demo\\qbase\\my-qbase",
      workDisplay: "C:\\Users\\demo\\qbase\\work-notes",
      workCanonical: "C:\\Users\\demo\\qbase\\work-notes",
      backupLocal: "C:\\Users\\demo\\qbase-backups\\my-qbase",
      backupExternal: "E:\\Backups\\qbase\\my-qbase",
      workBackupLocal: "C:\\Users\\demo\\qbase-backups\\work-notes",
      discoveredObsidian: [
        {
          name: "ReadingNotes",
          path: "C:\\Users\\demo\\Obsidian\\ReadingNotes",
          registered: false,
          isQbase: false,
        },
        {
          name: "ResearchVault",
          path: "C:\\Users\\demo\\qbase-archive\\ResearchVault",
          registered: false,
          isQbase: true,
        },
      ] satisfies ObsidianDiscoveredVault[],
    };
  }
  return {
    summaryPlatform: "darwin" as VaultSummaryPlatform,
    defaultRoot: "~/qbase",
    defaultRootCanonical: "/Users/demo/qbase",
    mainDisplay: "~/qbase/my-qbase",
    mainCanonical: "/Users/demo/qbase/my-qbase",
    workDisplay: "~/qbase/work-notes",
    workCanonical: "/Users/demo/qbase/work-notes",
    backupLocal: "~/Library/Application Support/qbase/backups/my-qbase",
    backupExternal: "/Volumes/ArchiveSSD/qbase-backups/my-qbase",
    workBackupLocal: "~/Library/Application Support/qbase/backups/work-notes",
    discoveredObsidian: [
      {
        name: "ReadingNotes",
        path: "/Users/demo/Obsidian/ReadingNotes",
        registered: false,
        isQbase: false,
      },
      {
        name: "ResearchVault",
        path: "/Users/demo/Documents/ResearchVault",
        registered: false,
        isQbase: true,
      },
    ] satisfies ObsidianDiscoveredVault[],
  };
}

function buildConnectorsFromIntegrations(
  platform: PreviewPlatform,
  clients: IntegrationsStatus["clients"],
  obsidian: IntegrationsStatus["obsidian"],
): ExternalAppConnectorStatus[] {
  const isMac = platform === "macos";
  const folderConnector: ExternalAppConnectorStatus = {
    id: "folder",
    kind: "system",
    label: isMac ? "访达" : "文件资源管理器",
    detected: true,
    state: "ready",
    capabilities: ["open_vault"],
  };
  const obsidianConnector: ExternalAppConnectorStatus = {
    id: "obsidian",
    kind: "editor",
    label: "Obsidian",
    detected: obsidian.installed,
    state: obsidian.installed ? "ready" : "not_installed",
    capabilities: obsidian.installed ? ["open_vault"] : [],
    ...(obsidian.vaultCount > 0 ? { detail: `${obsidian.vaultCount} 个本地库` } : {}),
  };
  const aiConnectors: ExternalAppConnectorStatus[] = clients.map((c) => {
    const state = c.linkedExternal
      ? "linked_external"
      : c.skillInstalled
        ? c.outdated
          ? "skill_outdated"
          : "ready"
        : c.detected
          ? "installed_unregistered"
          : "not_installed";
    if (c.target === "codex") {
      const detected = c.detected;
      const canOpen = detected && isMac;
      const canInstallSkill = !c.linkedExternal && (detected || c.skillInstalled);
      return {
        id: "codex",
        kind: "ai_agent",
        label: c.label,
        detected,
        state,
        capabilities: [
          ...(canOpen ? (["open_vault"] as const) : []),
          ...(canInstallSkill ? (["install_skill"] as const) : []),
          "copy_launch_command",
          "copy_starter_prompt",
        ],
        ...(c.skillInstalled && !c.linkedExternal ? { supportsUninstallSkill: true } : {}),
        ...(canOpen ? { supportsNewChat: true } : {}),
        ...(c.linkedExternal
          ? { guidance: { summary: "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。" } }
          : {}),
      };
    }
    if (c.target === "workbuddy") {
      const canOpen = c.detected;
      const detected = c.detected;
      const canInstallSkill = !c.linkedExternal && (detected || c.skillInstalled);
      return {
        id: "workbuddy",
        kind: "ai_agent",
        label: c.label,
        detected,
        state: state === "not_installed" && canOpen ? "ready" : state,
        capabilities: [
          ...(canOpen ? (["open_vault", "copy_starter_prompt"] as const) : []),
          ...(canInstallSkill ? (["install_skill"] as const) : []),
        ],
        ...(c.skillInstalled && !c.linkedExternal ? { supportsUninstallSkill: true } : {}),
        ...(canOpen ? { supportsNewChat: true } : {}),
        ...(c.linkedExternal
          ? { guidance: { summary: "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。" } }
          : {}),
      };
    }
    const canInstallSkill = !c.linkedExternal && (c.detected || c.skillInstalled);
    return {
      id: c.target,
      kind: "ai_agent",
      label: c.label,
      detected: c.detected,
      state,
      capabilities: canInstallSkill ? ["install_skill"] : [],
      ...(c.skillInstalled && !c.linkedExternal ? { supportsUninstallSkill: true } : {}),
      ...(c.linkedExternal
        ? { guidance: { summary: "此工具的 Skill 目录链接到了其他位置，请前往原目录更新。" } }
        : {}),
    };
  });
  return [folderConnector, obsidianConnector, ...aiConnectors];
}

function buildInitialIntegrations({ platform, env }: PreviewConfig): IntegrationsStatus {
  const clients: IntegrationsStatus["clients"] = [
    {
      target: "codex",
      label: "Codex",
      detected: true,
      skillInstalled: true,
      installedVersion: "0.2.0",
      expectedVersion: "0.2.0",
      outdated: false,
      installCommand: "qbase skill install --target codex",
    },
    {
      target: "agy",
      label: "Antigravity",
      detected: true,
      skillInstalled: false,
      expectedVersion: "0.2.0",
      outdated: false,
      installCommand: "qbase skill install --target agy",
    },
    {
      target: "workbuddy",
      label: "WorkBuddy",
      detected: platform === "macos" || platform === "windows",
      skillInstalled: platform === "macos" || platform === "windows",
      ...(platform === "macos" || platform === "windows" ? { installedVersion: "0.2.0" } : {}),
      expectedVersion: "0.2.0",
      outdated: false,
      installCommand: "qbase skill install --target workbuddy",
    },
    {
      target: "claude",
      label: "Claude Code",
      detected: true,
      skillInstalled: true,
      installedVersion: "0.1.4",
      expectedVersion: "0.2.0",
      outdated: true,
      installCommand: "qbase skill install --target claude",
    },
    {
      target: "pi",
      label: "Pi Agent",
      detected: false,
      skillInstalled: false,
      expectedVersion: "0.2.0",
      outdated: false,
      installCommand: "qbase skill install --target pi",
    },
    {
      target: "dsh",
      label: "DSH",
      detected: false,
      skillInstalled: false,
      expectedVersion: "0.2.0",
      outdated: false,
      installCommand: "qbase skill install --target dsh",
    },
  ];
  for (const client of clients) {
    const desktop = client.target === "codex" || client.target === "workbuddy";
    if (env === "cli-only") client.detected = client.target === "agy" || client.target === "claude";
    if (env === "no-ai" || env === "no-skill") client.detected = env === "no-skill" && desktop;
    if (!client.detected || env === "no-skill") {
      client.skillInstalled = false;
      client.outdated = false;
      delete client.installedVersion;
    }
  }
  const obsidian = { installed: true, vaultCount: 3 };
  return decodeIntegrationsStatus({
    clients,
    codexApp: { installed: platform === "macos" && clients.some(c => c.target === "codex" && c.detected) },
    obsidian,
    connectors: buildConnectorsFromIntegrations(platform, clients, obsidian),
  });
}

function probePath(
  platform: PreviewPlatform,
  rawPath: string,
  registeredCanonicalPaths: Set<string>,
): VaultProbeResult {
  const canonical = toCanonicalPath(platform, rawPath.trim());
  const lower = canonical.toLowerCase();

  let cloudSyncWarning: VaultProbeResult["cloudSyncWarning"];
  if (lower.includes("mobile documents") || lower.includes("icloud")) {
    cloudSyncWarning = {
      provider: "icloud",
      message:
        "检测到该目录位于 iCloud Drive 云盘同步区，可能引发版本库锁冲突或文件损坏；建议改用非云盘本地目录（如 ~/qbase）。",
    };
  } else if (lower.includes("onedrive")) {
    cloudSyncWarning = {
      provider: "onedrive",
      message:
        "检测到该目录位于 OneDrive 云盘同步区，可能引发版本库锁冲突或文件损坏；建议改用非云盘本地目录（如 C:\\Users\\demo\\qbase）。",
    };
  } else if (lower.includes("/desktop") || lower.includes("\\desktop") || lower.includes("/documents/icloud")) {
    cloudSyncWarning = {
      provider: "desktop_documents",
      message:
        "检测到该目录位于系统桌面或文稿同步区，如已开启云盘同步可能引发冲突；建议改用独立的非同步目录。",
    };
  } else if (lower.includes("dropbox")) {
    cloudSyncWarning = {
      provider: "dropbox",
      message: "检测到该目录位于 Dropbox 同步区，可能引发版本库冲突；建议使用非云盘本地目录。",
    };
  } else if (lower.includes("google drive")) {
    cloudSyncWarning = {
      provider: "google_drive",
      message: "检测到该目录位于 Google Drive 同步区，可能引发版本库冲突；建议使用非云盘本地目录。",
    };
  }

  const alreadyRegistered = registeredCanonicalPaths.has(pathKey(platform, canonical));

  // A new child of a preset folder inherits cloud risk, not the parent's contents.
  const folder = basenameOf(lower);
  if (alreadyRegistered || folder === "existing-qbase" || folder === "researchvault") {
    return decodeVaultProbe({
      kind: "existing_qbase",
      exists: true,
      alreadyRegistered,
      hasObsidian: lower.includes("obsidian") || lower.includes("researchvault"),
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    });
  }

  if (folder === "web-app" || folder === "app") {
    return decodeVaultProbe({
      kind: "code_repo_warning",
      exists: true,
      alreadyRegistered: false,
      hasObsidian: false,
      codeSignals: [".git", "package.json"],
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    });
  }

  const hasObsidian = folder === "readingnotes" || folder === "notes" || folder === "obsidian";
  if (hasObsidian) {
    return decodeVaultProbe({
      kind: "plain_or_obsidian",
      exists: true,
      alreadyRegistered: false,
      hasObsidian,
      ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
    });
  }

  return decodeVaultProbe({
    kind: "empty_new",
    exists: false,
    alreadyRegistered: false,
    hasObsidian: false,
    ...(cloudSyncWarning ? { cloudSyncWarning } : {}),
  });
}

type MockClient = Client & {
  publishVaultSnapshot(): void;
  /** Client error reports the preview would have sent, in arrival order. */
  reportedClientErrors: ClientErrorReport[];
};

export function createMockClient({
  config,
  preferences = createPreviewPreferences(config.theme),
  now = () => new Date(),
  isObsidianRunning,
  onVaultChange,
  onNativeAction,
  onDisconnect,
  getUpgradeRequired,
}: CreateMockClientOptions): MockClient {
  const paths = buildPlatformPaths(config.platform);
  const scope: Scope = config.host === "browser-ro" ? "read" : "read_write";
  let active = true;
  const isActive = () => active && !getUpgradeRequired?.();
  let nextVaultSeq = 3;
  let commitSeq = 100;

  const integrations: IntegrationsStatus = buildInitialIntegrations(config);
  const installedClientsSummary = () => {
    const installed = integrations.clients.filter((c) => c.skillInstalled).map((c) => c.target);
    return { installedCount: installed.length, installedClients: installed };
  };

  // Simulated published Skill: same version string as the bundled copy but different
  // bytes, so the preview exercises the content-drift path rather than a version bump.
  let remoteSkill: IntegrationsStatus["skillUpdateCheck"];
  // Clients whose copy already matches that remote Skill; a repeat check must not
  // re-flag them until they are uninstalled again.
  const syncedTargets = new Set<SkillClientTarget>();
  const blockedSkill = config.env === "skill-blocked";
  if (blockedSkill || config.env === "skill-batch") {
    remoteSkill = { checkedAt: new Date().toISOString(), latestVersion: "0.2.1", latestSha256: "a".repeat(64) };
    for (const item of integrations.clients) {
      item.expectedVersion = "0.2.1";
      item.outdated = item.skillInstalled;
    }
  }
  function skillReport(): IntegrationsStatus["skillUpdate"] {
    if (!remoteSkill) return;
    const outdatedClients = integrations.clients.filter(c => c.skillInstalled && c.outdated && !c.linkedExternal && !blockedSkill).map(c => c.target);
    return {
      channel: "beta", latestVersion: remoteSkill.latestVersion, summary: "新增整理笔记和保存快照的使用示例。",
      status: blockedSkill ? "requires_cli_update" : outdatedClients.length ? "update_available" : "current",
      outdatedClients,
      clients: integrations.clients.map(c => ({
        target: c.target, ...(c.installedVersion && { installedVersion: c.installedVersion }),
        status: c.linkedExternal ? "linked" : !c.skillInstalled ? "not_installed" : blockedSkill ? "requires_cli_update" : c.outdated ? "update_available" : "current",
      })),
    };
  }
  const integrationsStatusPayload = () => ({
    ...(config.cli === "legacy" ? {} : { cliLauncherState: config.cli }),
    clients: integrations.clients.map((c) => ({ ...c })),
    codexApp: { ...integrations.codexApp },
    obsidian: { ...integrations.obsidian },
    connectors: buildConnectorsFromIntegrations(
      config.platform,
      integrations.clients,
      integrations.obsidian,
    ),
    ...(remoteSkill && { skillUpdateCheck: { ...remoteSkill }, skillUpdate: skillReport() }),
  });

  const obsidianVaults: ObsidianDiscoveredVault[] = paths.discoveredObsidian.map((v) => ({ ...v }));
  const listeners = new Set<(event: DaemonEvent) => void>();
  const vaultsMap = new Map<string, VaultFixtureState>();

  const seedWorkspaces = config.scenario !== "zero-vault";
  if (seedWorkspaces) {
    const currentNow = now();
    const fp1 = makeFingerprint("1000000000000001");
    const vk1 = seedVaults[0].vaultKey;
    const snapshots1: Snapshot[] = [
      { commit: makeCommitHash(96), date: isoDaysAgo(currentNow, 0, 25), message: "整理本周架构复盘与项目进展" },
      { commit: makeCommitHash(95), date: isoDaysAgo(currentNow, 1, 120), message: "补充跨平台备份恢复核对清单" },
      { commit: makeCommitHash(94), date: isoDaysAgo(currentNow, 3, 45), message: "归档 3 篇阅读笔记与参考截图" },
      { commit: makeCommitHash(93), date: isoDaysAgo(currentNow, 7, 10), message: "更新 wiki 索引与项目卡片" },
      { commit: makeCommitHash(92), date: isoDaysAgo(currentNow, 18, 60), message: "记录季度目标回顾" },
      { commit: makeCommitHash(91), date: isoDaysAgo(currentNow, 41, 0), message: "初始化本地知识库" },
    ];
    vaultsMap.set(vk1, {
      vault: {
        vaultKey: vk1,
        name: seedVaults[0].name,
        status: "ready",
        writable: true,
        warnings: [],
        vaultFingerprint: fp1,
      },
      status: {
        clean: false,
        entries: [
          { status: "M", path: "daily/2026-12-22.md" },
          { status: "??", path: "projects/ui-workbench-notes.md" },
          { status: "M", path: "wiki/local-backup-checklist.md" },
          { status: "D", path: "notes/draft-scratch.md" },
        ],
        staged: 0,
        untracked: 1,
        vaultFingerprint: fp1,
      },
      summary: {
        folderName: "my-qbase",
        displayPath: paths.mainDisplay,
        canonicalPath: paths.mainCanonical,
        // 41 days ago + inclusive day counting = 42 天
        firstSnapshotAt: isoDaysAgo(currentNow, 41, 0),
        snapshotCount: snapshots1.length,
        noteCount: 128,
        blobCount: 34,
        platform: paths.summaryPlatform,
        obsidian: { state: config.env === "obsidian-running" ? "installed_unregistered" : "registered" },
        skills: installedClientsSummary(),
      },
      snapshots: snapshots1,
      backups: [
        {
          name: "default-local",
          online: true,
          autoOnSnapshot: true,
          isDefault: true,
          displayPath: paths.backupLocal,
          stats: {
            initialized: true,
            totalBytes: 48_620_000,
            repoBytes: 6_420_000,
            blobBytes: 42_200_000,
            blobCount: 34,
            snapshotCount: snapshots1.length,
            noteFileCount: 128,
            lastBackupAt: isoDaysAgo(currentNow, 0, 24),
          },
        },
        {
          name: "archive-ssd",
          online: true,
          autoOnSnapshot: false,
          isDefault: false,
          displayPath: paths.backupExternal,
          stats: {
            initialized: true,
            totalBytes: 47_910_000,
            repoBytes: 6_110_000,
            blobBytes: 41_800_000,
            blobCount: 33,
            snapshotCount: snapshots1.length - 1,
            noteFileCount: 126,
            lastBackupAt: isoDaysAgo(currentNow, 2, 15),
          },
        },
      ],
      check: {
        report: {
          ok: true,
          missingBlobs: [],
          orphanBlobs: [],
          brokenBlobLinks: [],
          unmanagedAttachments: [],
        },
        systemJunkFiles: [],
        cleanedJunkFiles: [],
        fixedLinks: [],
      },
    });

    const fp2 = makeFingerprint("2000000000000002");
    const vk2 = seedVaults[1].vaultKey;
    const snapshots2: Snapshot[] = [
      { commit: makeCommitHash(52), date: isoDaysAgo(currentNow, 0, 180), message: "整理会议纪要与行动项" },
      { commit: makeCommitHash(51), date: isoDaysAgo(currentNow, 13, 0), message: "初始化工作知识库" },
    ];
    vaultsMap.set(vk2, {
      vault: {
        vaultKey: vk2,
        name: seedVaults[1].name,
        status: "ready",
        writable: true,
        warnings: [],
        vaultFingerprint: fp2,
      },
      status: {
        clean: true,
        entries: [],
        staged: 0,
        untracked: 0,
        vaultFingerprint: fp2,
      },
      summary: {
        folderName: "work-notes",
        displayPath: paths.workDisplay,
        canonicalPath: paths.workCanonical,
        firstSnapshotAt: isoDaysAgo(currentNow, 13, 0),
        snapshotCount: snapshots2.length,
        noteCount: 46,
        blobCount: 9,
        platform: paths.summaryPlatform,
        obsidian: { state: "installed_unregistered" },
        skills: installedClientsSummary(),
      },
      snapshots: snapshots2,
      backups: [
        {
          name: "default-local",
          online: true,
          autoOnSnapshot: true,
          isDefault: true,
          displayPath: paths.workBackupLocal,
          stats: {
            initialized: true,
            totalBytes: 12_480_000,
            repoBytes: 1_980_000,
            blobBytes: 10_500_000,
            blobCount: 9,
            snapshotCount: snapshots2.length,
            noteFileCount: 46,
            lastBackupAt: isoDaysAgo(currentNow, 0, 178),
          },
        },
      ],
      check: {
        report: {
          ok: true,
          missingBlobs: [],
          orphanBlobs: [],
          brokenBlobLinks: [],
          unmanagedAttachments: [],
        },
        systemJunkFiles: [],
        cleanedJunkFiles: [],
        fixedLinks: [],
      },
    });
  }

  function getRegisteredCanonicalSet(): Set<string> {
    const out = new Set<string>();
    for (const entry of vaultsMap.values()) {
      if (entry.summary.canonicalPath) out.add(pathKey(config.platform, entry.summary.canonicalPath));
    }
    return out;
  }

  function createVaultState(vaultKey: string, name: string, canonicalPath: string, hasObsidian: boolean): VaultFixtureState {
    const currentNow = now();
    const fp = makeFingerprint(vaultKey.slice(3));
    const initCommit = makeCommitHash(++commitSeq);
    const displayPath = toDisplayPath(config.platform, canonicalPath);
    const backupPath = joinPlatformPath(
      config.platform,
      config.platform === "windows" ? "C:\\Users\\demo\\qbase-backups" : "~/Library/Application Support/qbase/backups",
      name,
    );
    const initialSnap: Snapshot = {
      commit: initCommit,
      date: currentNow.toISOString(),
      message: "初始化知识库并保存首个版本",
    };

    return {
      vault: {
        vaultKey,
        name,
        status: "ready",
        writable: true,
        warnings: [],
        vaultFingerprint: fp,
      },
      status: {
        clean: true,
        entries: [],
        staged: 0,
        untracked: 0,
        vaultFingerprint: fp,
      },
      summary: {
        folderName: name,
        displayPath,
        canonicalPath,
        firstSnapshotAt: currentNow.toISOString(),
        snapshotCount: 1,
        noteCount: hasObsidian ? 24 : 3,
        blobCount: hasObsidian ? 5 : 0,
        platform: paths.summaryPlatform,
        obsidian: { state: hasObsidian ? "registered" : "installed_unregistered" },
        skills: installedClientsSummary(),
      },
      snapshots: [initialSnap],
      backups: [
        {
          name: "default-local",
          online: true,
          autoOnSnapshot: true,
          isDefault: true,
          displayPath: backupPath,
          stats: {
            initialized: true,
            totalBytes: hasObsidian ? 4_200_000 : 120_000,
            repoBytes: hasObsidian ? 820_000 : 120_000,
            blobBytes: hasObsidian ? 3_380_000 : 0,
            blobCount: hasObsidian ? 5 : 0,
            snapshotCount: 1,
            noteFileCount: hasObsidian ? 24 : 3,
            lastBackupAt: currentNow.toISOString(),
          },
        },
      ],
      check: {
        report: {
          ok: true,
          missingBlobs: [],
          orphanBlobs: [],
          brokenBlobLinks: [],
          unmanagedAttachments: [],
        },
        systemJunkFiles: [],
        cleanedJunkFiles: [],
        fixedLinks: [],
      },
    };
  }

  function requireActive(): void {
    if (getUpgradeRequired?.()) throw Error("UPGRADE_REQUIRED");
    if (!active) {
      throw new Error("会话已断开");
    }
  }

  async function changeSkill(target: SkillClientTarget, installed: boolean): Promise<IntegrationsStatus> {
    if (typeof window !== "undefined") {
      await new Promise(resolve => window.setTimeout(resolve, config.slow ? 700 : 320));
    }
    requireWritable();
    const item = integrations.clients.find((c) => c.target === target);
    if (!item) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    if (item.linkedExternal) throw new Error("请前往原目录管理 Skill");
    item.skillInstalled = installed;
    if (installed) {
      item.detected = true;
      item.installedVersion = item.expectedVersion ?? "0.2.0";
    } else {
      delete item.installedVersion;
    }
    item.outdated = false;
    if (installed && remoteSkill) syncedTargets.add(target);
    else syncedTargets.delete(target);
    const nextSkills = installedClientsSummary();
    for (const state of vaultsMap.values()) {
      state.summary.skills = nextSkills;
    }
    return decodeIntegrationsStatus(integrationsStatusPayload());
  }

  function requireWritable(): void {
    requireActive();
    if (scope !== "read_write") {
      throw Object.assign(new Error("当前为只读会话"), { code: "FORBIDDEN" });
    }
  }

  const isChannelSkew = config.scenario === "channel-skew";
  const initialHealth: DaemonHealth = {
    pid: config.platform === "windows" ? 14820 : 42819,
    instance_id: `preview-${config.platform}-${config.scenario}`,
    install_id: "inst_preview_00000001",
    release_id: isChannelSkew ? "preview-20261215-7a9c12e4f0b1" : "preview-20261222-9f4e21a8c3d0",
    channel: "beta",
    daemon_version: isChannelSkew ? "0.2.0-preview.3" : "0.2.0-preview.5",
    ipc_protocol_version: 1,
    capabilities: [
      "vaults", "snapshots", "backups", "onboarding", "integrations",
      CAPABILITIES.DIAGNOSTICS_OPEN_LOGS, CAPABILITIES.DIAGNOSTICS_CLIENT_ERROR,
      CAPABILITIES.HTTP_PREFERENCES_V1, CAPABILITIES.HTTP_BOOTSTRAP_V1, CAPABILITIES.TRAY_MENU, CAPABILITIES.TRAY_ACTION,
      CAPABILITIES.UPDATE_PASSIVE_CHECK, CAPABILITIES.UPDATE_VERSION_NOTICE, CAPABILITIES.INTEGRATIONS_SKILL_BUNDLE_V1,
      CAPABILITIES.INTEGRATIONS_SKILL_UNINSTALL, CAPABILITIES.INTEGRATIONS_SKILL_UPDATE_CHECK,
      CAPABILITIES.VAULTS_UNREGISTER, CAPABILITIES.OBSIDIAN_REGISTER,
    ],
    ui_mode: config.host === "desktop" ? "desktop" : "browser",
    ui_version: "0.2.0-preview.5",
    max_scope: scope,
    draining: false,
    in_flight: 0,
  };

  function resourceData(path: string) {
    const [pathname] = path.split("?");

    if (pathname === "vaults") {
      return Array.from(vaultsMap.values(), (v) => ({ ...v.vault, path: v.summary.canonicalPath ?? v.summary.displayPath }));
    }
    if (pathname === "onboarding/context") {
      const ctx: OnboardingContext = {
        defaultRoot: paths.defaultRoot,
        sessionKind: config.host === "desktop" ? "desktop" : "browser",
        obsidianInstalled: true,
        obsidianVaults: obsidianVaults.map((v) => ({ ...v })),
      };
      return ctx;
    }
    if (pathname === "integrations/status") return integrationsStatusPayload();

    const vaultMatch = /^vaults\/(vk_[0-9a-f]{16})\/(status|summary|snapshots|backups|check)$/.exec(pathname ?? "");
    if (vaultMatch) {
      const vaultKey = vaultMatch[1]!;
      const resource = vaultMatch[2]!;
      const state = vaultsMap.get(vaultKey);
      if (!state) throw new Error("NOT_FOUND");
      if (resource === "status") {
        return {
          ...state.status,
          entries: state.status.entries.map((e) => ({ ...e })),
        };
      }
      if (resource === "summary") {
        return {
          ...state.summary,
          obsidian: { ...state.summary.obsidian },
          skills: installedClientsSummary(),
        };
      }
      if (resource === "snapshots") {
        return state.snapshots.map((s) => ({ ...s }));
      }
      if (resource === "backups") {
        return (
          state.backups.map((b) => ({
            ...b,
            ...(b.stats ? { stats: { ...b.stats } } : {}),
          }))
        );
      }
      if (resource === "check") {
        return {
          ...state.check,
          report: { ...state.check.report },
        };
      }
    }

    throw new Error(`NOT_FOUND: ${path}`);
  }

  const client: MockClient = {
    reportedClientErrors: [],
    publishVaultSnapshot() {
      if (config.surface !== "main") return;
      onVaultChange?.({
        action: "snapshot",
        vaults: Array.from(vaultsMap.values(), ({ vault }) => ({ vaultKey: vault.vaultKey, name: vault.name })),
      });
    },
    initialHealth,
    shellHint: config.host === "desktop" && config.surface === "main" ? (vaultsMap.size ? "workspace" : "welcome") : undefined,
    async preferences(signal, patch) {
      signal.throwIfAborted();
      requireActive();
      if (patch !== undefined) {
        if (scope !== "read_write") throw Error("FORBIDDEN");
        preferences.update(patch);
      }
      return preferences.read();
    },
    async readBootstrap(vaultKey, signal = new AbortController().signal) {
      if (config.slow) await delayRead(signal);
      requireActive();
      const target = vaultsMap.get(vaultKey ?? "") ?? vaultsMap.values().next().value;
      const key = target?.vault.vaultKey;
      return decodeBootstrap({
        bootstrap_version: 1, preferences: preferences.read(),
        vaults: resourceData("vaults"),
        integrations: resourceData("integrations/status"),
        ...(!target && { onboardingContext: resourceData("onboarding/context") }),
        ...(target?.vault.status === "ready" && {
          activeVaultKey: key,
          activeVault: {
            status: resourceData(`vaults/${key}/status`),
            summary: resourceData(`vaults/${key}/summary`),
            snapshots: target.snapshots.slice(0, 10),
            backups: resourceData(`vaults/${key}/backups`),
          },
        }),
      });
    },
    scope,
    isActive,
    async disconnect(): Promise<void> {
      active = false;
      onDisconnect?.();
    },
    async read<T>(path: string, decode: (value: unknown) => T, signal: AbortSignal): Promise<T> {
      if (config.slow) await delayRead(signal);
      requireActive();
      return decode(resourceData(path));
    },
    async readHealth(_signal: AbortSignal): Promise<DaemonHealth> {
      requireActive();
      return initialHealth;
    },
    async checkUpdates(signal: AbortSignal): Promise<UpdateCheckReport> {
      await delayRead(signal, config.slow ? undefined : 400);
      requireActive();
      const outdatedSkills = integrations.clients.filter((c) => c.skillInstalled && c.outdated).map((c) => c.target);
      const skills = { outdatedSkills, ...(remoteSkill && { skillUpdate: skillReport() }) };
      if (config.scenario === "manual-gui-update") {
        return decodeUpdateCheck({
          version: "0.2.0-preview.5", available: "0.2.0-preview.6", channel: "beta", needsUpdate: true, ...skills,
          gui: { published: true, version: "0.2.0-preview.6", delivery: "manual",
            downloadUrl: "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-0.2.0-preview.6.exe",
            releaseNotes: { summary: "更新桌面端启动体验。" } },
        });
      }
      if (config.scenario === "channel-skew") {
        return decodeUpdateCheck({
          version: "0.2.0-preview.3",
          available: "0.2.0-preview.5",
          channel: "beta",
          releaseNotes: {
            summary: "本地服务现在能更快地检查知识库状态。",
            items: ["减少了大型知识库的重复扫描。", "备份失败时会提示如何重试。"],
            url: "https://qbase.zgq.me/changelog.md",
          },
          needsUpdate: true,
          ...skills,
        });
      }
      return decodeUpdateCheck({
        version: "0.2.0-preview.5",
        available: "0.2.0-preview.5",
        channel: "beta",
        needsUpdate: false,
        ...skills,
      });
    },
    async checkUpdatesPassive(signal: AbortSignal): Promise<PassiveUpdateCheckResponse> {
      if (!preferences.read().autoCheckUpdates) return { status: "disabled", checkedAt: Date.now(), report: null };
      return { status: "checked", checkedAt: Date.now(), report: await client.checkUpdates(signal) };
    },
    // Preview keeps reports in memory instead of writing a local ui.log.
    reportClientError(payload) {
      client.reportedClientErrors.push({ ...payload });
    },
    async versionNotice() { return { notice: null, serviceNoticeDelivered: false }; },
    async openLogs() {
      requireWritable();
      onNativeAction?.({
        kind: "open-logs", target: "logs", platform: config.platform, vaultName: "",
        path: "runtime/logs", message: "模拟动作：打开本地日志目录 runtime/logs",
      });
    },
    async openBackupDir(key: string, targetName: string): Promise<void> {
      requireWritable();
      const state = vaultsMap.get(key);
      if (!state) throw new Error("NOT_FOUND");
      const target = state.backups.find((b) => b.name === targetName);
      if (!target || !target.online) throw new Error("BACKUP_TARGET_NOT_FOUND");
      const appName = config.platform === "macos" ? "访达（Finder）" : "文件资源管理器（Explorer）";
      const targetPath = target.displayPath ?? state.summary.displayPath;
      onNativeAction?.({
        kind: "open-backup",
        target: targetName,
        platform: config.platform,
        vaultName: state.vault.name,
        path: targetPath,
        message: `模拟动作：在 ${appName} 打开备份目录 ${targetPath}`,
      });
    },
    async registerObsidianVault(key, options) {
      requireWritable();
      const state = vaultsMap.get(key);
      if (!state) throw Error("NOT_FOUND");
      const registered = state.summary.obsidian.state === "registered";
      if (!registered && (config.env === "obsidian-running" || isObsidianRunning?.())) return { status: "obsidian_running", opened: false };
      if (!registered) {
        state.summary.obsidian = { state: "registered" };
        integrations.obsidian.vaultCount++;
        obsidianVaults.push({
          name: state.vault.name, path: state.summary.canonicalPath ?? state.summary.displayPath,
          registered: true, isQbase: true,
        });
      }
      const opened = options?.open !== false;
      if (opened) await client.openVault(key, "obsidian");
      return { status: registered ? "already_registered" : "registered", opened };
    },
    async openVault(
      key: string,
      target: "folder" | "obsidian" | "codex" | "workbuddy" = "folder",
      options?: { mode?: "default" | "new" },
    ): Promise<void> {
      requireWritable();
      if (target !== "folder" && target !== "obsidian" && target !== "codex" && target !== "workbuddy") {
        throw Object.assign(new Error("BAD_REQUEST"), { code: "BAD_REQUEST" });
      }
      if (options?.mode !== undefined) {
        if (
          (target !== "workbuddy" && target !== "codex") ||
          (options.mode !== "default" && options.mode !== "new")
        ) {
          throw Object.assign(new Error("BAD_REQUEST"), { code: "BAD_REQUEST" });
        }
      }
      const state = vaultsMap.get(key);
      if (!state) throw new Error("NOT_FOUND");
      if (target === "obsidian" && state.summary.obsidian.state !== "registered") {
        throw Object.assign(new Error("CONFLICT"), { code: "CONFLICT" });
      }
      if ((target === "codex" || target === "workbuddy") &&
          !integrations.connectors?.some(c => c.id === target && c.capabilities.includes("open_vault"))) {
        throw Object.assign(new Error("CONFLICT"), { code: "CONFLICT" });
      }
      const path = state.summary.displayPath;
      let message = "";
      if (target === "folder") {
        const appName = config.platform === "macos" ? "访达（Finder）" : "文件资源管理器（Explorer）";
        message = `模拟动作：在 ${appName} 打开 ${path}`;
      } else if (target === "obsidian") {
        message = `模拟动作：在 Obsidian 打开知识库「${state.vault.name}」（${path}）`;
      } else if (target === "workbuddy") {
        message =
          options?.mode === "new"
            ? `模拟动作：在 WorkBuddy 中新建对话并打开 ${state.summary.canonicalPath ?? path}`
            : `模拟动作：在 WorkBuddy 中打开 ${state.summary.canonicalPath ?? path}`;
      } else {
        message =
          config.platform === "macos"
            ? options?.mode === "new"
              ? `模拟动作：在 Codex Desktop App 中新建对话并打开 ${state.summary.canonicalPath ?? path}`
              : `模拟动作：在 Codex Desktop App 打开 ${state.summary.canonicalPath ?? path}`
            : `模拟动作：在终端启动 Codex（${state.summary.canonicalPath ?? path}）`;
      }
      onNativeAction?.({
        kind: "open-vault",
        target: options?.mode ? `${target}:${options.mode}` : target,
        platform: config.platform,
        vaultName: state.vault.name,
        path,
        message,
      });
    },
    async probeVault(path: string, _signal?: AbortSignal): Promise<VaultProbeResult> {
      requireActive();
      return probePath(config.platform, path, getRegisteredCanonicalSet());
    },
    async createVault(payload: {
      name: string;
      parentDir?: string;
      layout: VaultCreateLayout;
    }): Promise<VaultCreateResult> {
      requireWritable();
      const name = payload.name.trim();
      if (!name) throw Object.assign(new Error("请输入知识库名称"), { code: "BAD_REQUEST" });
      const parentCanonical = payload.parentDir
        ? toCanonicalPath(config.platform, payload.parentDir)
        : paths.defaultRootCanonical;
      const fullCanonical = joinPlatformPath(config.platform, parentCanonical, name);
      if (getRegisteredCanonicalSet().has(pathKey(config.platform, fullCanonical))) {
        throw Object.assign(new Error("目标目录已存在且不为空，请更换名称或切换至「接入已有文件夹」"), { code: "CONFLICT" });
      }
      const vaultKey = `vk_${(nextVaultSeq++).toString(16).padStart(16, "0")}`;
      const state = createVaultState(vaultKey, name, fullCanonical, false);
      vaultsMap.set(vaultKey, state);
      onVaultChange?.({ action: "register", vaultKey, name });
      return decodeVaultCreate({
        vaultKey,
        name,
        path: fullCanonical,
      });
    },
    async unregisterVault(vaultKey: string) {
      requireWritable();
      if (!vaultsMap.delete(vaultKey)) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
      onVaultChange?.({ action: "remove", vaultKey });
      for (const emit of listeners) emit({ v: 1, type: "vaults.changed", ts: Date.now(), payload: {} });
      return { vaultKey, removed: true };
    },
    async attachVault(payload: { path: string; confirmCodeRepo?: boolean }): Promise<VaultAttachResult> {
      requireWritable();
      const probe = probePath(config.platform, payload.path, getRegisteredCanonicalSet());
      if (probe.kind === "code_repo_warning" && !payload.confirmCodeRepo) {
        throw Object.assign(new Error("检测到代码仓库特征文件，需要二次确认"), {
          code: "CODE_REPO_CONFIRM_REQUIRED",
        });
      }
      const canonical = toCanonicalPath(config.platform, payload.path.trim());
      for (const existing of vaultsMap.values()) {
        if (existing.summary.canonicalPath && pathKey(config.platform, existing.summary.canonicalPath) === pathKey(config.platform, canonical)) {
          return decodeVaultAttach({
            vaultKey: existing.vault.vaultKey,
            name: existing.vault.name,
            path: canonical,
            mode: "attached",
          });
        }
      }
      const name = basenameOf(canonical);
      const vaultKey = `vk_${(nextVaultSeq++).toString(16).padStart(16, "0")}`;
      const state = createVaultState(vaultKey, name, canonical, probe.hasObsidian);
      vaultsMap.set(vaultKey, state);
      onVaultChange?.({ action: "register", vaultKey, name });
      for (const item of obsidianVaults) {
        if (toCanonicalPath(config.platform, item.path) === canonical) {
          item.registered = true;
          item.isQbase = true;
        }
      }
      return decodeVaultAttach({
        vaultKey,
        name,
        path: canonical,
        mode: probe.kind === "existing_qbase" ? "attached" : "initialized",
      });
    },
    async integrationsStatus(
      signal: AbortSignal,
      options: { checkSkillUpdates?: boolean } = {},
    ): Promise<IntegrationsStatus> {
      if (config.slow) await delayRead(signal);
      requireActive();
      if (options.checkSkillUpdates) {
        // Abortable round trip so a hanging check cannot wedge the card.
        await delayRead(signal, config.slow ? 900 : 400);
        requireActive();
        remoteSkill = {
          checkedAt: now().toISOString(),
          latestVersion: integrations.clients.find((c) => c.expectedVersion)?.expectedVersion ?? null,
          latestSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        };
        for (const client of integrations.clients) {
          const synced = syncedTargets.has(client.target);
          client.outdated = client.skillInstalled && !synced;
        }
      }
      return decodeIntegrationsStatus(integrationsStatusPayload());
    },
    async updateAllSkills() {
      const targets = skillReport()?.outdatedClients ?? [];
      for (const target of targets) await changeSkill(target, true);
      return {
        results: targets.map(target => ({ target, status: "updated" as const })),
        integrations: decodeIntegrationsStatus(integrationsStatusPayload()),
      };
    },
    async installIntegrationSkill(target: SkillClientTarget) {
      return changeSkill(target, true);
    },
    async uninstallIntegrationSkill(target: SkillClientTarget) {
      return changeSkill(target, false);
    },
    async write(
      key: string,
      op: "snapshot" | "backup/sync",
      expectedVaultFingerprint: string,
      options: object,
    ): Promise<Outcome> {
      if (getUpgradeRequired?.()) return { outcome: "failed", code: "UPGRADE_REQUIRED" };
      if (!active) return { outcome: "failed", code: "UNAUTHORIZED" };
      if (scope !== "read_write") return { outcome: "failed", code: "FORBIDDEN" };
      const state = vaultsMap.get(key);
      if (!state) return { outcome: "failed", code: "NOT_FOUND" };
      if (state.vault.vaultFingerprint !== expectedVaultFingerprint) {
        return { outcome: "failed", code: "VAULT_IDENTITY_MISMATCH" };
      }

      const currentNow = now().toISOString();

      if (op === "snapshot") {
        const opts = options as { message?: string };
        const changedFiles = state.status.entries.length;
        if (changedFiles === 0) {
          return {
            outcome: "succeeded",
            data: {
              created: false,
              commit: null,
              changedFiles: 0,
              backups: [],
              warnings: [],
            },
          };
        }
        const commit = makeCommitHash(++commitSeq);
        state.snapshots.unshift({
          commit,
          date: currentNow,
          message: opts.message?.trim() || "保存知识库快照",
        });
        state.status.clean = true;
        state.status.entries = [];
        state.status.staged = 0;
        state.status.untracked = 0;
        state.summary.snapshotCount = state.snapshots.length;
        if (!state.summary.firstSnapshotAt) {
          state.summary.firstSnapshotAt = currentNow;
        }
        const backupResults: BackupTargetSyncResult[] = [];
        for (const b of state.backups) {
          if (!b.autoOnSnapshot) continue;
          if (!b.online) {
            backupResults.push({ name: b.name, status: "offline", detail: "目标离线" });
            continue;
          }
          if (b.stats) {
            b.stats.initialized = true;
            b.stats.lastBackupAt = currentNow;
            b.stats.snapshotCount = state.snapshots.length;
            b.stats.noteFileCount = state.summary.noteCount;
          }
          backupResults.push({ name: b.name, status: "synced", detail: "已自动同步最新快照" });
        }
        return {
          outcome: "succeeded",
          data: {
            created: true,
            commit,
            changedFiles,
            backups: backupResults,
            warnings: [],
          },
        };
      }

      // op === "backup/sync"
      const opts = options as { targetName?: string };
      const targets = opts.targetName
        ? state.backups.filter((b) => b.name === opts.targetName)
        : state.backups;
      if (opts.targetName && targets.length === 0) {
        return { outcome: "failed", code: "BACKUP_TARGET_NOT_FOUND" };
      }
      const syncResults: BackupTargetSyncResult[] = targets.map((b) => {
        if (!b.online) {
          return { name: b.name, status: "offline", detail: "目标离线" };
        }
        if (b.stats) {
          b.stats.initialized = true;
          b.stats.lastBackupAt = currentNow;
          b.stats.snapshotCount = state.snapshots.length;
          b.stats.noteFileCount = state.summary.noteCount;
          b.stats.blobCount = state.summary.blobCount;
        }
        return { name: b.name, status: "synced", detail: "镜像备份已更新" };
      });
      return {
        outcome: "succeeded",
        data: { targets: syncResults },
      };
    },
    async events(
      _key: string,
      signal: AbortSignal,
      onEvent: (e: DaemonEvent) => void,
      _reconnect: () => void,
      onLimit?: () => void,
    ): Promise<void> {
      if (!isActive() || signal.aborted) return;
      if (config.scenario === "disconnected" && config.disconnectMode === "sse-429") {
        onLimit?.();
        return;
      }
      onEvent({
        v: 1,
        type: "ready",
        ts: Date.now(),
        payload: {
          instance_id: `preview-${config.platform}-${config.scenario}`,
          watch: "ok",
        },
      });
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const channel = new BroadcastChannel(preferences.channel);
        channel.onmessage = () => {
          if (!signal.aborted) onEvent({ v: 1, type: "preferences.changed", ts: Date.now(), payload: {} });
        };
        signal.addEventListener("abort", () => channel.close(), { once: true });
        listeners.add(onEvent);
        signal.addEventListener("abort", () => {
          listeners.delete(onEvent);
          resolve();
        }, { once: true });
      });
    },
  };

  return client;
}

function delayRead(signal: AbortSignal, durationMs = 700): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, durationMs);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
