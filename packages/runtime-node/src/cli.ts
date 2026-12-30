#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { diagnostic, failureCode, logsPath, readDiagnosticLogs } from "./vault/diagnostics-log.js";
import { spawn } from "node:child_process";
import { runSelfUpdate } from "./runtime/updates.js";
import { updateIntegrationSkills, isSkillClientTarget } from "./integrations/integrations.js";
import { installSkill, uninstallSkill } from "./integrations/skill-installation.js";
import { channels, parseChannel } from "./distribution/install-identity.js";
import { checkUpdates, PortableInstallUnsupportedError, version } from "./distribution/distribution.js";
import { runBackupAdd, runBackupList, runBackupRemove, runBackupSync, type BackupSyncTargetResult } from "./vault/backup.js";
import {
  runAssetAdd,
  runAssetIngest,
  runAssetPath,
  runCheck,
  runInit,
  runSnapshotLog,
  runSnapshotRestore,
  runSnapshotSave,
  runSnapshotStatus,
} from "./vault/commands.js";
import {
  DaemonOutcomeUnknownError,
  getDaemonStatus, requestHttp,
  startDaemonBackground,
  startDaemonServer,
  stopDaemon,
  tryForwardToDaemon,
  type DaemonCommandName,
} from "./runtime/daemon.js";
import {
  runAssetCheckout,
  assertSessionId,
  runAssetCommit,
  runEject,
  runWorkspaceArchive,
  runWorkspaceInit,
  runWorkspaceList,
} from "./vault/extended-commands.js";
import { findQbaseRoot } from "./vault/repo-fs.js";
import { listRegisteredVaults, registerVault, tryTouchVaultRegistry, unregisterVault } from "./runtime/runtime-registry.js";

async function runViaDaemonOrLocal<T>(
  cwd: string,
  command: DaemonCommandName,
  args: Record<string, unknown>,
  isWrite: boolean,
  localFn: () => Promise<T>,
): Promise<T> {
  const vaultRoot = await findQbaseRoot(cwd);
  const fwd = await tryForwardToDaemon({ command, args, cwd, vaultRoot, isWrite });
  if (fwd.forwarded) {
    if (fwd.result.exitCode !== 0) {
      process.exitCode = fwd.result.exitCode;
    }
    return fwd.result.data as T;
  }
  const result = await localFn();
  await tryTouchVaultRegistry(vaultRoot);
  return result;
}

function printHelp(): void {
  console.log(`qbase v0 CLI

Usage:
  qbase --version
  qbase skill update [--target <name> | --all] [--json]
  qbase skill uninstall [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>] [--force]
  qbase skill install [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]
  qbase logs [--source shell|daemon|cli|ui|all] [--lines <n>] [--path] [--json]
  qbase gui install | update | status [--json]
  qbase update [--channel <name>] [--json]
  qbase update check [--channel <name>] [--json]
  qbase init [dir] [--name <name>] [--skip-git] [--skip-backup]
  qbase asset add <file> [--from <markdown>] [--json]
  qbase asset path <assetId> [--from <markdown>]
  qbase asset ingest [--dry-run] [--json]
  qbase asset checkout <assetId> [--json]
  qbase asset commit <sessionId> [--json]
  qbase workspace init <slug> [--root <dir>] [--project <rel>] [--json]
  qbase workspace list [--json]
  qbase workspace archive <slug> [--json]
  qbase snapshot status [--json]
  qbase snapshot save [-m "<message>"] [--auto-ingest] [--allow-binary] [--skip-backup] [--json]
  qbase snapshot log [--limit <n>] [--json]
  qbase snapshot restore <rev> <file> [--json]
  qbase backup add <dir> [--name <label>] [--manual-only] [--json]
  qbase backup list [--json]
  qbase backup remove <name>
  qbase backup sync [--target <name>] [--json]
  qbase check [--fix] [--clean-junk] [--json]
  qbase eject <out-dir> [--json]
  qbase ui [--no-open] [--read-only]
  qbase daemon start [--foreground] [--json]
  qbase daemon stop [--json]
  qbase daemon status [--json]
  qbase vault list [--json]
  qbase vault register [dir] [--json]
  qbase vault unregister <vaultKey|path> [--json]
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(args: string[], valueFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    out.push(arg);
  }
  return out;
}

function reportBackups(results: BackupSyncTargetResult[], json: boolean): void {
  for (const target of results) {
    const label = `[backup:${target.name}]`;
    if (target.status === "failed") {
      process.exitCode = 1;
      if (!json) console.error(`${label} ${target.error}: ${target.path}. Retry with qbase backup sync.`);
    } else if (!json) {
      if (target.status === "offline") {
        console.log(`${label} skipped (offline: ${target.path})`);
      } else {
        console.log(
          `${label} ${target.status} -> ${target.path} (git=${target.gitPushed}, blobs=+${target.blobsCopied}/skip=${target.blobsSkipped})`,
        );
      }
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const cwd = process.cwd();

  if (cmd === "logs") {
    let source = "all", lines = 100;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--source") source = argv[++i] ?? "";
      else if (arg === "--lines") lines = Number(argv[++i]);
      else if (arg !== "--json" && arg !== "--path") throw Error("Invalid logs option");
    }
    if (source !== "shell" && source !== "daemon" && source !== "cli" && source !== "ui" && source !== "all")
      throw Error("Invalid log source");
    if (!Number.isSafeInteger(lines) || lines < 1 || lines > 1000) throw Error("--lines must be an integer from 1 to 1000");
    const json = argv.includes("--json");
    if (argv.includes("--path")) return console.log(json ? JSON.stringify(logsPath()) : logsPath());
    const rows = readDiagnosticLogs({ source, lines });
    return console.log(json ? JSON.stringify(rows) : rows.join("\n") || "暂无诊断日志");
  }
  if (cmd === "--version") return console.log(`qbase ${version}`);
  if (cmd === "skill" && argv[1] === "update") {
    const args = argv.slice(2);
    const json = args.includes("--json");
    if (json) args.splice(args.indexOf("--json"), 1);
    const target = args[1];
    if (args.length && !(args.length === 1 && args[0] === "--all") &&
        !(args.length === 2 && args[0] === "--target" && isSkillClientTarget(target)))
      throw Error("Usage: qbase skill update [--target <name> | --all] [--json]");
    const { results } = await updateIntegrationSkills(isSkillClientTarget(target) ? target : undefined);
    if (results.some(r => r.status === "failed")) process.exitCode = 1;
    return console.log(json ? JSON.stringify({ results }) :
      results.map(r => [r.target, r.status, r.reason].filter(Boolean).join(" ")).join("\n"));
  }
  if (cmd === "skill" && argv[1] === "uninstall") return console.log(await uninstallSkill(argv.slice(2)));
  if (cmd === "skill" && argv[1] === "install") return console.log(await installSkill(argv.slice(2)));
  const DISTRIBUTION_CAPABILITIES = {
    schema_version: 1, manifest_versions: [1, 2], ui_bundle: true, internal_launcher: true, managed_layout: true, shared_runtime_v1: true, gui_swap: true,
  } as const;
  if (cmd === "--distribution-capabilities") return console.log(JSON.stringify(DISTRIBUTION_CAPABILITIES));
  if (cmd === "--self-test") {
    const validArgs = argv.length === 1 ||
      (argv.length === 3 && argv[1] === "--probe-vault" && !!argv[2] && !argv[2].startsWith("-"));
    if (!validArgs) throw Error("Usage: qbase --self-test [--probe-vault <dir>]");
    const { StaticUi } = await import("./http/static-ui.js");
    const { resolveInstallIdentity } = await import("./distribution/install-identity.js");
    const identity = resolveInstallIdentity();
    const payload: Record<string, unknown> = {
      schema_version: 1,
      version: `qbase ${version}`,
      update_capabilities: channels,
      distribution_capabilities: DISTRIBUTION_CAPABILITIES,
    };
    if (existsSync(join(identity.installDir, "release-v2.json"))) payload.ui = new StaticUi(identity).capability;
    if (argv.length === 3) {
      const initResult = await runInit(argv[2]!, {});
      await tryTouchVaultRegistry(initResult.root);
      payload.init_ok = true;
    }
    return console.log(JSON.stringify(payload));
  }
  if (cmd === "--verify-ui") {
    const { StaticUi } = await import("./http/static-ui.js");
    const { resolveInstallIdentity } = await import("./distribution/install-identity.js");
    return console.log(JSON.stringify(new StaticUi(resolveInstallIdentity()).capability));
  }
  if (cmd === "--update-capabilities") return console.log(JSON.stringify(channels));
  if (cmd === "gui") {
    const action = argv[1];
    const rest = argv.slice(2);
    if ((action !== "install" && action !== "update" && action !== "status") || rest.some((v) => v !== "--json"))
      throw Error("Usage: qbase gui install | update | status [--json]");
    const json = rest.includes("--json");
    const { gui } = await import("./runtime/updates.js");
    const { guiExitCode, formatGuiStatusLines, GuiNotPublishedOnChannelError, GuiUpdateGuardError } = await import("./distribution/gui.js");
    let result: unknown;
    try {
      result = await gui(action);
    } catch (err) {
      if (json && err instanceof GuiNotPublishedOnChannelError) {
        diagnostic("cli.gui", "not_published", "ERROR");
        console.log(
          JSON.stringify(
            {
              ok: false,
              code: "not_published_on_channel",
              channel: err.channel,
              platform: err.platform,
              message: err.message,
            },
            null,
            2,
          ),
        );
        process.exitCode = 1;
        return;
      }
      if (json && err instanceof GuiUpdateGuardError) {
        diagnostic("cli.gui", "update_guard", "ERROR", { code: err.code });
        console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    if (guiExitCode(result)) {
      diagnostic("cli.gui", "transaction_failed", "ERROR");
      process.exitCode = 1;
    }
    if (json || action !== "status") {
      return console.log(JSON.stringify(result, null, 2));
    }
    for (const line of formatGuiStatusLines(result as Parameters<typeof formatGuiStatusLines>[0])) {
      console.log(line);
    }
    return;
  }
  if (cmd === "update") {
    const check = argv[1] === "check";
    const args = argv.slice(check ? 2 : 1);
    let json = false;
    const options: { channel?: string } = {};
    while (args.length) {
      const arg = args.shift();
      if (arg === "--json" && !json) json = true;
      else if (arg === "--channel" && !options.channel) options.channel = parseChannel(args.shift());
      else throw new Error("Usage: qbase update [check] [--channel <name>] [--json]");
    }
    if (check) {
      const result = await checkUpdates(options);
      if (json) return console.log(JSON.stringify(result, null, 2));
      console.log(`qbase ${result.version} (${result.currentChannel} -> ${result.targetChannel} via ${result.channelSource}: ${result.available}, needsUpdate=${result.needsUpdate})`);
      for (const [name, status] of Object.entries(result.components)) console.log(`${name}: ${status}`);
      if (result.outdatedSkills.length > 0) {
        console.log(
          `Skill updates available for: ${result.outdatedSkills.join(", ")}. Run \`qbase skill install --target <name>\` to sync.`,
        );
      }
      return;
    }
    const result = await runSelfUpdate({ ...options, ...(!json && { onStep: (msg: string) => console.log(`[qbase] ${msg}`) }) });
    if (json) return console.log(JSON.stringify(result, null, 2));
    if (!result.updated) {
      console.log(`Already up to date: qbase ${result.toVersion}`);
    } else {
      console.log(
        `Updated qbase ${result.fromVersion} -> ${result.toVersion} (downloaded=${result.downloaded.join(",") || "none"}, cached=${result.cached.join(",") || "none"}${result.daemonRestarted ? ", daemon=restarted" : ""})`,
      );
    }
    if (result.guiCompatibilityNotice) {
      console.log(`Note: ${result.guiCompatibilityNotice.message}`);
    }
    if (result.outdatedSkills.length > 0) {
      console.log(
        `Skill updates available for: ${result.outdatedSkills.join(", ")}. Run \`qbase skill install --target <name>\` to sync.`,
      );
    }
    return;
  }

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "ui") {
    const rest = argv.slice(1);
    let noOpen = false;
    let readOnly = false;
    for (const arg of rest) {
      if (arg === "--no-open" && !noOpen) noOpen = true;
      else if (arg === "--read-only" && !readOnly) readOnly = true;
      else throw Error("Usage: qbase ui [--no-open] [--read-only]");
    }
    const status = await getDaemonStatus();
    if (status.state === "unknown") throw Error("Daemon state unknown");
    if (!status.running) await startDaemonBackground();
    const { origin, ticket } = await requestHttp("http.issue_ticket", readOnly ? "read" : "read_write", 1);
    if (!ticket || !/^[a-f0-9]{64}$/.test(ticket)) throw Error("No ticket");
    const url = origin + "/#ticket=" + ticket;
    if (noOpen) return console.log(url);
    const windows = process.platform === "win32";
    // windows-hide-exempt: GUI browser launcher must display its window on Windows
    const child = spawn(
      windows ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open",
      windows ? ["url.dll,FileProtocolHandler", url] : [url],
      { stdio: "ignore", detached: true },
    );
    child.on("error", () => {
      console.error("Cannot open browser. Run qbase ui --no-open");
      process.exitCode = 1;
    });
    child.unref();
    return;
  }

  if (cmd === "daemon") {
    const sub = argv[1];
    const rest = argv.slice(2);
    const json = hasFlag(rest, "--json");
    if (sub === "start") {
      if (hasFlag(rest, "--foreground")) {
        const handle = await startDaemonServer();
        const onSignal = (): void => {
          void handle.close().catch((err) => {
            console.error("Daemon shutdown failed", err);
            process.exitCode = 1;
          });
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        if (json) {
          console.log(JSON.stringify({ running: true, pid: handle.info.pid, instance_id: handle.info.instance_id }));
        } else {
          console.log(`qbase daemon listening on ${handle.info.ipc_path} (pid=${handle.info.pid})`);
        }
        await new Promise(() => {});
        return;
      }
      const info = await startDaemonBackground();
      if (json) {
        console.log(
          JSON.stringify(
            {
              running: true,
              pid: info.pid,
              instance_id: info.instance_id,
              daemon_version: info.daemon_version,
              ipc_path: info.ipc_path,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`qbase daemon started (pid=${info.pid}, ipc=${info.ipc_path})`);
      }
      return;
    }
    if (sub === "stop") {
      const res = await stopDaemon();
      if (!res.stopped) {
        process.exitCode = 1;
      }
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.wasRunning) {
        console.log("qbase daemon was not running.");
      } else if (!res.stopped) {
        console.error("qbase daemon is still draining in-flight operations and has not exited yet.");
      } else {
        console.log("qbase daemon stopped.");
      }
      return;
    }
    if (sub === "status") {
      const status = await getDaemonStatus();
      if (json) {
        console.log(
          JSON.stringify(
            {
              state: status.state,
              running: status.running,
              ...(status.stale ? { stale: true } : {}),
              ...(status.info
                ? {
                    install_id: status.info.install_id,
                    release_id: status.info.release_id,
                    channel: status.info.channel,
                    pid: status.info.pid,
                    instance_id: status.info.instance_id,
                    http_origin: status.info.http_origin,
                    daemon_version: status.info.daemon_version,
                    ipc_protocol_version: status.info.ipc_protocol_version,
                    ipc_path: status.info.ipc_path,
                    started_at: status.info.started_at,
                  }
                : {}),
            },
            null,
            2,
          ),
        );
      } else if (status.running && status.info) {
        console.log(
          `qbase daemon running (pid=${status.info.pid}, version=${status.info.daemon_version}, ipc=${status.info.ipc_path}${status.info.http_origin ? ", http_origin="+status.info.http_origin : ""})`,
        );
      } else {
        console.log(status.state === "unknown" ? "qbase daemon state unknown" : status.stale ? "qbase daemon not running (stale metadata detected)." : "qbase daemon not running.");
      }
      return;
    }
    throw new Error(`Unknown daemon subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "vault") {
    const sub = argv[1];
    const rest = argv.slice(2);
    const json = hasFlag(rest, "--json");
    if (sub === "list") {
      const vaults = await listRegisteredVaults();
      if (json) {
        console.log(JSON.stringify(vaults, null, 2));
      } else if (vaults.length === 0) {
        console.log("No vaults registered on this machine.");
      } else {
        for (const v of vaults) {
          console.log(
            `${v.vaultKey}\t${v.exists ? "ok" : "missing"}\t${v.name}\t${v.path}${v.warnings.length > 0 ? `\t[warn: ${v.warnings.join("; ")}]` : ""}`,
          );
        }
      }
      return;
    }
    if (sub === "register") {
      const pos = positionalArgs(rest, new Set());
      const target = pos[0] ?? cwd;
      const root = await findQbaseRoot(target);
      const res = await registerVault(root, { explicit: true });
      if (json) {
        console.log(JSON.stringify(res.entry, null, 2));
      } else if (res.entry) {
        console.log(`Registered vault ${res.entry.vaultKey} (${res.entry.name}) -> ${res.entry.path}`);
      }
      return;
    }
    if (sub === "unregister") {
      const pos = positionalArgs(rest, new Set());
      const target = pos[0];
      if (!target) throw new Error("Usage: qbase vault unregister <vaultKey|path> [--json]");
      const res = await unregisterVault(target, cwd);
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.removed ? `Unregistered vault ${res.path ?? target}.` : `Vault not found in registry (${target}).`);
      }
      return;
    }
    throw new Error(`Unknown vault subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "init") {
    const rest = argv.slice(1);
    const pos = positionalArgs(rest, new Set(["--name"]));
    const targetDir = pos[0] ?? ".";
    const name = getFlagValue(rest, "--name");
    const skipGit = hasFlag(rest, "--skip-git");
    const skipBackup = hasFlag(rest, "--skip-backup");
    const result = await runInit(targetDir, {
      ...(name ? { name } : {}),
      skipGit,
      skipBackup,
    });
    await tryTouchVaultRegistry(result.root);
    if (hasFlag(rest, "--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Initialized qbase vault at ${result.root}`);
      console.log(
        `Created ${result.createdFiles.length} file(s); gitInitialized=${result.gitInitialized}${result.initialCommit ? `; initialCommit=${result.initialCommit}` : ""}`,
      );
      if (result.defaultBackupDir) {
        console.log(`Default local backup bound: ${result.defaultBackupDir}`);
      }
    }
    reportBackups(result.backups ?? [], hasFlag(rest, "--json"));
    return;
  }

  if (cmd === "snapshot") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === "status") {
      const result = await runViaDaemonOrLocal(cwd, "snapshot.status", {}, false, () => runSnapshotStatus(cwd));
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.clean) {
        console.log("Working tree is clean (no unsaved changes).");
      } else {
        console.log(`Unsaved changes (${result.entries.length}):`);
        for (const e of result.entries) {
          console.log(`  ${e.status}\t${e.path}`);
        }
      }
      return;
    }
    if (sub === "save") {
      const message = getFlagValue(rest, "-m") ?? getFlagValue(rest, "--message");
      const skipBackup = hasFlag(rest, "--skip-backup");
      const autoIngest = hasFlag(rest, "--auto-ingest");
      const allowBinary = hasFlag(rest, "--allow-binary");
      const result = await runViaDaemonOrLocal(
        cwd,
        "snapshot.save",
        {
          ...(message ? { message } : {}),
          skipBackup,
          autoIngest,
          allowBinary,
        },
        true,
        () =>
          runSnapshotSave(cwd, {
            ...(message ? { message } : {}),
            skipBackup,
            autoIngest,
            allowBinary,
          }),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (!result.created) {
          console.log("No changes to snapshot.");
        } else {
          console.log(`Saved snapshot ${result.commit} (${result.changedFiles} file(s)): ${result.message}`);
        }
      }
      reportBackups(result.backups, hasFlag(rest, "--json"));
      return;
    }
    if (sub === "log") {
      const rawLimit = getFlagValue(rest, "--limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const entries = await runViaDaemonOrLocal(
        cwd,
        "snapshot.log",
        parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {},
        false,
        () =>
          runSnapshotLog(
            cwd,
            parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : undefined,
          ),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(entries, null, 2));
      } else if (entries.length === 0) {
        console.log("No snapshots yet.");
      } else {
        for (const e of entries) {
          console.log(`${e.commit}\t${e.date}\t${e.message}`);
        }
      }
      return;
    }
    if (sub === "restore") {
      const pos = positionalArgs(rest, new Set());
      const rev = pos[0];
      const file = pos[1];
      if (!rev || !file) throw new Error("Usage: qbase snapshot restore <rev> <file> [--json]");
      const result = await runViaDaemonOrLocal(cwd, "snapshot.restore", { revision: rev, file }, true, () =>
        runSnapshotRestore(cwd, rev, file),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Restored ${result.file} from snapshot ${result.revision}. Review diff and run \`qbase snapshot save\` to record.`);
      }
      return;
    }
    throw new Error(`Unknown snapshot subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "backup") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === "add") {
      const pos = positionalArgs(rest, new Set(["--name"]));
      const targetDir = pos[0];
      if (!targetDir) throw new Error("Usage: qbase backup add <dir> [--name <label>] [--manual-only] [--json]");
      const name = getFlagValue(rest, "--name");
      const autoOnSnapshot = !hasFlag(rest, "--manual-only");
      const target = await runViaDaemonOrLocal(
        cwd,
        "backup.add",
        { targetDir, ...(name ? { name } : {}), autoOnSnapshot },
        true,
        () =>
          runBackupAdd(cwd, targetDir, {
            ...(name ? { name } : {}),
            autoOnSnapshot,
          }),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(target, null, 2));
      } else {
        console.log(`Bound backup target "${target.name}" -> ${target.path} (autoOnSnapshot=${target.autoOnSnapshot})`);
      }
      return;
    }
    if (sub === "list") {
      const items = await runViaDaemonOrLocal(cwd, "backup.list", {}, false, () => runBackupList(cwd));
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(items, null, 2));
      } else if (items.length === 0) {
        console.log("No local backup targets configured.");
      } else {
        for (const item of items) {
          console.log(
            `${item.name}\t${item.online ? "online" : "offline"}\tauto=${item.autoOnSnapshot}\t${item.path}`,
          );
        }
      }
      return;
    }
    if (sub === "remove") {
      const pos = positionalArgs(rest, new Set());
      const name = pos[0];
      if (!name) throw new Error("Usage: qbase backup remove <name>");
      const removed = await runViaDaemonOrLocal(cwd, "backup.remove", { name }, true, () => runBackupRemove(cwd, name));
      console.log(removed ? `Removed backup target "${name}" (files on disk kept).` : `Backup target "${name}" not found.`);
      return;
    }
    if (sub === "sync") {
      const targetName = getFlagValue(rest, "--target");
      const results = await runViaDaemonOrLocal(
        cwd,
        "backup.sync",
        targetName ? { targetName } : {},
        true,
        () => runBackupSync(cwd, targetName ? { targetName } : undefined),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(results, null, 2));
      } else if (results.length === 0) {
        console.log("No matching backup targets to sync.");
      }
      reportBackups(results, hasFlag(rest, "--json"));
      return;
    }
    throw new Error(`Unknown backup subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "asset") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === "add") {
      const pos = positionalArgs(rest, new Set(["--from"]));
      const sourceFile = pos[0];
      if (!sourceFile) throw new Error("Usage: qbase asset add <file> [--from <markdown>] [--json]");
      const fromMarkdown = getFlagValue(rest, "--from");
      const result = await runViaDaemonOrLocal(
        cwd,
        "asset.add",
        { file: sourceFile, ...(fromMarkdown ? { fromMarkdown } : {}) },
        true,
        () => runAssetAdd(cwd, sourceFile, fromMarkdown ? { fromMarkdown } : undefined),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`${result.assetId}\t${result.markdownPath}`);
      }
      return;
    }
    if (sub === "path") {
      const pos = positionalArgs(rest, new Set(["--from"]));
      const assetId = pos[0];
      if (!assetId) throw new Error("Usage: qbase asset path <assetId> [--from <markdown>]");
      const fromMarkdown = getFlagValue(rest, "--from");
      const resolved = await runViaDaemonOrLocal(
        cwd,
        "asset.path",
        { assetId, ...(fromMarkdown ? { fromMarkdown } : {}) },
        false,
        () => runAssetPath(cwd, assetId, fromMarkdown ? { fromMarkdown } : undefined),
      );
      console.log(resolved);
      return;
    }
    if (sub === "ingest") {
      const dryRun = hasFlag(rest, "--dry-run");
      const result = await runViaDaemonOrLocal(cwd, "asset.ingest", { dryRun }, !dryRun, () =>
        runAssetIngest(cwd, { dryRun }),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `${dryRun ? "[dry-run] " : ""}Ingested ${result.ingestedCount} unmanaged attachment link(s).`,
        );
        for (const c of result.changes) {
          console.log(`  ${c.markdownPath}: ${c.oldTarget} -> ${c.newTarget} (${c.assetId})`);
        }
        if (result.removedSourceFiles.length > 0) {
          console.log(
            `${dryRun ? "[dry-run] Would remove" : "Removed"} ${result.removedSourceFiles.length} original unmanaged file(s):`,
          );
          for (const f of result.removedSourceFiles) {
            console.log(`  - ${f}`);
          }
        }
      }
      return;
    }
    if (sub === "checkout") {
      const pos = positionalArgs(rest, new Set());
      const assetId = pos[0];
      if (!assetId) throw new Error("Usage: qbase asset checkout <assetId> [--json]");
      const session = await runViaDaemonOrLocal(cwd, "asset.checkout", { assetId }, true, () =>
        runAssetCheckout(cwd, assetId),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(session, null, 2));
      } else {
        console.log(`Checked out ${session.assetId} -> ${session.editPath}`);
        console.log(`Session ID: ${session.sessionId} (run \`qbase asset commit ${session.sessionId}\` when done)`);
      }
      return;
    }
    if (sub === "commit") {
      const pos = positionalArgs(rest, new Set());
      const sessionId = pos[0];
      if (!sessionId) throw new Error("Usage: qbase asset commit <sessionId> [--json]");
      assertSessionId(sessionId);
      const result = await runViaDaemonOrLocal(cwd, "asset.commit", { sessionId }, true, () =>
        runAssetCommit(cwd, sessionId),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else if (!result.changed) {
        console.log(`No byte changes for ${result.assetId}; cleaned up session ${result.sessionId}.`);
      } else {
        console.log(`Committed ${result.assetId} -> ${result.newBlobRelPath}`);
        console.log(`Updated ${result.updatedMarkdownFiles.length} markdown file(s).`);
      }
      return;
    }
    throw new Error(`Unknown asset subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "workspace") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === "init") {
      const pos = positionalArgs(rest, new Set(["--root", "--project"]));
      const slug = pos[0];
      if (!slug) throw new Error("Usage: qbase workspace init <slug> [--root <dir>] [--project <rel>] [--json]");
      const rootDir = getFlagValue(rest, "--root");
      const project = getFlagValue(rest, "--project");
      const result = await runViaDaemonOrLocal(
        cwd,
        "workspace.init",
        { slug, ...(rootDir ? { rootDir } : {}), ...(project ? { project } : {}) },
        true,
        () =>
          runWorkspaceInit(cwd, slug, {
            ...(rootDir ? { rootDir } : {}),
            ...(project ? { project } : {}),
          }),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `${result.createdDir ? "Created" : "Bound"} external workspace ${result.record.workspaceId} -> ${result.absPath}`,
        );
        console.log(`Ledger path: ${result.record.devicePath}`);
      }
      return;
    }
    if (sub === "list") {
      const items = await runViaDaemonOrLocal(cwd, "workspace.list", {}, false, () => runWorkspaceList(cwd));
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(items, null, 2));
      } else if (items.length === 0) {
        console.log("No external workspaces registered.");
      } else {
        for (const ws of items) {
          console.log(`${ws.workspaceId}\t${ws.status}\t${ws.devicePath}${ws.project ? `\t(${ws.project})` : ""}`);
        }
      }
      return;
    }
    if (sub === "archive") {
      const pos = positionalArgs(rest, new Set());
      const slug = pos[0];
      if (!slug) throw new Error("Usage: qbase workspace archive <slug> [--json]");
      const record = await runViaDaemonOrLocal(cwd, "workspace.archive", { slugOrId: slug }, true, () =>
        runWorkspaceArchive(cwd, slug),
      );
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(record, null, 2));
      } else {
        console.log(`Archived workspace ${record.workspaceId} (external directory kept on disk).`);
      }
      return;
    }
    throw new Error(`Unknown workspace subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "eject") {
    const rest = argv.slice(1);
    const pos = positionalArgs(rest, new Set());
    const outDir = pos[0];
    if (!outDir) throw new Error("Usage: qbase eject <out-dir> [--json]");
    const result = await runViaDaemonOrLocal(cwd, "eject", { outDir }, true, () => runEject(cwd, outDir));
    if (hasFlag(rest, "--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Ejected readable snapshot to ${result.outDir} (${result.exportedFiles} file(s), ${result.exportedAssets} asset(s), ${result.rewrittenLinks} rewritten link(s)).`,
      );
    }
    return;
  }

  if (cmd === "check") {
    const rest = argv.slice(1);
    const fix = hasFlag(rest, "--fix");
    const cleanJunk = hasFlag(rest, "--clean-junk");
    const result = await runViaDaemonOrLocal(cwd, "check", { fix, cleanJunk }, fix || cleanJunk, () =>
      runCheck(cwd, { fix, cleanJunk }),
    );
    if (hasFlag(rest, "--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.fixedLinks.length > 0) {
        console.log(`Fixed ${result.fixedLinks.length} broken asset link(s):`);
        for (const f of result.fixedLinks) {
          console.log(`  ${f.markdownPath}: ${f.oldTarget} -> ${f.newTarget}`);
        }
      }
      if (result.cleanedJunkFiles.length > 0) {
        console.log(`Cleaned ${result.cleanedJunkFiles.length} OS junk file(s) (.DS_Store / Thumbs.db / etc.):`);
        for (const j of result.cleanedJunkFiles) {
          console.log(`  - ${j}`);
        }
      }
      const { report } = result;
      console.log(
        `check ${report.ok ? "OK" : "ISSUES"}: missingBlobs=${report.missingBlobs.length}, orphanBlobs=${report.orphanBlobs.length}, brokenBlobLinks=${report.brokenBlobLinks.length}, unmanagedAttachments=${report.unmanagedAttachments.length}${result.systemJunkFiles.length > 0 ? `, osJunk=${result.systemJunkFiles.length} (run --clean-junk)` : ""}`,
      );
      for (const b of report.missingBlobs) console.log(`  [missing-blob] ${b}`);
      for (const o of report.orphanBlobs) console.log(`  [orphan-blob] ${o}`);
      for (const l of report.brokenBlobLinks) {
        console.log(`  [broken-link] ${l.markdownPath}: ${l.rawTarget} (expected ${l.expectedTarget})`);
      }
      for (const u of report.unmanagedAttachments) {
        console.log(`  [unmanaged] ${u.markdownPath}: ${u.rawTarget} -> ${u.resolvedPath}`);
      }
    }
    if (!result.report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err: unknown) => {
  const cmd = process.argv[2];
  // Portable update refusal must leave the host untouched.
  if (!(err instanceof PortableInstallUnsupportedError)) {
    const component = cmd === "update" ? "cli.update" : cmd === "gui" ? "cli.gui" : "cli.main";
    diagnostic(component, "failed", "ERROR", {
      code: err instanceof DaemonOutcomeUnknownError ? "OUTCOME_UNKNOWN" : failureCode(err),
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error(`qbase error: ${err instanceof DaemonOutcomeUnknownError ? "OUTCOME_UNKNOWN: " : ""}${message}`);
  process.exitCode = 1;
});
