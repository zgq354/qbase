import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { symlinkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "qbase-release-"));
const source = resolve(process.argv[2] ?? "build/preview");
const manifest = JSON.parse(readFileSync(join(source, "channels/preview.json"), "utf8"));
const platform = `${process.platform}-${process.arch}`;
const key = `${platform}-cli`;
const home = join(root, "managed home");
const launcher = join(home, ".local/bin/qbase");
const vault = join(home, "试装 vault");
const installer = resolve("site/install.sh");
const env = { HOME: home, PATH: "/usr/bin:/bin" };

function run(file, args, success = true) {
  const install = file === "sh";
  const result = spawnSync(file, args, {
    cwd: install ? root : vault, encoding: "utf8", env: install ? env : { ...env, PATH: "/nonexistent" },
  });
  if (result.error) throw result.error;
  assert.equal(result.status === 0, success, result.stderr + result.stdout);
  return result.stdout.trim();
}

try {
  mkdirSync(vault, { recursive: true });
  run("sh", [installer, source]);
  const init = JSON.parse(run(launcher, ["init", ".", "--json"]));
  assert.equal(init.backups[0].status, "synced");
  writeFileSync(join(vault, "note.md"), "preview");
  const saved = JSON.parse(run(launcher, ["snapshot", "save", "--json"]));
  assert.equal(saved.backups[0].status, "synced");
  const mirror = join(init.defaultBackupDir, "repo.git");
  assert.equal(readFileSync(join(mirror, "refs/heads/main"), "utf8").trim(), readFileSync(join(vault, ".git/refs/heads/main"), "utf8").trim());
  mkdirSync(join(root, "channels"));
  mkdirSync(join(root, "objects"));
  const index = join(root, "channels/preview.json");
  writeFileSync(index, JSON.stringify(manifest, null, 2));
  run("sh", [installer, source], false);
  const previous = readFileSync(launcher, "utf8");
  const version = `qbase ${manifest.version}`;
  assert.equal(run(launcher, ["--version"]), version);
  const invalid = createHash("sha256").update("bad").digest("hex");
  writeFileSync(join(root, `objects/${invalid}.tar.gz`), "corrupt");
  for (const name of ["node", "git", "cli"]) {
    const archive = `objects/${manifest[`${platform}-${name}`]}.tar.gz`;
    symlinkSync(join(source, archive), join(root, archive));
  }
  const cleanHome = join(root, "invalid install");
  for (const change of [{ [key]: invalid }, { version: "0.0.0" }, { channel: "stable" }]) {
    writeFileSync(index, JSON.stringify({ ...manifest, ...change }, null, 2));
    const invalidInstall = spawnSync("sh", [installer, root], {
      encoding: "utf8", env: { ...env, HOME: cleanHome },
    });
    assert.notEqual(invalidInstall.status, 0);
    if (key in change) assert.match(invalidInstall.stderr, /SHA-256 mismatch/);
    if (change.version) assert.match(invalidInstall.stderr, /Version mismatch/);
    assert.equal(readFileSync(launcher, "utf8"), previous);
    assert.equal(run(launcher, ["--version"]), version);
  }
  assert.match(previous, /# qbase-managed-forwarder/);
  const release = readFileSync(join(home, ".local/share/qbase/managed/bin/qbase"), "utf8").match(/release\.[a-zA-Z0-9]+/)?.[0];
  assert.ok(release);
  const git = join(home, ".local/share/qbase/managed", release, "git/bin/git");
  renameSync(git, `${git}.missing`);
  const result = spawnSync(launcher, ["snapshot", "status"], { cwd: vault, env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT/);
  console.log(`${platform}: installed, synced, blocked reinstall, preserved launcher on failure, refused system Git`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
