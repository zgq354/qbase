import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { resolveLocalDataHome } from "./backup.js";
import {
  getDaemonStatus,
  isProcessAlive,
  startDaemonBackground,
  stopDaemon,
  type DaemonInfo,
  type StartDaemonBackgroundOptions,
} from "./daemon.js";
import {
  formatInstallMetadata,
  resolveInstallIdentity,
  version,
} from "./install-identity.js";

export { version } from "./install-identity.js";

const execFileAsync = promisify(execFile);

const site = "https://qbase.zgq.me";
const previewBase = "https://dl-qbase.zgq.me";
const preview = `${previewBase}/channels/preview.json`;
const skillUrl = `${site}/skills/qbase-vault/SKILL.md`;
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export class PortableInstallUnsupportedError extends Error {
  readonly code = "PORTABLE_INSTALL_UNSUPPORTED";

  constructor(installDir: string) {
    super(
      `Self-update is not supported for portable installs (${installDir}). Download the latest portable archive from ${site}/ or switch to the managed installer.`,
    );
    this.name = "PortableInstallUnsupportedError";
  }
}

export class UpdateLockBusyError extends Error {
  readonly code = "UPDATE_LOCK_BUSY";

  constructor(installRoot: string) {
    super(`Another qbase update is already in progress for ${installRoot}. Wait for it to finish and retry.`);
    this.name = "UpdateLockBusyError";
  }
}

export class DaemonDrainFailedError extends Error {
  readonly code = "DAEMON_DRAIN_FAILED";

  constructor(message: string) {
    super(message);
    this.name = "DaemonDrainFailedError";
  }
}

export class SelfUpdateRollbackError extends Error {
  readonly code = "UPDATE_ROLLED_BACK";
  readonly oldDaemonRestored: boolean;

  constructor(causeMessage: string, oldDaemonRestored: boolean) {
    super(
      `New qbase daemon failed post-update verification (${causeMessage}). Launcher rolled back to previous release${oldDaemonRestored ? " and previous daemon was restarted" : " (previous daemon could not be restarted automatically; run `qbase daemon start`)"}.`,
    );
    this.name = "SelfUpdateRollbackError";
    this.oldDaemonRestored = oldDaemonRestored;
  }
}

export interface UpdateTransactionState {
  schema_version: 1;
  transaction_id: string;
  state: "swapping" | "verifying" | "committed" | "rolled_back";
  from_version: string;
  to_version: string;
  from_release: string;
  to_release: string;
  launcher_path: string;
  daemon_was_running: boolean;
  started_at: string;
  finished_at?: string;
  error?: string;
}

async function download(url: string, maxBytes = 2 ** 20, timeoutMs = 15000): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Unexpected download size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function checksum(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid component SHA-256");
  return value;
}

async function skillDigest(): Promise<string> {
  const manifest = JSON.parse((await download(`${site}/manifest.json`)).toString());
  if (manifest.schema_version !== 1 || manifest.skill?.name !== "qbase-vault" || manifest.skill.url !== skillUrl) {
    throw new Error("Invalid qbase Skill manifest");
  }
  return checksum(manifest.skill.sha256);
}

async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function clients(): Record<string, string> {
  return {
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    agy: process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli"),
    pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
    workbuddy: process.env.WORKBUDDY_HOME || join(homedir(), ".workbuddy"),
  };
}

function detected() {
  return Object.entries(clients()).filter(([, path]) => existsSync(path));
}

async function selectDirectory(args: string[]): Promise<string> {
  if (args.length === 2 && args[1] && !args[1].startsWith("-")) {
    if (args[0] === "--dir") return resolve(args[1]);
    if (args[0] === "--target" && Object.hasOwn(clients(), args[1])) return resolve(clients()[args[1]]!, "skills");
  }
  if (args.length) throw new Error("Usage: qbase skill install [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]");
  const available = detected();
  if (available.length === 1) return resolve(available[0]![1], "skills");
  if (available.length > 1 && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const name = await terminal.question(`Choose target (${available.map(([name]) => name).join("/")}): `);
      return selectDirectory(["--target", name.trim()]);
    } finally {
      terminal.close();
    }
  }
  throw new Error("Specify --target codex|claude|agy|pi|dsh|workbuddy or --dir <skills-dir>");
}

async function replaceFile(path: string, content: Buffer | string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function installSkill(args: string[]) {
  const directory = join(await selectDirectory(args), "qbase-vault");
  const file = join(directory, "SKILL.md");
  const state = join(resolveLocalDataHome(), "skills");
  const receipt = join(state, digest(file));
  const expected = await skillDigest();
  const current = await readOptional(file);
  if (current && digest(current) === expected) {
    if ((await readOptional(receipt))?.toString() !== expected) {
      await mkdir(state, { recursive: true });
      await replaceFile(receipt, expected);
    }
    return `Already current: ${file}`;
  }
  if (current && digest(current) !== (await readOptional(receipt))?.toString()) {
    throw new Error(`Local changes in ${file}; move the file aside before installing`);
  }
  const bytes = await download(skillUrl);
  if (digest(bytes) !== expected) throw new Error("Skill SHA-256 mismatch");
  await mkdir(directory, { recursive: true });
  await mkdir(state, { recursive: true });
  const latest = await readOptional(file);
  if (latest ? !current?.equals(latest) : current) throw new Error("Skill changed during installation");
  await replaceFile(file, bytes);
  await replaceFile(receipt, expected);
  return `Installed: ${file}`;
}

export async function checkUpdates() {
  const [channel, skill] = await Promise.all([download(preview), skillDigest()]);
  const manifest = JSON.parse(channel.toString());
  if (manifest.schema_version !== 1 || manifest.channel !== "preview" || typeof manifest.version !== "string") {
    throw new Error("Invalid preview manifest");
  }
  const receipt = await readOptional(join(import.meta.dirname, "preview.json"));
  const installed = receipt && JSON.parse(receipt.toString());
  const components: Record<string, string> = {};
  for (const name of ["node", "git", "cli"]) {
    const key = `${process.platform}-${process.arch}-${name}`;
    const expected = checksum(manifest[key]);
    components[name] = !installed ? "unknown" : checksum(installed[key]) === expected ? "current" : "different";
  }
  for (const [name, directory] of detected()) {
    const bytes = await readOptional(join(directory, "skills", "qbase-vault", "SKILL.md"));
    components[`skill:${name}`] = !bytes ? "not-installed" : digest(bytes) === skill ? "current" : "different";
  }
  return { channel: "preview", version, available: manifest.version, components, skillSha256: skill };
}

export interface SelfUpdateResult {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  downloaded: string[];
  cached: string[];
  launcherPath: string;
  outdatedSkills: string[];
  daemonRestarted?: boolean;
}

export interface SelfUpdateOptions {
  installDir?: string;
  launcherPath?: string;
  onStep?: (message: string) => void;
  drainTimeoutMs?: number;
  startTimeoutMs?: number;
  retryDelayMs?: number;
  maxRenameAttempts?: number;
  getDaemonStatus?: typeof getDaemonStatus;
  stopDaemon?: typeof stopDaemon;
  startDaemon?: (opts: StartDaemonBackgroundOptions) => Promise<DaemonInfo>;
  renameFile?: (from: string, to: string) => Promise<void>;
}

function supportedPreviewPlatform(): string {
  const key = `${process.platform}-${process.arch}`;
  if (key === "linux-x64" || key === "darwin-arm64" || key === "win32-x64") return key;
  throw new Error(`Unsupported qbase preview platform: ${key}`);
}

async function extractArchive(archivePath: string, destinationDir: string, windows: boolean): Promise<void> {
  if (windows) {
    const escapedSrc = archivePath.replace(/'/g, "''");
    const escapedDst = destinationDir.replace(/'/g, "''");
    await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
    ]);
  } else {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", destinationDir]);
  }
}

export async function acquireUpdateLock(installRoot: string): Promise<{ release: () => void }> {
  await mkdir(installRoot, { recursive: true });
  const lockPath = join(installRoot, "update.lock.sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
  } catch (err) {
    db.close();
    const errCode = (err as { code?: string; errcode?: number }).code;
    const sqliteCode = (err as { errcode?: number }).errcode;
    if (errCode === "ERR_SQLITE_ERROR" && (sqliteCode === 5 || sqliteCode === 6 || /locked|busy/i.test(String(err)))) {
      throw new UpdateLockBusyError(installRoot);
    }
    throw err;
  }

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors on shutdown
      }
      db.close();
    },
  };
}

export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  options?: {
    renameFile?: (from: string, to: string) => Promise<void>;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
): Promise<void> {
  const renameFn = options?.renameFile ?? rename;
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 8);
  const baseDelayMs = Math.max(0, options?.retryDelayMs ?? 50);

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await renameFn(fromPath, toPath);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(baseDelayMs * attempt, 400);
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

async function atomicWriteAndSwapLauncher(
  launcherPath: string,
  content: Buffer | string,
  windows: boolean,
  renameOptions?: {
    renameFile?: (from: string, to: string) => Promise<void>;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
): Promise<void> {
  const pendingLauncher = `${launcherPath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(pendingLauncher, content, { flag: "wx", mode: windows ? 0o644 : 0o755 });
    if (!windows) await chmod(pendingLauncher, 0o755);
    await renameWithRetry(pendingLauncher, launcherPath, renameOptions);
  } finally {
    await rm(pendingLauncher, { force: true }).catch(() => {});
  }
}

async function writeUpdateState(previewRoot: string, state: UpdateTransactionState): Promise<void> {
  await replaceFile(join(previewRoot, "update-state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

export async function runSelfUpdate(options?: SelfUpdateOptions): Promise<SelfUpdateResult> {
  const step = options?.onStep ?? (() => {});
  const platform = supportedPreviewPlatform();
  const windows = platform === "win32-x64";
  const ext = windows ? "zip" : "tar.gz";

  const identity = resolveInstallIdentity(options?.installDir ?? import.meta.dirname);
  if (identity.kind === "portable") {
    throw new PortableInstallUnsupportedError(identity.installDir);
  }
  if (identity.kind === "source") {
    throw new Error(
      "Self-update is only available for managed preview installs (missing preview.json); in a source checkout, run `git pull && pnpm build`.",
    );
  }

  const installDir = identity.installDir;
  const receiptRaw = await readOptional(join(installDir, "preview.json"));
  if (!receiptRaw) {
    throw new Error(
      "Self-update is only available for managed preview installs (missing preview.json); in a source checkout, run `git pull && pnpm build`.",
    );
  }
  const installed = JSON.parse(receiptRaw.toString("utf8")) as Record<string, unknown>;
  const fromVersion = typeof installed.version === "string" ? installed.version : version;

  const previewRoot = identity.installRoot;
  const cacheDir = join(previewRoot, "cache");
  const launcherPath = resolve(
    options?.launcherPath ??
      (windows ? join(previewRoot, "bin", "qbase.cmd") : join(homedir(), ".local", "bin", "qbase")),
  );

  const getDaemonStatusFn = options?.getDaemonStatus ?? getDaemonStatus;
  const stopDaemonFn = options?.stopDaemon ?? stopDaemon;
  const startDaemonFn = options?.startDaemon ?? ((opts: StartDaemonBackgroundOptions) => startDaemonBackground(opts));
  const renameOptions = {
    ...(options?.renameFile ? { renameFile: options.renameFile } : {}),
    ...(options?.maxRenameAttempts !== undefined ? { maxAttempts: options.maxRenameAttempts } : {}),
    ...(options?.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
  };
  const drainTimeoutMs = options?.drainTimeoutMs ?? 5000;
  const startTimeoutMs = options?.startTimeoutMs ?? 5000;

  // Step 1: Acquire install-level update lock & verify launcher ownership
  const updateLock = await acquireUpdateLock(previewRoot);
  try {
    step(`1/7 检查 ${platform} preview 频道更新...`);
    const manifestBytes = await download(preview);
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as Record<string, unknown>;
    if (manifest.schema_version !== 1 || manifest.channel !== "preview" || typeof manifest.version !== "string") {
      throw new Error("Invalid preview manifest");
    }
    const toVersion = manifest.version;

    let outdatedSkills: string[] = [];
    try {
      const expectedSkill = await skillDigest();
      for (const [name, directory] of detected()) {
        const bytes = await readOptional(join(directory, "skills", "qbase-vault", "SKILL.md"));
        if (bytes && digest(bytes) !== expectedSkill) outdatedSkills.push(name);
      }
    } catch {
      // Non-fatal: skill manifest check should not block CLI update
    }

    const parts = ["node", "git", "cli"] as const;
    const hashes: Record<(typeof parts)[number], string> = {
      node: checksum(manifest[`${platform}-node`]),
      git: checksum(manifest[`${platform}-git`]),
      cli: checksum(manifest[`${platform}-cli`]),
    };

    const allSame =
      fromVersion === toVersion &&
      parts.every((part) => installed[`${platform}-${part}`] === hashes[part]);
    if (allSame) {
      return {
        updated: false,
        fromVersion,
        toVersion,
        downloaded: [],
        cached: [...parts],
        launcherPath,
        outdatedSkills,
      };
    }

    // Verify launcher is managed before downloading or staging
    const existingLauncher = await readOptional(launcherPath);
    if (existingLauncher) {
      const text = existingLauncher.toString("utf8");
      const managed = windows ? text.startsWith('@"%~dp0..\\release.') : text.includes("# qbase-preview");
      if (!managed) {
        throw new Error(`Refusing to replace unmanaged launcher: ${launcherPath}`);
      }
    }

    await mkdir(cacheDir, { recursive: true });
    await mkdir(dirname(launcherPath), { recursive: true });

    const releaseName = `release.${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const stageDir = join(previewRoot, releaseName);
    await mkdir(stageDir, { recursive: true });

    const downloaded: string[] = [];
    const cached: string[] = [];
    let keepStageDir = false;

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_OPTIONS;
    delete cleanEnv.NODE_PATH;

    try {
      // Step 2: Download, verify SHA-256, stage, and run offline self-test BEFORE touching daemon
      for (const part of parts) {
        const hash = hashes[part];
        const shortHash = hash.slice(0, 12);
        const archivePath = join(cacheDir, `${hash}.${ext}`);
        const existingArchive = await readOptional(archivePath);
        if (existingArchive && digest(existingArchive) === hash) {
          step(`2/7 命中本地缓存 ${part} (${shortHash})，正在解压...`);
          cached.push(part);
        } else {
          step(`2/7 下载组件 ${part} (${shortHash})...`);
          const bytes = await download(`${previewBase}/objects/${hash}.${ext}`, 96 * 1024 * 1024, 180000);
          if (digest(bytes) !== hash) {
            throw new Error(`${part} SHA-256 mismatch`);
          }
          await replaceFile(archivePath, bytes);
          step(`2/7 校验 ${part} SHA-256 通过，正在解压...`);
          downloaded.push(part);
        }
        await extractArchive(archivePath, stageDir, windows);
      }

      await writeFile(join(stageDir, "preview.json"), manifestBytes);
      await writeFile(join(stageDir, "install.json"), formatInstallMetadata("managed", previewRoot), "utf8");

      step("3/7 校验新版本与离线初始化自检...");
      const stagedNode = join(stageDir, windows ? "node.exe" : join("bin", "node"));
      const stagedCli = join(stageDir, "cli.mjs");

      const { stdout: verOut } = await execFileAsync(stagedNode, [stagedCli, "--version"], { env: cleanEnv });
      if (verOut.trim() !== `qbase ${toVersion}`) {
        throw new Error(`Version mismatch after staging: got "${verOut.trim()}", expected "qbase ${toVersion}"`);
      }

      const probeDir = join(stageDir, "probe");
      await execFileAsync(stagedNode, [stagedCli, "init", join(probeDir, "vault"), "--json"], {
        env: { ...cleanEnv, QBASE_DATA_HOME: join(probeDir, "data") },
      });
      await rm(probeDir, { recursive: true, force: true });

      // Step 3: Check running daemon & verify installation ownership (do not hijack foreign daemons)
      const ownedInstallIds = new Set([identity.installId, identity.legacyInstallId]);
      const daemonStatus = await getDaemonStatusFn();
      const ownedDaemon =
        daemonStatus.running && daemonStatus.info && ownedInstallIds.has(daemonStatus.info.install_id)
          ? daemonStatus.info
          : undefined;
      const hadOwnedDaemon = Boolean(ownedDaemon);

      // Step 4: Drain & stop owned daemon before launcher swap
      if (hadOwnedDaemon) {
        step("4/7 正在排空并停止当前安装归属的本机 Daemon...");
        const stopRes = await stopDaemonFn(drainTimeoutMs);
        if (!stopRes.stopped) {
          throw new DaemonDrainFailedError(
            "Running qbase daemon did not finish draining in-flight operations before timeout; update aborted cleanly without changing launcher.",
          );
        }
      } else {
        step("4/7 未检测到当前安装归属的运行中 Daemon，跳过停服...");
      }

      // Step 5: Persist update transaction record & atomically swap launcher with bounded retry
      step("5/7 保存更新事务并原子切换启动器...");
      const txId = randomUUID();
      const startedAt = new Date().toISOString();
      const baseTx: UpdateTransactionState = {
        schema_version: 1,
        transaction_id: txId,
        state: "swapping",
        from_version: fromVersion,
        to_version: toVersion,
        from_release: installDir,
        to_release: stageDir,
        launcher_path: launcherPath,
        daemon_was_running: hadOwnedDaemon,
        started_at: startedAt,
      };
      const oldNode = join(installDir, windows ? "node.exe" : join("bin", "node"));
      const oldCli = join(installDir, "cli.mjs");

      const launcherContent = windows
        ? `@"%~dp0..\\${releaseName}\\node.exe" "%~dp0..\\${releaseName}\\cli.mjs" %*\r\n`
        : `#!/bin/sh\n# qbase-preview\ndir="${previewRoot}/${releaseName}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`;

      try {
        await writeUpdateState(previewRoot, baseTx);
        await atomicWriteAndSwapLauncher(launcherPath, launcherContent, windows, renameOptions);
        keepStageDir = true;
      } catch (swapErr) {
        if (hadOwnedDaemon) {
          try {
            await startDaemonFn({ nodePath: oldNode, cliEntryPath: oldCli, env: cleanEnv, timeoutMs: startTimeoutMs });
          } catch {
            // Best-effort restore of previous daemon when swap failed before activation
          }
          await writeUpdateState(previewRoot, {
            ...baseTx,
            state: "rolled_back",
            finished_at: new Date().toISOString(),
            error: swapErr instanceof Error ? swapErr.message : String(swapErr),
          }).catch(() => {});
        }
        throw swapErr;
      }

      // Step 6: Restart new daemon & verify IPC health handshake; rollback on failure
      let daemonRestarted = false;
      if (hadOwnedDaemon) {
        step("6/7 启动新版 Daemon 并校验 IPC 健康握手...");
        try {
          await writeUpdateState(previewRoot, { ...baseTx, state: "verifying" });
          const newInfo = await startDaemonFn({
            nodePath: stagedNode,
            cliEntryPath: stagedCli,
            env: cleanEnv,
            timeoutMs: startTimeoutMs,
          });
          if (newInfo.daemon_version !== toVersion) {
            throw new Error(
              `Restarted daemon reported version "${newInfo.daemon_version}", expected "${toVersion}"`,
            );
          }
          if (!ownedInstallIds.has(newInfo.install_id)) {
            throw new Error(
              `Restarted daemon install_id "${newInfo.install_id}" does not match current installation "${identity.installId}"`,
            );
          }
          daemonRestarted = true;
        } catch (verifyErr) {
          // Rollback: stop any partially started new daemon, restore launcher, restart old daemon
          const causeMessage = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
          const spawnedStillAlive = (verifyErr as { childExited?: boolean } | null)?.childExited === false;
          let newDaemonStopped = !spawnedStillAlive;
          try {
            const postStatus = await getDaemonStatusFn();
            if (postStatus.running && postStatus.info && ownedInstallIds.has(postStatus.info.install_id)) {
              const stopNewRes = await stopDaemonFn(drainTimeoutMs);
              if (!stopNewRes.stopped) {
                newDaemonStopped = false;
              }
            } else if (
              !postStatus.running &&
              postStatus.info &&
              ownedInstallIds.has(postStatus.info.install_id) &&
              isProcessAlive(postStatus.info.pid) !== "dead"
            ) {
              // Daemon failed health check but its OS process is still alive; refuse to remove stageDir or claim rollback restored.
              newDaemonStopped = false;
            }
          } catch {
            newDaemonStopped = false;
          }

          if (existingLauncher !== undefined) {
            await atomicWriteAndSwapLauncher(launcherPath, existingLauncher, windows, renameOptions);
          } else {
            await rm(launcherPath, { force: true });
          }
          // Safe to remove stageDir only after launcher no longer points to it AND no new daemon is still running from it.
          if (newDaemonStopped) {
            keepStageDir = false;
          }

          let oldDaemonRestored = false;
          if (newDaemonStopped) {
            try {
              const restored = await startDaemonFn({
                nodePath: oldNode,
                cliEntryPath: oldCli,
                env: cleanEnv,
                timeoutMs: startTimeoutMs,
              });
              oldDaemonRestored =
                restored.daemon_version === fromVersion && ownedInstallIds.has(restored.install_id);
            } catch {
              oldDaemonRestored = false;
            }
          }

          await writeUpdateState(previewRoot, {
            ...baseTx,
            state: "rolled_back",
            finished_at: new Date().toISOString(),
            error: newDaemonStopped
              ? causeMessage
              : `${causeMessage} (failed to stop new daemon before rollback; staged release preserved)`,
          }).catch(() => {});

          throw new SelfUpdateRollbackError(causeMessage, oldDaemonRestored);
        }
      } else {
        step("6/7 无需重启 Daemon，跳过健康握手...");
      }

      // Step 7: Commit transaction & keep previous known-good release directory intact
      step("7/7 确认升级完成并保留上一可用版本...");
      await writeUpdateState(previewRoot, {
        ...baseTx,
        state: "committed",
        finished_at: new Date().toISOString(),
      });
      keepStageDir = true;

      return {
        updated: true,
        fromVersion,
        toVersion,
        downloaded,
        cached,
        launcherPath,
        outdatedSkills,
        ...(daemonRestarted ? { daemonRestarted: true } : {}),
      };
    } finally {
      if (!keepStageDir) {
        await rm(stageDir, { recursive: true, force: true });
      }
    }
  } finally {
    updateLock.release();
  }
}
