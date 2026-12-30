import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, symlinkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canaryTargets } from "./canary-paths.mjs";
import { legacyStore } from "./fixtures/release-store.mjs";
import { runPublishSkill } from "./publish-skill.mjs";
import { authorizePublish } from "./release.mjs";

test.beforeEach(t => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "qbase-auth-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  cpSync("skills/qbase-vault", join(dir, "skills/qbase-vault"), { recursive: true });
  process.chdir(dir);
  writeFileSync("notes", "发布说明\n");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const original = process.env;
  process.env = { ...original, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "zgq354/qbase",
    GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_WORKFLOW_REF: "zgq354/qbase/.github/workflows/release-skill.yml@refs/heads/main" };
  t.after(() => { process.env = original; });
});

function fixture(version = "0.1.0-beta.10") {
  const { objects, one } = legacyStore();
  const active = JSON.parse(objects.get(one));
  active.version = version;
  const encode = value => Buffer.from(JSON.stringify(value));
  objects.set(one, encode(active));
  objects.set("channels/history/beta/fixture-plan.json", encode({ release_plan_id: "fixture-plan", v2: active }));
  const store = { read: key => objects.get(key), write: (key, value) => objects.set(key, value) };
  const run = (...args) => runPublishSkill({ store, argv: ["--channel", "beta", ...(args.includes("--dry-run") ? [] : ["--publish"]), ...args] });
  return { objects, store, active, run };
}

const version = n => ["--version", "0.1.0-beta." + n];

test("only compare strict versions within a channel and enforce minimum before writing", async () => {
  for (const cli of ["0.1.0-beta.2", "0.1.0-canary.236", "0.1.0", "0.1.0-beta.03"]) {
    const { run, objects } = fixture(cli);
    const before = new Map(objects);
    await assert.rejects(run(...version(1)), /min_cli_version|active CLI version/);
    assert.deepEqual(objects, before);
  }
  await fixture("0.1.0-beta.3").run(...version(1));
});

test("allow exact retries, reject changed content, metadata and numeric downgrade", async t => {
  const { run, objects } = fixture();
  const first = await run(...version(9));
  assert.deepEqual((await run(...version(9))).v2.components.skill, first.v2.components.skill);
  await run(...version(10));
  const before = new Map(objects);
  await assert.rejects(run(...version(9)), /downgrade/);
  await assert.rejects(run(...version(10), "--summary", "changed"), /same version/);
  const dir = mkdtempSync(join(tmpdir(), "qbase-skill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync("skills/qbase-vault", dir, { recursive: true });
  writeFileSync(join(dir, "extra.md"), "different");
  await assert.rejects(run("--dry-run", ...version(10), "--skill-dir", dir), /same version/);
  assert.deepEqual(objects, before);
});

test("dry run verifies history and pointer without calling backing writes", async t => {
  const { run, store, active } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "qbase-notes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notes = join(dir, "notes");
  writeFileSync(notes, "更新引导\n");
  store.write = () => assert.fail("unexpected write");
  const plan = await run("--dry-run", ...version(3), "--notes-file", notes);
  assert.equal(plan.v2.components.skill.summary, "更新引导");
  assert.equal(plan.previous_plan_id, active.release_plan_id);
  assert.deepEqual(plan.v2.components.platforms, active.components.platforms);
  await assert.rejects(runPublishSkill({ argv: ["--channel", "beta", ...version(3)] }), /exactly one/);
  await assert.rejects(run("--publish", "--dry-run"), /exactly one/);
});

test("independent rollback restores only Skill and checks current CLI compatibility", async () => {
  const { run, objects, store } = fixture();
  const old = await run(...version(1));
  const current = await run(...version(2));
  const id = current.release_plan_id;
  const key = "channels/history/beta/" + id + ".json";
  const setActive = version => {
    current.v2.version = version;
    current.v2.components.ui.ui_version = "new";
    current.v2.components.platforms["win32-x64"].portable.path = "new.zip";
    objects.set(key, Buffer.from(JSON.stringify(current)));
    objects.set("channels/v2/beta.json", Buffer.from(JSON.stringify(current.v2)));
  };
  store.write = () => assert.fail("unexpected write");
  setActive("0.1.0-beta.11");
  const rollback = () => run("--dry-run", "--rollback", old.release_plan_id);
  const restored = await rollback();
  assert.equal(restored.skill_rollback_of, old.release_plan_id);
  assert.equal(restored.v2.version, current.v2.version);
  assert.deepEqual(restored.v2.components, { ...current.v2.components, skill: old.v2.components.skill });
  await assert.rejects(run("--dry-run", "--rollback", "fixture-plan"), /Missing historical Skill/);
  setActive("0.1.0-beta.2");
  await assert.rejects(rollback(), /min_cli_version/);
});

test("Skill workflow authorization is channel-specific and stable remains closed", t => {
  const head = process.env.GITHUB_SHA;
  const auth = (channel, workflow, event = "workflow_dispatch") => authorizePublish("skill", channel, {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "zgq354/qbase", GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `zgq354/qbase/.github/workflows/${workflow}.yml@refs/heads/main`,
    GITHUB_EVENT_NAME: event, GITHUB_SHA: head,
  });
  auth("beta", "release-skill");
  for (const workflow of ["release-canary", "release-skill-canary"]) {
    auth("canary", workflow, "push");
    auth("canary", workflow);
    assert.throws(() => auth("canary", workflow, "pull_request"), /event=/);
  }
  assert.throws(() => auth("canary", "release-skill"), /workflow_ref/);
  assert.throws(() => auth("stable", "release-skill"), /channel=skill:stable/);
  assert.throws(() => auth("beta", "release-skill", "push"), /event=push/);
  assert.throws(() => auth("beta", "release-canary"), /workflow_ref/);
});

test("publish and rollback verify immutable objects before replacing and reading the pointer", async () => {
  const { store, run } = fixture();
  const events = [];
  for (const method of ["read", "write"]) {
    const original = store[method];
    store[method] = (key, bytes, immutable) => {
      events.push([method, key, immutable]);
      return original(key, bytes, immutable);
    };
  }
  function verify(plan, upload) {
    const writes = events.filter(([method]) => method === "write");
    assert.deepEqual(writes, [
      ...(upload ? [["write", plan.v2.components.skill.path, true]] : []),
      ["write", "channels/history/beta/" + plan.release_plan_id + ".json", true],
      ["write", "channels/v2/beta.json", false],
    ]);
    for (const event of writes) assert.deepEqual(events[events.indexOf(event) + 1], ["read", event[1], undefined]);
    events.length = 0;
  }
  const first = await run(...version(1), "--notes-file", "notes");
  assert.equal(first.v2.components.skill.summary, "发布说明");
  verify(first, true);
  verify(await run(...version(2)), true);
  const restored = await run("--rollback", first.release_plan_id);
  assert.deepEqual(restored.v2.components, first.v2.components);
  verify(restored, false);
});

test("invalid inputs or unauthorized publish stop before store access", async () => {
  const { store, run } = fixture();
  let reads = 0;
  store.read = () => { reads++; };
  symlinkSync(join(process.cwd(), "skills"), "linked", "junction");
  for (const args of [[], ["--rollback", "../plan"], ["--rollback", "id", ...version(1)],
    [...version(1), "--summary", "a", "--notes-file", "notes"], [...version(1), "--summary", "a\nb"],
    [...version(1), "--summary", "a".repeat(281)], [...version(1), "--notes-file", "../notes"],
    [...version(1), "--notes-file", "linked/qbase-vault/SKILL.md"]]) await assert.rejects(run(...args));
  process.env.GITHUB_EVENT_NAME = "push";
  await assert.rejects(run(...version(1)), /event=push/);
  await assert.rejects(run("--rollback", "id"), /event=push/);
  process.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  writeFileSync("notes", "dirty");
  await assert.rejects(run(...version(1)), /dirty/);
  assert.equal(reads, 0);
});

test("one canary job orders mixed pushes and skips unrelated components", () => {
  const skill = "skills/qbase-vault/references/guide.md";
  for (const path of [skill, "scripts/release/skill-bundle.mjs", "scripts/release/publish-skill.mjs",
    "scripts/release/skill-archive.mjs", ".github/workflows/release-skill.yml"])
    assert.deepEqual(canaryTargets([path]), { cli: false, skill: true });
  for (const path of ["packages/runtime-node/src/cli.ts", "packages/ui/build.ts", "packages/core/src/main.ts", "pnpm-lock.yaml"]) {
    assert.deepEqual(canaryTargets([path]), { cli: true, skill: false });
    assert.deepEqual(canaryTargets([skill, path]), { cli: true, skill: true });
  }
  assert.deepEqual(canaryTargets(["docs/skill.md"]), { cli: false, skill: false });
  const { parse } = createRequire(new URL("../../packages/core/package.json", import.meta.url))("yaml");
  const workflow = name => parse(readFileSync(new URL(`../../.github/workflows/release-${name}.yml`, import.meta.url), "utf8"));
  const canary = workflow("canary");
  assert.equal(canary.jobs.changes.steps.at(-1).env.BEFORE, "${{ github.event.before }}");
  const job = canary.jobs["deploy-canary-cli"];
  assert.deepEqual(job.concurrency, { group: "dl-qbase-canary-channel", "cancel-in-progress": false });
  const steps = job.steps.filter(step => step.run?.includes("--publish"));
  assert.equal(steps.length, 2);
  assert.match(steps[0].run, /publish-cli.mjs --publish --channel canary/);
  assert.equal(steps[0].if, "needs.changes.outputs.cli == 'true'");
  assert.equal(steps[0]["continue-on-error"], undefined);
  assert.equal(steps[1].run, "node scripts/release/publish-skill.mjs --publish --channel canary");
  assert.equal(steps[1].if, "success() && needs.changes.outputs.skill == 'true'");
  const beta = workflow("skill");
  assert.deepEqual(Object.keys(beta.on), ["workflow_dispatch"]);
  assert.deepEqual(beta.on.workflow_dispatch.inputs.channel.options, ["beta"]);
  assert.deepEqual(beta.jobs.publish.concurrency, { group: "dl-qbase-beta-channel", "cancel-in-progress": false });
});

test("failed history readback leaves the active pointer intact", async () => {
  const { store, objects, run } = fixture();
  const pointer = "channels/v2/beta.json";
  const before = objects.get(pointer);
  const write = store.write;
  store.write = (key, bytes) => write(key, key.startsWith("channels/history/") ? Buffer.from("{}") : bytes);
  await assert.rejects(run(...version(1)), /channels\/history/);
  assert.deepEqual(objects.get(pointer), before);
});
