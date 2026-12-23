import { detectRunningShell, guiOperation, guiStatusReadOnly } from "./gui.js";
import { guiTarget, inspect as inspectGui } from "./gui-native.js";
import {unzip} from "./windows-archive.js";
import { extractTar } from "./archive.js";
import { checksum, fullUi, project, validateReceipt } from "./manifest-v2.js";
import { lockInstaller } from "./install-lock.js";
import { LinkedPathError, rejectLinks } from "./pinned-root.js";
import { ownedFile } from "./managed-launcher.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, rmdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { resolveLocalDataHome } from "./backup.js";
import {
  acquireStartupGate,
  getDaemonStatus,
  isProcessAlive,
  startDaemonBackground,
  stopDaemon,
  type DaemonInfo,
  type StartDaemonBackgroundOptions,
} from "./daemon.js";
import {
  channels, canonicalPath, parseChannel, type Channel,
  formatInstallMetadata,
  resolveInstallIdentity,
  version,
} from "./install-identity.js";

import { acquireUpdateLock, assertLauncher, launcherFor, launcherPathFor, windowsHost } from "./managed-launcher.js";
export { acquireUpdateLock, UpdateLockBusyError } from "./managed-launcher.js";
export { version } from "./install-identity.js";

const execFileAsync = promisify(execFile);

const site = "https://qbase.zgq.me";
const previewBase = "https://dl-qbase.zgq.me";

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

class MissingManifest extends Error {}
async function download(url: string, maxBytes = 2 ** 20, timeoutMs = 15000): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) throw new MissingManifest(url + ": HTTP 404");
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

export function skillClientHomes(): Record<string, string> {
  return {
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    agy: process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli"),
    pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
    workbuddy: process.env.WORKBUDDY_HOME || join(homedir(), ".workbuddy"),
  };
}

function clients(): Record<string, string> {
  return skillClientHomes();
}

function detected() {
  return Object.entries(clients()).filter(([, path]) => existsSync(path));
}

async function uninstallTargets() {
  const available: [string, string][] = [];
  const installed: [string, string][] = [];
  for (const entry of Object.entries(clients())) {
    const home = entry[1];
    const file = resolve(home, "skills", "qbase-vault", "SKILL.md");
    try {
      await rejectLinks(home);
      if (!(await lstat(home)).isDirectory()) continue;
      available.push(entry);
      await rejectLinks(file);
      if ((await lstat(file)).isFile()) installed.push(entry);
    } catch (err) {
      // A linked target may be installed. Never silently pick another in its place.
      if (err instanceof LinkedPathError) {
        if (!available.includes(entry)) available.push(entry);
        installed.push(entry);
      } else if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return installed.length ? installed : available;
}

async function selectDirectory(args: string[], uninstall = false): Promise<string> {
  if (args.length === 2 && args[1] && !args[1].startsWith("-")) {
    if (args[0] === "--dir") return resolve(args[1]);
    if (args[0] === "--target" && Object.hasOwn(clients(), args[1])) return resolve(clients()[args[1]]!, "skills");
  }
  if (args.length) throw new Error(`Usage: qbase skill ${uninstall ? "uninstall" : "install"} [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]${uninstall ? " [--force]" : ""}`);
  const available = uninstall ? await uninstallTargets() : detected();
  if (available.length === 1) return resolve(available[0]![1], "skills");
  if (available.length > 1 && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const name = await terminal.question(`Choose target (${available.map(([name]) => name).join("/")}): `);
      return selectDirectory(["--target", name.trim()], uninstall);
    } finally {
      terminal.close();
    }
  }
  throw new Error("Specify --target codex|claude|agy|pi|dsh|workbuddy or --dir <skills-dir>");
}

async function replaceFile(path: string, content: Buffer | string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flush: true, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function assertSkillTargetSafe(skillsDir: string, directory: string, file: string): Promise<void> {
  try {
    await rejectLinks(dirname(skillsDir));
    await rejectLinks(skillsDir);
    await rejectLinks(directory);
    await rejectLinks(file);
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(`Skill target path contains a symbolic link: ${file}`);
    }
    throw err;
  }
}

async function assertSkillReceiptSafe(receipt: string): Promise<void> {
  try {
    await rejectLinks(receipt);
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(`Skill receipt path contains a symbolic link: ${receipt}`);
    }
    throw err;
  }
}

export class SkillTargetLinkedError extends Error {
  readonly code = "BAD_REQUEST" as const;
  override name = "SkillTargetLinkedError";
}

export class SkillLocalChangesError extends Error {
  override name = "SkillLocalChangesError";
  constructor(file: string) {
    super(`Local changes in ${file}; move the file aside or pass --force to uninstall`);
  }
}

export async function uninstallSkill(args: string[]): Promise<string> {
  const options = [...args];
  const force = options[0] === "--force" || options.at(-1) === "--force";
  if (force) options.splice(options[0] === "--force" ? 0 : -1, 1);
  const skillsDir = await selectDirectory(options, true);
  const directory = join(skillsDir, "qbase-vault");
  const file = join(directory, "SKILL.md");
  const receipt = join(resolveLocalDataHome(), "skills", digest(file));

  async function verify() {
    await assertSkillTargetSafe(skillsDir, directory, file);
    await assertSkillReceiptSafe(receipt);
    const info = await lstat(file).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!info) return false;
    if (!info.isFile()) throw new Error(`Expected a regular file: ${file}`);
    if (!force) {
      const expected = (await readOptional(receipt))?.toString().trim();
      if (!expected || digest(await readFile(file)) !== expected) throw new SkillLocalChangesError(file);
    }
    return true;
  }

  // Recheck the path and contents immediately before removing the file.
  const installed = (await verify()) && (await verify());
  if (installed) await rm(file);
  await assertSkillReceiptSafe(receipt);
  await rm(receipt, { force: true });
  await assertSkillTargetSafe(skillsDir, directory, file);
  await rmdir(directory).catch((err) => {
    if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
  });
  return `${installed ? "Uninstalled" : "Not installed"}: ${file}`;
}

export async function installSkill(args: string[]) {
  const skillsDir = await selectDirectory(args);
  const directory = join(skillsDir, "qbase-vault");
  const file = join(directory, "SKILL.md");
  const state = join(resolveLocalDataHome(), "skills");
  const receipt = join(state, digest(file));
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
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
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  await mkdir(directory, { recursive: true });
  await mkdir(state, { recursive: true });
  const latest = await readOptional(file);
  if (latest ? !current?.equals(latest) : current) throw new Error("Skill changed during installation");
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  await replaceFile(file, bytes);
  await replaceFile(receipt, expected);
  return `Installed: ${file}`;
}

const parts = ["node", "git", "cli"] as const;

function route(currentChannel: Channel, cli?: string) {
  const override = cli ?? process.env.QBASE_CHANNEL;
  const targetChannel = override === undefined ? currentChannel : parseChannel(override);
  const channelSource = cli !== undefined ? "--channel" : override !== undefined ? "QBASE_CHANNEL" : "installed";
  return { currentChannel, targetChannel, channelSource };
}

async function markMigrated(root:string,dir:string,release_plan_id:unknown){
  await replaceFile(join(root,"v2-migrated.json"), JSON.stringify({schema_version:1,release_plan_id,release:basename(dir)}));
}

async function planUpdate(installDir: string, routing: ReturnType<typeof route>) {
  const platform = supportedPreviewPlatform();
  const receipt = await readOptional(join(installDir, "preview.json"));
  const installed = receipt && JSON.parse(receipt.toString().replace(/^\uFEFF/, ""));
  const marker=await readOptional(join(dirname(installDir),"v2-migrated.json"));
  const local = await readOptional(join(installDir,"release-v2.json"));
  const previous = local && JSON.parse(local.toString());
  if (local) validateReceipt(previous,installed,platform);
  else if (existsSync(join(installDir,"ui")) || (marker && JSON.parse(marker.toString()).release===basename(installDir))) throw Error("Missing v2 receipt");
  let v2: ReturnType<typeof project> | undefined;
  let manifestBytes: Buffer;
  try {
    const bytes = await download(`${previewBase}/channels/v2/${routing.targetChannel}.json`);
    v2 = project(JSON.parse(bytes.toString()),routing.targetChannel,platform);
    manifestBytes = Buffer.from(JSON.stringify(v2.preview,null,2)+"\n");
  } catch (error) {
    if (!(error instanceof MissingManifest) || local || marker) throw error;
    manifestBytes = await download(`${previewBase}/channels/${routing.targetChannel}.json`);
  }
  const manifest = JSON.parse(manifestBytes.toString());
  if (manifest.schema_version !== 1 || manifest.channel !== routing.targetChannel || typeof manifest.version !== "string" || !manifest.version) {
    throw new Error("Invalid channel manifest");
  }
  const components: Record<string, string> = {};
  const hashes: Record<string, string> = {};
  for (const part of parts) {
    const key = `${platform}-${part}`;
    hashes[part] = checksum(manifest[key]);
    components[part] = !installed ? "unknown" : installed[key] === hashes[part] ? "current" : "different";
  }
  if (v2) {
    components.ui = previous && previous.ui_archive_sha256 === v2.receipt.ui_archive_sha256 &&
      previous.ui_manifest_sha256 === v2.receipt.ui_manifest_sha256 && previous.ui_version === v2.receipt.ui_version &&
      await fullUi(installDir,v2.receipt) ? "current" : "different";
  }
  const needsUpdate = components.ui === "different" || routing.currentChannel !== routing.targetChannel || installed?.version !== manifest.version ||
    parts.some(part => components[part] !== "current");
  const outdatedSkills: string[] = [];
  let skillSha256: string | undefined;
  try {
    skillSha256 = await skillDigest();
    for (const [name, directory] of detected()) {
      const bytes = await readOptional(join(directory, "skills", "qbase-vault", "SKILL.md"));
      const status = !bytes ? "not-installed" : digest(bytes) === skillSha256 ? "current" : "different";
      components[`skill:${name}`] = status;
      if (status === "different") outdatedSkills.push(name);
    }
  } catch {
    components.skill = "unavailable";
  }
  return { v2, manifestBytes, hashes, outdatedSkills, report: { ...routing, needsUpdate, components, outdatedSkills, skillSha256,
    version: installed?.version ?? version, available: manifest.version as string, channel: routing.targetChannel } };
}

export async function checkUpdates(options?: SelfUpdateOptions) {
  const identity = resolveInstallIdentity(options?.installDir);
  return (await planUpdate(identity.installDir, route(identity.channel, options?.channel))).report;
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
  getDaemonStatus?: typeof getDaemonStatus;
  stopDaemon?: typeof stopDaemon;
  startDaemon?: (opts: StartDaemonBackgroundOptions) => Promise<DaemonInfo>;
  renameFile?: (from: string, to: string) => Promise<void>;
  detectDesktopShell?: () => Promise<boolean>;
}

async function detectInstalledDesktopShell(
  id: ReturnType<typeof resolveInstallIdentity>,
): Promise<boolean> {
  // Prefer validated live shell control IPC (handles relocated macOS .app / standalone Windows .exe).
  try {
    if (await detectRunningShell(id)) return true;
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

function supportedPreviewPlatform(): string {
  const key = `${process.platform}-${process.arch}`;
  if (key === "linux-x64" || key === "darwin-arm64" || key === "win32-x64") return key;
  throw new Error(`Unsupported qbase preview platform: ${key}`);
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
    await writeFile(pendingLauncher, content, { flush: true, flag: "wx", mode: windows ? 0o644 : 0o755 });
    if (!windows) await chmod(pendingLauncher, 0o755);
    await renameWithRetry(pendingLauncher, launcherPath, renameOptions);
  } finally {
    await rm(pendingLauncher, { force: true }).catch(() => {});
  }
}

async function writeUpdateState(previewRoot: string, state: UpdateTransactionState): Promise<void> {
  await replaceFile(join(previewRoot, "update-state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

function runtime(dir: string) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.QBASE_UPDATE_CHILD;
  return { env, cliEntryPath: join(dir, "cli.mjs"), nodePath: join(dir, windowsHost ? "node.exe" : "bin/node") };
}

async function testRelease(dir: string, expected: string) {
  const { nodePath, cliEntryPath, env } = runtime(dir);
  const probe = join(dir, `probe-${randomUUID()}`);
  const run = (...args: string[]) => execFileAsync(nodePath, [cliEntryPath, ...args], {
    timeout: 30000, env: { ...env, QBASE_DATA_HOME: join(probe, "data") },
  });
  try {
    if ((await run("--version")).stdout.trim() !== `qbase ${expected}`) throw new Error("Version mismatch after staging");
    const capability = await run("--update-capabilities");
    if (capability.stdout.trim() !== JSON.stringify(channels)) throw new Error("Missing D1d channel capability");
    if (existsSync(join(dir,"release-v2.json")) || existsSync(join(dirname(dir),"v2-migrated.json"))) {
      const dist=JSON.parse((await run("--distribution-capabilities")).stdout);
      if (dist.schema_version!==1 || !dist.manifest_versions?.includes(2) || dist.internal_launcher!==true)
        throw Error("Release cannot read the current installation");
    }
    if (existsSync(join(dir,"release-v2.json"))) {
      const check = JSON.parse((await run("--verify-ui")).stdout);
      if (check.ui_mode !== "full") throw Error("UI verification failed");
    }
    await run("init", join(probe, "vault"), "--json");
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

function updateTransaction(root: string, launcher: string, options: SelfUpdateOptions | undefined,
  renameOptions: Parameters<typeof atomicWriteAndSwapLauncher>[3]) {
  async function discover() {
    const status = await (options?.getDaemonStatus ?? getDaemonStatus)();
    if (!["running", "absent", "confirmedDead"].includes(status.state)) throw new Error("Unknown daemon ownership or draining. Check daemon status before retrying.");
    return status;
  }

  async function start(dir: string, expected: string) {
    const info = await (options?.startDaemon ?? startDaemonBackground)({
      ...runtime(dir), updateReleaseId: resolveInstallIdentity(dir).releaseId,
      ...(options?.startTimeoutMs === undefined ? {} : { timeoutMs: options.startTimeoutMs }),
    });
    verifyDaemon(info, dir, expected);
    const status = await discover();
    if (!status.running || status.info.instance_id !== info.instance_id) throw new Error("Daemon instance changed during startup");
    verifyDaemon(status.info, dir, expected);
  }

  async function halt(tx: UpdateTransactionState, error: unknown): Promise<never> {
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
    const receipt = JSON.parse((await readFile(join(dir, "preview.json"), "utf8")).replace(/^\uFEFF/, ""));
    if (identity.kind !== "managed" || identity.installRoot !== root || !expected || receipt.version !== expected) {
      throw new Error("Invalid recovery release metadata");
    }
    for (const part of parts) checksum(receipt[`${supportedPreviewPlatform()}-${part}`]);
    const local=await readOptional(join(dir,"release-v2.json"));
    if(local){
      const v2=JSON.parse(local.toString());
      validateReceipt(v2,receipt,supportedPreviewPlatform());
      if(!await fullUi(dir,v2))throw Error("Corrupt recovery UI");
    } else if(existsSync(join(dir,"ui")))throw Error("Missing v2 recovery receipt");
    await testRelease(dir, expected);
  }

  async function reconcile(tx: UpdateTransactionState, active: string) {
    const swapped = active === tx.to_release;
    if (tx.schema_version !== 1 || typeof tx.daemon_was_running !== "boolean" || tx.launcher_path !== launcher ||
        tx.from_release === tx.to_release || (!swapped && active !== tx.from_release) ||
        !["swapping", "verifying", "recovery_required", "rolled_back"].includes(tx.state) ||
        (tx.state === "rolled_back" && swapped)) throw new Error("Invalid transaction or launcher conflict");
    const status = await discover();
    if (status.running) verifyDaemon(status.info, active, swapped ? tx.to_version : tx.from_version);
    if (!status.running && tx.child_pid && isProcessAlive(tx.child_pid) !== "dead") throw new Error("Child exit unconfirmed");
    const commit = swapped && (!tx.daemon_was_running || status.running);
    if (commit) {
      await validateRelease(active, tx.to_version);
      const current=await readOptional(join(active,"release-v2.json"));
      if(current) await markMigrated(root,active,JSON.parse(current.toString()).release_plan_id);
    } else if (tx.daemon_was_running) {
      await validateRelease(tx.from_release, tx.from_version);
      const previous = tx.previous_launcher ?? launcherFor(tx.from_release);
      assertLauncher(previous, tx.from_release);
      tx.previous_launcher = previous;
      if (swapped) {
        assertLauncher(await readFile(launcher, "utf8"), active);
        await atomicWriteAndSwapLauncher(launcher, previous, windowsHost, renameOptions);
      }
      if (!status.running) await start(tx.from_release, tx.from_version);
    }
    await writeUpdateState(root, { ...tx, state: commit ? "committed" : "rolled_back",
      old_daemon_restored: !commit && tx.daemon_was_running, finished_at: new Date().toISOString() });
  }

  async function recover(active: string) {
    const raw = await readOptional(join(root, "update-state.json"));
    if (!raw) return;
    let tx: UpdateTransactionState;
    try {
      tx = JSON.parse(raw.toString());
      if (tx.schema_version !== 1 || typeof tx.daemon_was_running !== "boolean") throw new Error();
    } catch {
      throw new Error("Invalid update-state.json. Preserve both releases and inspect the launcher for manual recovery.");
    }
    // D1c did not persist launcher bytes. Recheck even optimistic legacy
    // confirmations once, without undoing intentional later shutdowns.
    if (tx.state === "committed" || (tx.state === "rolled_back" &&
        (tx.daemon_was_running === false || (tx.previous_launcher && tx.old_daemon_restored === true)))) return;
    try {
      await reconcile(tx, active);
    } catch (error) {
      return halt(tx, error);
    }
    if (active !== tx.from_release && (await readFile(launcher, "utf8")) !== launcherFor(active)) {
      throw new Error("Previous release restored. Retry using the active launcher.");
    }
  }

  async function failed(tx: UpdateTransactionState, error: unknown) {
    tx.error = String(error);
    if ((error as { childExited?: boolean })?.childExited === false) return halt(tx, error);
    const swapped = (await readFile(launcher, "utf8")) === launcherFor(tx.to_release);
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
  const v1Raw = await readOptional(join(releaseDir, "preview.json"));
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
  previewRoot: string,
  activeRelease: string,
  discover: () => Promise<Awaited<ReturnType<typeof getDaemonStatus>>>,
): Promise<void> {
  const keepDirs = new Set<string>([canonicalPath(activeRelease)]);
  try {
    const stateRaw = await readOptional(join(previewRoot, "update-state.json"));
    if (stateRaw) {
      const tx = JSON.parse(stateRaw.toString("utf8")) as UpdateTransactionState;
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

  const entries = await readdir(previewRoot, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  const survivingReleases: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^release\.[\w-]+$/.test(entry.name)) continue;
    const fullPath = join(previewRoot, entry.name);
    const canon = canonicalPath(fullPath);
    if (keepDirs.has(canon) || (runningReleaseId && digest(Buffer.from(canon)) === runningReleaseId)) {
      survivingReleases.push(fullPath);
      continue;
    }
    try {
      await rm(fullPath, { recursive: true, force: true });
    } catch {
      // Best-effort: retain busy/locked release (e.g. Windows EBUSY) and its cache refs for next update.
      survivingReleases.push(fullPath);
    }
  }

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
  const cacheDir = join(previewRoot, "cache");
  const cacheEntries = await readdir(cacheDir, { withFileTypes: true }).catch(() => null);
  if (!cacheEntries) return;
  for (const entry of cacheEntries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.(tar\.gz|zip)$/.test(entry.name)) continue;
    if (keepArchives.has(entry.name)) continue;
    try {
      await rm(join(cacheDir, entry.name), { force: true });
    } catch {
      // Best-effort: skip locked cache entry and retry on next update.
    }
  }
}

export async function runSelfUpdate(options?: SelfUpdateOptions): Promise<SelfUpdateResult> {
  const step = options?.onStep ?? (() => {});
  const platform = supportedPreviewPlatform();
  const windows = windowsHost;
  const ext = windows ? "zip" : "tar.gz";

  const identity = resolveInstallIdentity(options?.installDir ?? import.meta.dirname);
  if (identity.kind === "portable") {
    throw new PortableInstallUnsupportedError(identity.installDir);
  }
  if (identity.kind === "source" || !existsSync(join(identity.installDir, "preview.json"))) {
    throw new Error(
      "Self-update is only available for managed preview installs (missing preview.json); in a source checkout, run `git pull && pnpm build`.",
    );
  }

  const installDir = identity.installDir;
  if (dirname(installDir) !== identity.installRoot || !/^release\.[\w-]+$/.test(basename(installDir))) {
    throw new Error("Invalid managed release root");
  }
  const routing = route(identity.channel, options?.channel);
  const previewRoot = identity.installRoot;
  const cacheDir = join(previewRoot, "cache");


  const renameOptions = {
    ...(options?.renameFile ? { renameFile: options.renameFile } : {}),
    ...(options?.maxRenameAttempts !== undefined ? { maxAttempts: options.maxRenameAttempts } : {}),
    ...(options?.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
  };
  const drainTimeoutMs = options?.drainTimeoutMs ?? 5000;

  const unlock = await lockInstaller(previewRoot);
  try {
  const updateLock = await acquireUpdateLock(previewRoot);
  let gate: DatabaseSync | undefined;
  try {
    gate = await acquireStartupGate();
    let launcherPath = resolve(options?.launcherPath ?? launcherPathFor(previewRoot));
    const existingLauncher = await readFile(launcherPath, "utf8");
    assertLauncher(existingLauncher, installDir);
    let transaction = updateTransaction(previewRoot, launcherPath, options, renameOptions);
    await transaction.recover(installDir);
    await guiOperation(identity,guiServices(identity,transaction));
    if (!windows && !options?.launcherPath) {
      const external = join(homedir(), ".local/bin/qbase");
      const internal = join(previewRoot, "bin/qbase");
      const forward = '#!/bin/sh\n# qbase-preview-forwarder\nexec "$HOME/.local/share/qbase/preview/bin/qbase" "$@"\n';
      if (!ownedFile(internal)) {
        await mkdir(dirname(internal), { recursive: true });
        await atomicWriteAndSwapLauncher(internal, existingLauncher, false, renameOptions);
      }
      assertLauncher(await readFile(internal, "utf8"), installDir);
      if (ownedFile(external)) {
        const text = await readFile(external, "utf8");
        const absolute = forward.replace("$HOME", () => homedir().replace(/["$`\\]/g, "\\$&"));
        if (text !== forward && text !== absolute) {
          assertLauncher(text, installDir);
          await atomicWriteAndSwapLauncher(external, forward, false, renameOptions);
        }
        if (![forward, absolute].includes(await readFile(external, "utf8"))) throw Error("Launcher conflict");
      }
      launcherPath = internal;
      transaction = updateTransaction(previewRoot, internal, options, renameOptions);
    }
    step(`1/7 检查 ${platform} ${routing.targetChannel} (${routing.channelSource})...`);
    const { v2, report, manifestBytes, hashes, outdatedSkills } = await planUpdate(installDir, routing);
    const { version: fromVersion, available: toVersion } = report;
    const desktopShellInstalled =
      v2 && !v2.hasGui
        ? await (options?.detectDesktopShell ?? (() => detectInstalledDesktopShell(identity)))().catch(() => false)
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
      await pruneManagedRoot(previewRoot, installDir, transaction.discover);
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

    await mkdir(cacheDir, { recursive: true });
    await mkdir(dirname(launcherPath), { recursive: true });

    const releaseName = `release.${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const stageDir = join(previewRoot, releaseName);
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
          url: ref ? `${previewBase}/${ref.path}` : `${previewBase}/objects/${hash}.${ext}`,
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
          url: `${previewBase}/${archive.path}`,
          archivePath: join(cacheDir, `${archive.sha256}.tar.gz`),
          size: archive.size,
          maxBytes: archive.size,
          targetDir: join(stageDir, "ui"),
          format: "tar.gz",
        });
      }

      for (const item of stageParts) {
        const shortHash = item.hash.slice(0, 12);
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
          await replaceFile(item.archivePath, bytes);
          step(`2/7 校验 ${item.name} SHA-256 通过，正在解压...`);
          downloaded.push(item.name);
        }
        if (item.format === "tar.gz") await extractTar(item.archivePath, item.targetDir, item.name);
        else await unzip(item.archivePath, item.targetDir, item.name);
      }
      if (v2) {
        await writeFile(join(stageDir, "release-v2.json"), JSON.stringify(v2.receipt));
      }

      await writeFile(join(stageDir, "preview.json"), manifestBytes);
      await writeFile(join(stageDir, "install.json"), formatInstallMetadata("managed", previewRoot, routing.targetChannel), "utf8");

      step("3/7 校验新版本与离线初始化自检...");
      if (v2 && !await fullUi(stageDir,v2.receipt)) throw Error("Invalid UI bundle");
      await testRelease(stageDir, toVersion);
      const status = await transaction.discover();
      const daemonRestarted = status.running;
      if (status.running) verifyDaemon(status.info, installDir, fromVersion);
      const tx: UpdateTransactionState = {
        schema_version: 1, transaction_id: randomUUID(), state: "swapping",
        from_version: fromVersion, to_version: toVersion,
        from_release: installDir, to_release: stageDir, launcher_path: launcherPath,
        previous_launcher: existingLauncher, daemon_was_running: daemonRestarted, started_at: new Date().toISOString(),
      };
      await writeUpdateState(previewRoot, tx);
      keepStageDir = true;
      if (status.running) {
        step("4/7 排空并停止当前 Daemon...");
        const result = await (options?.stopDaemon ?? stopDaemon)(drainTimeoutMs, status.info.instance_id);
        if (!result.stopped || (await transaction.discover()).running) {
          throw new DaemonDrainFailedError("Daemon drain incomplete. Check daemon status and retry update.");
        }
      }
      step("5/7 原子切换启动器...");
      try {
        assertLauncher(await readFile(launcherPath, "utf8"), installDir);
        await atomicWriteAndSwapLauncher(launcherPath, launcherFor(stageDir), windows, renameOptions);
        if (daemonRestarted) {
          step("6/7 启动新版 Daemon 并校验 IPC 身份...");
          await writeUpdateState(previewRoot, { ...tx, state: "verifying" });
          await transaction.start(stageDir, toVersion);
        }
      } catch (error) {
        await transaction.failed(tx, error);
        throw error;
      }
      step("7/7 确认升级完成并保留上一可用版本...");
      if (v2) await markMigrated(previewRoot,stageDir,v2.receipt.release_plan_id);
      await writeUpdateState(previewRoot, { ...tx, state: "committed", finished_at: new Date().toISOString() });
      await pruneManagedRoot(previewRoot, stageDir, transaction.discover);
      return {
        ...routing,
        updated: true,
        fromVersion,
        toVersion,
        downloaded,
        cached,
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
export async function gui(action: "install" | "update" | "status") {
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
        gate = await acquireStartupGate();
        const launcher = launcherPathFor(root);
        assertLauncher(await readFile(launcher, "utf8"), id.installDir);
        const tx = updateTransaction(root, launcher, undefined, {});
        await tx.recover(id.installDir);
        await guiOperation(id, guiServices(id, tx));
      } finally {
        gate?.close();
        lock.release();
      }
    } finally {
      await unlock();
    }
    return guiStatusReadOnly(id, download);
  }
  const unlock = await lockInstaller(root);
  try {
    const lock = await acquireUpdateLock(root);
    let gate: DatabaseSync | undefined;
    try {
      gate = await acquireStartupGate();
      const launcher = launcherPathFor(root);
      assertLauncher(await readFile(launcher, "utf8"), id.installDir);
      const tx = updateTransaction(root, launcher, undefined, {});
      await tx.recover(id.installDir);
      return await guiOperation(id, guiServices(id, tx), action);
    } finally {
      gate?.close();
      lock.release();
    }
  } finally {
    await unlock();
  }
}
