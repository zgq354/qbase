import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExternalAppConnectorCapability,
  ExternalAppConnectorStatus,
  VaultOpenMode,
} from "@qbase/core/daemon-protocol";
import { rejectLinks } from "../../vault/pinned-root.js";
import {
  isUnsafeRemoteOrRelativePath,
  normalizeComparePath,
  normalizePlatform,
  reverifyVaultDirectory,
  spawnDetachedFixed,
  verifyOptionalSqliteSidecar,
} from "./primitives.js";
import { workbuddyDarwinDriver } from "./workbuddy-darwin.js";
import { workbuddyWin32Driver } from "./workbuddy-win32.js";
export { WORKBUDDY_MACOS_BUNDLE_IDS, defaultWorkBuddyMacOsCandidates } from "./workbuddy-darwin.js";
export { defaultWorkBuddyWindowsCandidates, inspectWindowsWorkBuddyExe } from "./workbuddy-win32.js";
import {
  installSkillForTarget,
  uninstallSkillForTarget,
  LINKED_EXTERNAL_GUIDANCE_SUMMARY,
  probeSkillClientDetailed,
} from "./skill-clients.js";
import type {
  AppConnector,
  ConnectorPlatform,
  ConnectorProbeContext,
  ConnectorProbeDetailedResult,
  SpawnDetachedFn,
  VaultOpenExecutionOptions,
  VerifiedVaultContext,
  WorkBuddyAppDetectionOptions,
  WorkBuddyAppDetectionResult,
  WorkBuddyPlatformDriver,
} from "./types.js";

const WORKBUDDY_PLATFORM_DRIVERS: Partial<Record<ConnectorPlatform, WorkBuddyPlatformDriver>> = {
  darwin: workbuddyDarwinDriver,
  win32: workbuddyWin32Driver,
};
export const WORKBUDDY_SESSION_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
export const MAX_WORKBUDDY_URI_LENGTH = 4096;
export const MAX_WORKBUDDY_DB_BYTES = 256 * 1024 * 1024; // 256 MiB
export const WORKBUDDY_STARTER_PROMPT =
  "请先阅读当前知识库的 AGENTS.md 了解目录结构与协作约定，然后帮我看看有哪些待整理的内容或记录今天的笔记。";

// WorkBuddy Desktop 5.13.2 requires a prompt payload on `workbuddy://task?action=start` to bind
// `cwd` into a new conversation, even when the user requests a blank task.
export const WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED =
  "%5B%7B%22type%22%3A%22text%22%2C%22text%22%3A%22%22%7D%5D";
const WORKBUDDY_SESSION_SCAN_LIMIT = 200;
const MAX_WORKBUDDY_CWD_STATS = 50;

export class WorkBuddyAppNotInstalledError extends Error {
  constructor(message = "WorkBuddy desktop app is not installed") {
    super(message);
    this.name = "WorkBuddyAppNotInstalledError";
  }
}

export function defaultWorkBuddyDbPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.WORKBUDDY_HOME?.trim() || join(home, ".workbuddy"), "workbuddy.db");
}

export async function detectWorkBuddyApp(
  options?: WorkBuddyAppDetectionOptions,
): Promise<WorkBuddyAppDetectionResult> {
  const platform = options?.platform ?? normalizePlatform();
  return (await WORKBUDDY_PLATFORM_DRIVERS[platform]?.detect(options)) ?? { installed: false };
}

export interface FindWorkBuddySessionOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
}

export async function findLatestWorkBuddySessionForVault(
  canonicalVaultRoot: string,
  options?: FindWorkBuddySessionOptions,
): Promise<string | null> {
  const platform = options?.platform ?? normalizePlatform();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const dbPath = options?.dbPath ?? defaultWorkBuddyDbPath(home, env);

  if (!dbPath || dbPath.includes("\0") || isUnsafeRemoteOrRelativePath(dbPath, platform)) {
    return null;
  }

  try {
    await rejectLinks(dbPath);
    const dbInfo = await lstat(dbPath);
    if (dbInfo.isSymbolicLink() || !dbInfo.isFile() || dbInfo.size > MAX_WORKBUDDY_DB_BYTES) {
      return null;
    }
  } catch {
    return null;
  }

  // Verify SQLite WAL/SHM sidecar files if present; reject symlinks or non-regular files.
  if (
    !(await verifyOptionalSqliteSidecar(`${dbPath}-wal`)) ||
    !(await verifyOptionalSqliteSidecar(`${dbPath}-shm`))
  ) {
    return null;
  }

  const targetNorm = normalizeComparePath(canonicalVaultRoot, platform);
  const targetStat = await stat(canonicalVaultRoot, { bigint: true }).catch(() => null);

  let db: DatabaseSync | null = null;
  let rows: Array<{ id?: unknown; cwd?: unknown }> = [];
  let exactFallbackId: string | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Fetch the most recent 200 non-deleted sessions in strict updated_at DESC order first
    // so a newer equivalent-path session (e.g. trailing slash) always wins over an older exact-path row.
    const stmt = db.prepare(
      `SELECT id, cwd FROM sessions
       WHERE (deleted_at IS NULL OR deleted_at <= 0)
         AND typeof(id) = 'text' AND length(id) <= 128
         AND typeof(cwd) = 'text' AND length(cwd) <= 4096
       ORDER BY updated_at DESC
       LIMIT ${WORKBUDDY_SESSION_SCAN_LIMIT}`,
    );
    rows = stmt.all() as Array<{ id?: unknown; cwd?: unknown }>;

    // Only run exact-cwd fallback when the table has at least 200 recent rows,
    // covering older exact-path sessions beyond the recent-200 window.
    if (rows.length >= WORKBUDDY_SESSION_SCAN_LIMIT) {
      const exactStmt = db.prepare(
        `SELECT id FROM sessions
         WHERE (deleted_at IS NULL OR deleted_at <= 0)
           AND typeof(id) = 'text' AND length(id) <= 128
           AND typeof(cwd) = 'text' AND length(cwd) <= 4096
           AND (cwd = ?${platform === "win32" ? " OR cwd = ? OR cwd = ?" : ""})
         ORDER BY updated_at DESC
         LIMIT 10`,
      );
      const exactCwdValues = WORKBUDDY_PLATFORM_DRIVERS[platform]?.exactCwdValues?.(canonicalVaultRoot) ?? [canonicalVaultRoot];
      const exactRows = exactStmt.all(...exactCwdValues) as Array<{ id?: unknown }>;
      for (const exactRow of exactRows) {
        if (typeof exactRow?.id === "string" && WORKBUDDY_SESSION_ID_PATTERN.test(exactRow.id)) {
          exactFallbackId = exactRow.id;
          break;
        }
      }
    }
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on degraded handles
    }
  }

  let statAttempts = 0;
  for (const row of rows) {
    const id = row?.id;
    const cwd = row?.cwd;
    if (typeof id !== "string" || !WORKBUDDY_SESSION_ID_PATTERN.test(id)) continue;
    if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) continue;
    const normalizedCwd = (WORKBUDDY_PLATFORM_DRIVERS[platform]?.normalizeStoredCwd ?? ((value) => value))(cwd);
    if (isUnsafeRemoteOrRelativePath(normalizedCwd, platform)) continue;

    // Exact byte-for-byte match fast path (zero lstat, preserves strict updated_at DESC order).
    if (normalizedCwd === canonicalVaultRoot) {
      return id;
    }

    if (statAttempts >= MAX_WORKBUDDY_CWD_STATS) continue;
    statAttempts++;

    try {
      await rejectLinks(normalizedCwd);
      const entryInfo = await lstat(normalizedCwd, { bigint: true });
      if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) continue;
      if (targetStat && targetStat.ino !== 0n && entryInfo.ino !== 0n) {
        // When both sides have valid inodes, decide strictly by (dev, ino) to prevent
        // case-sensitive or trailing-backslash cross-vault collisions.
        if (entryInfo.dev === targetStat.dev && entryInfo.ino === targetStat.ino) {
          return id;
        }
        continue;
      }
      const entryCanonical = await realpath(normalizedCwd);
      if (normalizeComparePath(entryCanonical, platform) === targetNorm) {
        return id;
      }
    } catch {
      // Skip unreadable or vanished session directories
    }
  }

  return exactFallbackId;
}

function buildWorkBuddyBlankTaskUri(vaultRoot: string): string {
  return `workbuddy://task?action=start&cwd=${encodeURIComponent(vaultRoot)}&promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}&promptAnimation=none`;
}

export function buildWorkBuddyOpenUri(
  vaultRoot: string,
  sessionId: string | null,
  mode: VaultOpenMode = "default",
): string {
  if (mode === "new") {
    return buildWorkBuddyBlankTaskUri(vaultRoot);
  }
  if (sessionId && WORKBUDDY_SESSION_ID_PATTERN.test(sessionId)) {
    return `workbuddy://chat/${encodeURIComponent(sessionId)}`;
  }
  const withStarter = `workbuddy://task?action=start&cwd=${encodeURIComponent(vaultRoot)}&prompt=${encodeURIComponent(
    WORKBUDDY_STARTER_PROMPT,
  )}&promptAnimation=none`;
  if (withStarter.length > MAX_WORKBUDDY_URI_LENGTH) {
    return buildWorkBuddyBlankTaskUri(vaultRoot);
  }
  return withStarter;
}

const WORKBUDDY_TASK_ALLOWED_PARAMS = new Set([
  "action",
  "cwd",
  "prompt",
  "promptContentBlocks",
  "promptAnimation",
]);

export function assertValidWorkBuddyUri(uri: string): void {
  if (uri.length > MAX_WORKBUDDY_URI_LENGTH) {
    throw new Error("WorkBuddy URI exceeds maximum length");
  }
  if (/[\x00-\x1f\x7f"]/.test(uri)) {
    throw new Error("WorkBuddy URI contains disallowed control characters or quotes");
  }
  if (uri.includes("#")) {
    throw new Error("WorkBuddy URI must not contain a fragment");
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("Malformed WorkBuddy URI");
  }
  if (
    parsed.protocol !== "workbuddy:" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    throw new Error("Unsupported WorkBuddy URI");
  }
  if (uri.startsWith("workbuddy://chat/")) {
    if (parsed.hostname !== "chat" || parsed.search !== "") {
      throw new Error("Invalid WorkBuddy chat URI");
    }
    const id = uri.slice("workbuddy://chat/".length);
    if (!WORKBUDDY_SESSION_ID_PATTERN.test(id)) {
      throw new Error("Invalid WorkBuddy chat session identifier");
    }
    return;
  }
  if (parsed.hostname === "task" && (parsed.pathname === "" || parsed.pathname === "/")) {
    const seen = new Map<string, string>();
    for (const [key, value] of parsed.searchParams.entries()) {
      if (!WORKBUDDY_TASK_ALLOWED_PARAMS.has(key)) {
        throw new Error(`Unsupported WorkBuddy URI query parameter: ${key}`);
      }
      if (seen.has(key)) {
        throw new Error(`Duplicate WorkBuddy URI query parameter: ${key}`);
      }
      seen.set(key, value);
    }
    if (seen.get("action") !== "start") {
      throw new Error("WorkBuddy task URI requires action=start");
    }
    if (!seen.get("cwd")) {
      throw new Error("WorkBuddy task URI requires a non-empty cwd");
    }
    if (!seen.get("prompt") && !seen.get("promptContentBlocks")) {
      throw new Error("WorkBuddy task URI requires non-empty prompt or promptContentBlocks");
    }
    return;
  }
  throw new Error("Unsupported WorkBuddy URI");
}

export async function launchWorkBuddyUri(
  uri: string,
  appPath: string,
  platform: ConnectorPlatform = normalizePlatform(),
  env: NodeJS.ProcessEnv = process.env,
  spawnFn: SpawnDetachedFn = spawnDetachedFixed,
): Promise<void> {
  assertValidWorkBuddyUri(uri);
  const driver = WORKBUDDY_PLATFORM_DRIVERS[platform];
  if (!driver) throw new WorkBuddyAppNotInstalledError("WorkBuddy desktop app launch is not supported on this platform");
  await driver.launchUri(uri, { appPath }, { platform, env, spawnDetached: spawnFn });
}

async function probeWorkBuddyDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult> {
  const workbuddyOpts: WorkBuddyAppDetectionOptions = ctx.workbuddyApp ?? {
    platform: ctx.platform,
    homeDir: ctx.homeDir,
    env: ctx.env,
  };
  const [skillOutcome, app] = await Promise.all([
    probeSkillClientDetailed("workbuddy", ctx),
    detectWorkBuddyApp(workbuddyOpts),
  ]);
  const skill = skillOutcome.client;
  const effectivePlatform = workbuddyOpts.platform ?? ctx.platform;
  const canOpenVault = (effectivePlatform === "darwin" || effectivePlatform === "win32") && app.installed;

  if (skillOutcome.probeError) {
    const capabilities: ExternalAppConnectorCapability[] = canOpenVault
      ? ["open_vault", "copy_starter_prompt"]
      : [];
    return {
      status: {
        id: "workbuddy",
        kind: "ai_agent",
        label: "WorkBuddy",
        detected: app.installed,
        state: "unknown",
        capabilities,
        ...(canOpenVault ? { supportsNewChat: true } : {}),
        detail: "无法访问客户端配置目录",
      },
      details: {
        client: skill,
        workbuddyAppInstalled: app.installed,
      },
    };
  }

  const detected = skill.detected || app.installed;
  const canInstallSkill = !skill.linkedExternal && (detected || skill.skillInstalled);
  const capabilities: ExternalAppConnectorCapability[] = [
    ...(canOpenVault ? (["open_vault", "copy_starter_prompt"] as const) : []),
    ...(canInstallSkill ? (["install_skill"] as const) : []),
  ];

  const state = skill.linkedExternal
    ? "linked_external"
    : skill.skillInstalled
      ? skill.outdated
        ? "skill_outdated"
        : "ready"
      : app.installed
        ? "ready"
        : skill.detected
          ? "installed_unregistered"
          : "not_installed";

  const status: ExternalAppConnectorStatus = {
    id: "workbuddy",
    kind: "ai_agent",
    label: "WorkBuddy",
    detected,
    state,
    capabilities,
    ...(skill.skillInstalled && !skill.linkedExternal ? { supportsUninstallSkill: true } : {}),
    ...(canOpenVault ? { supportsNewChat: true } : {}),
    ...(skill.linkedExternal
      ? {
          guidance: {
            summary: LINKED_EXTERNAL_GUIDANCE_SUMMARY,
          },
        }
      : {}),
  };

  return {
    status,
    details: {
      client: skill,
      workbuddyAppInstalled: app.installed,
    },
  };
}

export const workbuddyConnector: AppConnector = {
  id: "workbuddy",
  kind: "ai_agent",
  label: "WorkBuddy",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    return (await probeWorkBuddyDetailed(ctx)).status;
  },

  probeDetailed: probeWorkBuddyDetailed,

  async openVault(
    vaultCtx: VerifiedVaultContext,
    ctx: ConnectorProbeContext,
    openOptions?: VaultOpenExecutionOptions,
  ): Promise<void> {
    const workbuddyOpts: WorkBuddyAppDetectionOptions = ctx.workbuddyApp ?? {
      platform: vaultCtx.platform,
      homeDir: ctx.homeDir,
      env: ctx.env,
    };
    const effectivePlatform = workbuddyOpts.platform ?? vaultCtx.platform;
    const detected = await detectWorkBuddyApp({
      ...workbuddyOpts,
      platform: effectivePlatform,
    });
    if (!detected.installed || !detected.appPath) {
      throw new WorkBuddyAppNotInstalledError();
    }

    const driver = WORKBUDDY_PLATFORM_DRIVERS[effectivePlatform];
    if (!driver) throw new WorkBuddyAppNotInstalledError("WorkBuddy app is not supported on this platform");
    const verifyAppForLaunch = async () => {
      try {
        const verified = await driver.verifyForLaunch(detected.appPath!, workbuddyOpts);
        if (!verified) throw new WorkBuddyAppNotInstalledError("WorkBuddy app changed or became invalid before launch");
        return verified;
      } catch (error) {
        if (error instanceof WorkBuddyAppNotInstalledError) throw error;
        throw new WorkBuddyAppNotInstalledError(error instanceof Error ? error.message : undefined);
      }
    };
    await verifyAppForLaunch();

    const mode: VaultOpenMode = openOptions?.mode ?? "default";
    const sessionId =
      mode === "new"
        ? null
        : workbuddyOpts.findSession
          ? await workbuddyOpts.findSession(vaultCtx.vaultRoot)
          : await findLatestWorkBuddySessionForVault(vaultCtx.vaultRoot, {
              platform: effectivePlatform,
              homeDir: workbuddyOpts.homeDir ?? ctx.homeDir,
              env: workbuddyOpts.env ?? ctx.env,
              ...(workbuddyOpts.dbPath !== undefined ? { dbPath: workbuddyOpts.dbPath } : {}),
            });

    const uri = buildWorkBuddyOpenUri(vaultCtx.vaultRoot, sessionId, mode);
    assertValidWorkBuddyUri(uri);

    // Reverify vault directory identity and app bundle/executable immediately before invoking
    // the launcher to eliminate TOCTOU windows during async SQLite session lookup.
    await reverifyVaultDirectory(vaultCtx);
    const verifiedApp = await verifyAppForLaunch();
    const verifiedAppPath = verifiedApp.appPath;

    if (ctx.launchWorkBuddyUri) {
      await ctx.launchWorkBuddyUri(uri, verifiedAppPath);
      return;
    }
    if (ctx.launchUri) {
      await ctx.launchUri(uri);
      return;
    }
    await driver.launchUri(uri, verifiedApp, {
      ...workbuddyOpts,
      env: workbuddyOpts.env ?? ctx.env,
      ...(ctx.spawnDetached ? { spawnDetached: ctx.spawnDetached } : {}),
    });
  },

  async installSkill(ctx: ConnectorProbeContext): Promise<void> {
    await installSkillForTarget("workbuddy", ctx);
  },

  async uninstallSkill(ctx: ConnectorProbeContext): Promise<void> {
    await uninstallSkillForTarget("workbuddy", ctx);
  },
};
