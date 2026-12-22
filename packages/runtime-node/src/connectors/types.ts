import type {
  ExternalAppConnectorKind,
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  ObsidianVaultState,
  VaultSummaryPlatform,
} from "@qbase/core/daemon-protocol";

export type ConnectorPlatform = VaultSummaryPlatform;

export type PlistReader = (plistPath: string, key: string) => Promise<string | null>;

export type CodesignMetadataVerifier = (bundlePath: string, expectedIdentifier: string) => Promise<boolean>;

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
  dev?: bigint;
  ino?: bigint;
}

export interface CodexAppDetectionOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  appPaths?: string[];
  readPlistKey?: PlistReader;
  verifyCodesign?: CodesignMetadataVerifier;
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
  probeTimeoutMs?: number;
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

export interface ConnectorProbeDetails {
  client?: IntegrationClientStatus;
  codexAppInstalled?: boolean;
  obsidian?: { installed: boolean; vaultCount: number };
}

export interface ConnectorProbeDetailedResult {
  status: ExternalAppConnectorStatus;
  details?: ConnectorProbeDetails;
}

export interface AppConnector {
  readonly id: string;
  readonly kind: ExternalAppConnectorKind;
  readonly label: string;
  readonly supportedPlatforms: readonly ConnectorPlatform[];
  probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus>;
  probeDetailed?(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult>;
  openVault?(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void>;
  installSkill?(ctx: ConnectorProbeContext): Promise<void>;
}
