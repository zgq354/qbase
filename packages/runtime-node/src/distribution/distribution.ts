import { diagnostic, failureCode } from "../vault/diagnostics-log.js";
import { prepareRollbackReceipt, readReleaseReceiptPath, writeReleaseReceipt, forwarderForRoot, otherReleaseReceiptPath, releaseReceiptNames } from "./legacy-preview-compat.js";
import type { DaemonInfo, UpdateHost } from "./update-host.js";
import { cliDirectory } from "./cli-directory.js";
import { guiOperation, guiStatusReadOnly } from "./gui.js";
import { guiTarget, inspect as inspectGui } from "./gui-native.js";
import {unzip} from "./windows-archive.js";
import { extractTar } from "./archive.js";
import { checksum, fullUi, validateReceipt } from "./manifest-v2.js";
import { lockInstaller } from "./install-lock.js";
import { rejectLinks } from "../vault/pinned-root.js";
import { forwarder as forward, legacyDirectLauncher, ownedFile } from "./managed-launcher.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  channels, canonicalPath, type Channel,
  formatInstallMetadata,
  resolveInstallIdentity,
  version,
} from "./install-identity.js";

import { acquireUpdateLock, assertLauncher, launcherFor, matchesLauncher, parseSharedLauncher, launcherPathFor, windowsHost, windowsRunScriptFor } from "./managed-launcher.js";
export { acquireUpdateLock, UpdateLockBusyError } from "./managed-launcher.js";
export { version } from "./install-identity.js";

import { digest, download, distributionBase, readOptional, replaceFile, site } from "./distribution-io.js";
import { parts, planUpdate, route, supportedManagedPlatform } from "./update-check.js";
import { ensureSharedRuntime, publishSharedRuntime, verifyRuntimePart } from "./shared-runtime.js";
import {
  embeddedManagedLauncher,
  embeddedManagedNodePath,
  hasEmbeddedManagedNode,
  moveStagedNodeToEmbeddedRelease,
  prepareEmbeddedRollback,
  shouldOmitPreviousLauncher,
} from "./legacy-embedded-runtime-compat.js";
export { checkUpdates } from "./update-check.js";
const execFileAsync = promisify(execFile);
const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function releaseReceiptSync(dir: string): Record<string, unknown> {
  const releaseInfo = lstatSync(dir, { throwIfNoEntry: false });
  if (!releaseInfo?.isDirectory() || releaseInfo.isSymbolicLink()) throw Error("Invalid release directory");
  const path = readReleaseReceiptPath(dir);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 65536) throw Error("Invalid release receipt");
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}
async function lstatOptional(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class PortableInstallUnsupportedError extends Error {
  readonly code = "PORTABLE_INSTALL_UNSUPPORTED";

  constructor(installDir: string) {
    super(
      `Self-update is not supported for portable installs (${installDir}). Download the latest portable archive from ${site}/ or switch to the managed installer.`,
    );
    this.name = "PortableInstallUnsupportedError";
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
  state: "recovery_required" | "swapping" | "verifying" | "committed" | "rolled_back";
  from_version: string;
  to_version: string;
  from_release: string;
  to_release: string;
  launcher_path: string;
  daemon_was_running: boolean;
  previous_launcher?: string;
  old_daemon_restored?: boolean;
  child_pid?: number;
  started_at: string;
  finished_at?: string;
  error?: string;
}

async function markMigrated(root:string,dir:string,release_plan_id:unknown){
  await replaceFile(join(root,"v2-migrated.json"), JSON.stringify({schema_version:1,release_plan_id,release:basename(dir)}));
}

export interface GuiCompatibilityNotice {
  state: "not_published_on_channel";
  channel: Channel;
  message: string;
}

export interface SelfUpdateResult extends ReturnType<typeof route> {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  downloaded: string[];
  cached: string[];
  launcherPath: string;
  outdatedSkills: string[];
  daemonRestarted?: boolean;
  guiCompatibilityNotice?: GuiCompatibilityNotice;
}

export interface SelfUpdateOptions {
  channel?: string;
  installDir?: string;
  launcherPath?: string;
  onStep?: (message: string) => void;
  drainTimeoutMs?: number;
  startTimeoutMs?: number;
  retryDelayMs?: number;
  maxRenameAttempts?: number;
  getDaemonStatus?: UpdateHost["getDaemonStatus"];
  stopDaemon?: UpdateHost["stopDaemon"];
  startDaemon?: UpdateHost["startDaemonBackground"];
  renameFile?: (from: string, to: string) => Promise<void>;
  detectDesktopShell?: () => Promise<boolean>;
}

async function detectInstalledDesktopShell(
  host: UpdateHost,
  id: ReturnType<typeof resolveInstallIdentity>,
): Promise<boolean> {
  // Prefer validated live shell control IPC (handles relocated macOS .app / standalone Windows .exe).
  try {
    if (await host.shell(id)) return true;
  } catch {
    // Fall through to verified on-disk inspection.
  }
  try {
    const target = await guiTarget();
    return Boolean(await inspectGui(target));
  } catch {
    return false;
  }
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
  legacyInstallDir?: string,
): Promise<void> {
  const pendingLauncher = `${launcherPath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(pendingLauncher, content, { flush: true, flag: "wx", mode: windows ? 0o644 : 0o755 });
    if (!windows) await chmod(pendingLauncher, 0o755);
    if (legacyInstallDir && !await legacyDirectLauncher(launcherPath, legacyInstallDir)) return;
    await renameWithRetry(pendingLauncher, launcherPath, renameOptions);
  } finally {
    await rm(pendingLauncher, { force: true }).catch(() => {});
  }
}

async function writeUpdateState(managedRoot: string, state: UpdateTransactionState): Promise<void> {
  await replaceFile(join(managedRoot, "update-state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

function runtime(dir: string, nodeHash?: string) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.QBASE_UPDATE_CHILD;
  let nodePath = embeddedManagedNodePath(dir);
  if (nodeHash) nodePath = join(dirname(dir), "runtime", `node.${nodeHash}`, windowsHost ? "node.exe" : "bin/node");
  else if (!existsSync(nodePath)) {
    try {
      const receipt = releaseReceiptSync(dir);
      const hash = receipt[`${process.platform}-${process.arch}-node`];
      if (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)) nodePath = join(dirname(dir), "runtime", `node.${hash}`, windowsHost ? "node.exe" : "bin/node");
    } catch { /* report the missing runtime through the normal launch error */ }
  }
  return { env, cliEntryPath: join(dir, "cli.mjs"), nodePath };
}

function launcherForRelease(dir: string, managedLayout = true): string {
  const embedded = embeddedManagedNodePath(dir);
  if (existsSync(embedded)) return launcherFor(dir, managedLayout);
  try {
    const receipt = releaseReceiptSync(dir);
    const hash = receipt[`${process.platform}-${process.arch}-node`];
    if (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)) return launcherFor(dir, managedLayout, hash);
  } catch { /* preserve the historical template when metadata is incomplete */ }
  return launcherFor(dir, managedLayout);
}

export async function testRelease(dir: string, expected: string, receipt?: Uint8Array, options?: { nodeHash?: string }) {
  const { nodePath, cliEntryPath, env } = runtime(dir, options?.nodeHash);
  const probe = join(dir, `probe-${randomUUID()}`);
  const run = (...args: string[]) => execFileAsync(nodePath, [cliEntryPath, ...args], {
    timeout: 30000, windowsHide: true, env: { ...env, QBASE_DATA_HOME: join(probe, "data") },
  });
  try {
    const needsV2 = existsSync(join(dir, "release-v2.json")) || existsSync(join(dirname(dir), "v2-migrated.json"));
    const hasV2Receipt = existsSync(join(dir, "release-v2.json"));
    const releaseJsonPath = join(dir, "release.json");
    const hadReleaseJson = existsSync(releaseJsonPath);
    if (receipt) await writeFile(releaseJsonPath, receipt);
    let selfTest: Awaited<ReturnType<typeof run>> | undefined;
    try {
      selfTest = await run("--self-test", "--probe-vault", join(probe, "vault"));
    } catch {
      await rm(join(probe, "vault"), { recursive: true, force: true });
      await rm(join(probe, "data"), { recursive: true, force: true });
      if (receipt && !hadReleaseJson) await rm(releaseJsonPath, { force: true });
    }
    if (selfTest) {
      const payload = JSON.parse(selfTest.stdout);
      if (!payload || typeof payload !== "object" || payload.schema_version !== 1)
        throw Error("Invalid self-test schema version");
      if (payload.version !== `qbase ${expected}`) throw Error("Version mismatch after staging");
      if (JSON.stringify(payload.update_capabilities) !== JSON.stringify(channels)) throw new Error("Missing D1d channel capability");
      const dist = payload.distribution_capabilities;
      if (needsV2 && !(dist?.schema_version === 1 && Array.isArray(dist.manifest_versions) &&
          dist.manifest_versions.includes(2) && dist.internal_launcher === true))
        throw Error("Release cannot read the current installation");
      if (options?.nodeHash && !(dist?.shared_runtime_v1 === true && dist?.managed_layout === true))
        throw Error("Shared runtime capability changed during staging");
      const managedLayout = dist?.schema_version === 1 && dist.managed_layout === true;
      if (hasV2Receipt && payload.ui?.ui_mode !== "full") throw Error("UI verification failed");
      if (payload.init_ok !== true || !existsSync(join(probe, "vault", ".qbase")))
        throw Error("Offline initialization self-test failed");
      if (receipt) await writeReleaseReceipt(dir, receipt, managedLayout);
      return managedLayout;
    }
    if ((await run("--version")).stdout.trim() !== `qbase ${expected}`) throw new Error("Version mismatch after staging");
    const capability = await run("--update-capabilities");
    if (capability.stdout.trim() !== JSON.stringify(channels)) throw new Error("Missing D1d channel capability");
    const result = await run("--distribution-capabilities").catch(error => {
      // Only pre-v2 releases may lack the probe entirely.
      if (needsV2 || error.code !== 1) throw error;
      return undefined;
    });
    const dist = result && JSON.parse(result.stdout);
    if (needsV2 && (dist.schema_version !== 1 || !dist.manifest_versions?.includes(2) || dist.internal_launcher !== true))
      throw Error("Release cannot read the current installation");
    if (options?.nodeHash && !(dist?.shared_runtime_v1 === true && dist?.managed_layout === true))
      throw Error("Shared runtime capability changed during staging");
    const managedLayout = dist?.schema_version === 1 && dist.managed_layout === true;
    if (receipt) await writeReleaseReceipt(dir, receipt, managedLayout);
    if (existsSync(join(dir,"release-v2.json"))) {
      const check = JSON.parse((await run("--verify-ui")).stdout);
      if (check.ui_mode !== "full") throw Error("UI verification failed");
    }
    await run("init", join(probe, "vault"), "--json");
    return managedLayout;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

function verifyDaemon(info: DaemonInfo, dir: string, expected: string) {
  const id = resolveInstallIdentity(dir);
  if (!info.instance_id || info.install_id !== id.installId || info.release_id !== id.releaseId ||
      info.channel !== id.channel || info.daemon_version !== expected) {
    throw new Error("Daemon identity conflict. Check daemon status and stop the conflicting instance manually.");
  }
}

function isTerminalUpdate(tx: UpdateTransactionState): boolean {
  return tx.state === "committed" || (tx.state === "rolled_back" &&
    (!tx.daemon_was_running || (!!tx.previous_launcher && tx.old_daemon_restored === true)));
}

function decodeUpdateState(raw: Buffer, root: string, launcher: string, active: string): UpdateTransactionState {
  const validString = (s: unknown): s is string => typeof s === "string" && !!s.trim();
  const timestamp = (s: unknown) => validString(s) && Number.isFinite(Date.parse(s));
  const release = (s: unknown) => validString(s) && dirname(s) === root &&
    /^release\.[\w-]+$/.test(basename(s)) && canonicalPath(s) === s;
  try {
    const tx: UpdateTransactionState = JSON.parse(raw.toString());
    // A completed update may predate the move from the external launcher to the managed bin directory.
    const migrated = !windowsHost && launcher === join(root, "bin/qbase") &&
      tx.launcher_path === join(homedir(), ".local/bin/qbase") && isTerminalUpdate(tx);
    if (tx.schema_version !== 1 || !validString(tx.transaction_id) ||
        !["recovery_required", "swapping", "verifying", "committed", "rolled_back"].includes(tx.state) ||
        !validString(tx.from_version) || !validString(tx.to_version) ||
        !release(tx.from_release) || !release(tx.to_release) || tx.from_release === tx.to_release ||
        (tx.launcher_path !== launcher && !migrated) || typeof tx.daemon_was_running !== "boolean" ||
        !timestamp(tx.started_at) || (tx.finished_at !== undefined && !timestamp(tx.finished_at)) ||
        (tx.previous_launcher !== undefined && !validString(tx.previous_launcher)) ||
        (tx.old_daemon_restored !== undefined && typeof tx.old_daemon_restored !== "boolean") ||
        (tx.child_pid !== undefined && (!Number.isSafeInteger(tx.child_pid) || tx.child_pid <= 0)) ||
        (tx.error !== undefined && typeof tx.error !== "string") ||
        (tx.state === "committed" && (!tx.finished_at || tx.to_release !== active)) ||
        (tx.state === "rolled_back" && tx.from_release !== active)) throw Error();
    if (tx.previous_launcher !== undefined) {
      assertLauncher(tx.previous_launcher, tx.from_release, { allowMissingRelease: isTerminalUpdate(tx) });
    }
    return tx;
  } catch {
    throw Error("Invalid update-state.json. Preserve both releases and inspect the launcher for manual recovery.");
  }
}

async function checkCache(cache: string) {
  await rejectLinks(cache);
  const info = await lstat(cache).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isDirectory()) throw Error("Invalid update cache directory");
}

async function checkArchive(path: string) {
  await checkCache(dirname(path));
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isFile()) throw Error("Invalid cached archive");
}

function updateTransaction(host: UpdateHost, root: string, launcher: string, options: SelfUpdateOptions | undefined,
  renameOptions: Parameters<typeof atomicWriteAndSwapLauncher>[3]) {
  async function discover() {
    const status = await (options?.getDaemonStatus ?? host.getDaemonStatus)();
    if (!["running", "absent", "confirmedDead"].includes(status.state)) throw new Error("Unknown daemon ownership or draining. Check daemon status before retrying.");
    return status;
  }

  async function start(dir: string, expected: string) {
    const info = await (options?.startDaemon ?? host.startDaemonBackground)({
      ...runtime(dir), updateReleaseId: resolveInstallIdentity(dir).releaseId,
      ...(options?.startTimeoutMs === undefined ? {} : { timeoutMs: options.startTimeoutMs }),
    });
    verifyDaemon(info, dir, expected);
    const status = await discover();
    if (!status.running || status.info.instance_id !== info.instance_id) throw new Error("Daemon instance changed during startup");
    verifyDaemon(status.info, dir, expected);
  }

  async function halt(tx: UpdateTransactionState, error: unknown): Promise<never> {
    diagnostic("daemon.update", "recovery_required", "ERROR", { code: failureCode(error) });
    const detail = String(error);
    const pid = (error as { childPid?: number })?.childPid;
    await writeUpdateState(root, { ...tx, state: "recovery_required", error: detail, ...(pid && { child_pid: pid }) });
    throw new Error(`Manual recovery required. Preserve both releases, check daemon status and launcher before retrying qbase update. ${detail}`);
  }

  async function validateRelease(dir: string, expected: string) {
    if (dirname(dir) !== root || !/^release\.[\w-]+$/.test(basename(dir)) || canonicalPath(dir) !== dir) {
      throw new Error("Invalid recovery release path");
    }
    const identity = resolveInstallIdentity(dir);
    const receipt = JSON.parse((await readFile(readReleaseReceiptPath(dir), "utf8")).replace(/^\uFEFF/, ""));
    if (identity.kind !== "managed" || identity.installRoot !== root || !expected || receipt.version !== expected) {
      throw new Error("Invalid recovery release metadata");
    }
    for (const part of parts) checksum(receipt[`${supportedManagedPlatform()}-${part}`]);
    if (windowsHost && !existsSync(join(dir, "node.exe"))) {
      const nodeHash = receipt["win32-x64-node"];
      if (typeof nodeHash !== "string" || !/^[a-f0-9]{64}$/.test(nodeHash)) throw Error("Invalid shared runtime receipt");
      const runPath = join(dir, "run.cmd");
      const runInfo = await lstat(runPath).catch(() => undefined);
      if (!runInfo?.isFile() || runInfo.isSymbolicLink() || runInfo.size > 4096 ||
          !(await readFile(runPath)).equals(Buffer.from(windowsRunScriptFor(nodeHash)))) {
        throw Error("Invalid shared runtime launcher script");
      }
    }
    const local=await readOptional(join(dir,"release-v2.json"));
    if(local){
      const v2=JSON.parse(local.toString());
      validateReceipt(v2,receipt,supportedManagedPlatform());
      if(!await fullUi(dir,v2))throw Error("Corrupt recovery UI");
    } else if(existsSync(join(dir,"ui")))throw Error("Missing v2 recovery receipt");
    return testRelease(dir, expected);
  }

  async function reconcile(tx: UpdateTransactionState, active: string) {
    const swapped = active === tx.to_release;
    if (tx.schema_version !== 1 || typeof tx.daemon_was_running !== "boolean" || tx.launcher_path !== launcher ||
        tx.from_release === tx.to_release || (!swapped && active !== tx.from_release) ||
        !["swapping", "verifying", "recovery_required", "rolled_back"].includes(tx.state) ||
        (tx.state === "rolled_back" && swapped)) throw new Error("Invalid transaction or launcher conflict");
    const status = await discover();
    if (status.running) verifyDaemon(status.info, active, swapped ? tx.to_version : tx.from_version);
    if (!status.running && tx.child_pid && host.isProcessAlive(tx.child_pid) !== "dead") throw new Error("Child exit unconfirmed");
    const commit = swapped && (!tx.daemon_was_running || status.running);
    if (commit) {
      await validateRelease(active, tx.to_version);
      const current=await readOptional(join(active,"release-v2.json"));
      if(current) await markMigrated(root,active,JSON.parse(current.toString()).release_plan_id);
    } else if (tx.daemon_was_running) {
      const layout = await validateRelease(tx.from_release, tx.from_version);
      const previous = tx.previous_launcher ?? launcherForRelease(tx.from_release, layout);
      assertLauncher(previous, tx.from_release);
      tx.previous_launcher = previous;
      if (swapped) {
        assertLauncher(await readFile(launcher, "utf8"), active);
        await atomicWriteAndSwapLauncher(launcher, previous, windowsHost, renameOptions);
      }
      if (!status.running) await start(tx.from_release, tx.from_version);
    }
    diagnostic("daemon.update", commit ? "recovered" : "rolled_back");
    await writeUpdateState(root, { ...tx, state: commit ? "committed" : "rolled_back",
      old_daemon_restored: !commit && tx.daemon_was_running, finished_at: new Date().toISOString() });
  }

  async function recover(active: string) {
    const raw = await readOptional(join(root, "update-state.json"));
    if (!raw) return;
    const tx = decodeUpdateState(raw, root, launcher, active);
    // D1c did not persist launcher bytes. Recheck even optimistic legacy
    // confirmations once, without undoing intentional later shutdowns.
    if (isTerminalUpdate(tx)) return;
    try {
      await reconcile(tx, active);
    } catch (error) {
      return halt(tx, error);
    }
    if (active !== tx.from_release && !matchesLauncher(await readFile(launcher, "utf8"), active)) {
      throw new Error("Previous release restored. Retry using the active launcher.");
    }
  }

  async function failed(tx: UpdateTransactionState, error: unknown) {
    tx.error = String(error);
    if ((error as { childExited?: boolean })?.childExited === false) return halt(tx, error);
    const swapped = matchesLauncher(await readFile(launcher, "utf8"), tx.to_release);
    try {
      if (swapped && (await discover()).running) throw new Error("New daemon exit unconfirmed");
      const active = swapped ? tx.to_release : tx.from_release;
      assertLauncher(await readFile(launcher, "utf8"), active);
      await reconcile(tx, active);
    } catch (failure) {
      return halt(tx, failure);
    }
    if (swapped) throw new SelfUpdateRollbackError(String(error), true);
  }

  return { discover, start, recover, failed };
}

async function collectReferencedArchives(releaseDir: string, keep: Set<string>): Promise<number> {
  let count = 0;
  const addHash = (hash: unknown, format?: string) => {
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return;
    if (format === "tar.gz" || format === "zip") keep.add(`${hash}.${format}`);
    else {
      keep.add(`${hash}.tar.gz`);
      keep.add(`${hash}.zip`);
    }
    count++;
  };
  const v1Raw = await readOptional(readReleaseReceiptPath(releaseDir));
  if (v1Raw) {
    const v1 = JSON.parse(v1Raw.toString("utf8")) as Record<string, unknown>;
    for (const [key, value] of Object.entries(v1)) {
      if (key.includes("-")) addHash(value);
    }
  }
  const v2Raw = await readOptional(join(releaseDir, "release-v2.json"));
  if (v2Raw) {
    const v2 = JSON.parse(v2Raw.toString("utf8")) as Record<string, unknown>;
    addHash(v2.ui_archive_sha256, "tar.gz");
    for (const part of ["node", "git", "cli"]) {
      addHash(v2[part]);
    }
  }
  return count;
}

// Best-effort post-commit GC under installer/update/startup locks.
// Preserves active release, previous rollback release, and any running daemon's release.
async function pruneManagedRoot(
  managedRoot: string,
  activeRelease: string,
  launcher: string,
  discover: () => Promise<Awaited<ReturnType<UpdateHost["getDaemonStatus"]>>>,
): Promise<void> {
  const skipped = () => diagnostic("daemon.update", "prune_skipped", "WARN", { reason: "unsafe_or_unknown_content" });
  const strictPath = async (input: string) => {
    const absolute = resolve(input);
    let current = absolute;
    const tail: string[] = [];
    while (true) {
      try {
        const info = await lstat(current);
        if (!tail.length && info.isSymbolicLink()) throw Error("linked path");
        return resolve(await realpath(current), ...tail.reverse());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = dirname(current);
        if (parent === current || parent === parse(current).root) throw error;
        tail.push(basename(current));
        current = parent;
      }
    }
  };
  const dataHomeRaw = process.env.QBASE_DATA_HOME?.trim() ||
    (windowsHost ? join(process.env.LOCALAPPDATA ?? homedir(), "qbase") :
      process.platform === "darwin" ? join(homedir(), "Library/Application Support/qbase") :
        join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local/share"), "qbase"));
  let dataHome: string;
  try { dataHome = await strictPath(dataHomeRaw); }
  catch { skipped(); return; }
  const assertManagedPathHasNoLinks = async (target: string) => {
    const root = resolve(managedRoot);
    const destination = resolve(target);
    const within = relative(root, destination);
    if (within === ".." || within.startsWith(".." + sep) || isAbsolute(within)) throw Error("outside managed root");
    let current = root;
    for (const path of ["", ...within.split(sep).filter(Boolean)]) {
      if (path) current = join(current, path);
      const info = await lstatOptional(current);
      if (info?.isSymbolicLink()) throw Error("linked managed path");
    }
  };
  const overlapsDataHome = async (target: string) => {
    await assertManagedPathHasNoLinks(target);
    const resolvedTarget = await strictPath(target);
    const rel = relative(resolvedTarget, dataHome);
    return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
  };
  const rememberTree = async (root: string, allowed: ReadonlySet<string>, options: { symlinkPaths?: ReadonlySet<string>; previousCmd?: boolean; nodeHash?: string } = {}) => {
    const snapshots = new Map<string, { dev: number; ino: number; kind: "dir" | "file" | "link" }>();
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Error("unexpected directory");
      snapshots.set(dir, { dev: info.dev, ino: info.ino, kind: "dir" });
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        const item = await lstat(full);
        if (options.symlinkPaths?.has(rel) && item.isSymbolicLink()) {
          if (await readlink(full) !== "git") throw Error("unexpected link");
          const sibling = await lstat(join(dirname(full), "git"));
          if (!sibling.isFile() || sibling.isSymbolicLink()) throw Error("unexpected git link target");
          snapshots.set(full, { dev: item.dev, ino: item.ino, kind: "link" });
          continue;
        }
        if (allowed.has(rel)) {
          if (!item.isFile() || item.isSymbolicLink()) throw Error("unexpected file");
          if (options.previousCmd && rel === "previous.cmd") {
            if (item.size > 16384) throw Error("invalid previous launcher");
            const text = await readFile(full, "utf8");
            if (!/^@"%~dp0\.\.\\release\.[\w-]+\\(?:node\.exe" "%~dp0\.\.\\release\.[\w-]+\\cli\.mjs" %\*|run\.cmd" %\*)\r\n$/.test(text)) throw Error("invalid previous launcher");
          }
          if (options.nodeHash && rel === "run.cmd" && await readFile(full, "utf8") !== `@"%~dp0..\\runtime\\node.${options.nodeHash}\\node.exe" "%~dp0cli.mjs" %*\r\n`) throw Error("invalid shared launcher");
          snapshots.set(full, { dev: item.dev, ino: item.ino, kind: "file" });
          continue;
        }
        if (!Array.from(allowed).some((value) => value.startsWith(rel + "/"))) throw Error("unknown payload");
        if (!item.isDirectory() || item.isSymbolicLink()) throw Error("unexpected path type");
        await walk(full, rel);
      }
    };
    await walk(root, "");
    return snapshots;
  };
  const removeValidated = async (root: string, snapshots: ReadonlyMap<string, { dev: number; ino: number; kind: "dir" | "file" | "link" }>) => {
    const paths = [...snapshots.keys()].filter((path) => path === root || path.startsWith(root + sep))
      .sort((a, b) => b.length - a.length);
    for (const path of paths) {
      const expected = snapshots.get(path)!;
      const current = await lstatOptional(path);
      if (!current || current.dev !== expected.dev || current.ino !== expected.ino || current.isSymbolicLink() !== (expected.kind === "link") ||
          (expected.kind === "dir" && !current.isDirectory()) || (expected.kind === "file" && !current.isFile())) throw Error("changed payload");
      if (expected.kind === "dir") await rmdir(path);
      else await unlink(path);
    }
  };
  const runtimeFiles = process.platform === "win32"
    ? { node: new Set(["node.exe", "node.LICENSE"]), git: new Set(["git/LICENSE.txt", "git/bin/git.exe", "git/bin/git-receive-pack.exe", "git/bin/git-upload-pack.exe", "git/bin/busybox.exe", "git/bin/sh.exe", "git/bin/libiconv-2.dll", "git/bin/libintl-8.dll", "git/bin/libpcre2-8-0.dll", "git/bin/libz-1.dll", "git/ucrt64/share/licenses/brotli/LICENSE", "git/ucrt64/share/licenses/curl/LICENSE", "git/ucrt64/share/licenses/docx2txt-rs/COPYING", "git/ucrt64/share/licenses/expat/COPYING", "git/ucrt64/share/licenses/gettext-runtime/COPYING", "git/ucrt64/share/licenses/gettext-runtime/intl/COPYING.LIB", "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING", "git/ucrt64/share/licenses/gettext-runtime/libasprintf/COPYING.LIB", "git/ucrt64/share/licenses/libffi/LICENSE", "git/ucrt64/share/licenses/libgcc/COPYING.RUNTIME", "git/ucrt64/share/licenses/libgcc/COPYING3", "git/ucrt64/share/licenses/libiconv/COPYING", "git/ucrt64/share/licenses/libiconv/COPYING.LIB", "git/ucrt64/share/licenses/libiconv/libcharset/COPYING.LIB", "git/ucrt64/share/licenses/libiconv/README", "git/ucrt64/share/licenses/libpsl/COPYING", "git/ucrt64/share/licenses/libssh2/COPYING", "git/ucrt64/share/licenses/libstdc++/COPYING.RUNTIME", "git/ucrt64/share/licenses/libstdc++/COPYING3", "git/ucrt64/share/licenses/libtasn1/COPYING", "git/ucrt64/share/licenses/libtasn1/COPYING.LESSERv2", "git/ucrt64/share/licenses/libunistring/LICENSE", "git/ucrt64/share/licenses/libunistring/LICENSE.LIB", "git/ucrt64/share/licenses/libwinpthread/COPYING", "git/ucrt64/share/licenses/nghttp2/COPYING", "git/ucrt64/share/licenses/openssl/LICENSE", "git/ucrt64/share/licenses/pcre2/COPYING", "git/ucrt64/share/licenses/pcre2/LICENCE.md", "git/ucrt64/share/licenses/zlib/LICENSE", "git/ucrt64/share/licenses/zstd/LICENSE"]) }
    : { node: new Set(["bin/node", "node.LICENSE"]), git: new Set(["git/COPYING", "git/bin/git", "git/bin/git-upload-pack", "git/bin/git-receive-pack", ...(process.platform === "linux" ? ["git/git.copyright", "git/libpcre2-8-0.copyright", "git/zlib1g.copyright", "git/lib/libpcre2-8.so.0", "git/lib/libz.so.1"] : [])]) };
  const validateReleaseTree = async (dir: string) => {
    const receiptPath = readReleaseReceiptPath(dir);
    const receiptInfo = await lstat(receiptPath);
    if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink() || receiptInfo.size > 65536) throw Error("invalid receipt");
    const raw = await readFile(receiptPath);
    const receipt = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    const channel = receipt.channel;
    if (receipt.schema_version !== 1 || typeof receipt.version !== "string" || !receipt.version.trim() || !["preview", "canary", "stable"].includes(String(channel))) throw Error("invalid receipt");
    const platform = `${process.platform}-${process.arch}`;
    const hashes = Object.fromEntries(["node", "git", "cli"].map(part => [part, receipt[`${platform}-${part}`]]));
    if (!Object.values(hashes).every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) throw Error("invalid receipt hashes");
    const other = await lstatOptional(otherReleaseReceiptPath(dir, receiptPath));
    if (other) {
      const otherPath = otherReleaseReceiptPath(dir, receiptPath);
      if (!other.isFile() || other.isSymbolicLink() || other.size > 65536 || !(await readFile(otherPath)).equals(raw)) throw Error("conflicting receipts");
    }
    const allowed = new Set([...releaseReceiptNames(), "release-v2.json", "install.json", "cli.mjs", "LICENSE", "yaml.LICENSE", "run.cmd", "previous.cmd", ...runtimeFiles.node, ...runtimeFiles.git]);
    const v2Path = join(dir, "release-v2.json");
    const v2Info = await lstatOptional(v2Path);
    const uiInfo = await lstatOptional(join(dir, "ui"));
    if (v2Info || uiInfo) {
      if (!v2Info) throw Error("missing v2 receipt");
      if (!v2Info.isFile() || v2Info.isSymbolicLink() || v2Info.size > 65536) throw Error("invalid v2 receipt");
      if (!uiInfo?.isDirectory() || uiInfo.isSymbolicLink()) throw Error("invalid UI directory");
      const v2 = JSON.parse((await readFile(v2Path)).toString("utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (v2.schema_version !== 2 || v2.channel !== channel || v2.version !== receipt.version || typeof v2.release_plan_id !== "string" || !v2.release_plan_id.trim() ||
          v2.node !== hashes.node || v2.git !== hashes.git || v2.cli !== hashes.cli || typeof v2.ui_archive_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(v2.ui_archive_sha256) ||
          typeof v2.ui_manifest_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(v2.ui_manifest_sha256) || typeof v2.ui_version !== "string" || !v2.ui_version.trim()) throw Error("invalid v2 receipt fields");
      const manifestPath = join(dir, "ui/ui-manifest.json");
      const manifestInfo = await lstat(manifestPath);
      if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 1048576 || digest(await readFile(manifestPath)) !== v2.ui_manifest_sha256) throw Error("invalid UI manifest");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { schema_version?: unknown; entry?: unknown; ui_version?: unknown; files?: unknown };
      if (manifest.schema_version !== 1 || manifest.entry !== "index.html" || manifest.ui_version !== v2.ui_version || !Array.isArray(manifest.files)) throw Error("invalid UI manifest fields");
      allowed.add("ui/ui-manifest.json");
      for (const item of manifest.files as Array<{ path?: unknown; sha256?: unknown }>) {
        if (typeof item.path !== "string" || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256) ||
            (item.path !== "index.html" && item.path !== `assets/${item.sha256}.js` && item.path !== `assets/${item.sha256}.css`)) throw Error("invalid UI file list");
        const path = join(dir, "ui", item.path);
        const fileInfo = await lstat(path);
        if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || digest(await readFile(path)) !== item.sha256) throw Error("invalid UI asset");
        allowed.add(`ui/${item.path}`);
      }
      if (!allowed.has("ui/index.html")) throw Error("missing UI entry");
    }
    const installPath = join(dir, "install.json");
    const installInfo = await lstatOptional(installPath);
    if (installInfo) {
      if (!installInfo.isFile() || installInfo.isSymbolicLink() || installInfo.size > 65536) throw Error("invalid install metadata");
      const install = JSON.parse(await readFile(installPath, "utf8")) as Record<string, unknown>;
      if (install.schema_version !== 1 || install.install_kind !== "managed") throw Error("invalid install metadata");
    }
    return rememberTree(dir, allowed, {
      symlinkPaths: process.platform === "win32" ? new Set() : new Set(["git/bin/git-upload-pack", "git/bin/git-receive-pack"]),
      previousCmd: process.platform === "win32",
      nodeHash: hashes.node as string,
    });
  };
  const keepDirs = new Set<string>([canonicalPath(activeRelease)]);
  try {
    const stateRaw = await readOptional(join(managedRoot, "update-state.json"));
    if (stateRaw) {
      const tx = decodeUpdateState(stateRaw, managedRoot, launcher, activeRelease);
      if (tx.state !== "committed" && tx.state !== "rolled_back") return;
      if (tx.from_release) keepDirs.add(canonicalPath(tx.from_release));
      if (tx.state === "committed" && tx.to_release) keepDirs.add(canonicalPath(tx.to_release));
    }
  } catch {
    return;
  }
  let runningReleaseId: string | undefined;
  try {
    const status = await discover();
    if (status.state === "unknown") return;
    if (status.running) runningReleaseId = status.info.release_id;
  } catch {
    return;
  }

  try { if (await overlapsDataHome(managedRoot)) { skipped(); return; } } catch { skipped(); return; }
  const entries = await readdir(managedRoot, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  const survivingReleases: string[] = [];
  for (const entry of entries) {
    if (!/^release\.[\w-]+$/.test(entry.name)) continue;
    const fullPath = join(managedRoot, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      survivingReleases.push(fullPath);
      skipped();
      continue;
    }
    const canon = canonicalPath(fullPath);
    if (keepDirs.has(canon) || (runningReleaseId && digest(Buffer.from(canon)) === runningReleaseId)) {
      survivingReleases.push(fullPath);
      continue;
    }
    try {
      if (await overlapsDataHome(fullPath)) throw Error("data overlap");
      const treeSnapshots = await validateReleaseTree(fullPath);
      await removeValidated(fullPath, treeSnapshots);
    } catch {
      // Best-effort: retain busy/locked release (e.g. Windows EBUSY) and its cache refs for next update.
      survivingReleases.push(fullPath);
      skipped();
    }
  }

  let allSurvivorsValid = true;
  for (const release of survivingReleases) {
    try {
      if (await overlapsDataHome(release)) throw Error("data overlap");
      await validateReleaseTree(release);
    } catch {
      allSurvivorsValid = false;
      skipped();
    }
  }

  const runtimePlatform = `${process.platform}-${process.arch}`;
  const releaseHashes = async (dir: string): Promise<{ node: string; git: string } | undefined> => {
    try {
      const receiptPath = readReleaseReceiptPath(dir);
      const receiptInfo = await lstatOptional(receiptPath);
      if (!receiptInfo?.isFile() || receiptInfo.isSymbolicLink() || receiptInfo.size > 65536) return undefined;
      const raw = await readOptional(receiptPath);
      if (!raw) return undefined;
      const receipt = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
      if (receipt.schema_version !== 1 || !["preview", "canary", "stable"].includes(String(receipt.channel)) || typeof receipt.version !== "string" || !receipt.version.trim()) return undefined;
      const node = receipt[`${runtimePlatform}-node`];
      const git = receipt[`${runtimePlatform}-git`];
      if (typeof node !== "string" || !/^[a-f0-9]{64}$/.test(node) || typeof git !== "string" || !/^[a-f0-9]{64}$/.test(git)) return undefined;
      const v2Path = join(dir, "release-v2.json");
      const v2Info = await lstatOptional(v2Path);
      if (v2Info && (!v2Info.isFile() || v2Info.isSymbolicLink() || v2Info.size > 65536)) return undefined;
      const v2Raw = await readOptional(v2Path);
      if (v2Raw) {
        const v2 = JSON.parse(v2Raw.toString("utf8").replace(/^\uFEFF/, ""));
        if (v2.schema_version !== 2 || v2.channel !== receipt.channel || v2.version !== receipt.version || ![v2.node, v2.git, v2.cli].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) || v2.node !== node || v2.git !== git || v2.cli !== receipt[`${runtimePlatform}-cli`]) return undefined;
        const manifest = join(dir, "ui/ui-manifest.json");
        if (digest(await readFile(manifest)) !== v2.ui_manifest_sha256) return undefined;
      }
      return { node, git };
    } catch { return undefined; }
  };
  const activeHashes = await releaseHashes(activeRelease);
  if (activeHashes) {
    const keepRuntimes = new Set<string>();
    let safeToPrune = allSurvivorsValid;
    for (const release of survivingReleases) {
      const hashes = await releaseHashes(release);
      if (!hashes) { safeToPrune = false; break; }
      keepRuntimes.add(`node.${hashes.node}`);
      keepRuntimes.add(`git.${hashes.git}`);
    }
    const runtimeDir = join(managedRoot, "runtime");
    try { if (safeToPrune && !(await overlapsDataHome(join(managedRoot, "runtime")))) {
      await rejectLinks(runtimeDir);
      const info = await lstatOptional(runtimeDir);
      if (info?.isDirectory()) for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
        const shared = /^(?:node|git)\.[a-f0-9]{64}$/.test(entry.name);
        const staleTemp = /^\.tmp-(?:node|git)\.[a-f0-9]{64}\.[a-f0-9-]+$/.test(entry.name);
        if (!entry.isDirectory() || (!staleTemp && (!shared || keepRuntimes.has(entry.name)))) continue;
        try {
          const runtimePath = join(runtimeDir, entry.name);
          if (await overlapsDataHome(runtimePath)) throw Error("data overlap");
          const type = entry.name.startsWith("node.") ? "node" : "git";
          const tempPart = entry.name.includes("node.") ? "node" : "git";
          const treeSnapshots = await rememberTree(runtimePath, runtimeFiles[type] ?? runtimeFiles[tempPart], {
            symlinkPaths: process.platform === "win32" ? new Set() : new Set(["git/bin/git-upload-pack", "git/bin/git-receive-pack"]),
          });
          await removeValidated(runtimePath, treeSnapshots);
        }
        catch { /* retain a locked runtime for a later update */ }
      }
    } } catch { /* leave an unsafe runtime root untouched */ }
  }

  if (!allSurvivorsValid) return;

  const keepArchives = new Set<string>();
  try {
    const activeCount = await collectReferencedArchives(activeRelease, keepArchives);
    if (activeCount === 0) return;
    for (const dir of survivingReleases) {
      if (canonicalPath(dir) === canonicalPath(activeRelease)) continue;
      await collectReferencedArchives(dir, keepArchives);
    }
  } catch {
    return;
  }
  const cacheDir = join(managedRoot, "cache");
  try { if (await overlapsDataHome(cacheDir)) { skipped(); return; } } catch { skipped(); return; }
  await checkCache(cacheDir);
  const cacheEntries = await readdir(cacheDir, { withFileTypes: true }).catch(() => null);
  if (!cacheEntries) return;
  for (const entry of cacheEntries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.(tar\.gz|zip)$/.test(entry.name)) continue;
    if (keepArchives.has(entry.name)) continue;
    try {
      await checkArchive(join(cacheDir, entry.name));
      await rm(join(cacheDir, entry.name), { force: true });
    } catch {
      // Best-effort: skip locked cache entry and retry on next update.
    }
  }
}

export async function runSelfUpdate(host: UpdateHost, options?: SelfUpdateOptions): Promise<SelfUpdateResult> {
  const step = (message: string) => {
    diagnostic("daemon.update", "stage", "INFO", { stage: message.slice(0, 3) });
    options?.onStep?.(message);
  };
  const platform = supportedManagedPlatform();
  const windows = windowsHost;
  const ext = windows ? "zip" : "tar.gz";

  const identity = resolveInstallIdentity(options?.installDir ?? cliDirectory);
  if (identity.kind === "portable") {
    throw new PortableInstallUnsupportedError(identity.installDir);
  }
  if (identity.kind === "source" || !existsSync(readReleaseReceiptPath(identity.installDir))) {
    throw new Error(
      "Self-update is only available for managed installs (missing release.json); in a source checkout, run `git pull && pnpm build`.",
    );
  }

  const installDir = identity.installDir;
  if (dirname(installDir) !== identity.installRoot || !/^release\.[\w-]+$/.test(basename(installDir))) {
    throw new Error("Invalid managed release root");
  }
  const routing = route(identity.channel, options?.channel);
  const managedRoot = identity.installRoot;
  const cacheDir = join(managedRoot, "cache");


  const renameOptions = {
    ...(options?.renameFile ? { renameFile: options.renameFile } : {}),
    ...(options?.maxRenameAttempts !== undefined ? { maxAttempts: options.maxRenameAttempts } : {}),
    ...(options?.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
  };
  const drainTimeoutMs = options?.drainTimeoutMs ?? 5000;

  const unlock = await lockInstaller(managedRoot);
  try {
  const updateLock = await acquireUpdateLock(managedRoot);
  let gate: DatabaseSync | undefined;
  try {
    gate = await host.acquireStartupGate();
    let launcherPath = resolve(options?.launcherPath ?? launcherPathFor(managedRoot));
    const existingLauncher = await readFile(launcherPath, "utf8");
    assertLauncher(existingLauncher, installDir);
    let transaction = updateTransaction(host, managedRoot, launcherPath, options, renameOptions);
    await transaction.recover(installDir);
    await checkCache(cacheDir);
    await guiOperation(host, identity,guiServices(identity,transaction));
    if (!windows && !options?.launcherPath) {
      const external = join(homedir(), ".local/bin/qbase");
      const internal = join(managedRoot, "bin/qbase");
      if (!ownedFile(internal)) {
        await mkdir(dirname(internal), { recursive: true });
        await atomicWriteAndSwapLauncher(internal, existingLauncher, false, renameOptions);
      }
      assertLauncher(await readFile(internal, "utf8"), installDir);
      if (await legacyDirectLauncher(external, installDir)) {
        await atomicWriteAndSwapLauncher(external, forwarderForRoot(managedRoot, forward), false, renameOptions, installDir);
      }
      launcherPath = internal;
      transaction = updateTransaction(host, managedRoot, internal, options, renameOptions);
    }
    step(`1/7 检查 ${platform} ${routing.targetChannel} (${routing.channelSource})...`);
    const { v2, report, manifestBytes, hashes, outdatedSkills } = await planUpdate(installDir, routing);
    const { version: fromVersion, available: toVersion } = report;
    const desktopShellInstalled =
      v2 && !v2.hasGui
        ? await (options?.detectDesktopShell ?? (() => detectInstalledDesktopShell(host, identity)))().catch(() => false)
        : false;
    const guiCompatibilityNotice: GuiCompatibilityNotice | undefined = desktopShellInstalled
      ? {
          state: "not_published_on_channel",
          channel: routing.targetChannel,
          message: `核心与 Web UI 位于 ${routing.targetChannel} 通道；该通道暂未发布桌面壳更新，已安装的桌面壳保持原样并以兼容模式继续运行。`,
        }
      : undefined;
    if (!report.needsUpdate) {
      // Transitional catch-up patch: prune legacy pre-GC leftovers even when already up to date.
      // May be retired once pre-GC installations have aged out.
      await pruneManagedRoot(managedRoot, installDir, launcherPath, transaction.discover);
      return {
        ...routing,
        updated: false,
        fromVersion,
        toVersion,
        downloaded: [],
        cached: v2 ? [...parts, "ui"] : [...parts],
        launcherPath,
        outdatedSkills,
        ...(guiCompatibilityNotice ? { guiCompatibilityNotice } : {}),
      };
    }

    await checkCache(cacheDir);
    await mkdir(cacheDir, { recursive: true });
    await mkdir(dirname(launcherPath), { recursive: true });

    const releaseName = `release.${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const stageDir = join(managedRoot, releaseName);
    await mkdir(stageDir, { recursive: true });

    const downloaded: string[] = [];
    const cached: string[] = [];
    let keepStageDir = false;

    try {
      // Step 2: Download, verify SHA-256, stage, and run offline self-test BEFORE touching daemon
      type StagePart = {
        name: (typeof parts)[number] | "ui";
        hash: string;
        url: string;
        archivePath: string;
        size?: number;
        maxBytes: number;
        targetDir: string;
        format: "tar.gz" | "zip";
      };
      const stageParts: StagePart[] = parts.map((part) => {
        const hash = hashes[part]!;
        const ref = v2?.refs[part];
        return {
          name: part,
          hash,
          url: ref ? `${distributionBase}/${ref.path}` : `${distributionBase}/objects/${hash}.${ext}`,
          archivePath: join(cacheDir, `${hash}.${ext}`),
          ...(ref ? { size: ref.size } : {}),
          maxBytes: ref?.size ?? 96 * 1024 * 1024,
          targetDir: stageDir,
          format: windows ? "zip" : "tar.gz",
        };
      });
      if (v2) {
        const { archive } = v2;
        stageParts.push({
          name: "ui",
          hash: archive.sha256,
          url: `${distributionBase}/${archive.path}`,
          archivePath: join(cacheDir, `${archive.sha256}.tar.gz`),
          size: archive.size,
          maxBytes: archive.size,
          targetDir: join(stageDir, "ui"),
          format: "tar.gz",
        });
      }

      const getPart = (name: StagePart["name"]) => stageParts.find(item => item.name === name);
      const acquireArchive = async (item: StagePart) => {
        const shortHash = item.hash.slice(0, 12);
        await checkArchive(item.archivePath);
        const existingArchive = await readOptional(item.archivePath);
        if (
          (item.size === undefined || existingArchive?.length === item.size) &&
          existingArchive &&
          digest(existingArchive) === item.hash
        ) {
          step(`2/7 命中本地缓存 ${item.name} (${shortHash})，正在解压...`);
          cached.push(item.name);
        } else {
          step(`2/7 下载组件 ${item.name} (${shortHash})...`);
          const bytes = await download(item.url, item.maxBytes, 180000);
          if ((item.size !== undefined && bytes.length !== item.size) || digest(bytes) !== item.hash) {
            throw new Error(`${item.name} SHA-256 mismatch`);
          }
          await checkArchive(item.archivePath);
          await replaceFile(item.archivePath, bytes);
          step(`2/7 校验 ${item.name} SHA-256 通过，正在解压...`);
          downloaded.push(item.name);
        }
        await checkArchive(item.archivePath);
      };
      const extract = async (item: StagePart, targetDir: string) => {
        if (item.format === "tar.gz") await extractTar(item.archivePath, targetDir, item.name);
        else await unzip(item.archivePath, targetDir, item.name);
      };
      const probeSharedCapability = async (nodePath: string): Promise<boolean> => {
        try {
          const result = await execFileAsync(nodePath, [join(stageDir, "cli.mjs"), "--distribution-capabilities"], {
            timeout: 30000, windowsHide: true,
          });
          const capability: unknown = JSON.parse(result.stdout);
          return !!capability && typeof capability === "object" &&
            (capability as Record<string, unknown>).schema_version === 1 &&
            (capability as Record<string, unknown>).shared_runtime_v1 === true &&
            (capability as Record<string, unknown>).managed_layout === true;
        } catch { return false; }
      };

      const cliPart = getPart("cli");
      if (!cliPart) throw Error("Missing staged CLI archive");
      await acquireArchive(cliPart);
      await extract(cliPart, stageDir);

      const nodePart = getPart("node");
      if (!nodePart) throw Error("Missing staged Node archive");
      const shortNodeHash = nodePart.hash.slice(0, 12);
      let sharedRuntime = false;
      let nodeCapabilityProbed = false;
      if (await verifyRuntimePart(managedRoot, "node", nodePart.hash)) {
        sharedRuntime = await probeSharedCapability(runtime(stageDir, nodePart.hash).nodePath);
        nodeCapabilityProbed = true;
        if (sharedRuntime) {
          step(`2/7 复用共享运行时 node (${shortNodeHash})...`);
          cached.push("node");
        }
      }
      if (!sharedRuntime) {
        await acquireArchive(nodePart);
        const runtimeRoot = join(managedRoot, "runtime");
        await rejectLinks(runtimeRoot);
        await mkdir(runtimeRoot, { recursive: true });
        const nodeTmpDir = join(runtimeRoot, `.tmp-node.${nodePart.hash}.${randomUUID().slice(0, 8)}`);
        await mkdir(nodeTmpDir);
        try {
          await extract(nodePart, nodeTmpDir);
          if (!nodeCapabilityProbed) sharedRuntime = await probeSharedCapability(join(nodeTmpDir, windows ? "node.exe" : "bin/node"));
          if (sharedRuntime) {
            await publishSharedRuntime(managedRoot, "node", nodePart.hash, nodeTmpDir);
          } else {
            await moveStagedNodeToEmbeddedRelease(nodeTmpDir, stageDir);
          }
        } finally { await rm(nodeTmpDir, { recursive: true, force: true }).catch(() => {}); }
      }

      const gitPart = getPart("git");
      if (!gitPart) throw Error("Missing staged Git archive");
      const shortGitHash = gitPart.hash.slice(0, 12);
      if (sharedRuntime && await verifyRuntimePart(managedRoot, "git", gitPart.hash)) {
        step(`2/7 复用共享运行时 git (${shortGitHash})...`);
        cached.push("git");
      } else {
        await acquireArchive(gitPart);
        if (sharedRuntime) {
          await ensureSharedRuntime(managedRoot, "git", gitPart.hash, tmpDir => extract(gitPart, tmpDir));
        } else await extract(gitPart, stageDir);
      }

      const uiPart = getPart("ui");
      if (uiPart) {
        await acquireArchive(uiPart);
        await extract(uiPart, uiPart.targetDir);
      }
      if (v2) {
        await writeFile(join(stageDir, "release-v2.json"), JSON.stringify(v2.receipt));
      }

      await writeFile(join(stageDir, "install.json"), formatInstallMetadata("managed", managedRoot, routing.targetChannel), "utf8");
      if (sharedRuntime && windowsHost) {
        await writeFile(join(stageDir, "run.cmd"), windowsRunScriptFor(hashes.node!));
      }

      step("3/7 校验新版本与离线初始化自检...");
      const managedLayout = await testRelease(stageDir, toVersion, manifestBytes, sharedRuntime ? { nodeHash: hashes.node! } : undefined);
      if (v2 && !await fullUi(stageDir, v2.receipt)) throw Error("Invalid UI bundle");
      const status = await transaction.discover();
      const daemonRestarted = status.running;
      if (status.running) verifyDaemon(status.info, installDir, fromVersion);
      const tx: UpdateTransactionState = {
        schema_version: 1, transaction_id: randomUUID(), state: "swapping",
        from_version: fromVersion, to_version: toVersion,
        from_release: installDir, to_release: stageDir, launcher_path: launcherPath,
        previous_launcher: existingLauncher, daemon_was_running: daemonRestarted, started_at: new Date().toISOString(),
      };
      // Keep the exact bytes for in-process rollback, but persist a template both
      // versions can decode even if the process dies immediately after rename.
      if (parseSharedLauncher(existingLauncher, installDir) !== undefined &&
          !sharedRuntime && !hasEmbeddedManagedNode(installDir)) {
        const fromReceipt = releaseReceiptSync(installDir);
        const fromNodeHash = fromReceipt[`${process.platform}-${process.arch}-node`];
        const fromGitHash = fromReceipt[`${process.platform}-${process.arch}-git`];
        if (typeof fromNodeHash !== "string" || !/^[a-f0-9]{64}$/.test(fromNodeHash) ||
            typeof fromGitHash !== "string" || !/^[a-f0-9]{64}$/.test(fromGitHash)) {
          throw Error("Invalid rollback runtime hashes");
        }
        await prepareEmbeddedRollback(installDir, managedRoot, fromNodeHash, fromGitHash);
      }
      if (!managedLayout) await prepareRollbackReceipt(installDir);
      const recovery = managedLayout && sharedRuntime
        ? tx
        : { ...tx, previous_launcher: embeddedManagedLauncher(installDir, managedLayout) };
      await writeUpdateState(managedRoot, recovery);
      keepStageDir = true;
      if (status.running) {
        step("4/7 排空并停止当前 Daemon...");
        const result = await (options?.stopDaemon ?? host.stopDaemon)(drainTimeoutMs, status.info.instance_id);
        diagnostic("daemon.update", "stop", result.stopped ? "INFO" : "WARN", { stopped: result.stopped, drained: result.drained });
        if (!result.stopped || (await transaction.discover()).running) {
          throw new DaemonDrainFailedError("Daemon drain incomplete. Check daemon status and retry update.");
        }
      }
      step("5/7 原子切换启动器...");
      try {
        assertLauncher(await readFile(launcherPath, "utf8"), installDir);
        await atomicWriteAndSwapLauncher(launcherPath, launcherFor(stageDir, managedLayout, sharedRuntime ? hashes.node : undefined), windows, renameOptions);
        if (daemonRestarted) {
          step("6/7 启动新版 Daemon 并校验 IPC 身份...");
          await writeUpdateState(managedRoot, { ...recovery, state: "verifying" });
          await transaction.start(stageDir, toVersion);
        }
      } catch (error) {
        diagnostic("daemon.update", "rollback", "ERROR", { code: failureCode(error) });
        await transaction.failed(tx, error);
        throw error;
      }
      step("7/7 确认升级完成并保留上一可用版本...");
      if (v2) await markMigrated(managedRoot,stageDir,v2.receipt.release_plan_id);
      // Old readers validate even terminal launcher snapshots against their own template.
      // The rollback snapshot is only required until the target has been verified.
      if (shouldOmitPreviousLauncher(managedLayout, sharedRuntime)) delete tx.previous_launcher;
      await writeUpdateState(managedRoot, { ...tx, state: "committed", finished_at: new Date().toISOString() });
      await pruneManagedRoot(managedRoot, stageDir, launcherPath, transaction.discover);
      const componentOrder = ["node", "git", "cli", "ui"];
      const orderComponents = (items: string[]) => items.sort((left, right) => componentOrder.indexOf(left) - componentOrder.indexOf(right));
      return {
        ...routing,
        updated: true,
        fromVersion,
        toVersion,
        downloaded: orderComponents(downloaded),
        cached: orderComponents(cached),
        launcherPath,
        outdatedSkills,
        ...(daemonRestarted ? { daemonRestarted: true } : {}),
        ...(guiCompatibilityNotice ? { guiCompatibilityNotice } : {}),
      };
    } finally {
      if (!keepStageDir) {
        await rm(stageDir, { recursive: true, force: true });
      }
    }
  } finally {
    gate?.close();
    updateLock.release();
  }
  } finally { await unlock(); }
}

function guiServices(id:ReturnType<typeof resolveInstallIdentity>,transaction:ReturnType<typeof updateTransaction>){
  return {download,async ready(){
    let status=await transaction.discover();
    if(status.state==="absent"||status.state==="confirmedDead"){
      await transaction.start(id.installDir,version);
      status=await transaction.discover();
    }
    if(!status.running)throw Error("Daemon not ready");
    verifyDaemon(status.info,id.installDir,version);
    return status.info.instance_id;
  }};
}
export async function gui(host: UpdateHost, action: "install" | "update" | "status") {
  const id = resolveInstallIdentity();
  if (id.kind !== "managed") throw Error("GUI requires a managed installation");
  const root = id.installRoot;
  if (action === "status") {
    // Keep transaction recovery and consistent release snapshot inside locks,
    // then release all locks BEFORE remote manifest fetch and read-only inspection.
    const unlock = await lockInstaller(root);
    try {
      const lock = await acquireUpdateLock(root);
      let gate: DatabaseSync | undefined;
      try {
        gate = await host.acquireStartupGate();
        const launcher = launcherPathFor(root);
        assertLauncher(await readFile(launcher, "utf8"), id.installDir);
        const tx = updateTransaction(host, root, launcher, undefined, {});
        await tx.recover(id.installDir);
        await guiOperation(host, id, guiServices(id, tx));
      } finally {
        gate?.close();
        lock.release();
      }
    } finally {
      await unlock();
    }
    return guiStatusReadOnly(host, id, download);
  }
  const unlock = await lockInstaller(root);
  try {
    const lock = await acquireUpdateLock(root);
    let gate: DatabaseSync | undefined;
    try {
      gate = await host.acquireStartupGate();
      const launcher = launcherPathFor(root);
      assertLauncher(await readFile(launcher, "utf8"), id.installDir);
      const tx = updateTransaction(host, root, launcher, undefined, {});
      await tx.recover(id.installDir);
      return await guiOperation(host, id, guiServices(id, tx), action);
    } finally {
      gate?.close();
      lock.release();
    }
  } finally {
    await unlock();
  }
}
