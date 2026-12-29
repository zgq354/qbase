import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { symlinkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "qbase-release-"));
const source = resolve(process.argv[2] ?? "build/beta");
const manifest = JSON.parse(readFileSync(join(source, "channels/v2/beta.json"), "utf8"));
const platform = `${process.platform}-${process.arch}`;
const home = join(root, "managed home");
const launcher = join(home, ".local/bin/qbase");
const vault = join(home, "试装 vault");
// Transitional beta-channel projection while site/install.sh still targets live preview until Pages cutover.
const installer = join(root, "install-beta.sh");
writeFileSync(
  installer,
  readFileSync(resolve("site/install.sh"), "utf8")
    .replaceAll("channels/v2/preview.json", "channels/v2/beta.json")
    .replaceAll('$m->{channel} eq "preview"', '$m->{channel} eq "beta"')
    .replaceAll('channel=>"preview"', 'channel=>"beta"')
    .replaceAll('channel:"preview"', 'channel:"beta"'),
  { mode: 0o755 },
);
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
  const migration = JSON.parse(readFileSync(join(home, ".local/share/qbase/managed/v2-migrated.json"), "utf8"));
  const active = join(home, ".local/share/qbase/managed", migration.release);
  assert.ok(readFileSync(join(active, "release-v2.json"), "utf8"));
  assert.ok(readFileSync(join(active, "ui/ui-manifest.json"), "utf8"));
  assert.equal(JSON.parse(run(launcher, ["--verify-ui"])).ui_mode, "full");
  const init = JSON.parse(run(launcher, ["init", ".", "--json"]));
  assert.equal(init.backups[0].status, "synced");
  writeFileSync(join(vault, "note.md"), "beta");
  const saved = JSON.parse(run(launcher, ["snapshot", "save", "--json"]));
  assert.equal(saved.backups[0].status, "synced");
  const mirror = join(init.defaultBackupDir, "repo.git");
  assert.equal(readFileSync(join(mirror, "refs/heads/main"), "utf8").trim(), readFileSync(join(vault, ".git/refs/heads/main"), "utf8").trim());
  mkdirSync(join(root, "channels/v2"), { recursive: true });
  mkdirSync(join(root, "blobs"));
  const index = join(root, "channels/v2/beta.json");
  writeFileSync(index, JSON.stringify(manifest, null, 2));
  run("sh", [installer, source], false);
  const previous = readFileSync(launcher, "utf8");
  const version = `qbase ${manifest.version}`;
  assert.equal(run(launcher, ["--version"]), version);
  const invalid = createHash("sha256").update("bad").digest("hex");
  const refs = manifest.components.platforms[platform];
  const allRefs = { ...refs, ui: manifest.components.ui };
  for (const [name, ref] of Object.entries(allRefs)) {
    const archive = join(source, ref.path);
    const destination = join(root, ref.path);
    mkdirSync(resolve(destination, ".."), { recursive: true });
    symlinkSync(archive, destination);
  }
  const cleanHome = join(root, "invalid install");
  for (const change of [
    { components: { ...manifest.components, platforms: { ...manifest.components.platforms,
      [platform]: { ...refs, cli: { ...refs.cli, sha256: invalid } } } } },
    { version: "0.0.0" }, { channel: "stable" },
  ]) {
    writeFileSync(index, JSON.stringify({ ...manifest, ...change }, null, 2));
    const invalidInstall = spawnSync("sh", [installer, root], {
      encoding: "utf8", env: { ...env, HOME: cleanHome },
    });
    assert.notEqual(invalidInstall.status, 0);
    if (change.components) assert.match(invalidInstall.stderr, /Invalid cli reference/);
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
