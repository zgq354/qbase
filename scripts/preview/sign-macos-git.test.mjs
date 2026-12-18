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

import {dryRunStore, publisher} from "./release.mjs";
import {sha256} from "./ui.mjs";
import fixture from "./fixtures/e608a4c.json" with {type:"json"};

function legacyStore() {
  const objects = new Map();
  const v1 = {...fixture};
  for (const key of Object.keys(v1).filter(key=>key.includes("-"))) {
    const bytes = Buffer.from(key);
    v1[key] = sha256(bytes);
    objects.set("objects/"+v1[key]+(key.startsWith("win")?".zip":".tar.gz"),bytes);
  }
  const one = "channels/preview.json";
  objects.set(one,Buffer.from(JSON.stringify(v1)));
  return { objects, v1, one };
}

test("dry-run validates old objects and v2, including bootstrap and recovery without remote writes", async () => {
  const { objects, v1, one } = legacyStore();
  let writes = 0;
  const remote = { read: key => objects.get(key) ?? null, write() { writes++; } };
  const store = dryRunStore(remote);
  const open = () => publisher(store, "preview");
  const key = "objects/" + v1["linux-x64-node"] + ".tar.gz";
  const original = objects.get(key);
  objects.set(key, Buffer.from("bad"));
  await assert.rejects(open(), /objects/);
  objects.set(key, original);
  const plan = await (await open()).commit(v1);
  await store.write(one, objects.get(one));
  assert.deepEqual((await open()).active, plan);
  assert.deepEqual(JSON.parse(await store.read(one)), plan.v1);
  await store.write("channels/v2/preview.json", Buffer.from(JSON.stringify({ ...plan.v2, version: "bad" })));
  await assert.rejects(open(), /channels\/v2/);
  assert.equal(writes, 0);
});

test("macOS Git cannot bootstrap a legacy channel", async () => {
  const { objects } = legacyStore();
  await assert.rejects(gitPublisher({ read: key => objects.get(key) ?? null }), /requires an active v2 release plan/);
});

test("recover interrupted legacy bootstrap, Git-only revision and rollback",async()=>{
  const { objects, v1, one } = legacyStore();
  let crash = true;
  const store = {read:key=>objects.get(key)??null, write(key,bytes){
    if (crash && key===one) throw Error("interrupted");
    objects.set(key,bytes);
  }};
  const open = ()=>publisher(store,"preview");
  await assert.rejects((await open()).commit(v1),/interrupted/);
  crash = false;
  const first = await gitPublisher(store);
  const signed = Buffer.from("signed");
  const next = buildNextManifest(first.base,sha256(signed));
  const second = await first.commit(next,new Map([["objects/"+sha256(signed)+".tar.gz",signed]]),{gitOnly:true});
  assert.deepEqual(second.v2.components.ui,first.active.v2.components.ui);
  crash = true;
  await assert.rejects((await open()).commit(null,new Map(),{rollback:first.active.release_plan_id}),/interrupted/);
  crash = false;
  const recovered = await open();
  assert.equal(recovered.active.previous_plan_id,second.release_plan_id);
  assert.equal(recovered.active.rollback_of,first.active.release_plan_id);
  assert.notEqual(recovered.active.release_plan_id,first.active.release_plan_id);
  objects.delete(one);
  await assert.rejects(open(),/conflict/);
  objects.delete("channels/v2/preview.json");
  await assert.rejects(open(),/init-from/);
  const initial = await publisher(store,"preview","scripts/preview/fixtures/e608a4c.json");
  crash = true;
  await assert.rejects(initial.commit(v1),/interrupted/);
  crash = false;
  assert.ok((await open()).active.init_from);
});
