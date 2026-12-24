import type { DatabaseSync } from "node:sqlite";
import type { Channel, InstallIdentity } from "./install-identity.js";

export interface DaemonInfo {
  pid: number;
  instance_id: string;
  install_id: string;
  release_id?: string;
  channel?: Channel;
  daemon_version: string;
  ipc_protocol_version: number;
  capabilities: string[];
  ipc_path: string;
  http_origin?: string;
  token: string;
  started_at: string;
}

export type Discovery =
  | { state: "running"; running: true; info: DaemonInfo; stale?: false }
  | { state: "absent" | "confirmedDead" | "unknown"; running: false; info?: DaemonInfo; stale?: boolean };

export interface StartDaemonBackgroundOptions {
  updateReleaseId?: string;
  nodePath?: string;
  cliEntryPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ShellHost {
  isProcessAlive(pid: number): "alive" | "dead" | "unknown";
  shell(id: InstallIdentity): Promise<{
    status: Record<string, unknown>;
    quit(transactionId: string): Promise<Record<string, unknown>>;
  } | null>;
}

export interface UpdateHost extends ShellHost {
  acquireStartupGate(): Promise<DatabaseSync>;
  getDaemonStatus(): Promise<Discovery>;
  startDaemonBackground(options: StartDaemonBackgroundOptions): Promise<DaemonInfo>;
  stopDaemon(timeout?: number, instanceId?: string): Promise<{ stopped: boolean; wasRunning: boolean; drained: boolean }>;
}
