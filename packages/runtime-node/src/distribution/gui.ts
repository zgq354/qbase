import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseStrictSemver, compareStrictSemver, compareGuiVersionForChannel, resolveGuiUpdateFromManifest, type GuiUpdate } from "@qbase/core/daemon-protocol";
export { parseStrictSemver, compareStrictSemver, compareGuiVersionForChannel } from "@qbase/core/daemon-protocol";
import type { ShellHost } from "./update-host.js";
import type { InstallIdentity } from "./install-identity.js";
import { component, origin, project, checksum, label } from "./manifest-v2.js";
import { competitors, DuplicateOrRelocatedGuiError, guard, guiTarget, inspect, mac, place, present, run, signer } from "./gui-native.js";
import { unzip } from "./windows-archive.js";
import { isLegacyPreviewRoot } from "./legacy-preview-compat.js";

export class GuiNotPublishedOnChannelError extends Error {
  readonly code = "GUI_NOT_PUBLISHED_ON_CHANNEL";
  readonly channel: string;
  readonly platform: string;

  constructor(channel: string, platform: string) {
    super(
      `Desktop shell is not published on the "${channel}" channel for ${platform} (not_published_on_channel). Existing desktop shell installations continue running in compatibility mode.`,
    );
    this.name = "GuiNotPublishedOnChannelError";
    this.channel = channel;
    this.platform = platform;
  }
}

export type GuiUpdateGuardCode = "target_missing" | "alternate_or_mounted_running" | "version_mismatch" | "duplicate_app";

export class GuiUpdateGuardError extends Error {
  constructor(readonly code: GuiUpdateGuardCode, message: string) {
    super(message);
    this.name = "GuiUpdateGuardError";
  }
}

export async function resolveGuiTargetForAction(
  action: "install" | "update",
  resolveTarget: () => Promise<string> = guiTarget,
): Promise<string> {
  try {
    return await resolveTarget();
  } catch (err) {
    if (action === "update" && err instanceof DuplicateOrRelocatedGuiError) {
      throw new GuiUpdateGuardError("duplicate_app", err.message);
    }
    throw err;
  }
}

export function classifyGuiUpdateGuard(input: {
  oldVersion?: string;
  hasCurrent?: boolean;
  currentPath?: string;
  currentVersion?: string;
  target: string;
  competitors: number;
}): GuiUpdateGuardCode | undefined {
  if (!input.oldVersion) return "target_missing";
  const running = input.hasCurrent ?? (input.currentPath !== undefined || input.currentVersion !== undefined);
  if (running) {
    if (input.currentPath !== input.target) return "alternate_or_mounted_running";
    if (input.currentVersion !== input.oldVersion) return "version_mismatch";
    return undefined;
  }
  if (input.competitors > 0) return "duplicate_app";
  return undefined;
}

export function requireAutoGui(projected: ReturnType<typeof project>, channel: string, platform: string) {
  if (!projected.hasGui) throw new GuiNotPublishedOnChannelError(channel, platform);
  if (!projected.hasAutoGui || projected.gui?.delivery === "manual") {
    throw new Error(`This desktop version requires manual installation. Download the installer: ${projected.gui?.downloadUrl ?? "URL unavailable"}`);
  }
  return projected.gui;
}

export function classifyGuiManifestAvailability(
  manifest: unknown,
  channel: string,
  platform: string,
  currentVersion?: string | null,
): GuiUpdate {
  let projected: ReturnType<typeof project>;
  try {
    projected = project(manifest, channel, platform);
  } catch {
    return { state: "unavailable" };
  }
  if (!projected.hasGui) {
    return { state: "not_published_on_channel", channel };
  }
  const gui = projected.gui!;
  return resolveGuiUpdateFromManifest({ published: true, version: gui.version, ...(gui.delivery && { delivery: gui.delivery }),
    ...(gui.downloadUrl && { downloadUrl: gui.downloadUrl }), ...(gui.releaseNotes && { releaseNotes: gui.releaseNotes }) }, channel, currentVersion);
}

export function guiExitCode(result: unknown): number {
  return result && typeof result === "object" && "state" in result && result.state === "rolled_back" ? 1 : 0;
}

export function guiLaunchEnvironment(transactionId: string, restore: boolean): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, QBASE_GUI_TRANSACTION: transactionId };
  if (restore) childEnv.QBASE_GUI_RESTORE = "1";
  else delete childEnv.QBASE_GUI_RESTORE;
  return childEnv;
}

export interface GuiTransaction {
  schema_version: 1;
  transaction_id: string;
  state: "staging" | "stopping_old" | "swapping" | "verifying_new" | "committed" | "rolled_back" | "recovery_required";
  swap_method: "atomic_install" | "rename_swap" | "replace_file_w";
  target_path: string;
  staging_path: string;
  backup_path: string;
  old_version: string | null;
  new_version: string;
  old_sha256: string | null;
  new_sha256: string;
  signer_identity: string;
  shell_was_running: boolean;
  had_window: boolean;
  old_pid?: number;
  old_instance_id?: string;
  new_pid?: number;
  daemon_instance_id?: string;
  started_at: string;
  finished_at?: string;
  error?: string;
}

function locations(target: string, transaction_id: string) {
  const work = join(dirname(target), ".qbase-" + transaction_id);
  const staging_path = join(work, basename(target));
  return { work, staging_path, backup_path: mac ? staging_path : join(work, "previous.exe") };
}
export function decide(
  tx: GuiTransaction,
  target: string | null,
  stage: string | null,
  backup: string | null,
  live: boolean,
  pid: "dead" | "alive" | "unknown",
) {
  const before = target === tx.old_sha256 && stage === tx.new_sha256 && (mac || backup === null);
  if (before && ["staging", "stopping_old", "swapping"].includes(tx.state)) {
    return tx.shell_was_running && !live ? "restore" : "cancel";
  }
  if (
    !["swapping", "verifying_new"].includes(tx.state) ||
    target !== tx.new_sha256 ||
    backup !== tx.old_sha256 ||
    (!mac && stage !== null)
  )
    return "manual";
  if (live) return "verify";
  if (pid !== "dead") return "manual";
  if (tx.new_pid) return tx.swap_method === "atomic_install" ? "remove" : "reverse";
  return "launch";
}
type Services = {
  ready: () => Promise<string>;
  download: (url: string, size: number, timeout?: number) => Promise<Buffer>;
};
export interface GuiStatusView {
  running?: boolean;
  installed?: boolean;
  gui_version?: string;
  pid?: number;
  channel?: string;
  inspect_error?: string;
  gui_update?: GuiUpdate;
}

export function formatGuiStatusLines(status: GuiStatusView): string[] {
  const lines: string[] = [];
  const runningLabel = status.running
    ? `running (pid=${status.pid ?? "?"}, version=${status.gui_version ?? "?"})`
    : status.installed
      ? `stopped (installed=${status.gui_version ?? "?"})`
      : "not installed";
  lines.push(`qbase gui: ${runningLabel}, channel=${status.channel ?? "unknown"}`);
  if (status.inspect_error) {
    lines.push(`Desktop shell inspection warning: ${status.inspect_error}`);
  }
  const updateState = status.gui_update?.state ?? "unavailable";
  if (updateState === "not_published_on_channel") {
    lines.push(
      `Desktop shell update status: not_published_on_channel (the "${status.gui_update?.channel ?? status.channel ?? "current"}" channel does not publish a desktop shell build for this platform; existing desktop shell continues in compatibility mode).`,
    );
  } else if (updateState === "available") {
    if (status.gui_update?.delivery === "manual" && status.gui_update.downloadUrl) {
      lines.push(`Desktop shell update status: available (${status.gui_update.available ?? "new version"}; download installer: ${status.gui_update.downloadUrl}).`);
    } else {
      const cmd = status.installed || status.running ? "qbase gui update" : "qbase gui install";
      lines.push(`Desktop shell update status: available (run \`${cmd}\`).`);
    }
  } else if (updateState === "up_to_date") {
    lines.push("Desktop shell update status: up_to_date.");
  } else {
    lines.push("Desktop shell update status: unavailable (could not verify remote channel manifest).");
  }
  return lines;
}

export async function guiStatusReadOnly(
  { shell }: ShellHost,
  id: InstallIdentity,
  download: (url: string, size: number, timeout?: number) => Promise<Buffer>,
) {
  const runningShell = await shell(id).catch(() => null);
  const platform = process.platform + "-" + process.arch;
  let installed = Boolean(runningShell);
  let currentVersion: string | null =
    typeof runningShell?.status.gui_version === "string" ? runningShell.status.gui_version : null;
  let inspectError: string | undefined;
  if (!runningShell) {
    try {
      const target = await guiTarget();
      const info = await inspect(target);
      if (info) {
        installed = true;
        currentVersion = info.version;
      }
    } catch (err) {
      inspectError = err instanceof Error ? err.message : String(err);
    }
  }
  let gui_update: GuiUpdate = { state: "unavailable" };
  try {
    const manifest = JSON.parse(
      (await download(origin + "/channels/v2/" + id.channel + ".json", 1048576, 10000)).toString(),
    );
    gui_update = classifyGuiManifestAvailability(manifest, id.channel, platform, currentVersion);
  } catch {
    gui_update = { state: "unavailable" };
  }
  return runningShell
    ? { running: true, installed: true, ...runningShell.status, channel: id.channel, gui_update }
    : {
        running: false,
        installed,
        ...(currentVersion ? { gui_version: currentVersion } : {}),
        ...(inspectError ? { inspect_error: inspectError } : {}),
        channel: id.channel,
        gui_update,
      };
}

export async function guiOperation(host: ShellHost, id: InstallIdentity, services: Services, action?: "install" | "update" | "status") {
  if ((action === "install" || action === "update") && isLegacyPreviewRoot(id.installRoot)) {
    throw Error("The legacy preview installation root is incompatible with the current desktop shell installer. Migrate with the official .dmg, or run qbase --uninstall before a fresh install.");
  }
  const { shell, isProcessAlive } = host;
  const file = join(id.installRoot, "gui-update-state.json");
  const exists = await present(file);
  if (!action && !exists) return;
  if (action === "status") {
    return guiStatusReadOnly(host, id, services.download);
  }
  async function save(tx: GuiTransaction, state: GuiTransaction["state"]) {
    tx.state = state;
    if (["committed", "rolled_back"].includes(state)) tx.finished_at = new Date().toISOString();
    const temp = file + "." + randomUUID();
    await writeFile(temp, JSON.stringify(tx), { flag: "wx", flush: true });
    await rename(temp, file);
  }
  async function manual(tx: GuiTransaction, error: unknown): Promise<never> {
    tx.error = String(error);
    await save(tx, "recovery_required");
    throw Error(
      "GUI recovery required. Quit qbase manually and preserve target, staging and backup for inspection. " + tx.error,
    );
  }
  async function finish(tx: GuiTransaction, commit: boolean) {
    await save(tx, commit ? "committed" : "rolled_back");
    await rm(dirname(tx.staging_path), { recursive: true, force: true });
    return tx;
  }
  async function launch(tx: GuiTransaction, restore = false) {
    tx.daemon_instance_id = await services.ready();
    const executable = guiExecutablePath(tx.target_path, mac);
    // windows-hide-exempt: launching the desktop shell, hiding it would suppress its own window.
    const proc = spawn(executable, tx.had_window ? [] : ["--background"], {
      detached: true,
      stdio: "ignore",
      env: guiLaunchEnvironment(tx.transaction_id, restore),
    });
    proc.on("error", () => {});
    proc.unref();
    guard(proc.pid, "GUI launch failed");
    if (!restore) {
      tx.new_pid = proc.pid;
      await save(tx, "verifying_new");
    }
    for (let n = 0; n < 100; n++) {
      await wait(200);
      if (isProcessAlive(proc.pid) === "dead") return false;
      const current = await shell(id).catch(() => null);
      if (current && current.status.pid === proc.pid) {
        verify(tx, current.status, restore);
        return true;
      }
    }
    throw Error("GUI launch timeout");
  }
  function verify(tx: GuiTransaction, status: Record<string, unknown>, restore = false) {
    guard(
      status.canonical_path === tx.target_path &&
        status.gui_version === (restore ? tx.old_version : tx.new_version) &&
        status.shell_instance_id !== tx.old_instance_id &&
        status.daemon_instance_id === tx.daemon_instance_id &&
        (restore || !tx.new_pid || status.pid === tx.new_pid),
      "Unexpected GUI handshake",
    );
  }
  async function recover(tx: GuiTransaction): Promise<GuiTransaction> {
    try {
      const target = await guiTarget();
      guard(
        tx.schema_version === 1 &&
          /^[a-f0-9-]{36}$/.test(tx.transaction_id) &&
          tx.target_path === target &&
          tx.signer_identity === signer &&
          signer &&
          typeof tx.had_window === "boolean" &&
          typeof tx.shell_was_running === "boolean" &&
          tx.swap_method === (tx.old_sha256 === null ? "atomic_install" : mac ? "rename_swap" : "replace_file_w") &&
          [tx.old_pid, tx.new_pid].every((pid) => pid === undefined || (Number.isSafeInteger(pid) && pid > 0)),
        "Invalid GUI transaction",
      );
      checksum(tx.new_sha256);
      label(tx.new_version);
      if (tx.old_sha256 !== null) {
        checksum(tx.old_sha256);
        label(tx.old_version);
      }
      const { staging_path, backup_path } = locations(target, tx.transaction_id);
      guard(tx.staging_path === staging_path && tx.backup_path === backup_path, "Unexpected recovery paths");
      const disk = await inspect(target);
      const stage = await inspect(staging_path);
      const backup = mac ? stage : await inspect(backup_path);
      for (const entry of [disk, stage, backup])
        if (entry)
          guard(entry.version === (entry.sha === tx.new_sha256 ? tx.new_version : tx.old_version), "Version conflict");
      const current = await shell(id);
      const alive = tx.new_pid ? isProcessAlive(tx.new_pid) : "dead";
      const decision = decide(tx, disk?.sha ?? null, stage?.sha ?? null, backup?.sha ?? null, !!current, alive);
      if (!current) guard((await competitors()) === 0, "Quit legacy qbase manually and retry");
      if (decision === "cancel" || decision === "restore") {
        if (current)
          guard(
            current.status.pid === tx.old_pid && current.status.shell_instance_id === tx.old_instance_id,
            "Unexpected old process",
          );
        if (decision === "restore") guard(await launch(tx, true), "Failed to restore shell");
        return finish(tx, false);
      }
      if (decision === "verify" && current) {
        verify(tx, current.status);
        return finish(tx, true);
      }
      if (decision === "launch") {
        await save(tx, "verifying_new");
        if (await launch(tx)) return finish(tx, true);
        return recover(tx);
      }
      guard(decision === "reverse" || decision === "remove", "Cannot prove shell exit or disk identity");
      guard(tx.new_pid && isProcessAlive(tx.new_pid) === "dead" && (await competitors()) === 0, "Shell exit uncertain");
      if (decision === "remove") await rm(target, { recursive: true });
      else {
        await place(backup_path, target, staging_path, false, target);
        guard((await inspect(target))?.sha === tx.old_sha256, "Rollback verification failed");
        if (tx.shell_was_running) guard(await launch(tx, true), "Failed to restore previous shell");
      }
      return finish(tx, false);
    } catch (error) {
      return manual(tx, error);
    }
  }
  if (exists) {
    const tx = JSON.parse(await readFile(file, "utf8")) as GuiTransaction;
    if (!["committed", "rolled_back"].includes(tx.state)) {
      const result = await recover(tx);
      if (action) return result;
    }
  }
  if (!action) return;
  const platform = process.platform + "-" + process.arch;
  const manifest = JSON.parse(
    (await services.download(origin + "/channels/v2/" + id.channel + ".json", 1048576)).toString(),
  );
  const projected = project(manifest, id.channel, platform);
  requireAutoGui(projected, id.channel, platform);
  const gui = manifest.components.platforms[platform].gui;
  const target = await resolveGuiTargetForAction(action);
  guard(signer, "No trusted GUI publisher configured");
  const old = await inspect(target);
  if (action === "update" && !old) throw new GuiUpdateGuardError("target_missing", "No desktop application was found at the update target");
  guard(action === "install" ? !old : !!old, "Choose gui install for a missing target or gui update for an existing application");
  const current = await shell(id);
  const competitorCount = current ? 0 : await competitors();
  if (action === "install") {
    if (current) guard(false, "Quit the alternate or mounted application first");
    else guard(competitorCount === 0, "Quit the older shell manually and retry");
  } else {
    const guardCode = classifyGuiUpdateGuard({
      ...(old && { oldVersion: old.version }),
      hasCurrent: Boolean(current),
      target,
      ...(current && typeof current.status.canonical_path === "string" && { currentPath: current.status.canonical_path }),
      ...(current && typeof current.status.gui_version === "string" && { currentVersion: current.status.gui_version }),
      competitors: competitorCount,
    });
    if (guardCode) throw new GuiUpdateGuardError(guardCode, `Desktop update blocked: ${guardCode}`);
  }
  const ref = component("gui", gui, "zip");
  const bytes = await services.download(origin + "/" + ref.path, ref.size, 180000);
  guard(
    bytes.length === ref.size && createHash("sha256").update(bytes).digest("hex") === ref.sha256,
    "GUI archive mismatch",
  );
  const transaction_id = randomUUID();
  const { work, staging_path, backup_path } = locations(target, transaction_id);
  await mkdir(dirname(target), { recursive: true });
  await mkdir(work, { mode: 0o700 });
  const archive = join(work, "download.zip");
  let tx: GuiTransaction;
  try {
    await writeFile(archive, bytes, { flag: "wx" });
    if (mac) await run("/usr/bin/ditto", ["-x", "-k", archive, work], { timeout: 60000 });
    else await unzip(archive, work, "gui");
    const staged = await inspect(staging_path);
    guard(staged && staged.version === label(gui.gui_version), "GUI version mismatch");
    if (staged.sha === old?.sha) {
      await rm(work, { recursive: true });
      return { updated: false };
    }
    tx = {
      schema_version: 1,
      transaction_id,
      state: "staging",
      target_path: target,
      staging_path,
      backup_path,
      swap_method: old ? (mac ? "rename_swap" : "replace_file_w") : "atomic_install",
      old_version: old?.version ?? null,
      new_version: staged.version,
      old_sha256: old?.sha ?? null,
      new_sha256: staged.sha,
      signer_identity: signer,
      shell_was_running: !!current,
      had_window: current?.status.has_window === true,
      ...(current && {
        old_pid: Number(current.status.pid),
        old_instance_id: String(current.status.shell_instance_id),
      }),
      started_at: new Date().toISOString(),
    };
    await save(tx, "staging");
  } catch (error) {
    await rm(work, { recursive: true, force: true });
    throw error;
  }
  try {
    tx.daemon_instance_id = await services.ready();
    if (current) {
      await save(tx, "stopping_old");
      const result = await current.quit(transaction_id);
      guard(result.session_revoked === true, "Session revocation failed");
      tx.had_window = result.had_window === true;
      for (let i = 0; i < 100 && isProcessAlive(tx.old_pid!) !== "dead"; i++) await wait(100);
      guard(isProcessAlive(tx.old_pid!) === "dead", "Old shell still running");
    }
    await save(tx, "swapping");
    guard(
      (await competitors()) === 0 &&
        (await guiTarget()) === target &&
        (await inspect(target))?.sha === old?.sha &&
        (await inspect(staging_path))?.sha === tx.new_sha256,
      "Pre-swap identity changed",
    );
    await place(staging_path, target, backup_path, !old, staging_path);
  } catch (error) {
    await recover(tx);
    throw error;
  }
  return recover(tx);
}

export function guiExecutablePath(targetPath: string, isMac: boolean): string {
  return isMac ? join(targetPath, "Contents/MacOS/qbase") : targetPath;
}
