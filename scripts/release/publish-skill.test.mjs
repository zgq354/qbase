import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { legacyStore } from "./fixtures/release-store.mjs";
import { runPublishSkill } from "./publish-skill.mjs";
import { authorizePublish } from "./release.mjs";

function fixture(version = "0.1.0-beta.10") {
  const { objects, one } = legacyStore();
  const active = JSON.parse(objects.get(one));
  active.version = version;
  const encode = value => Buffer.from(JSON.stringify(value));
  objects.set(one, encode(active));
  objects.set("channels/history/beta/fixture-plan.json", encode({ release_plan_id: "fixture-plan", v2: active }));
  const store = { read: key => objects.get(key), write: (key, value) => objects.set(key, value) };
  const run = (...args) => runPublishSkill({ store, argv: ["--channel", "beta", ...args] });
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
  await assert.rejects(run(...version(10), "--skill-dir", dir), /same version/);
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
  await assert.rejects(runPublishSkill({ argv: ["--channel", "beta", ...version(3)] }), /Only --dry-run/);
  await assert.rejects(run("--publish"), /Unknown option/);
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
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "qbase-auth-"));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  process.chdir(dir);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=qbase", "-c", "user.email=qbase@localhost", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const auth = (channel, workflow, event = "workflow_dispatch") => authorizePublish("skill", channel, {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "zgq354/qbase", GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `zgq354/qbase/.github/workflows/${workflow}.yml@refs/heads/main`,
    GITHUB_EVENT_NAME: event, GITHUB_SHA: head,
  });
  auth("beta", "release-skill");
  auth("canary", "release-skill-canary", "push");
  auth("canary", "release-canary", "push");
  assert.throws(() => auth("stable", "release-skill"), /channel=skill:stable/);
  assert.throws(() => auth("beta", "release-skill", "push"), /event=push/);
  assert.throws(() => auth("beta", "release-canary"), /workflow_ref/);
});
