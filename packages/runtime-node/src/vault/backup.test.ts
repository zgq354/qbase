import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { version } from "../distribution/install-identity.js";
import { BACKUP_MANIFEST_FILE, formatDisplayPath, inspectBackupStats, runBackupAdd, runBackupSync } from "./backup.js";
import { runInit } from "./commands.js";
import { git } from "./git.js";
import { loadConfig } from "./repo-fs.js";

test("display paths abbreviate Unix home directories and preserve native Windows paths", () => {
  assert.equal(formatDisplayPath("/Users/demo/qbase/my-qbase", "darwin", "/Users/demo"), "~/qbase/my-qbase");
  assert.equal(formatDisplayPath("/home/demo/qbase/my-qbase", "linux", "/home/demo"), "~/qbase/my-qbase");
  assert.equal(
    formatDisplayPath("C:\\Users\\demo\\qbase\\my-qbase", "win32", "C:\\Users\\demo"),
    "C:\\Users\\demo\\qbase\\my-qbase",
  );
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "qbase-manifest-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const vault = join(root, "vault");
  const backup = join(root, "mirror");
  await runInit(vault, { name: "Notes", skipBackup: true });
  await mkdir(backup);
  await runBackupAdd(vault, backup);
  const sync = async () => (await runBackupSync(vault))[0]!;
  return { vault, backup, sync, path: join(backup, BACKUP_MANIFEST_FILE) };
}

test("legacy mirrors gain an atomically replaced manifest and retain time on truncated scans", async t => {
  const { vault, backup, sync, path } = await fixture(t);
  assert.equal((await sync()).status, "synced");
  await rm(path);
  assert.equal((await sync()).status, "synced");
  const config = await loadConfig(vault);
  const manifest = JSON.parse(await readFile(path, "utf8"));
  assert.equal(new Date(manifest.last_backup_at).toISOString(), manifest.last_backup_at);
  assert.deepEqual(manifest, {
    schema_version: 1, kind: "qbase-backup", vault_id: config.vaultId, vault_name: "Notes",
    layout: { git: "repo.git", blobs_dir: config.assets.blobsDir },
    last_backup_at: manifest.last_backup_at, created_by_version: version,
    latest_commit: (await git(vault, ["rev-parse", "HEAD"])).stdout.trim(),
  });
  manifest.last_backup_at = "2001-01-01T00:00:00.000Z";
  await writeFile(path, JSON.stringify(manifest));
  const stats = await inspectBackupStats(backup, config.assets.blobsDir, 1);
  assert.ok(stats?.truncated);
  assert.equal(stats.lastBackupAt, manifest.last_backup_at);
  const old = join(backup, "previous");
  await link(path, old);
  assert.equal((await sync()).status, "synced");
  assert.equal(await readFile(old, "utf8"), JSON.stringify(manifest));
  assert.notEqual(JSON.parse(await readFile(path, "utf8")).last_backup_at, manifest.last_backup_at);
  assert.ok(!(await readdir(backup)).some(name => name.endsWith(".tmp")));
});

test("backup rejects incompatible, foreign, malformed, oversized and linked manifests before initializing Git", async t => {
  const { backup, sync, path } = await fixture(t);
  for (const [content, message] of [
    ['{"schema_version":2}', /upgrade qbase/i],
    ['{"schema_version":1,"vault_id":"another"}', /vault_id conflict/i],
    ["{", /backup-manifest/],
    ['{"schema_version":1}' + " ".repeat(65536), /64 KiB/],
  ] as const) {
    await writeFile(path, content);
    const result = await sync();
    assert.equal(result.status, "failed");
    assert.equal(result.gitPushed, false);
    assert.match(result.error!, message);
    assert.equal(await readFile(path, "utf8"), content);
    assert.deepEqual(await readdir(backup), [BACKUP_MANIFEST_FILE]);
  }
  await rm(path);
  await mkdir(path);
  assert.equal((await sync()).status, "failed");
  await rm(path, { recursive: true });
  const external = join(backup, "other");
  await writeFile(external, '{"schema_version":1}');
  await symlink(external, path);
  assert.equal((await sync()).status, "failed");
  assert.equal(await readFile(external, "utf8"), '{"schema_version":1}');
});

test("a foreign destination lock blocks both writers and only one vault claims a new mirror", async t => {
  const { vault, backup, sync, path } = await fixture(t);
  const other = join(vault, "..", "second");
  await runInit(other, { name: "Other", skipBackup: true });
  await runBackupAdd(other, backup);
  const lock = join(backup, ".qbase-backup.lock");
  await writeFile(lock, "owner");
  const blocked = await sync();
  assert.equal(blocked.status, "failed");
  assert.match(blocked.error!, /locked/);
  assert.deepEqual(await readdir(backup), [".qbase-backup.lock"]);
  assert.equal(await readFile(lock, "utf8"), "owner");
  await rm(lock);
  await symlink(path, lock);
  assert.equal((await sync()).status, "failed");
  await rm(lock);
  const [first, [second]] = await Promise.all([sync(), runBackupSync(other)]);
  assert.deepEqual([first.status, second?.status].sort(), ["failed", "synced"]);
  const [winner, loser] = first.status === "synced" ? [vault, second!] : [other, first];
  assert.equal(loser.status, "failed");
  assert.equal(loser.gitPushed, false);
  assert.match(loser.error!, /vault_id conflict/);
  const manifest = JSON.parse(await readFile(path, "utf8"));
  assert.equal(manifest.vault_id, (await loadConfig(winner)).vaultId);
  assert.equal(manifest.latest_commit, (await git(winner, ["rev-parse", "HEAD"])).stdout.trim());
  assert.ok(!(await readdir(backup)).includes(".qbase-backup.lock"));
});

test("malformed UTF-8 in otherwise valid manifest JSON fails before Git initialization", async t => {
  const { backup, sync, path } = await fixture(t);
  const bad = Buffer.concat([Buffer.from('{"schema_version":1,"vault_name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  await writeFile(path, bad);
  assert.equal((await sync()).status, "failed");
  assert.deepEqual(await readFile(path), bad);
  assert.deepEqual(await readdir(backup), [BACKUP_MANIFEST_FILE]);
});
