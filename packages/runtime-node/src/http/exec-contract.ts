export const DAEMON_EXEC_COMMANDS = [
  "snapshot.status",
  "snapshot.save",
  "snapshot.log",
  "snapshot.restore",
  "asset.add",
  "asset.path",
  "asset.ingest",
  "asset.checkout",
  "asset.commit",
  "check",
  "backup.add",
  "backup.list",
  "backup.open",
  "backup.remove",
  "backup.sync",
  "vault.summary",
  "vault.open",
  "workspace.init",
  "workspace.list",
  "workspace.archive",
  "eject",
] as const;

export const LEGACY_FEATURE_ADVERTISEMENTS = ["vault.onboarding", "integrations.manage"] as const;

export type DaemonCommandName = (typeof DAEMON_EXEC_COMMANDS)[number];

export interface DaemonExecRequest {
  requestId: string;
  command: DaemonCommandName;
  args: Record<string, unknown>;
  cwd: string;
  vaultRoot: string;
  cliVersion: string;
  isWrite: boolean;
}

export interface DaemonExecResult {
  data: unknown;
  exitCode: number;
}
