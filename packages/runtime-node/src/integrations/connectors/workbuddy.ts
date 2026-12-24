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
  inspectMacOsAppBundle,
  isUnsafeRemoteOrRelativePath,
  normalizeComparePath,
  normalizePlatform,
  resolveSystemExecutable,
  reverifyVaultDirectory,
  spawnDetachedFixed,
  verifyMacOsCodesignMetadata,
  verifyOptionalSqliteSidecar,
} from "./primitives.js";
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
} from "./types.js";

export const WORKBUDDY_MACOS_BUNDLE_IDS = ["com.tencent.workbuddy.mac"] as const;
export const WORKBUDDY_SESSION_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
export const MAX_WORKBUDDY_URI_LENGTH = 4096;
export const MAX_WORKBUDDY_DB_BYTES = 256 * 1024 * 1024; // 256 MiB
export const WORKBUDDY_STARTER_PROMPT =
  "请先阅读当前知识库的 AGENTS.md 了解目录结构与协作约定，然后帮我看看有哪些待整理的内容或记录今天的笔记。";

// WorkBuddy Desktop 5.13.2 requires a prompt payload on `workbuddy://task?action=start` to bind
// `cwd` into a new conversation. Passing an empty text block alongside `skills=qbase-vault` causes
// WorkBuddy to run `prepare-input` and then asynchronously `insert-blocks`, inserting a leading
// space before the skill chip. Using a `resource_link` skill block directly in `promptContentBlocks`
// (without repeating `skills=qbase-vault`) renders the chip cleanly with zero leading space; when
// `qbase-vault` is not installed (or the URI would exceed 4096 chars), degrade to the blank text block.
// See docs/spec/runtime-and-ipc.md §8.3 for the vendor-private contract and degradation rules.
export const WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED =
  "%5B%7B%22type%22%3A%22text%22%2C%22text%22%3A%22%22%7D%5D";
export const WORKBUDDY_SKILL_CHIP_CONTENT_BLOCKS_ENCODED = encodeURIComponent(
  JSON.stringify([
    {
      type: "resource_link",
      uri: "skill://qbase-vault",
      name: "qbase-vault",
      _meta: {
        displayAsPhrase: true,
        displayText: "qbase-vault",
        type: "skill",
        mentionType: "skill",
        icon: "skill",
      },
    },
  ]),
);

const WORKBUDDY_SESSION_SCAN_LIMIT = 200;
const MAX_WORKBUDDY_CWD_STATS = 50;

export class WorkBuddyAppNotInstalledError extends Error {
  constructor(message = "WorkBuddy desktop app is not installed") {
    super(message);
    this.name = "WorkBuddyAppNotInstalledError";
  }
}

export function defaultWorkBuddyMacOsCandidates(home: string): string[] {
  return ["/Applications/WorkBuddy.app", join(home, "Applications", "WorkBuddy.app")];
}

export function defaultWorkBuddyWindowsCandidates(home: string, env: NodeJS.ProcessEnv): string[] {
  const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
  return [
    join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe"),
    join(localAppData, "WorkBuddy", "WorkBuddy.exe"),
  ];
}

export function defaultWorkBuddyDbPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.WORKBUDDY_HOME?.trim() || join(home, ".workbuddy"), "workbuddy.db");
}

async function inspectWindowsWorkBuddyExe(candidate: string): Promise<string | null> {
  if (isUnsafeRemoteOrRelativePath(candidate, "win32")) return null;
  try {
    await rejectLinks(candidate);
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return await realpath(candidate);
  } catch {
    return null;
  }
}

export async function detectWorkBuddyApp(
  options?: WorkBuddyAppDetectionOptions,
): Promise<WorkBuddyAppDetectionResult> {
  const platform = options?.platform ?? normalizePlatform();
  if (platform !== "darwin" && platform !== "win32") {
    return { installed: false };
  }
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;

  if (platform === "darwin") {
    const candidates = options?.appPaths ?? defaultWorkBuddyMacOsCandidates(home);
    for (const candidate of candidates) {
      if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "darwin")) {
        continue;
      }
      const verified = await inspectMacOsAppBundle(candidate, WORKBUDDY_MACOS_BUNDLE_IDS, {
        ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
      });
      if (verified) {
        return {
          installed: true,
          appPath: verified.bundlePath,
          bundleId: verified.bundleId,
        };
      }
    }
    return { installed: false };
  }

  const candidates = options?.appPaths ?? defaultWorkBuddyWindowsCandidates(home, env);
  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0")) continue;
    const verifiedExe = await inspectWindowsWorkBuddyExe(candidate);
    if (verifiedExe) {
      return {
        installed: true,
        appPath: verifiedExe,
      };
    }
  }
  return { installed: false };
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
           AND cwd = ?
         ORDER BY updated_at DESC
         LIMIT 10`,
      );
      const exactRows = exactStmt.all(canonicalVaultRoot) as Array<{ id?: unknown }>;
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
    if (isUnsafeRemoteOrRelativePath(cwd, platform)) continue;

    // Exact byte-for-byte match fast path (zero lstat, preserves strict updated_at DESC order).
    if (cwd === canonicalVaultRoot) {
      return id;
    }

    if (statAttempts >= MAX_WORKBUDDY_CWD_STATS) continue;
    statAttempts++;

    try {
      await rejectLinks(cwd);
      const entryInfo = await lstat(cwd, { bigint: true });
      if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) continue;
      if (targetStat && targetStat.ino !== 0n && entryInfo.ino !== 0n) {
        // When both sides have valid inodes, decide strictly by (dev, ino) to prevent
        // case-sensitive or trailing-backslash cross-vault collisions.
        if (entryInfo.dev === targetStat.dev && entryInfo.ino === targetStat.ino) {
          return id;
        }
        continue;
      }
      const entryCanonical = await realpath(cwd);
      if (normalizeComparePath(entryCanonical, platform) === targetNorm) {
        return id;
      }
    } catch {
      // Skip unreadable or vanished session directories
    }
  }

  return exactFallbackId;
}

export interface BuildWorkBuddyOpenUriOptions {
  attachSkillChip?: boolean;
}

function buildWorkBuddyBlankTaskUri(vaultRoot: string): string {
  return `workbuddy://task?action=start&cwd=${encodeURIComponent(vaultRoot)}&promptContentBlocks=${WORKBUDDY_EMPTY_PROMPT_CONTENT_BLOCKS_ENCODED}&promptAnimation=none`;
}

function buildWorkBuddySkillChipTaskUri(vaultRoot: string): string {
  const withChip = `workbuddy://task?action=start&cwd=${encodeURIComponent(vaultRoot)}&promptContentBlocks=${WORKBUDDY_SKILL_CHIP_CONTENT_BLOCKS_ENCODED}&promptAnimation=none`;
  if (withChip.length > MAX_WORKBUDDY_URI_LENGTH) {
    return buildWorkBuddyBlankTaskUri(vaultRoot);
  }
  return withChip;
}

export function buildWorkBuddyOpenUri(
  vaultRoot: string,
  sessionId: string | null,
  mode: VaultOpenMode = "default",
  options?: BuildWorkBuddyOpenUriOptions,
): string {
  const attachSkillChip = options?.attachSkillChip ?? true;
  if (mode === "new") {
    return attachSkillChip ? buildWorkBuddySkillChipTaskUri(vaultRoot) : buildWorkBuddyBlankTaskUri(vaultRoot);
  }
  if (sessionId && WORKBUDDY_SESSION_ID_PATTERN.test(sessionId)) {
    return `workbuddy://chat/${encodeURIComponent(sessionId)}`;
  }
  const skillsParam = attachSkillChip ? "&skills=qbase-vault" : "";
  const withStarter = `workbuddy://task?action=start&cwd=${encodeURIComponent(vaultRoot)}&prompt=${encodeURIComponent(
    WORKBUDDY_STARTER_PROMPT,
  )}${skillsParam}&promptAnimation=none`;
  if (withStarter.length > MAX_WORKBUDDY_URI_LENGTH) {
    return attachSkillChip ? buildWorkBuddySkillChipTaskUri(vaultRoot) : buildWorkBuddyBlankTaskUri(vaultRoot);
  }
  return withStarter;
}

const WORKBUDDY_TASK_ALLOWED_PARAMS = new Set([
  "action",
  "cwd",
  "prompt",
  "promptContentBlocks",
  "skills",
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
  if (platform === "darwin") {
    // Bind explicitly to the verified .app bundle so hijacked URL handlers cannot intercept workbuddy://.
    await spawnFn(resolveSystemExecutable("open", env), ["-a", appPath, uri], { platform: "darwin" });
    return;
  }
  if (platform === "win32") {
    // Launch the verified WorkBuddy.exe directly with the workbuddy:// URI argument
    // (WorkBuddy's Electron main process parses workbuddy:// from argv).
    await spawnFn(appPath, [uri], {
      platform: "win32",
      ignoreExitCodeOnWin32: false,
    });
    return;
  }
  throw new WorkBuddyAppNotInstalledError("WorkBuddy desktop app launch is not supported on this platform");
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

    // User-writable macOS locations outside /Applications/ require offline codesign metadata verification.
    if (effectivePlatform === "darwin" && !detected.appPath.startsWith("/Applications/")) {
      const verifyCodesign = workbuddyOpts.verifyCodesign ?? verifyMacOsCodesignMetadata;
      const signedOk = await verifyCodesign(detected.appPath, detected.bundleId ?? WORKBUDDY_MACOS_BUNDLE_IDS[0]);
      if (!signedOk) {
        throw new WorkBuddyAppNotInstalledError("WorkBuddy bundle failed offline codesign metadata check");
      }
    }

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

    let attachSkillChip = false;
    if (mode === "new" || sessionId === null) {
      try {
        const skillOutcome = await probeSkillClientDetailed("workbuddy", ctx);
        attachSkillChip =
          !skillOutcome.probeError && Boolean(skillOutcome.client.skillInstalled || skillOutcome.client.linkedExternal);
      } catch {
        attachSkillChip = false;
      }
    }

    const uri = buildWorkBuddyOpenUri(vaultCtx.vaultRoot, sessionId, mode, { attachSkillChip });
    assertValidWorkBuddyUri(uri);

    // Reverify vault directory identity and app bundle/executable immediately before invoking
    // the launcher to eliminate TOCTOU windows during async SQLite session lookup.
    await reverifyVaultDirectory(vaultCtx);
    let verifiedAppPath = detected.appPath;
    if (effectivePlatform === "darwin") {
      const reverifiedApp = await inspectMacOsAppBundle(detected.appPath, WORKBUDDY_MACOS_BUNDLE_IDS, {
        ...(workbuddyOpts.readPlistKey ? { readPlistKey: workbuddyOpts.readPlistKey } : {}),
      });
      if (!reverifiedApp) {
        throw new WorkBuddyAppNotInstalledError("WorkBuddy bundle changed or became invalid before launch");
      }
      if (!reverifiedApp.bundlePath.startsWith("/Applications/")) {
        const verifyCodesign = workbuddyOpts.verifyCodesign ?? verifyMacOsCodesignMetadata;
        const signedOk = await verifyCodesign(reverifiedApp.bundlePath, reverifiedApp.bundleId);
        if (!signedOk) {
          throw new WorkBuddyAppNotInstalledError("WorkBuddy bundle failed offline codesign metadata check");
        }
      }
      verifiedAppPath = reverifiedApp.bundlePath;
    } else if (effectivePlatform === "win32") {
      const reverifiedExe = await inspectWindowsWorkBuddyExe(detected.appPath);
      if (!reverifiedExe) {
        throw new WorkBuddyAppNotInstalledError("WorkBuddy executable changed or became invalid before launch");
      }
      verifiedAppPath = reverifiedExe;
    }

    if (ctx.launchWorkBuddyUri) {
      await ctx.launchWorkBuddyUri(uri, verifiedAppPath);
      return;
    }
    if (ctx.launchUri) {
      await ctx.launchUri(uri);
      return;
    }
    await launchWorkBuddyUri(
      uri,
      verifiedAppPath,
      effectivePlatform,
      workbuddyOpts.env ?? ctx.env,
      ctx.spawnDetached,
    );
  },

  async installSkill(ctx: ConnectorProbeContext): Promise<void> {
    await installSkillForTarget("workbuddy", ctx);
  },

  async uninstallSkill(ctx: ConnectorProbeContext): Promise<void> {
    await uninstallSkillForTarget("workbuddy", ctx);
  },
};
