import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildNextManifest,
  packDeterministicTarGz,
  parseArgs,
  shaFile,
  verifyDarwinGitArchive,
} from "./sign-macos-git.mjs";

test("parseArgs validates required mode and optional out-dir", () => {
  assert.deepEqual(parseArgs(["--dry-run"]), { publish: false, outDir: "" });
  assert.equal(parseArgs(["--publish", "--out-dir", "build/out"]).publish, true);
  assert.throws(() => parseArgs([]), /Usage:/);
  assert.throws(() => parseArgs(["--dry-run", "--publish"]), /exactly one/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});

test("packDeterministicTarGz produces byte-identical archives and passes strict entry check", () => {
  const work = mkdtempSync(join(tmpdir(), "qbase-sign-test-"));
  try {
    const stage = join(work, "stage");
    const binDir = join(stage, "git/bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(stage, "git/COPYING"), "GPL-2 placeholder\n", "utf8");
    const gitPath = join(binDir, "git");
    writeFileSync(gitPath, "#!/bin/sh\necho ok\n", "utf8");
    chmodSync(gitPath, 0o755);
    symlinkSync("git", join(binDir, "git-receive-pack"));
    symlinkSync("git", join(binDir, "git-upload-pack"));

    const tar1 = join(work, "first.tar.gz");
    const tar2 = join(work, "second.tar.gz");
    packDeterministicTarGz(stage, tar1, "git");
    packDeterministicTarGz(stage, tar2, "git");

    assert.equal(shaFile(tar1), shaFile(tar2));
    assert.doesNotThrow(() => verifyDarwinGitArchive(tar1));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("verifyDarwinGitArchive rejects unexpected or missing entries", () => {
  const work = mkdtempSync(join(tmpdir(), "qbase-sign-fail-"));
  try {
    const stage = join(work, "stage");
    const binDir = join(stage, "git/bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(stage, "git/COPYING"), "GPL-2\n", "utf8");
    writeFileSync(join(binDir, "git"), "bin", "utf8");
    symlinkSync("git", join(binDir, "git-receive-pack"));
    // Missing git-upload-pack
    const missingTar = join(work, "missing.tar.gz");
    packDeterministicTarGz(stage, missingTar, "git");
    assert.throws(() => verifyDarwinGitArchive(missingTar), /Missing darwin-arm64-git archive entries/);

    // Add required helper plus unexpected extra file
    symlinkSync("git", join(binDir, "git-upload-pack"));
    writeFileSync(join(binDir, "extra"), "nope", "utf8");
    const extraTar = join(work, "extra.tar.gz");
    packDeterministicTarGz(stage, extraTar, "git");
    assert.throws(() => verifyDarwinGitArchive(extraTar), /Unexpected or duplicate/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("buildNextManifest updates only darwin-arm64-git and validates inputs", () => {
  const digest = "a".repeat(64);
  const prev = {
    schema_version: 1,
    channel: "preview",
    version: "0.1.0-preview.264cd8c",
    "darwin-arm64-node": "b".repeat(64),
    "darwin-arm64-git": "c".repeat(64),
    "darwin-arm64-cli": "d".repeat(64),
  };
  const next = buildNextManifest(prev, digest);
  assert.equal(next["darwin-arm64-git"], digest);
  assert.equal(next["darwin-arm64-node"], prev["darwin-arm64-node"]);
  assert.equal(next["darwin-arm64-cli"], prev["darwin-arm64-cli"]);
  assert.equal(next.version, prev.version);
  assert.throws(() => buildNextManifest(prev, "not-a-sha"), /Invalid darwin-arm64-git digest/);
  assert.throws(() => buildNextManifest({ ...prev, channel: "stable" }, digest), /Invalid remote preview\.json/);
});
