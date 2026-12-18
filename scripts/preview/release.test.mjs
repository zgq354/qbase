import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { authorizePublish, checkGitPackage, packPortable, parsePublishArgs, resolveBase, validateManifest } from "./release.mjs";
import manifest from "./fixtures/e608a4c.json" with { type: "json" };

test("channel flags and bootstrap never default a missing track to preview", async t => {
  for (const args of [[], ["--unknown"], ["--dry-run", "--publish"], ["--dry-run", "--dry-run"],
    ["--publish", "--channel"], ["--dry-run", "--channel", "beta"], ["--publish", "--init-from", "--channel"],
    ["--publish", "--channel", "stable", "--channel", "preview"]]) {
    assert.throws(() => parsePublishArgs(args));
  }
  assert.equal(parsePublishArgs(["--dry-run", "--channel", "canary"]).channel, "canary");
  for (const key of Object.keys(manifest).filter(k => k.includes("-"))) {
    assert.throws(() => validateManifest({ ...manifest, [key]: "bad" }, "preview"), /digest/);
  }
  const missing = async () => new Response(null, { status: 404 });
  await assert.rejects(resolveBase("canary", undefined, missing), /canary.*404/);
  await assert.rejects(resolveBase("stable", undefined, async () => Response.json(manifest)), /Invalid/);
  mkdirSync("build", { recursive: true });
  const cwd = process.cwd();
  const dir = mkdtempSync(resolve("build/bootstrap-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("init", "-q");
  writeFileSync("base.json", JSON.stringify(manifest));
  git("add", "base.json");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "test: reviewed base");
  assert.deepEqual(await resolveBase("stable", "base.json", missing), { ...manifest, channel: "stable" });
  for (const status of [200, 403, 500]) {
    await assert.rejects(resolveBase("stable", "base.json", async () => new Response(null, { status })), /Bootstrap/);
  }
  writeFileSync("base.json", "{}");
  await assert.rejects(resolveBase("stable", "base.json", missing), /Unreviewed/);
});

test("workflows share the channel writer and all publish entrypoints reject non-main sources", () => {
  const workflow = file => readFileSync(".github/workflows/" + file + ".yml", "utf8");
  assert.match(workflow("ci"), /pull_request:\s+branches:\s+- main\s+- desktop-v0/);
  for (const file of ["release-macos-native", "release-preview"]) {
    assert.match(workflow(file), /if: github.ref == 'refs\/heads\/main'/);
    assert.match(workflow(file), /dl-qbase-preview-channel/);
  }
  assert.match(workflow("release-preview"), /publish-cli.mjs --publish --channel preview/);
  for (const [file, mode] of [["publish-shell", "--publish"], ["publish-cli", "--publish"], ["stage", "--publish-reviewed-preview"], ["sign-macos-git", "--publish"]]) {
    const child = spawnSync(process.execPath, ["scripts/preview/" + file + ".mjs", mode], {
      encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/desktop-v0" },
    });
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Unauthorized publish source/);
  }
  for (const channel of ["stable", "canary"]) assert.throws(() => authorizePublish("cli", channel), /Unauthorized/);
});

test("portable ZIP includes install.json and rejects kind, channel and self-reference corruption", t => {
  mkdirSync("build", { recursive: true });
  const dir = mkdtempSync(resolve("build/zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["node.exe", "node.LICENSE", "cli.mjs", "LICENSE", "yaml.LICENSE", "git/LICENSE.txt",
    ...["git.exe", "git-receive-pack.exe", "git-upload-pack.exe", "busybox.exe", "sh.exe", "libiconv-2.dll",
      "libintl-8.dll", "libpcre2-8-0.dll", "libz-1.dll"].map(name => "git/bin/" + name)];
  mkdirSync(join(dir, "git/bin"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), file);
  const zip = join(dir, "portable.zip");
  packPortable(dir, manifest, zip);
  const check = () => checkGitPackage("win32-x64", zip, true, manifest);
  check();
  const install = join(dir, "install.json");
  const valid = JSON.parse(readFileSync(install));
  for (const change of [{ install_kind: "managed" }, { channel: "stable" }, {}]) {
    writeFileSync(install, JSON.stringify({ ...valid, ...change }));
    if (!Object.keys(change).length) writeFileSync(join(dir, "preview.json"), JSON.stringify(manifest));
    execFileSync("python3", ["-m", "zipfile", "-c", zip, ...files, "install.json", "preview.json", "qbase.cmd"], { cwd: dir });
    assert.throws(check, /Invalid portable metadata/);
  }
});
