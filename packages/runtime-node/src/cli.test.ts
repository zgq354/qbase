import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
    const initRes = await runInit(workDir, { name: "snap-vault" });
    assert.equal(initRes.gitInitialized, true);
    assert.ok(initRes.initialCommit && initRes.initialCommit.length >= 7);

    const statusClean = await runSnapshotStatus(workDir);
    assert.equal(statusClean.clean, true);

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
