import type { RemoteSkillReference } from "../../distribution/skill-files.js";
import type {
  ExternalAppConnectorKind,
  ExternalAppConnectorStatus,
  IntegrationClientStatus,
  ObsidianVaultState,
  VaultOpenMode,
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
  windowsVerbatimArguments?: boolean;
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
  env?: NodeJS.ProcessEnv;
  codexHomeDir?: string;
  dbPath?: string;
  appPaths?: string[];
  readPlistKey?: PlistReader;
  verifyCodesign?: CodesignMetadataVerifier;
  readLink?: (path: string) => Promise<string>;
  windowsLstat?: (path: string) => Promise<import("node:fs").Stats>;
  windowsRealpath?: (path: string) => Promise<string>;
  windowsRejectLinks?: (path: string) => Promise<void>;
  findThread?: (vaultRoot: string) => Promise<string | null>;
}

export interface CodexAppDetectionResult {
  installed: boolean;
  appPath?: string;
  cliPath?: string;
  bundleId?: string;
}

export interface CodexVerifiedApp {
  appPath: string;
  bundleId?: string;
  cliPath?: string;
}

export interface CodexPlatformDriver {
  detect(options?: CodexAppDetectionOptions): Promise<CodexAppDetectionResult>;
  verifyForLaunch(appPath: string, options?: CodexAppDetectionOptions): Promise<CodexVerifiedApp | null>;
  launchUri(uri: string, app: CodexVerifiedApp, options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn }): Promise<void>;
  launchFallback(app: CodexVerifiedApp, vaultPath: string, options?: CodexAppDetectionOptions & { spawnDetached?: SpawnDetachedFn }): Promise<void>;
  normalizeStoredCwd?(cwd: string): string;
  exactCwdValues?(canonicalVaultRoot: string): readonly string[];
}

export interface WorkBuddyAppDetectionOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  appPaths?: string[];
  dbPath?: string;
  readPlistKey?: PlistReader;
  verifyCodesign?: CodesignMetadataVerifier;
  findSession?: (vaultRoot: string) => Promise<string | null>;
}

export interface WorkBuddyAppDetectionResult {
  installed: boolean;
  appPath?: string;
  bundleId?: string;
}

export interface WorkBuddyVerifiedApp {
  appPath: string;
  bundleId?: string;
}

export interface WorkBuddyPlatformDriver {
  detect(options?: WorkBuddyAppDetectionOptions): Promise<WorkBuddyAppDetectionResult>;
  verifyForLaunch(appPath: string, options?: WorkBuddyAppDetectionOptions): Promise<WorkBuddyVerifiedApp | null>;
  launchUri(uri: string, app: WorkBuddyVerifiedApp, options?: WorkBuddyAppDetectionOptions & { spawnDetached?: SpawnDetachedFn }): Promise<void>;
  normalizeStoredCwd?(cwd: string): string;
  exactCwdValues?(canonicalVaultRoot: string): readonly string[];
}

export interface VaultOpenExecutionOptions {
  mode?: VaultOpenMode;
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

export interface ObsidianPlatformPaths {
  configPath: string;
  appPaths: string[];
}

export interface ObsidianLaunchOptions {
  homeDir?: string;
  appPaths?: string[] | undefined;
  windowsLstat?: (path: string) => Promise<import("node:fs").Stats>;
  windowsRealpath?: (path: string) => Promise<string>;
  windowsRejectLinks?: (path: string) => Promise<void>;
}

export interface ObsidianPlatformDriver {
  defaultPaths(home: string, env: NodeJS.ProcessEnv): ObsidianPlatformPaths;
  isRunning(env: NodeJS.ProcessEnv): Promise<boolean>;
  launchUri(uri: string, options?: ObsidianLaunchOptions & { env?: NodeJS.ProcessEnv; spawnDetached?: SpawnDetachedFn }): Promise<void>;
}

export interface ConnectorProbeContext {
  platform: ConnectorPlatform;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  clientHomes?: Record<string, string>;
  expectedSkillVersion?: string | null;
  expectedSkillSha256?: string | null;
  expectedSkillManifest?: string;
  codexApp?: CodexAppDetectionOptions;
  workbuddyApp?: WorkBuddyAppDetectionOptions;
  obsidian?: ObsidianDetectionOptions;
  installSkillFn?: (args: string[]) => Promise<string>;
  uninstallSkillFn?: (args: string[]) => Promise<string>;
  /** Reference the install actually wrote, reported for post-install status comparisons. */
  onSkillReference?: (reference: RemoteSkillReference) => void;
  launchDirectory?: (dirPath: string) => Promise<void>;
  launchUri?: (uri: string) => Promise<void>;
  isObsidianRunningFn?: () => Promise<boolean>;
  launchCodex?: (appPath: string, vaultPath: string) => Promise<void>;
  launchCodexUri?: (uri: string, appPath?: string) => Promise<void>;
  launchWorkBuddyUri?: (uri: string, appPath?: string) => Promise<void>;
  spawnDetached?: SpawnDetachedFn;
}

export interface ConnectorProbeDetails {
  client?: IntegrationClientStatus;
  codexAppInstalled?: boolean;
  workbuddyAppInstalled?: boolean;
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
  openVault?(
    vaultCtx: VerifiedVaultContext,
    ctx: ConnectorProbeContext,
    openOptions?: VaultOpenExecutionOptions,
  ): Promise<void>;
  installSkill?(ctx: ConnectorProbeContext): Promise<void>;
  uninstallSkill?(ctx: ConnectorProbeContext): Promise<void>;
}
