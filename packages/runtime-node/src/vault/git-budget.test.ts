import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, appendFile, mkdir, readFile, unlink, writeFile, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectBareRepo, pushMirror, resetGitTestState, gitTestStats, validateGitRepository, resolveHeadCommit, resolveRefCommit, resolveBundledGitBin } from "./git.js";
import { runInit, runSnapshotSave, runSnapshotStatus, runSnapshotLog } from "./commands.js";
import { runVaultSummary } from "../integrations/vault-summary.js";

const execFile = promisify(execFileCallback);

test("bundled Git prefers a plain embedded runtime and rejects a linked runtime root", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-git-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const release = join(root, "release.test");
  const bin = join(release, "git", "bin");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, process.platform === "win32" ? "git.exe" : "git");
  await writeFile(executable, "git");
  if (process.platform !== "win32") await chmod(executable, 0o755);
  assert.equal(resolveBundledGitBin(release).bin, bin);
  await rm(join(release, "git"), { recursive: true });
  const runtime = join(root, "runtime");
  const hash = "a".repeat(64);
  const shared = join(runtime, `git.${hash}`, "git", "bin");
  await mkdir(shared, { recursive: true });
  const sharedExe = join(shared, process.platform === "win32" ? "git.exe" : "git");
  await writeFile(sharedExe, "git");
  if (process.platform !== "win32") await chmod(sharedExe, 0o755);
  await writeFile(join(release, "release.json"), JSON.stringify({ [`${process.platform}-${process.arch}-git`]: hash }));
  assert.equal(resolveBundledGitBin(release).bin, shared);
  await writeFile(join(release, "release-v2.json"), JSON.stringify({ git: "b".repeat(64) }));
  assert.throws(() => resolveBundledGitBin(release), /hash mismatch/);
  await rm(join(release, "release-v2.json"));
  await rm(runtime, { recursive: true });
  await symlink(join(root, "elsewhere"), runtime, "junction");
  assert.throws(() => resolveBundledGitBin(release));
});

test("config validation caches only exact approved bytes and rejects a changed unsafe config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-git-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFile("git", ["init", "--template=", root]);
  resetGitTestState();
  await validateGitRepository(root);
  const first = gitTestStats().subprocessCount;
  assert.equal(first, 1);
  await validateGitRepository(root);
  assert.equal(gitTestStats().subprocessCount, first);
  await appendFile(join(root, ".git", "config"), "\n[core]\neditor = unsafe\n");
  await assert.rejects(validateGitRepository(root), /Unsupported local Git config/);
  assert.equal(gitTestStats().subprocessCount, first + 1);
});

test("a large regular config is validated by Git without entering the hash cache", async t => {
  const root = await mkdtemp(join(tmpdir(), "qbase-git-large-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFile("git", ["init", "--template=", root]);
  await appendFile(join(root, ".git", "config"), "# bounded cache bypass\n".repeat(5_000));
  resetGitTestState();
  await validateGitRepository(root);
  await validateGitRepository(root);
  assert.equal(gitTestStats().subprocessCount, 2);
});

test("packed refs resolve and an unborn HEAD resolves to null", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qbase-git-ref-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFile("git", ["init", "--template=", root]);
  assert.equal(await resolveHeadCommit(root), null);
  await execFile("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "--allow-empty", "-m", "initial"]);
  const before = await resolveHeadCommit(root);
  await execFile("git", ["-C", root, "pack-refs", "--all", "--prune"]);
  assert.equal(await resolveHeadCommit(root), before);
});

test("unchanged qbase HEAD uses one subprocess on the second full read round", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "qbase-git-budget-e2e-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "vault");
  const mirror = join(base, "mirror.git");
  await runInit(root, { name: "budget-vault", layout: "minimal", skipBackup: true });
  await writeFile(join(root, "note.md"), "first snapshot\n");
  await runSnapshotSave(root, { message: "first snapshot", skipBackup: true });
  await mkdir(mirror);
  await gitInitBare(mirror);
  await pushMirror(root, mirror);

  async function round() {
    const summary = await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } });
    const status = await runSnapshotStatus(root);
    const snapshots = await runSnapshotLog(root);
    const inspected = await inspectBareRepo(mirror);
    assert.ok(inspected);
    return { summary, status, snapshots, inspected };
  }
  resetGitTestState();
  const first = await round();
  const firstCount = gitTestStats().subprocessCount;
  const secondStart = gitTestStats().subprocessCount;
  const second = await round();
  const secondCount = gitTestStats().subprocessCount - secondStart;
  assert.equal(firstCount, 8);
  assert.equal(secondCount, 1);
  assert.ok(secondCount < firstCount);
  assert.equal(second.status.clean, true);
  assert.equal(second.summary.snapshotCount, first.summary.snapshotCount);
  assert.equal(second.inspected.snapshotCount, first.inspected.snapshotCount);

  await writeFile(join(root, "note.md"), "second snapshot\n");
  await runSnapshotSave(root, { message: "second snapshot marker", skipBackup: true });
  await pushMirror(root, mirror);
  const third = await round();
  assert.equal(third.summary.snapshotCount, first.summary.snapshotCount + 1);
  assert.match(third.snapshots[0]?.message ?? "", /second snapshot marker/);
  assert.equal(third.inspected.snapshotCount, first.inspected.snapshotCount + 1);
});

test("shallow and replacement refs bypass the DAG caches", async t => {
  const base = await mkdtemp(join(tmpdir(), "qbase-git-history-shaping-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "vault");
  const mirror = join(base, "mirror.git");
  await runInit(root, { name: "history-shaping-vault", layout: "minimal", skipBackup: true });
  await writeFile(join(root, "one.md"), "first\n");
  await runSnapshotSave(root, { message: "second commit", skipBackup: true });
  await writeFile(join(root, "two.md"), "second\n");
  await runSnapshotSave(root, { message: "third commit", skipBackup: true });
  await mkdir(mirror);
  await gitInitBare(mirror);
  await pushMirror(root, mirror);
  resetGitTestState();
  assert.equal((await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } })).snapshotCount, 3);
  assert.equal((await runSnapshotLog(root)).length, 3);
  assert.equal((await inspectBareRepo(mirror))?.snapshotCount, 3);

  const head = await resolveHeadCommit(root);
  assert.ok(head);
  await writeFile(join(root, ".git", "shallow"), `${head}\n`);
  await writeFile(join(mirror, "shallow"), `${head}\n`);
  assert.equal((await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } })).snapshotCount, 1);
  assert.equal((await runSnapshotLog(root)).length, 1);
  assert.equal((await inspectBareRepo(mirror))?.snapshotCount, 1);
  await unlink(join(root, ".git", "shallow"));
  await unlink(join(mirror, "shallow"));

  const { stdout } = await execFile("git", ["-C", root, "rev-list", "--reverse", "HEAD"]);
  const firstCommit = stdout.trim().split(/\r?\n/)[0]!;
  await mkdir(join(root, ".git", "refs", "replace"));
  await mkdir(join(mirror, "refs", "replace"));
  await writeFile(join(root, ".git", "refs", "replace", head), `${firstCommit}\n`);
  await writeFile(join(mirror, "refs", "replace", head), `${firstCommit}\n`);
  assert.equal((await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } })).snapshotCount, 1);
  assert.equal((await runSnapshotLog(root)).length, 1);
  assert.equal((await inspectBareRepo(mirror))?.snapshotCount, 1);
  await unlink(join(root, ".git", "refs", "replace", head));
  await unlink(join(mirror, "refs", "replace", head));
  await execFile("git", ["-C", root, "pack-refs", "--all", "--prune"]);
  await execFile("git", ["--git-dir", mirror, "pack-refs", "--all", "--prune"]);
  for (const gitDir of [join(root, ".git"), mirror]) {
    const packedPath = join(gitDir, "packed-refs");
    const packed = await readFile(packedPath, "utf8").catch(() => "");
    const withoutReplace = packed.split(/\r?\n/).filter(line => !line.endsWith(` refs/replace/${head}`)).join("\n");
    await writeFile(packedPath, `${withoutReplace}${withoutReplace ? "\n" : ""}${firstCommit} refs/replace/${head}\n`);
  }
  assert.equal((await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } })).snapshotCount, 1);
  assert.equal((await runSnapshotLog(root)).length, 1);
  assert.equal((await inspectBareRepo(mirror))?.snapshotCount, 1);
});

test("oversized packed refs fall back to Git for local history and mirror inspection", async t => {
  const base = await mkdtemp(join(tmpdir(), "qbase-git-fallback-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "vault");
  const mirror = join(base, "mirror.git");
  await runInit(root, { name: "fallback-vault", layout: "minimal", skipBackup: true });
  await writeFile(join(root, "note.md"), "snapshot\n");
  await runSnapshotSave(root, { message: "fallback snapshot", skipBackup: true });
  await mkdir(mirror);
  await gitInitBare(mirror);
  await pushMirror(root, mirror);
  await execFile("git", ["-C", root, "pack-refs", "--all", "--prune"]);
  await execFile("git", ["--git-dir", mirror, "pack-refs", "--all", "--prune"]);
  const packed = await readFile(join(root, ".git", "packed-refs"), "utf8");
  const sha = /^([0-9a-f]{40}) refs\/heads\/main$/m.exec(packed)?.[1];
  assert.ok(sha);
  const padding = Array.from({ length: 30_000 }, (_, i) => `${sha} refs/tags/zzbudget-${String(i).padStart(5, "0")}\n`).join("");
  await appendFile(join(root, ".git", "packed-refs"), padding);
  await appendFile(join(mirror, "packed-refs"), padding);
  const summary = await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } });
  const inspected = await inspectBareRepo(mirror);
  assert.equal(summary.snapshotCount, 2);
  assert.equal(inspected?.snapshotCount, 2);
});

test("a committed repository with a missing commit object keeps Git errors", async t => {
  const base = await mkdtemp(join(tmpdir(), "qbase-git-damaged-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "vault");
  const mirror = join(base, "mirror.git");
  await runInit(root, { name: "damaged-vault", layout: "minimal", skipBackup: true });
  await writeFile(join(root, "note.md"), "snapshot\n");
  await runSnapshotSave(root, { message: "to be damaged", skipBackup: true });
  await mkdir(mirror);
  await gitInitBare(mirror);
  await pushMirror(root, mirror);
  resetGitTestState();
  assert.equal((await runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(base, "no-skills") } })).snapshotCount, 2);
  assert.equal((await runSnapshotLog(root)).length, 2);
  assert.equal((await inspectBareRepo(mirror))?.snapshotCount, 2);
  const sha = await resolveHeadCommit(root);
  assert.ok(sha);
  assert.equal(await resolveRefCommit(mirror, "refs/heads/main"), sha);
  await removeCommitObject(join(root, ".git"), sha);
  await removeCommitObject(mirror, sha);
  await assert.rejects(execFile("git", ["--git-dir", join(root, ".git"), "cat-file", "-e", sha]));
  assert.equal(await resolveHeadCommit(root), sha);
  assert.equal(await resolveRefCommit(mirror, "refs/heads/main"), sha);
  assert.equal(await inspectBareRepo(mirror), null);
  await assert.rejects(runSnapshotLog(root), error => error instanceof Error && "code" in error &&
    (error as Error & { code?: number }).code === 128);
  await assert.rejects(
    runVaultSummary(root, { skills: { clientHomes: {}, sharedSkillsDir: join(root, "no-skills") } }),
    error => error instanceof Error && "code" in error && (error as Error & { code?: number }).code === 128,
  );
});

async function removeCommitObject(gitDir: string, sha: string): Promise<void> {
  const looseObject = join(gitDir, "objects", sha.slice(0, 2), sha.slice(2));
  await unlink(looseObject).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  const packDir = join(gitDir, "objects", "pack");
  const packNames = await (await import("node:fs/promises")).readdir(packDir).catch(() => [] as string[]);
  for (const name of packNames.filter(name => name.endsWith(".pack"))) {
    await unlink(join(packDir, name));
    await unlink(join(packDir, name.slice(0, -5) + ".idx")).catch(() => {});
  }
}

async function gitInitBare(path: string): Promise<void> {
  await execFile("git", ["init", "--bare", "--template=", path]);
}
