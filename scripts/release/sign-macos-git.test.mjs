import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildNextManifest,
  gitPublisher,
  packDeterministicTarGz,
  parseArgs,
  projectV2Manifest,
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

test("signing projects the v2 channel pointer into the publisher digest map", () => {
  const pointer = JSON.parse(legacyStore().objects.get("channels/v2/preview.json"));
  const projected = projectV2Manifest(pointer);
  assert.equal(projected.schema_version, 1);
  assert.equal(projected["darwin-arm64-git"], pointer.components.platforms["darwin-arm64"].git.sha256);
  assert.throws(() => projectV2Manifest({ ...pointer, schema_version: 1 }), /v2 manifest/);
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
  const legacy = { ...prev, "win32-x64-portable": "e".repeat(64) };
  const signedLegacy = buildNextManifest(legacy, digest);
  assert.equal(signedLegacy["win32-x64-portable"], legacy["win32-x64-portable"]);
  assert.throws(() => buildNextManifest(prev, "not-a-sha"), /Invalid darwin-arm64-git digest/);
  assert.throws(() => buildNextManifest({ ...prev, channel: "stable" }, digest), /Invalid remote preview manifest/);
});

import {dryRunStore, publisher} from "./release.mjs";
import {reference, sha256} from "./ui.mjs";
import { legacyStore } from "./fixtures/release-store.mjs";

test("dry-run validates old objects and v2, including bootstrap and recovery without remote writes", async () => {
  const { objects, v1, one } = legacyStore();
  let writes = 0;
  const remote = { read: key => objects.get(key) ?? null, write() { writes++; } };
  const store = dryRunStore(remote);
  const open = () => publisher(store, "preview");
  const key = `blobs/node/${v1["linux-x64-node"].slice(0,2)}/${v1["linux-x64-node"]}.tar.gz`;
  const original = objects.get(key);
  objects.set(key, Buffer.from("bad"));
  await assert.rejects(open(), /blobs/);
  objects.set(key, original);
  const plan = await (await open()).commit(v1, new Map(), { gitOnly: true });
  assert.deepEqual((await open()).active, plan);
  assert.deepEqual(JSON.parse(await store.read(one)), plan.v2);
  assert.equal([...objects.keys()].some(key => key.startsWith("objects/")), false);
  assert.equal(objects.has("channels/preview.json"), false);
  await store.write("channels/v2/preview.json", Buffer.from(JSON.stringify({ ...plan.v2, version: "bad" })));
  await assert.rejects(open(), /channels\/v2/);
  assert.equal(writes, 0);
});

test("macOS Git cannot bootstrap a legacy channel", async () => {
  await assert.rejects(gitPublisher({ read: () => null }), /missing channel requires --init-from/);
});

test("interrupted v2 pointer writes leave the active plan intact and rollback retries cleanly",async()=>{
  const { objects, v1, one } = legacyStore();
  let crash = true;
  const store = {read:key=>objects.get(key)??null, write(key,bytes){
    if (crash && key===one) throw Error("interrupted");
    objects.set(key,bytes);
  }};
  const open = ()=>publisher(store,"preview");
  await assert.rejects((await open()).commit(v1, new Map(), { gitOnly: true }),/interrupted/);
  crash = false;
  const first = await gitPublisher(store);
  assert.equal(first.active.release_plan_id, "fixture-plan");
  const signed = Buffer.from("signed");
  const next = buildNextManifest(first.base,sha256(signed));
  const second = await first.commit(next,new Map([[`blobs/git/${sha256(signed).slice(0,2)}/${sha256(signed)}.tar.gz`,signed]]),{gitOnly:true});
  assert.deepEqual(second.v2.components.ui,first.active.v2.components.ui);
  crash = true;
  await assert.rejects((await open()).commit(null,new Map(),{rollback:first.active.release_plan_id}),/interrupted/);
  crash = false;
  assert.equal((await open()).active.release_plan_id, second.release_plan_id);
  const rollback = await (await open()).commit(null,new Map(),{rollback:first.active.release_plan_id});
  assert.equal(rollback.previous_plan_id,second.release_plan_id);
  assert.equal(rollback.rollback_of,first.active.release_plan_id);
  assert.equal("v1" in rollback,false);
});

test("GUI publication survives pointer interruptions, CLI refresh and rollback", async t => {
  // Exercise the real shell authorization against an isolated clean checkout.
  const work = mkdtempSync(join(tmpdir(), "qbase-shell-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  function setEnv(key, value) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) setEnv(key, undefined);
  const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8", timeout: 10000 }).trim();
  git("init", "-q");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "test: shell release");
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "zgq354/qbase", GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "zgq354/qbase/.github/workflows/release-macos-shell.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_SHA: git("rev-parse", "HEAD"),
  };
  for (const [key, value] of Object.entries(env)) setEnv(key, value);

  const { objects, one, v1 } = legacyStore();
  let interrupt;
  const open = () => publisher({
    read: key => objects.get(key) ?? null,
    write(key, bytes) {
      if (key === interrupt) throw Error("interrupted " + key);
      objects.set(key, bytes);
    },
  }, "preview");
  const gui = plan => plan.v2.components.platforms["darwin-arm64"].gui;
  const guiInstaller = plan => plan.v2.components.platforms["darwin-arm64"].gui_installer;
  async function publishGui(gui_version) {
    const writer = await open();
    const bytes = Buffer.from("tray " + gui_version);
    const ref = { ...reference("gui", bytes, "zip"), gui_version, release_notes: { summary: gui_version }, bundle_id: "me.zgq.app.qbase" };
    const dmgBytes = Buffer.from("dmg " + gui_version);
    const path = `installers/preview/darwin-arm64/qbase-${gui_version}-arm64.dmg`;
    const installer = { gui_version, format: "dmg", sha256: sha256(dmgBytes), size: dmgBytes.length, path,
      url: `https://dl-qbase.zgq.me/${path}`, mirrors: [{ id: "mirror-one", label: "Mirror", url: "https://mirror.example/qbase.dmg" }] };
    // Authorize against the same HEAD as the fixture SHA, independent of the PR checkout.
    const cwd = process.cwd();
    process.chdir(work);
    try {
      return await writer.commit(writer.base, new Map(), { gitOnly: true, gui: { ref, bytes },
        guiInstaller: { platform: "darwin-arm64", ref: installer, bytes: dmgBytes } });
    } finally {
      process.chdir(cwd);
    }
  }
  const releaseNotes = { summary: "服务更新" };
  const initial = await (await open()).commit(v1, new Map(), { releaseNotes });
  const first = await publishGui("1.0.0");
  assert.deepEqual(first.v2.release_notes, releaseNotes);
  assert.deepEqual(gui(first).release_notes, { summary: "1.0.0" });
  assert.equal("v1" in first, false);
  assert.deepEqual(first.v2.components.ui, initial.v2.components.ui);
  assert.equal(gui(first).gui_version, "1.0.0");
  assert.equal(guiInstaller(first).gui_version, "1.0.0");
  {
    const writer = await open();
    const dmgBytes = Buffer.from("orphan dmg");
    const path = "installers/preview/darwin-arm64/qbase-2.0.0-arm64.dmg";
    const ref = { gui_version: "2.0.0", format: "dmg", sha256: sha256(dmgBytes), size: dmgBytes.length, path,
      url: `https://dl-qbase.zgq.me/${path}` };
    const cwd = process.cwd();
    process.chdir(work);
    try {
      await assert.rejects(writer.commit(writer.base, new Map(), { gitOnly: true,
        guiInstaller: { platform: "darwin-arm64", ref, bytes: dmgBytes } }), /published together/);
      const guiBytes = Buffer.from("tray 2.0.0");
      const guiRef = { ...reference("gui", guiBytes, "zip"), gui_version: "2.0.0", bundle_id: "me.zgq.app.qbase" };
      await assert.rejects(writer.commit(writer.base, new Map(), { gitOnly: true, gui: { ref: guiRef, bytes: guiBytes } }), /stale Darwin/);
      const existing = guiInstaller(first);
      const conflicting = Buffer.from("different dmg");
      const conflictingRef = { ...existing, sha256: sha256(conflicting), size: conflicting.length };
      await assert.rejects(writer.commit(writer.base, new Map(), { gitOnly: true,
        gui: { ref: gui(first), bytes: Buffer.from("tray 1.0.0") },
        guiInstaller: { platform: "darwin-arm64", ref: conflictingRef, bytes: conflicting } }), /Refusing to overwrite/);
    } finally {
      process.chdir(cwd);
    }
  }

  const bytes = Buffer.from("new CLI");
  const digest = sha256(bytes);
  const refreshWriter = await open();
  const refresh = await refreshWriter.commit({ ...refreshWriter.base, "darwin-arm64-cli": digest },
    new Map([[`blobs/cli/${digest.slice(0,2)}/${digest}.tar.gz`, bytes]]), { releaseNotes: { summary: "再次更新" } });
  assert.equal(refresh.v2.components.platforms["darwin-arm64"].cli.sha256, digest);
  assert.deepEqual(gui(refresh), gui(first));
  assert.deepEqual(guiInstaller(refresh), guiInstaller(first));

  interrupt = "channels/v2/preview.json";
  await assert.rejects(publishGui("2.0.0"), /interrupted/);
  assert.deepEqual((await open()).active, refresh);

  interrupt = undefined;
  const recovered = (await open()).active;
  assert.equal(gui(recovered).gui_version, "1.0.0");
  const recoveredGui = await publishGui("2.0.0");
  assert.equal(gui(recoveredGui).gui_version, "2.0.0");
  assert.equal(guiInstaller(recoveredGui).gui_version, "2.0.0");
  assert.equal(recoveredGui.previous_plan_id, refresh.release_plan_id);

  const rollback = await (await open()).commit(null, new Map(), { rollback: refresh.release_plan_id });
  assert.deepEqual(rollback.v2.release_notes, { summary: "再次更新" });
  assert.deepEqual(gui(rollback).release_notes, { summary: "1.0.0" });
  assert.deepEqual(guiInstaller(rollback), guiInstaller(refresh));
  assert.equal(rollback.previous_plan_id, recoveredGui.release_plan_id);
  assert.equal(rollback.rollback_of, refresh.release_plan_id);
  assert.deepEqual((await open()).active.v2.components, refresh.v2.components);
});
