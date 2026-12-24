import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfigYaml } from "@qbase/core/config";
import { runBackupAdd, runBackupSync } from "../vault/backup.js";
import { runAssetAdd, runAssetIngest, runCheck, runInit } from "../vault/commands.js";
import { attachVaultFromOnboarding, probeVaultPath } from "../http/onboarding.js";
import { registerVault, resolveRuntimePaths } from "../runtime/runtime-registry.js";
import { runAssetCheckout, runAssetCommit } from "../vault/extended-commands.js";
import { git } from "../vault/git.js";
import { checkedMarkdownPath, loadAssetIndex, saveAssetIndex, QBASE_ASSETS_INDEX_REL } from "../vault/repo-fs.js";
import { VAULT_WRITE_LOCK_REL, VAULT_WRITE_LOCK_INFO_REL, withVaultWriteLock } from "../vault/vault-lock.js";

const root = await mkdtemp(join(tmpdir(), "qbase-guards-"));
process.env.QBASE_DATA_HOME = join(root, "data");
test.after(() => rm(root, { recursive: true, force: true }));

test("linked lock database and diagnostics cannot redirect writes", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "locks");
  await runInit(vault, { skipGit: true });
  const outside = join(root, "outside-lock");
  await writeFile(outside, "preserve");
  for (const rel of [VAULT_WRITE_LOCK_INFO_REL, VAULT_WRITE_LOCK_REL]) {
    const file = join(vault, rel);
    await rm(file, { force: true });
    await symlink(outside, file);
    await assert.rejects(withVaultWriteLock(vault, { command: "test" }, async () => assert.fail()), /Linked/);
    assert.equal(await readFile(outside, "utf8"), "preserve");
    await rm(file);
  }
});

test("asset index rejects linked reads and writes", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "index");
  await runInit(vault, { skipGit: true });
  const file = join(vault, QBASE_ASSETS_INDEX_REL);
  const outside = join(root, "outside-index");
  await rename(file, outside);
  await fs.appendFile(outside, "\n# preserve\n");
  const before = await readFile(outside);
  await symlink(outside, file);
  await assert.rejects(loadAssetIndex(vault), /Linked/);
  await assert.rejects(saveAssetIndex(vault, { assets: {} }), /Linked/);
  assert.deepEqual(await readFile(outside), before);
});

test("POSIX Markdown names with colons survive check, ingest and commit", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "meeting");
  await runInit(vault, { skipGit: true });
  const name = "Meeting 12:30.md";
  const note = join(vault, name);
  await writeFile(join(vault, "photo.png"), "original");
  await writeFile(note, "![photo](photo.png)");
  assert.equal((await runCheck(vault)).report.unmanagedAttachments.length, 1);
  const { changes } = await runAssetIngest(vault);
  assert.equal(changes[0]?.markdownPath, name);
  const session = await runAssetCheckout(vault, changes[0]!.assetId);
  await writeFile(session.editPath, "changed");
  const committed = await runAssetCommit(vault, session.sessionId);
  assert.deepEqual(committed.updatedMarkdownFiles, [name]);
  assert.ok((await readFile(note, "utf8")).includes(committed.newSha256));
  assert.ok((await runCheck(vault)).report.ok);
});

test("scanned Markdown paths reject ambiguous separators, traversal and links", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "paths");
  await mkdir(vault);
  await symlink(root, join(vault, "linked"));
  for (const path of ["folder\\note.md", "../note.md", "/note.md", "folder/../note.md", "linked/note.md"]) {
    await assert.rejects(checkedMarkdownPath(vault, path), /Unsafe derived path|Linked vault path/);
  }
});

test("literal POSIX backslashes cannot redirect Markdown rewrites", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "markdown");
  await runInit(vault, { skipGit: true });
  const image = join(root, "diagram.png");
  await writeFile(image, "original");
  const asset = await runAssetAdd(vault, image, { fromMarkdown: "note.md" });
  const session = await runAssetCheckout(vault, asset.assetId);
  await writeFile(session.editPath, "changed");
  const outside = join(root, "note.md");
  await writeFile(outside, "preserve");
  await writeFile(join(vault, "..\\note.md"), "![asset](" + asset.markdownPath + ")");
  await assert.rejects(runAssetCommit(vault, session.sessionId), /Unsafe derived path/);
  assert.equal(await readFile(outside, "utf8"), "preserve");
  assert.equal((await loadAssetIndex(vault)).assets[asset.assetId]?.head, session.baseSha256);
});

test("backup checks bare Git storage without a pinned root", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "git-source");
  const target = join(root, "git-backup");
  await runInit(vault, { skipBackup: true });
  await runBackupAdd(vault, target);
  assert.equal((await runBackupSync(vault))[0]?.status, "synced");
  for (const path of ["objects", "refs/heads"]) {
    const dir = join(target, "repo.git", path);
    const outside = join(root, "outside-" + path.replace("/", "-"));
    await rename(dir, outside);
    await symlink(outside, dir);
    const [result] = await runBackupSync(vault);
    assert.equal(result?.status, "failed");
    assert.equal(result?.gitPushed, false);
    await rm(dir);
    await rename(outside, dir);
  }
});

test("init preserves staged content when a missing scaffold file is recreated", async () => {
  const vault = join(root, "staged");
  await mkdir(vault);
  await git(vault, ["init", "-b", "main"]);
  const file = join(vault, "AGENTS.md");
  await writeFile(file, "staged by user");
  await git(vault, ["add", "AGENTS.md"]);
  await rm(file);
  const init = await runInit(vault, { skipBackup: true });
  assert.ok(init.createdFiles.includes("AGENTS.md"));
  assert.equal((await git(vault, ["show", ":AGENTS.md"])).stdout, "staged by user");
  assert.equal((await git(vault, ["ls-tree", "HEAD", "--", "AGENTS.md"])).stdout, "");
});

test("blobs_dir must be relative and traversal-free", () => {
  for (const blobs_dir of ["../outside", "/outside", "a/../b", "C:/outside", "..\\outside"]) {
    assert.throws(() => parseConfigYaml(JSON.stringify({ protocol: "qbase/v0", assets: { blobs_dir } })), /blobs_dir/);
  }
});

test("backup rejects reserved blob roots before touching the mirror", async () => {
  const vault = join(root, "reserved");
  const target = join(root, "mirror");
  await runInit(vault, { skipBackup: true });
  await runBackupAdd(vault, target);
  await runBackupSync(vault);
  const head = join(target, "repo.git/HEAD");
  const before = await readFile(head);
  const config = join(vault, ".qbase/config.yaml");
  const original = await readFile(config, "utf8");
  await mkdir(join(vault, "repo.git"));
  await writeFile(join(vault, "repo.git/HEAD"), "not a valid HEAD");
  for (const path of ["repo.git", "backup-manifest.json", "backup-manifest.json/blobs", ".qbase-backup.lock", ".qbase/local", ".git"]) {
    await writeFile(config, original.replace("assets/blobs", path));
    await assert.rejects(runBackupSync(vault), /reserved/);
    assert.deepEqual(await readFile(head), before);
    await assert.rejects(fs.stat(join(target, ".qbase")), { code: "ENOENT" });
  }
});

test("local backup rejects linked source and destination components", { skip: process.platform === "win32" }, async () => {
  const vault = join(root, "backup-vault");
  const target = join(root, "backup");
  const outside = join(root, "outside");
  await runInit(vault, { skipBackup: true });
  await runBackupAdd(vault, target);
  const cli = () => spawnSync(process.execPath, [join(import.meta.dirname, "../cli.js"), "backup", "sync", "--json"],
    { cwd: vault, encoding: "utf8" });
  const config = join(vault, ".qbase/config.yaml");
  const original = await readFile(config, "utf8");
  await writeFile(config, original.replace("assets/blobs", "../outside"));
  const rejected = cli();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /blobs_dir/);
  await writeFile(config, original);
  await mkdir(target);
  await mkdir(outside);
  await symlink(outside, join(target, "assets"));
  assert.equal((await runBackupSync(vault))[0]?.status, "failed");
  assert.equal(cli().status, 1);
  await rm(join(target, "assets"));
  await rename(join(vault, "assets"), join(vault, "saved"));
  await symlink(outside, join(vault, "assets"));
  assert.equal((await runBackupSync(vault))[0]?.status, "failed");
  assert.equal(cli().status, 1);
  assert.deepEqual(await fs.readdir(outside), []);
});

test("probe, attach and register reject linked config ancestors and leaves", { skip: process.platform === "win32" }, async () => {
  const original = join(root, "original");
  await runInit(original, { skipBackup: true, skipGit: true });
  for (const rel of [".qbase", ".qbase/config.yaml"]) {
    const path = join(root, rel === ".qbase" ? "linked-dir" : "linked-file");
    await mkdir(join(path, rel, ".."), { recursive: true });
    await symlink(join(original, rel), join(path, rel));
    await assert.rejects(probeVaultPath(path, "desktop"), /符号链接/);
    await assert.rejects(attachVaultFromOnboarding({ path, sessionKind: "desktop" }), /符号链接/);
    await assert.rejects(registerVault(path), /Linked/);
  }
});

test("browser attach cannot initialize after authorization config disappears", async () => {
  const path = join(root, "race");
  const config = join(path, ".qbase/config.yaml");
  await mkdir(join(path, ".qbase"), { recursive: true });
  await writeFile(config, "protocol: qbase/v0");
  const access = fs.access;
  try {
    fs.access = async (file, mode) => {
      await access(file, mode);
      if (file === config) await rm(config);
    };
    syncBuiltinESMExports();
    await assert.rejects(attachVaultFromOnboarding({ path, sessionKind: "browser" }), /配置已变化/);
    await assert.rejects(readFile(config), { code: "ENOENT" });
    assert.deepEqual(await fs.readdir(path), [".qbase"]);
  } finally {
    fs.access = access;
    syncBuiltinESMExports();
  }
});

test("registration preserves future and corrupt registry versions byte-for-byte", async () => {
  const path = join(root, "registered");
  await runInit(path, { skipBackup: true, skipGit: true });
  const { registryPath, runtimeDir } = await resolveRuntimePaths();
  await mkdir(runtimeDir, { recursive: true });
  for (const raw of ["schema_version: 2\nvaults: []", "schema_version: invalid", "vaults: []"]) {
    await writeFile(registryPath, raw);
    await assert.rejects(registerVault(path), /schema_version/);
    assert.equal(await readFile(registryPath, "utf8"), raw);
  }
});
