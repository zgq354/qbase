import { lstat, readdir, realpath, stat } from "node:fs/promises";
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
  CodesignMetadataVerifier,
  CodexAppDetectionOptions,
  CodexAppDetectionResult,
  ConnectorPlatform,
  ConnectorProbeContext,
  ConnectorProbeDetailedResult,
  PlistReader,
  SpawnDetachedFn,
  VaultOpenExecutionOptions,
  VerifiedVaultContext,
} from "./types.js";

export const CODEX_MACOS_BUNDLE_IDS = ["com.openai.codex"] as const;
export const CODEX_EMBEDDED_CLI_REL_PATHS = [
  join("Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
  join("Contents", "Resources", "codex-cli", "bin", "codex"),
] as const;
export const CODEX_EMBEDDED_CLI_REL_PATH = CODEX_EMBEDDED_CLI_REL_PATHS[1];
export const CODEX_THREAD_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
export const MAX_CODEX_URI_LENGTH = 4096;
export const MAX_CODEX_DB_BYTES = 256 * 1024 * 1024; // 256 MiB
export const CODEX_STARTER_PROMPT =
  "请先阅读当前知识库的 AGENTS.md 了解目录结构与协作约定，然后帮我看看有哪些待整理的内容或记录今天的笔记。";

const CODEX_STATE_DB_FILENAME_PATTERN = /^state_(\d+)\.sqlite$/;
const CODEX_THREAD_SCAN_LIMIT = 200;
const MAX_CODEX_CWD_STATS = 50;

export class CodexAppNotInstalledError extends Error {
  constructor(message = "Codex desktop app is not installed") {
    super(message);
    this.name = "CodexAppNotInstalledError";
  }
}

export function defaultCodexMacOsCandidates(home: string): string[] {
  return [
    "/Applications/Codex.app",
    join(home, "Applications", "Codex.app"),
    "/Applications/ChatGPT.app",
    join(home, "Applications", "ChatGPT.app"),
  ];
}

export async function detectCodexApp(options?: CodexAppDetectionOptions): Promise<CodexAppDetectionResult> {
  const platform = options?.platform ?? normalizePlatform();
  if (platform !== "darwin") {
    return { installed: false };
  }
  const home = options?.homeDir ?? homedir();
  const candidates = options?.appPaths ?? defaultCodexMacOsCandidates(home);

  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0") || isUnsafeRemoteOrRelativePath(candidate, "darwin")) {
      continue;
    }
    const verified = await inspectMacOsAppBundle(candidate, CODEX_MACOS_BUNDLE_IDS, {
      ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
      optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
    });
    if (verified) {
      return {
        installed: true,
        appPath: verified.bundlePath,
        ...(verified.cliPath ? { cliPath: verified.cliPath } : {}),
        bundleId: verified.bundleId,
      };
    }
  }
  return { installed: false };
}

export function defaultCodexHomeDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim() || join(home, ".codex");
}

export interface FindCodexStateDbOptions {
  platform?: ConnectorPlatform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  codexHomeDir?: string;
}

export interface FindCodexThreadOptions extends FindCodexStateDbOptions {
  dbPath?: string;
}

async function verifyCodexSqliteFile(dbPath: string, platform: ConnectorPlatform): Promise<boolean> {
  if (!dbPath || dbPath.includes("\0") || isUnsafeRemoteOrRelativePath(dbPath, platform)) {
    return false;
  }
  try {
    await rejectLinks(dbPath);
    const dbInfo = await lstat(dbPath);
    if (dbInfo.isSymbolicLink() || !dbInfo.isFile() || dbInfo.size > MAX_CODEX_DB_BYTES) {
      return false;
    }
  } catch {
    return false;
  }
  return (
    (await verifyOptionalSqliteSidecar(`${dbPath}-wal`)) &&
    (await verifyOptionalSqliteSidecar(`${dbPath}-shm`))
  );
}

export async function findLatestCodexStateDbPath(
  options?: FindCodexStateDbOptions,
): Promise<string | null> {
  const platform = options?.platform ?? normalizePlatform();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const codexHome = options?.codexHomeDir ?? defaultCodexHomeDir(home, env);

  if (!codexHome || codexHome.includes("\0") || isUnsafeRemoteOrRelativePath(codexHome, platform)) {
    return null;
  }

  try {
    await rejectLinks(codexHome);
    const dirInfo = await lstat(codexHome);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return null;
    }

    const entries = await readdir(codexHome, { withFileTypes: true });
    const candidates: Array<{ version: bigint; path: string }> = [];
    for (const entry of entries) {
      const match = CODEX_STATE_DB_FILENAME_PATTERN.exec(entry.name);
      if (!match || entry.isSymbolicLink()) continue;
      const fullPath = join(codexHome, entry.name);
      try {
        await rejectLinks(fullPath);
        const info = await lstat(fullPath);
        if (info.isSymbolicLink() || !info.isFile()) continue;
        candidates.push({ version: BigInt(match[1]!), path: fullPath });
      } catch {
        // Ignore unreadable or vanished entries
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (a.version > b.version ? -1 : a.version < b.version ? 1 : 0));

    const latest = candidates[0]!;
    if (!(await verifyCodexSqliteFile(latest.path, platform))) {
      return null;
    }
    return latest.path;
  } catch {
    return null;
  }
}

export async function findLatestCodexThreadForVault(
  canonicalVaultRoot: string,
  options?: FindCodexThreadOptions,
): Promise<string | null> {
  const platform = options?.platform ?? normalizePlatform();
  const dbPath =
    options?.dbPath !== undefined
      ? (await verifyCodexSqliteFile(options.dbPath, platform))
        ? options.dbPath
        : null
      : await findLatestCodexStateDbPath(options);

  if (!dbPath) {
    return null;
  }

  const targetNorm = normalizeComparePath(canonicalVaultRoot, platform);
  const targetStat = await stat(canonicalVaultRoot, { bigint: true }).catch(() => null);

  let db: DatabaseSync | null = null;
  let rows: Array<{ id?: unknown; cwd?: unknown }> = [];
  let exactFallbackId: string | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare(
      `SELECT id, cwd FROM threads
       WHERE archived = 0
         AND typeof(id) = 'text' AND length(id) <= 128
         AND typeof(cwd) = 'text' AND length(cwd) <= 4096
       ORDER BY updated_at DESC
       LIMIT ${CODEX_THREAD_SCAN_LIMIT}`,
    );
    rows = stmt.all() as Array<{ id?: unknown; cwd?: unknown }>;

    if (rows.length >= CODEX_THREAD_SCAN_LIMIT) {
      const exactStmt = db.prepare(
        `SELECT id FROM threads
         WHERE archived = 0
           AND typeof(id) = 'text' AND length(id) <= 128
           AND typeof(cwd) = 'text' AND length(cwd) <= 4096
           AND cwd = ?
         ORDER BY updated_at DESC
         LIMIT 10`,
      );
      const exactRows = exactStmt.all(canonicalVaultRoot) as Array<{ id?: unknown }>;
      for (const exactRow of exactRows) {
        if (typeof exactRow?.id === "string" && CODEX_THREAD_ID_PATTERN.test(exactRow.id)) {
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
    if (typeof id !== "string" || !CODEX_THREAD_ID_PATTERN.test(id)) continue;
    if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) continue;
    if (isUnsafeRemoteOrRelativePath(cwd, platform)) continue;

    // Exact byte-for-byte match fast path (zero lstat, preserves strict updated_at DESC order).
    if (cwd === canonicalVaultRoot) {
      return id;
    }

    if (statAttempts >= MAX_CODEX_CWD_STATS) continue;
    statAttempts++;

    try {
      await rejectLinks(cwd);
      const entryInfo = await lstat(cwd, { bigint: true });
      if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) continue;
      if (targetStat && targetStat.ino !== 0n && entryInfo.ino !== 0n) {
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
      // Skip unreadable or vanished thread directories
    }
  }

  return exactFallbackId;
}

export function buildCodexOpenUri(
  vaultRoot: string,
  threadId: string | null,
  mode: VaultOpenMode = "default",
): string {
  const encodedPath = encodeURIComponent(vaultRoot);
  if (mode === "new") {
    return `codex://new?path=${encodedPath}`;
  }
  if (threadId && CODEX_THREAD_ID_PATTERN.test(threadId)) {
    return `codex://threads/${encodeURIComponent(threadId)}`;
  }
  const withPrompt = `codex://new?path=${encodedPath}&prompt=${encodeURIComponent(CODEX_STARTER_PROMPT)}`;
  if (withPrompt.length > MAX_CODEX_URI_LENGTH) {
    return `codex://new?path=${encodedPath}`;
  }
  return withPrompt;
}

export function assertValidCodexUri(uri: string): void {
  if (uri.length > MAX_CODEX_URI_LENGTH) {
    throw new Error("Codex URI exceeds maximum length");
  }
  if (/[\x00-\x1f\x7f"]/.test(uri)) {
    throw new Error("Codex URI contains disallowed control characters or quotes");
  }
  if (uri.includes("#")) {
    throw new Error("Codex URI must not contain a fragment");
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("Malformed Codex URI");
  }
  if (parsed.protocol !== "codex:" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    throw new Error("Unsupported Codex URI");
  }
  if (uri.startsWith("codex://threads/")) {
    if (parsed.hostname !== "threads" || parsed.search !== "") {
      throw new Error("Invalid Codex thread URI");
    }
    const id = uri.slice("codex://threads/".length);
    if (!CODEX_THREAD_ID_PATTERN.test(id)) {
      throw new Error("Invalid Codex thread identifier");
    }
    return;
  }
  if (parsed.hostname === "new" && (parsed.pathname === "" || parsed.pathname === "/")) {
    let pathCount = 0;
    let promptCount = 0;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key === "path") {
        pathCount++;
        if (!value) throw new Error("Codex new URI requires a non-empty path");
      } else if (key === "prompt") {
        promptCount++;
      } else {
        throw new Error(`Unsupported Codex URI query parameter: ${key}`);
      }
    }
    if (pathCount !== 1 || promptCount > 1) {
      throw new Error("Codex new URI has invalid or duplicate query parameters");
    }
    return;
  }
  throw new Error("Unsupported Codex URI");
}

export async function launchCodexUri(
  uri: string,
  appPath: string,
  platform: ConnectorPlatform = normalizePlatform(),
  env: NodeJS.ProcessEnv = process.env,
  spawnFn: SpawnDetachedFn = spawnDetachedFixed,
): Promise<void> {
  assertValidCodexUri(uri);
  if (platform !== "darwin") {
    throw new CodexAppNotInstalledError("Codex desktop app launch is only supported on macOS");
  }
  // Bind explicitly to the verified com.openai.codex bundle so hijacked URL handlers cannot intercept codex://.
  await spawnFn(resolveSystemExecutable("open", env), ["-a", appPath, uri], { platform: "darwin" });
}

export interface LaunchCodexAppOptions {
  platform?: ConnectorPlatform;
  readPlistKey?: PlistReader;
  verifyCodesign?: CodesignMetadataVerifier;
  spawnDetached?: SpawnDetachedFn;
}

export async function launchCodexApp(
  appPath: string,
  vaultPath: string,
  options?: LaunchCodexAppOptions,
): Promise<void> {
  const platform = options?.platform ?? normalizePlatform();
  if (platform !== "darwin") {
    throw new CodexAppNotInstalledError("Codex desktop app launch is only supported on macOS");
  }
  const verified = await inspectMacOsAppBundle(appPath, CODEX_MACOS_BUNDLE_IDS, {
    ...(options?.readPlistKey ? { readPlistKey: options.readPlistKey } : {}),
    optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
  });
  if (!verified) {
    throw new CodexAppNotInstalledError();
  }

  // User-writable locations outside /Applications/ require offline codesign metadata verification.
  if (!verified.bundlePath.startsWith("/Applications/")) {
    const verifyCodesign = options?.verifyCodesign ?? verifyMacOsCodesignMetadata;
    const signedOk = await verifyCodesign(verified.bundlePath, verified.bundleId);
    if (!signedOk) {
      throw new CodexAppNotInstalledError("Codex bundle failed offline codesign metadata check");
    }
  }

  const spawnFn = options?.spawnDetached ?? spawnDetachedFixed;
  if (verified.cliPath) {
    await spawnFn(verified.cliPath, ["app", "--", vaultPath], { platform: "darwin" });
    return;
  }
  await spawnFn(resolveSystemExecutable("open"), ["-a", verified.bundlePath, vaultPath], {
    platform: "darwin",
  });
}

async function probeCodexDetailed(ctx: ConnectorProbeContext): Promise<ConnectorProbeDetailedResult> {
  const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
    platform: ctx.platform,
    homeDir: ctx.homeDir,
  };
  const [skillOutcome, app] = await Promise.all([
    probeSkillClientDetailed("codex", ctx),
    detectCodexApp(codexOpts),
  ]);
  const skill = skillOutcome.client;
  const canOpenVault = (codexOpts.platform ?? ctx.platform) === "darwin" && app.installed;

  if (skillOutcome.probeError) {
    const capabilities: ExternalAppConnectorCapability[] = [
      ...(canOpenVault ? (["open_vault"] as const) : []),
      "copy_launch_command",
      "copy_starter_prompt",
    ];
    return {
      status: {
        id: "codex",
        kind: "ai_agent",
        label: "Codex",
        detected: app.installed,
        state: "unknown",
        capabilities,
        ...(canOpenVault ? { supportsNewChat: true } : {}),
        detail: "无法访问客户端配置目录",
      },
      details: {
        client: skill,
        codexAppInstalled: app.installed,
      },
    };
  }

  const detected = skill.detected || app.installed;
  const canInstallSkill = !skill.linkedExternal && (detected || skill.skillInstalled);
  const capabilities: ExternalAppConnectorCapability[] = [
    ...(canOpenVault ? (["open_vault"] as const) : []),
    ...(canInstallSkill ? (["install_skill"] as const) : []),
    "copy_launch_command",
    "copy_starter_prompt",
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
    id: "codex",
    kind: "ai_agent",
    label: "Codex",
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
      codexAppInstalled: app.installed,
    },
  };
}

export const codexConnector: AppConnector = {
  id: "codex",
  kind: "ai_agent",
  label: "Codex",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    return (await probeCodexDetailed(ctx)).status;
  },

  probeDetailed: probeCodexDetailed,

  async openVault(
    vaultCtx: VerifiedVaultContext,
    ctx: ConnectorProbeContext,
    openOptions?: VaultOpenExecutionOptions,
  ): Promise<void> {
    const codexOpts: CodexAppDetectionOptions = ctx.codexApp ?? {
      platform: vaultCtx.platform,
      homeDir: ctx.homeDir,
    };
    const effectivePlatform = codexOpts.platform ?? vaultCtx.platform;
    const detected = await detectCodexApp({
      ...codexOpts,
      platform: effectivePlatform,
    });
    if (!detected.installed || !detected.appPath) {
      throw new CodexAppNotInstalledError();
    }

    // User-writable macOS locations outside /Applications/ require offline codesign metadata verification.
    if (effectivePlatform === "darwin" && !detected.appPath.startsWith("/Applications/")) {
      const verifyCodesign = codexOpts.verifyCodesign ?? verifyMacOsCodesignMetadata;
      const signedOk = await verifyCodesign(detected.appPath, detected.bundleId ?? CODEX_MACOS_BUNDLE_IDS[0]);
      if (!signedOk) {
        throw new CodexAppNotInstalledError("Codex bundle failed offline codesign metadata check");
      }
    }

    const mode: VaultOpenMode = openOptions?.mode ?? "default";
    const threadId =
      mode === "new"
        ? null
        : codexOpts.findThread
          ? await codexOpts.findThread(vaultCtx.vaultRoot)
          : await findLatestCodexThreadForVault(vaultCtx.vaultRoot, {
              platform: effectivePlatform,
              homeDir: codexOpts.homeDir ?? ctx.homeDir,
              env: codexOpts.env ?? ctx.env,
              ...(codexOpts.codexHomeDir !== undefined ? { codexHomeDir: codexOpts.codexHomeDir } : {}),
              ...(codexOpts.dbPath !== undefined ? { dbPath: codexOpts.dbPath } : {}),
            });

    const uri = buildCodexOpenUri(vaultCtx.vaultRoot, threadId, mode);

    // Reverify vault directory identity and app bundle immediately before invoking the launcher
    // to eliminate TOCTOU windows during async SQLite thread lookup.
    await reverifyVaultDirectory(vaultCtx);
    const reverifiedApp = await inspectMacOsAppBundle(detected.appPath, CODEX_MACOS_BUNDLE_IDS, {
      ...(codexOpts.readPlistKey ? { readPlistKey: codexOpts.readPlistKey } : {}),
      optionalCliRelPaths: CODEX_EMBEDDED_CLI_REL_PATHS,
    });
    if (!reverifiedApp) {
      throw new CodexAppNotInstalledError("Codex bundle changed or became invalid before launch");
    }
    if (!reverifiedApp.bundlePath.startsWith("/Applications/")) {
      const verifyCodesign = codexOpts.verifyCodesign ?? verifyMacOsCodesignMetadata;
      const signedOk = await verifyCodesign(reverifiedApp.bundlePath, reverifiedApp.bundleId);
      if (!signedOk) {
        throw new CodexAppNotInstalledError("Codex bundle failed offline codesign metadata check");
      }
    }

    if (uri.length > MAX_CODEX_URI_LENGTH) {
      if (ctx.launchCodex) {
        await ctx.launchCodex(reverifiedApp.bundlePath, vaultCtx.vaultRoot);
        return;
      }
      await launchCodexApp(reverifiedApp.bundlePath, vaultCtx.vaultRoot, {
        platform: effectivePlatform,
        ...(codexOpts.readPlistKey ? { readPlistKey: codexOpts.readPlistKey } : {}),
        ...(codexOpts.verifyCodesign ? { verifyCodesign: codexOpts.verifyCodesign } : {}),
        ...(ctx.spawnDetached ? { spawnDetached: ctx.spawnDetached } : {}),
      });
      return;
    }

    assertValidCodexUri(uri);
    if (ctx.launchCodexUri) {
      await ctx.launchCodexUri(uri, reverifiedApp.bundlePath);
      return;
    }
    if (ctx.launchUri) {
      await ctx.launchUri(uri);
      return;
    }
    await launchCodexUri(uri, reverifiedApp.bundlePath, effectivePlatform, codexOpts.env ?? ctx.env, ctx.spawnDetached);
  },

  async installSkill(ctx: ConnectorProbeContext): Promise<void> {
    await installSkillForTarget("codex", ctx);
  },

  async uninstallSkill(ctx: ConnectorProbeContext): Promise<void> {
    await uninstallSkillForTarget("codex", ctx);
  },
};
