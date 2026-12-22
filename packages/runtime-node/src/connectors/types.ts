import type {
  ExternalAppConnectorKind,
  ExternalAppConnectorStatus,
  ObsidianVaultState,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";

export type ConnectorPlatform = VaultSummaryPlatform;

export type PlistReader = (plistPath: string, key: string) => Promise<string | null>;

export interface SpawnDetachedOptions {
  platform?: ConnectorPlatform;
  cwd?: string;
  timeoutMs?: number;
  ignoreExitCodeOnWin32?: boolean;
}

export type SpawnDetachedFn = (cmd: string, args: string[], options?: SpawnDetachedOptions) => Promise<void>;

export interface VerifiedVaultContext {
  vaultRoot: string;
  platform: ConnectorPlatform;
}

export interface CodexAppDetectionOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  appPaths?: string[];
  readPlistKey?: PlistReader;
}

export interface CodexAppDetectionResult {
  installed: boolean;
  appPath?: string;
  cliPath?: string;
  bundleId?: string;
}

export interface ObsidianDetectionOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  appPaths?: string[];
}

export interface ObsidianDetectionResult {
  state: ObsidianVaultState;
  vaultId?: string;
}

export interface ConnectorProbeContext {
  platform: ConnectorPlatform;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  clientHomes?: Record<string, string>;
  expectedSkillVersion?: string | null;
  expectedSkillSha256?: string | null;
  codexApp?: CodexAppDetectionOptions;
  obsidian?: ObsidianDetectionOptions;
  installSkillFn?: (args: string[]) => Promise<string>;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
  spawnDetached?: SpawnDetachedFn;
}

export interface AppConnector {
  readonly id: string;
  readonly kind: ExternalAppConnectorKind;
  readonly label: string;
  readonly supportedPlatforms: readonly ConnectorPlatform[];
  probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus>;
  openVault?(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void>;
  installSkill?(ctx: ConnectorProbeContext): Promise<void>;
}
