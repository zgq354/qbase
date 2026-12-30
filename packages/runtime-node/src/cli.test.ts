import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  inspectBackupStats,
  launchDirectoryOpener,
  resolveDefaultBackupDir,
  runBackupAdd,
  runBackupList,
  runBackupRemove,
  runBackupSync,
} from "./vault/backup.js";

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
  runAssetCheckout,
  runAssetCommit,
  runEject,
  runWorkspaceArchive,
  runWorkspaceInit,
  runWorkspaceList,
} from "./vault/extended-commands.js";

const execFileAsync = promisify(execFile);

test("help presents qbase ui and gui as supported commands", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.js"), "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes("qbase skill update [--target <name> | --all] [--json]"));
  assert.match(result.stdout, /qbase gui install \| update \| status \[--json\](?! \(experimental\))/);
  assert.match(result.stdout, /qbase ui \[--no-open\] \[--read-only\](?! \(experimental\))/);
});

test("end-to-end qbase init, read-only asset add, moved-file check --fix, and asset ingest", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "qbase-e2e-"));
  try {
    const initRes = await runInit(workDir, { name: "test-vault", skipGit: true });
    assert.ok(initRes.createdFiles.includes(".qbase/config.yaml"));
    assert.ok(initRes.createdFiles.includes("AGENTS.md"));
    assert.ok(initRes.createdFiles.includes("CLAUDE.md"));

    // 1. Add a binary asset and verify read-only permission (0o444) & idempotency
    const sampleImg = join(workDir, "scratch-pic.png");
    await writeFile(sampleImg, Buffer.from("fake-png-bytes-123456"));

    const notePath = join(workDir, "daily/2026-12-13.md");
    await writeFile(notePath, "# Today\n", "utf8");

    const added = await runAssetAdd(workDir, sampleImg, { fromMarkdown: "daily/2026-12-13.md" });
    assert.equal(added.created, true);
    assert.ok(added.markdownPath.startsWith("../assets/blobs/"));

    const blobStat = await stat(join(workDir, added.blobPath));
    assert.equal(blobStat.mode & 0o222, 0, "blob file must be read-only");

    const addedAgain = await runAssetAdd(workDir, sampleImg);
    assert.equal(addedAgain.created, false);
    assert.equal(addedAgain.assetId, added.assetId);

    const resolvedFromDeep = await runAssetPath(workDir, added.assetId, {
      fromMarkdown: "projects/demo/sub/doc.md",
    });
    assert.ok(resolvedFromDeep.startsWith("../../../assets/blobs/"));

    // 2. Simulate moving markdown to a deeper folder -> check catches broken relative link -> check --fix repairs it
    await mkdir(join(workDir, "projects/demo/sub"), { recursive: true });
    const movedNote = join(workDir, "projects/demo/sub/moved.md");
    await writeFile(movedNote, `Moved image: ![pic](${added.markdownPath})\n`, "utf8");

    const brokenCheck = await runCheck(workDir);
    assert.equal(brokenCheck.report.ok, false);
    assert.equal(brokenCheck.report.brokenBlobLinks.length, 1);

    const fixedCheck = await runCheck(workDir, { fix: true });
    assert.equal(fixedCheck.fixedLinks.length, 1);
    assert.equal(fixedCheck.report.ok, true);
    const repairedText = await readFile(movedNote, "utf8");
    assert.ok(repairedText.includes("../../../assets/blobs/"));

    // 3. Simulate pasting an unmanaged image into Obsidian -> check flags it -> asset ingest normalizes it
    const pastedImg = join(workDir, "daily/pasted.png");
    await writeFile(pastedImg, Buffer.from("pasted-image-bytes-999"));
    await writeFile(notePath, "Pasted: ![pasted](pasted.png)\n", "utf8");

    const beforeIngest = await runCheck(workDir);
    assert.equal(beforeIngest.report.ok, false);
    assert.equal(beforeIngest.report.unmanagedAttachments.length, 1);

    const dryRunRes = await runAssetIngest(workDir, { dryRun: true });
    assert.equal(dryRunRes.ingestedCount, 1);
    assert.deepEqual(dryRunRes.removedSourceFiles, ["daily/pasted.png"]);
    await stat(pastedImg); // dry-run must NOT delete the original file

    const ingestRes = await runAssetIngest(workDir);
    assert.equal(ingestRes.ingestedCount, 1);
    assert.deepEqual(ingestRes.removedSourceFiles, ["daily/pasted.png"]);
    await assert.rejects(() => stat(pastedImg), /ENOENT/); // real ingest deletes the original unmanaged file

    const afterIngest = await runCheck(workDir);
    assert.equal(afterIngest.report.ok, true);
    const updatedDaily = await readFile(notePath, "utf8");
    assert.ok(updatedDaily.includes("../assets/blobs/"));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("qbase init creates initial git snapshot and snapshot save/log/restore works safely", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "qbase-snap-"));
  try {
    const initRes = await runInit(workDir, { name: "snap-vault", skipBackup: true });
    assert.equal(initRes.gitInitialized, true);
    assert.ok(initRes.initialCommit && initRes.initialCommit.length >= 7);
    assert.ok(initRes.createdFiles.includes("wiki/index.md"));
    assert.ok(initRes.createdFiles.includes("wiki/log.md"));

    const statusClean = await runSnapshotStatus(workDir);
    assert.equal(statusClean.clean, true);

    // Local editor/client noise like .obsidian/ and OS junk (.DS_Store, Thumbs.db) stay ignored.
    await mkdir(join(workDir, ".obsidian"), { recursive: true });
    await writeFile(join(workDir, ".obsidian/workspace.json"), '{"main":{}}\n', "utf8");
    await writeFile(join(workDir, ".DS_Store"), Buffer.from([0x00, 0x00, 0x00, 0x01]));
    await writeFile(join(workDir, "wiki/Thumbs.db"), Buffer.from([0x00, 0x02]));
    const statusAfterObsidian = await runSnapshotStatus(workDir);
    assert.equal(statusAfterObsidian.clean, true);

    // qbase check reports OS junk without failing ok, and --clean-junk removes them on demand.
    const checkWithJunk = await runCheck(workDir);
    assert.equal(checkWithJunk.report.ok, true);
    assert.deepEqual(checkWithJunk.systemJunkFiles, [".DS_Store", "wiki/Thumbs.db"]);
    const cleaned = await runCheck(workDir, { cleanJunk: true });
    assert.deepEqual(cleaned.cleanedJunkFiles, [".DS_Store", "wiki/Thumbs.db"]);
    assert.deepEqual(cleaned.systemJunkFiles, []);
    await assert.rejects(() => stat(join(workDir, ".DS_Store")));

    const notePath = join(workDir, "wiki/topic.md");
    await writeFile(notePath, "# Topic v1\n", "utf8");
    const statusDirty = await runSnapshotStatus(workDir);
    assert.equal(statusDirty.clean, false);

    const snap1 = await runSnapshotSave(workDir, { message: "add topic v1" });
    assert.equal(snap1.created, true);
    const commit1 = snap1.commit;
    assert.ok(commit1);

    await writeFile(notePath, "# Topic v2 (mistake)\n", "utf8");
    const snap2 = await runSnapshotSave(workDir, { message: "overwrite topic" });
    assert.equal(snap2.created, true);

    const logs = await runSnapshotLog(workDir, { limit: 5 });
    assert.equal(logs.length, 3);
    assert.equal(logs[0]?.message, "overwrite topic");

    await runSnapshotRestore(workDir, commit1, "wiki/topic.md");
    const restored = await readFile(notePath, "utf8");
    assert.equal(restored, "# Topic v1\n");

    await assert.rejects(
      () => runSnapshotRestore(workDir, commit1, ".qbase/data/assets/index.yaml"),
      /Refusing to restore structured index/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("local snapshots isolate identity, signing, hooks, environment and transport", async (context) => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-isolation-"));
  context.after(() => rm(sandbox, { recursive: true, force: true }));
  const vault = join(sandbox, "vault");
  const mirror = join(sandbox, "backup", "repo.git");
  await runInit(vault, { skipBackup: true });
  await runBackupAdd(vault, join(sandbox, "backup"));
  await runBackupSync(vault);
  const config = join(vault, ".git", "config");
  const original = await readFile(config, "utf8");
  const local = `${original}\n[user]\n name = other\n[commit]\n gpgSign = true\n[remote "origin"]\n url = https://example.invalid/repo\n`;
  await writeFile(config, local);
  for (const [dir, hook] of [[join(vault, ".git"), "pre-commit"], [mirror, "pre-receive"]] as const) {
    await mkdir(join(dir, "hooks"), { recursive: true });
    await writeFile(join(dir, "hooks", hook), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  await writeFile(join(sandbox, ".gitconfig"), "[invalid");
  await writeFile(join(vault, "note.md"), "local");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.js"), "snapshot", "save", "--json"], {
    cwd: vault, encoding: "utf8", env: { ...process.env, HOME: sandbox, GIT_DIR: mirror,
      GIT_AUTHOR_NAME: "other", GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_COUNT: "invalid" },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).backups[0].status, "synced");
  assert.equal((await execFileAsync("git", ["log", "-1", "--format=%an:%ae:%cn:%ce"], { cwd: mirror })).stdout.trim(),
    "qbase:qbase@local:qbase:qbase@local");
  assert.equal(await readFile(config, "utf8"), local);
  for (const setting of ['[url "file:///elsewhere"]\n insteadOf = /', '[filter "custom"]\n clean = false', '[include]\n path = other']) {
    await writeFile(config, `${local}${setting}\n`);
    await assert.rejects(runSnapshotStatus(vault), /Unsupported local Git config/);
  }
  await writeFile(config, local);
  await writeFile(join(mirror, "config"), "[include]\n path = other\n");
  assert.equal((await runBackupSync(vault))[0]?.status, "failed");
});

test("failed mirror pushes report failure without losing the local snapshot, then retry", async (context) => {
  const sandbox = await mkdtemp(join(await realpath(tmpdir()), "qbase-push-"));
  context.after(() => rm(sandbox, { recursive: true, force: true }));
  const vault = join(sandbox, "vault");
  await mkdir(vault);
  const data = join(sandbox, "data");
  const mirror = join(data, "backups", basename(resolveDefaultBackupDir("vault", vault)), "repo.git");
  await execFileAsync("git", ["init", "--bare", "-b", "main", mirror]);
  const lock = join(mirror, "refs", "heads", "main.lock");
  await writeFile(lock, "busy");
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.js"), ...args], {
    cwd: vault,
    env: { ...process.env, QBASE_DATA_HOME: data },
    encoding: "utf8",
  });
  const init = cli("init", "--json");
  assert.equal(init.status, 1, init.stdout);
  const initialized = JSON.parse(init.stdout);
  assert.equal(join(initialized.defaultBackupDir, "repo.git"), mirror);
  assert.equal(initialized.backups[0].status, "failed");
  assert.ok(initialized.initialCommit);
  await writeFile(join(vault, "note.md"), "saved locally");
  const save = cli("snapshot", "save", "--json");
  assert.equal(save.status, 1);
  const snapshot = JSON.parse(save.stdout);
  assert.equal(snapshot.created, true);
  assert.equal(snapshot.backups[0].status, "failed");
  const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: vault })).stdout.trim();
  assert.ok(head.startsWith(snapshot.commit));
  const sync = cli("backup", "sync", "--json");
  assert.equal(sync.status, 1);
  const [target] = JSON.parse(sync.stdout);
  assert.equal(target.status, "failed");
  assert.equal(target.gitPushed, false);
  assert.match(target.error, /push/i);
  const retry = cli("snapshot", "save");
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /failed.*backup sync/i);
  await rm(lock);
  await assert.rejects(execFileAsync("git", ["rev-parse", "--verify", "HEAD"], { cwd: mirror }));
  assert.equal((await runBackupSync(vault))[0]?.status, "synced");
  assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: mirror })).stdout.trim(), head);
});

test("backup distinguishes an unborn branch, a missing repository and target failures", async (context) => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-targets-"));
  context.after(() => rm(sandbox, { recursive: true, force: true }));
  const vault = join(sandbox, "vault");
  await runInit(vault, { skipGit: true });
  const broken = join(sandbox, "broken");
  const original = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = sandbox;
  context.after(() => {
    if (original === undefined) delete process.env.QBASE_DATA_HOME;
    else process.env.QBASE_DATA_HOME = original;
  });
  await runBackupAdd(vault, broken, { name: "/private/财务标题.md Bearer\tsecret\x1b[31m" });
  assert.equal((await runBackupSync(vault))[0]?.status, "failed");
  const log = await readFile(join(sandbox, "runtime", "logs", "daemon.log"), "utf8");
  assert.match(log, /sync_failed target_kind=custom code=\w+/);
  assert.doesNotMatch(log, /private|财务标题|Bearer|secret|31m/);
  await execFileAsync("git", ["init", "-b", "main"], { cwd: vault });
  assert.equal((await runBackupSync(vault))[0]?.status, "no-commits");
  const manifest = JSON.parse(await readFile(join(broken, "backup-manifest.json"), "utf8"));
  assert.equal(manifest.latest_commit, null);
  await runInit(vault, { skipBackup: true });
  await runBackupAdd(vault, join(sandbox, "healthy"));
  const image = join(sandbox, "image.png");
  await writeFile(image, "sample");
  await runAssetAdd(vault, image);
  await writeFile(join(broken, "assets"), "not a directory");
  const [failed, healthy] = await runBackupSync(vault);
  assert.equal(failed?.status, "failed");
  assert.equal(failed.gitPushed, false); // Reject invalid target components before push.
  assert.equal(healthy?.status, "synced");
  assert.equal(healthy.blobsCopied, 1);
});

test("default local-data backup, custom bound backup, offline skip, and bare repo restore", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-backup-"));
  const prevDataHome = process.env.QBASE_DATA_HOME;
  process.env.QBASE_DATA_HOME = join(sandbox, "local-data");
  try {
    const vaultDir = join(sandbox, "my-vault");
    const extraBackup = join(sandbox, "external-drive", "qbase-bak");
    await mkdir(join(sandbox, "external-drive"), { recursive: true });

    const initRes = await runInit(vaultDir, { name: "my-vault" });
    assert.ok(initRes.defaultBackupDir);
    assert.ok(initRes.defaultBackupDir.startsWith(join(sandbox, "local-data", "backups")));
    await stat(join(initRes.defaultBackupDir, "repo.git", "HEAD"));

    // Bind extra local dir + an offline target whose parent does not exist
    await runBackupAdd(vaultDir, extraBackup, { name: "usb" });
    await runBackupAdd(vaultDir, join(sandbox, "unmounted-volume", "qbase-bak"), { name: "offline-usb" });

    const targets = await runBackupList(vaultDir);
    assert.equal(targets.length, 3);
    assert.equal(targets.find((t) => t.name === "offline-usb")?.online, false);

    // Add a binary asset and a note, then save snapshot -> auto-syncs default + usb, gracefully skips offline-usb
    const initialDefaultStats = (await runBackupList(vaultDir)).find((t) => t.name === "local-default")?.stats;
    assert.ok(initialDefaultStats?.initialized);
    const initialDocs = initialDefaultStats.noteFileCount!;
    // Tracked metadata (.gitignore, .qbase/config.yaml, .qbase/data/assets/*) must not be counted as documents
    const rawTracked = (await execFileAsync("git", ["-C", vaultDir, "ls-files"])).stdout.trim().split("\n").filter(Boolean);
    const hiddenTracked = rawTracked.filter((p) => p.split("/").some((s) => s.startsWith(".")));
    assert.ok(hiddenTracked.length >= 4);
    assert.equal(initialDocs, rawTracked.length - hiddenTracked.length);

    const sampleImg = join(sandbox, "chart.png");
    await writeFile(sampleImg, Buffer.from("backup-blob-bytes-777"));
    const added = await runAssetAdd(vaultDir, sampleImg, { fromMarkdown: "wiki/chart.md" });
    await writeFile(join(vaultDir, "wiki/chart.md"), `![chart](${added.markdownPath})\n`, "utf8");
    await writeFile(join(vaultDir, ".extra-meta"), "metadata-only\n", "utf8");

    const snap = await runSnapshotSave(vaultDir, { message: "add chart note" });
    assert.equal(snap.created, true);
    assert.equal(snap.backups.length, 3);
    assert.equal(snap.backups.find((b) => b.name === "local-default")?.blobsCopied, 1);
    assert.equal(snap.backups.find((b) => b.name === "usb")?.blobsCopied, 1);
    assert.equal(snap.backups.find((b) => b.name === "offline-usb")?.status, "offline");

    // Re-running sync skips already-copied blobs
    const secondSync = await runBackupSync(vaultDir, { targetName: "usb" });
    assert.equal(secondSync[0]?.blobsCopied, 0);
    assert.equal(secondSync[0]?.blobsSkipped, 1);

    const listedAfter = await runBackupList(vaultDir);
    const usbTarget = listedAfter.find((t) => t.name === "usb");
    assert.ok(usbTarget?.stats);
    assert.equal(usbTarget.stats.initialized, true);
    assert.equal(usbTarget.stats.truncated, undefined);
    assert.ok((usbTarget.stats.totalBytes ?? 0) > 0);
    assert.ok((usbTarget.stats.repoBytes ?? 0) > 0);
    assert.equal(usbTarget.stats.blobCount, 1);
    assert.ok((usbTarget.stats.blobBytes ?? 0) > 0);
    assert.ok((usbTarget.stats.snapshotCount ?? 0) >= 2);
    assert.equal(usbTarget.stats.noteFileCount, initialDocs + 1);
    assert.ok(typeof usbTarget.stats.lastBackupAt === "string");
    assert.equal(listedAfter.find((t) => t.name === "offline-usb")?.stats, undefined);

    // Bounded walk marks truncated scans explicitly instead of publishing partial sums as exact totals
    const truncatedStats = await inspectBackupStats(extraBackup, "assets/blobs", 2);
    assert.ok(truncatedStats);
    assert.equal(truncatedStats.initialized, true);
    assert.equal(truncatedStats.truncated, true);
    assert.equal(truncatedStats.totalBytes, null);
    assert.equal(truncatedStats.repoBytes, null);
    assert.equal(truncatedStats.snapshotCount, null);
    assert.equal(truncatedStats.noteFileCount, null);
    assert.equal(truncatedStats.lastBackupAt, usbTarget.stats.lastBackupAt);

    // Symlinked ancestor inside backup target must be rejected instead of traversing outside directory
    const outsideDir = join(sandbox, "outside-secret");
    await mkdir(join(outsideDir, "blobs"), { recursive: true });
    await writeFile(join(outsideDir, "blobs", "secret.bin"), Buffer.from("outside-bytes"));
    const linkedBackup = join(sandbox, "linked-backup");
    await mkdir(join(linkedBackup, "repo.git"), { recursive: true });
    await writeFile(join(linkedBackup, "repo.git", "HEAD"), "ref: refs/heads/main\n");
    await symlink(outsideDir, join(linkedBackup, "assets"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(await inspectBackupStats(linkedBackup, "assets/blobs"), undefined);
    assert.equal(await inspectBackupStats(extraBackup, "../outside-secret"), undefined);

    // Missing directory opener propagates launch failure instead of falsely reporting success
    await assert.rejects(launchDirectoryOpener(extraBackup, "qbase-nonexistent-opener-binary-xyz"));

    // Unreadable subdirectory inside backup marks stats incomplete instead of returning partial sums
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const lockedSub = join(extraBackup, "assets/blobs", "locked-sub");
      await mkdir(lockedSub, { recursive: true });
      await chmod(lockedSub, 0o000);
      try {
        const failedStats = await inspectBackupStats(extraBackup, "assets/blobs");
        assert.ok(failedStats);
        assert.equal(failedStats.initialized, true);
        assert.equal(failedStats.truncated, true);
        assert.equal(failedStats.totalBytes, null);
        assert.equal(failedStats.blobBytes, null);
        assert.equal(failedStats.blobCount, null);
        assert.equal(failedStats.lastBackupAt, usbTarget.stats.lastBackupAt);
      } finally {
        await chmod(lockedSub, 0o700);
        await rm(lockedSub, { recursive: true, force: true });
      }
    }

    // Verify bare repo restore via git clone + blob existence
    const restoredDir = join(sandbox, "restored");
    await execFileAsync("git", ["clone", join(extraBackup, "repo.git"), restoredDir]);
    const restoredNote = await readFile(join(restoredDir, "wiki/chart.md"), "utf8");
    assert.ok(restoredNote.includes(added.markdownPath));
    await stat(join(extraBackup, added.blobPath));

    const removed = await runBackupRemove(vaultDir, "offline-usb");
    assert.equal(removed, true);
  } finally {
    if (prevDataHome === undefined) {
      delete process.env.QBASE_DATA_HOME;
    } else {
      process.env.QBASE_DATA_HOME = prevDataHome;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("init retries after --skip-git commit only the unchanged scaffold", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "qbase-retry-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "photo.png"), Buffer.from([137, 80, 78, 71, 0]));
  await runInit(cwd, { skipGit: true, layout: "standard" });
  await writeFile(join(cwd, "wiki/README.md"), Buffer.from([0, 1, 2]));
  const retry = await runInit(cwd, { skipBackup: true, layout: "standard" });
  assert.deepEqual(retry.createdFiles, []);
  assert.ok(retry.initialCommit);
  const tracked = (await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd })).stdout.split("\n");
  for (const path of [".gitignore", ".qbase/config.yaml", "AGENTS.md", "CLAUDE.md", "README.md", "wiki/index.md"]) {
    assert.ok(tracked.includes(path), path);
  }
  assert.ok(!tracked.includes("photo.png") && !tracked.includes("wiki/README.md"));
  assert.equal((await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd })).stdout, "");
});

test("init on populated folders excludes pre-existing attachments from history", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "qbase-populated-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "photo.png"), Buffer.from([137, 80, 78, 71, 0]));
  await runInit(cwd, { skipBackup: true });
  const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd });
  assert.match(stdout, /config.yaml/);
  assert.doesNotMatch(stdout, /photo.png/);
});

test("asset checkout/commit, workspace lifecycle, and human-readable eject", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "qbase-ext-"));
  try {
    const vaultDir = join(sandbox, "vault");
    const wsRoot = join(sandbox, "workspaces");
    const ejectDir = join(sandbox, "ejected");

    await runInit(vaultDir, { name: "ext-vault", skipBackup: true });

    // 1. Add an asset, reference it in wiki/, then checkout -> edit -> commit
    const srcImg = join(sandbox, "diagram.png");
    await writeFile(srcImg, Buffer.from("diagram-v1-bytes"));
    const added = await runAssetAdd(vaultDir, srcImg, { fromMarkdown: "wiki/arch.md" });
    await writeFile(join(vaultDir, "wiki/arch.md"), `# Arch\n\n![diagram](${added.markdownPath})\n`, "utf8");

    const session = await runAssetCheckout(vaultDir, added.assetId);
    assert.ok(session.sessionId.startsWith("chk_"));
    // A traversal would resolve the session directory to the vault itself.
    const forged = join(vaultDir, "session.json");
    await writeFile(forged, JSON.stringify({ ...session, sessionId: "../../..", editPath: srcImg }));
    await assert.rejects(runAssetCommit(vaultDir, "../../.."), /sessionId/);
    await stat(forged);
    await rm(forged);
    const metadata = join(session.editPath, "..", "session.json");
    await writeFile(metadata, JSON.stringify({ ...session, editPath: srcImg }));
    await assert.rejects(runAssetCommit(vaultDir, session.sessionId), /editPath/);
    assert.equal(await readFile(srcImg, "utf8"), "diagram-v1-bytes");
    await writeFile(metadata, JSON.stringify(session));
    if (process.platform !== "win32") {
      await rm(session.editPath);
      await symlink(srcImg, session.editPath);
      await assert.rejects(runAssetCommit(vaultDir, session.sessionId), /editPath/);
      await rm(session.editPath);
    }
    await writeFile(session.editPath, Buffer.from("diagram-v2-updated-bytes"));

    if (process.platform !== "win32") {
      const outside = join(sandbox, "outside");
      await mkdir(outside);
      for (const path of ["assets/blobs", "assets"]) {
        const dir = join(vaultDir, path);
        await rename(dir, dir + ".saved");
        await symlink(outside, dir);
        await assert.rejects(runAssetCommit(vaultDir, session.sessionId), /Linked/);
        assert.deepEqual(await readdir(outside), []);
        await rm(dir);
        await rename(dir + ".saved", dir);
      }
    }
    const committed = await runAssetCommit(vaultDir, session.sessionId);
    assert.equal(committed.changed, true);
    assert.notEqual(committed.newSha256, committed.oldSha256);
    assert.deepEqual(committed.updatedMarkdownFiles, ["wiki/arch.md"]);

    const updatedMd = await readFile(join(vaultDir, "wiki/arch.md"), "utf8");
    assert.ok(updatedMd.includes(committed.newSha256));
    assert.ok(!updatedMd.includes(committed.oldSha256));
    const newBlobStat = await stat(join(vaultDir, committed.newBlobRelPath));
    assert.equal(newBlobStat.mode & 0o222, 0);

    // 2. External workspace init -> multi-device re-init preserves other devices -> list -> archive
    const ws = await runWorkspaceInit(vaultDir, "demo-app", { rootDir: wsRoot, project: "projects/demo" });
    assert.equal(ws.createdDir, true);
    assert.equal(ws.record.status, "active");
    assert.match(ws.record.workspaceId, /^ws_[0-9a-z]{16}$/);
    await stat(ws.absPath);

    // Simulate a second device binding the same workspace slug without losing the first device's path
    await writeFile(join(vaultDir, ".qbase/local/device.yaml"), "device_id: second-machine\n", "utf8");
    const wsRoot2 = join(sandbox, "workspaces-alt");
    const wsSecond = await runWorkspaceInit(vaultDir, "demo-app", { rootDir: wsRoot2 });
    assert.equal(wsSecond.record.workspaceId, ws.record.workspaceId);
    assert.equal(Object.keys(wsSecond.record.devicePaths ?? {}).length, 2);
    assert.ok(wsSecond.record.devicePaths?.["second-machine"]);

    const listed = await runWorkspaceList(vaultDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.slug, "demo-app");

    const archived = await runWorkspaceArchive(vaultDir, "demo-app");
    assert.equal(archived.status, "archived");

    // 3. Eject readable snapshot without touching source vault
    const ejected = await runEject(vaultDir, ejectDir);
    assert.ok(ejected.exportedFiles >= 5);
    assert.ok(ejected.exportedAssets >= 1);
    assert.equal(ejected.rewrittenLinks, 1);

    const ejectedMd = await readFile(join(ejectDir, "wiki/arch.md"), "utf8");
    assert.ok(ejectedMd.includes("../assets/diagram"));
    assert.ok(!ejectedMd.includes("assets/blobs/"));
    await assert.rejects(() => stat(join(ejectDir, ".qbase")));
    await assert.rejects(() => stat(join(ejectDir, ".git")));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("snapshot save Binary Guard blocks unmanaged binaries, supports --auto-ingest and --allow-binary", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "qbase-guard-"));
  try {
    await runInit(workDir, { name: "guard-vault", skipBackup: true });

    // Drop an unmanaged PNG referenced by a daily note
    await writeFile(join(workDir, "daily/pasted.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await writeFile(join(workDir, "daily/2026-12-13.md"), "# Note\n\n![pasted](pasted.png)\n", "utf8");

    // Default snapshot save must reject the unmanaged binary
    await assert.rejects(
      () => runSnapshotSave(workDir, { message: "should block", skipBackup: true }),
      /Binary Guard blocked/,
    );

    // With autoIngest, PNG is moved into assets/blobs/ and pure-text snapshot succeeds
    const saved = await runSnapshotSave(workDir, {
      message: "ingest and save",
      autoIngest: true,
      skipBackup: true,
    });
    assert.equal(saved.created, true);
    assert.equal(saved.ingestedAttachments, 1);
    await assert.rejects(() => stat(join(workDir, "daily/pasted.png")));

    // A standalone binary with NUL bytes is blocked unless --allow-binary is explicit
    await writeFile(join(workDir, "raw/custom.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await assert.rejects(
      () => runSnapshotSave(workDir, { message: "block nul", skipBackup: true }),
      /Binary Guard blocked/,
    );
    const allowed = await runSnapshotSave(workDir, {
      message: "allow small binary explicitly",
      allowBinary: true,
      skipBackup: true,
    });
    assert.equal(allowed.created, true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("logs reads local tails without starting a service", async t => {
  const home = await mkdtemp(join(tmpdir(), "qbase-log-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logs = async (...args: string[]) => (await execFileAsync(process.execPath,
    [join(import.meta.dirname, "cli.js"), "logs", ...args], { env: { ...process.env, QBASE_DATA_HOME: home } })).stdout.trim();
  const dir = join(home, "runtime", "logs");
  assert.equal(await logs("--path"), dir);
  assert.deepEqual(JSON.parse(await logs("--json")), []);
  assert.deepEqual(await readdir(home), []);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "cli.log"), "first\nsecond\n", { mode: 0o600 });
  await writeFile(join(dir, "shell.log"), "shell\n", { mode: 0o600 });
  await writeFile(join(dir, "ui.log"), "ui\n", { mode: 0o600 });
  assert.deepEqual(JSON.parse(await logs("--json", "--source", "cli", "--lines", "1")), ["second"]);
  assert.equal(await logs("--source", "shell"), "shell");
  assert.equal(await logs("--source", "ui"), "ui");
  assert.equal(JSON.parse(await logs("--json", "--lines", "3")).length, 3);
  await assert.rejects(logs("--source", "../other"));
  for (const n of ["-1", "0", "1.5", "1001"]) await assert.rejects(logs("--lines", n), /1 to 1000/);
  assert.equal(await logs("--lines", "1000", "--source", "shell"), "shell");
});
