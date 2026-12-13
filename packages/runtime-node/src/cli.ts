#!/usr/bin/env node
import { runBackupAdd, runBackupList, runBackupRemove, runBackupSync } from "./backup.js";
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
} from "./commands.js";

function printHelp(): void {
  console.log(`qbase v0 CLI

Usage:
  qbase init [dir] [--name <name>] [--skip-git] [--skip-backup]
  qbase asset add <file> [--from <markdown>] [--json]
  qbase asset path <assetId> [--from <markdown>]
  qbase asset ingest [--dry-run] [--json]
  qbase snapshot status [--json]
  qbase snapshot save [-m "<message>"] [--skip-backup] [--json]
  qbase snapshot log [--limit <n>] [--json]
  qbase snapshot restore <rev> <file> [--json]
  qbase backup add <dir> [--name <label>] [--manual-only] [--json]
  qbase backup list [--json]
  qbase backup remove <name>
  qbase backup sync [--target <name>] [--json]
  qbase check [--fix] [--json]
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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const cwd = process.cwd();

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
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
    return;
  }

  if (cmd === "snapshot") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === "status") {
      const result = await runSnapshotStatus(cwd);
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
      const result = await runSnapshotSave(cwd, {
        ...(message ? { message } : {}),
        skipBackup,
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (!result.created) {
          console.log("No changes to snapshot.");
        } else {
          console.log(`Saved snapshot ${result.commit} (${result.changedFiles} file(s)): ${result.message}`);
        }
        for (const b of result.backups) {
          if (b.status === "offline") {
            console.log(`  [backup:${b.name}] skipped (offline: ${b.path})`);
          } else {
            console.log(
              `  [backup:${b.name}] synced -> ${b.path} (git=${b.gitPushed}, blobs=+${b.blobsCopied}/skip=${b.blobsSkipped})`,
            );
          }
        }
      }
      return;
    }
    if (sub === "log") {
      const rawLimit = getFlagValue(rest, "--limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const entries = await runSnapshotLog(
        cwd,
        parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : undefined,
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
      const result = await runSnapshotRestore(cwd, rev, file);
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
      const target = await runBackupAdd(cwd, targetDir, {
        ...(name ? { name } : {}),
        autoOnSnapshot,
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(target, null, 2));
      } else {
        console.log(`Bound backup target "${target.name}" -> ${target.path} (autoOnSnapshot=${target.autoOnSnapshot})`);
      }
      return;
    }
    if (sub === "list") {
      const items = await runBackupList(cwd);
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
      const removed = await runBackupRemove(cwd, name);
      console.log(removed ? `Removed backup target "${name}" (files on disk kept).` : `Backup target "${name}" not found.`);
      return;
    }
    if (sub === "sync") {
      const targetName = getFlagValue(rest, "--target");
      const results = await runBackupSync(cwd, targetName ? { targetName } : undefined);
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(results, null, 2));
      } else if (results.length === 0) {
        console.log("No matching backup targets to sync.");
      } else {
        for (const b of results) {
          if (b.status === "offline") {
            console.log(`[backup:${b.name}] skipped (offline: ${b.path})`);
          } else {
            console.log(
              `[backup:${b.name}] synced -> ${b.path} (git=${b.gitPushed}, blobs=+${b.blobsCopied}/skip=${b.blobsSkipped})`,
            );
          }
        }
      }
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
      const result = await runAssetAdd(cwd, sourceFile, fromMarkdown ? { fromMarkdown } : undefined);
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
      const resolved = await runAssetPath(cwd, assetId, fromMarkdown ? { fromMarkdown } : undefined);
      console.log(resolved);
      return;
    }
    if (sub === "ingest") {
      const dryRun = hasFlag(rest, "--dry-run");
      const result = await runAssetIngest(cwd, { dryRun });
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
    throw new Error(`Unknown asset subcommand: ${sub ?? "(missing)"}`);
  }

  if (cmd === "check") {
    const rest = argv.slice(1);
    const fix = hasFlag(rest, "--fix");
    const result = await runCheck(cwd, { fix });
    if (hasFlag(rest, "--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.fixedLinks.length > 0) {
        console.log(`Fixed ${result.fixedLinks.length} broken asset link(s):`);
        for (const f of result.fixedLinks) {
          console.log(`  ${f.markdownPath}: ${f.oldTarget} -> ${f.newTarget}`);
        }
      }
      const { report } = result;
      console.log(
        `check ${report.ok ? "OK" : "ISSUES"}: missingBlobs=${report.missingBlobs.length}, orphanBlobs=${report.orphanBlobs.length}, brokenBlobLinks=${report.brokenBlobLinks.length}, unmanagedAttachments=${report.unmanagedAttachments.length}`,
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
  const message = err instanceof Error ? err.message : String(err);
  console.error(`qbase error: ${message}`);
  process.exitCode = 1;
});
