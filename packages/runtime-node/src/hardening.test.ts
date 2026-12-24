import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfigYaml } from "@qbase/core/config";
import { runBackupAdd, runBackupSync } from "./backup.js";
import { runInit } from "./commands.js";
import { attachVaultFromOnboarding, probeVaultPath } from "./onboarding.js";
import { registerVault, resolveRuntimePaths } from "./runtime-registry.js";

const root = await mkdtemp(join(tmpdir(), "qbase-guards-"));
process.env.QBASE_DATA_HOME = join(root, "data");
test.after(() => rm(root, { recursive: true, force: true }));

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
  for (const path of ["repo.git", ".qbase/local", ".git"]) {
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
  const cli = () => spawnSync(process.execPath, [join(import.meta.dirname, "cli.js"), "backup", "sync", "--json"],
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
