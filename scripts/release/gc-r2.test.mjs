import { skillPackage } from "./fixtures/release-store.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { encodeR2Key, parseGcArgs, planR2Gc } from "./gc-r2.mjs";

function manifest(channel, id, refs = []) {
  const platforms = {};
  for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
    platforms[platform] = {};
    for (const name of ["node", "git", "cli"]) platforms[platform][name] = { path: `blobs/${name}/${id.slice(0,2)}/${id}-${platform}-${name}.tar.gz` };
  }
  refs.forEach((path, i) => { platforms["darwin-arm64"][i ? "gui_installer" : "gui"] = { path }; });
  return { schema_version: 2, channel, release_plan_id: id, components: { ui: { path: `blobs/ui/${id}.tar.gz` }, platforms } };
}
function setup() {
  const v2Channels = { beta: manifest("beta", "p-active"), stable: manifest("stable", "s-active"), canary: manifest("canary", "c-0") };
  const historyPlans = {};
  for (const [channel, prefix, count] of [["beta", "p", 3], ["stable", "s", 2], ["canary", "c", 8]]) for (let i=0;i<count;i++) {
    const id = `${prefix}-${i}`;
    historyPlans[`channels/history/${channel}/${id}.json`] = { release_plan_id: id, v1: { legacy: true }, v2: { ...manifest(channel, id, [`installers/${channel}/${id}.exe`]), published_at: `2026-01-${String(i+1).padStart(2,"0")}T00:00:00Z` } };
  }
  historyPlans[`channels/history/canary/c-0.json`].v2 = manifest("canary", "c-0");
  const keys = ["channels/v2/beta.json", "channels/v2/stable.json", "channels/v2/canary.json", ...Object.keys(historyPlans), "objects/old.tar.gz", "channels/beta.json", "blobs/cli/dead.zip", "blobs/cli/unused-portable.zip", "installers/canary/old.exe", "installers/beta/old.exe"];
  for (const channel of Object.keys(v2Channels)) {
    const m = v2Channels[channel]; keys.push(m.components.ui.path);
    for (const parts of Object.values(m.components.platforms)) for (const part of ["node","git","cli","gui","gui_installer"]) if (parts[part]?.path) keys.push(parts[part].path);
  }
  for (const plan of Object.values(historyPlans)) {
    keys.push(plan.v2.components.ui.path);
    for (const parts of Object.values(plan.v2.components.platforms)) for (const part of ["node","git","cli","gui","gui_installer"]) if (parts[part]?.path) keys.push(parts[part].path);
  }
  return { v2Channels, historyPlans, objects: [...new Set(keys)].map(key => ({ key, size: 1024, last_modified: "2020-01-01T00:00:00.000Z" })) };
}

test("GC args default dry-run and enforce retention and bucket values", () => {
  assert.deepEqual(parseGcArgs([]), { mode: "--dry-run", dryRun: true, keepCanaryHistory: 5, minAgeHours: 24, bucket: "dl-qbase" });
  assert.equal(parseGcArgs(["--apply", "--keep-canary-history", "1", "--bucket", "bucket-1"]).dryRun, false);
  assert.equal(parseGcArgs(["--min-age-hours", "720"]).minAgeHours, 720);
  for (const args of [["--keep-canary-history", "0"], ["--keep-canary-history", "05"], ["--keep-canary-history", "101"], ["--keep-canary-history", "1.5"], ["--min-age-hours", "0"], ["--min-age-hours", "721"], ["--min-age-hours", "05"], ["--wat"], ["--bucket", "bad/name"]]) assert.throws(() => parseGcArgs(args));
});

test("R2 object key encoding preserves slash separators and encodes segment characters", () => {
  assert.equal(encodeR2Key("channels/history/beta/plan id#.json"), "channels/history/beta/plan%20id%23.json");
});

test("GC grace window protects recent and unknown modification times", () => {
  const input = setup();
  const now = Date.parse("2026-12-28T12:00:00.000Z");
  const objects = [
    { key: "blobs/recent.bin", size: 11, last_modified: "2026-12-28T11:30:00.000Z" },
    { key: "objects/old.bin", size: 13, last_modified: "2026-12-27T11:59:59.000Z" },
    { key: "installers/missing-time.exe", size: 17 },
    { key: "channels/history/beta/bad-time.json", size: 19, last_modified: "not-a-date" },
  ];
  const plan = planR2Gc({ ...input, objects, minAgeHours: 24, now });
  assert.ok(!plan.deletions.some(item => item.key === "blobs/recent.bin"));
  assert.ok(plan.deletions.some(item => item.key === "objects/old.bin"));
  assert.ok(!plan.deletions.some(item => item.key === "installers/missing-time.exe"));
  assert.ok(!plan.deletions.some(item => item.key === "channels/history/beta/bad-time.json"));
});

test("GC retains referenced Darwin DMGs and applies age protection to unreferenced DMGs", () => {
  const input = setup();
  const active = input.v2Channels.beta.components.platforms["darwin-arm64"];
  active.gui_installer = { path: "installers/beta/darwin-arm64/qbase-2.0.0-arm64.dmg" };
  const retained = input.historyPlans["channels/history/beta/p-2.json"].v2.components.platforms["darwin-arm64"];
  retained.gui_installer = { path: "installers/beta/darwin-arm64/qbase-1.0.0-arm64.dmg" };
  const old = Date.parse("2026-12-20T00:00:00.000Z");
  const recent = Date.parse("2026-12-29T00:30:00.000Z");
  const objects = [
    { key: "installers/beta/darwin-arm64/qbase-2.0.0-arm64.dmg", size: 100, last_modified: new Date(old).toISOString() },
    { key: "installers/beta/darwin-arm64/qbase-1.0.0-arm64.dmg", size: 100, last_modified: new Date(old).toISOString() },
    { key: "installers/beta/darwin-arm64/qbase-dead-old-arm64.dmg", size: 100, last_modified: new Date(old).toISOString() },
    { key: "installers/beta/darwin-arm64/qbase-dead-recent-arm64.dmg", size: 100, last_modified: new Date(recent).toISOString() },
  ];
  const plan = planR2Gc({ ...input, objects, minAgeHours: 24, now: Date.parse("2026-12-29T01:00:00.000Z") });
  const deleted = new Set(plan.deletions.map(item => item.key));
  assert.ok(!deleted.has(objects[0].key));
  assert.ok(!deleted.has(objects[1].key));
  assert.ok(deleted.has(objects[2].key));
  assert.ok(!deleted.has(objects[3].key));
});

test("GC keeps active channels, stable and beta history, and a bounded canary window", () => {
  const input = setup();
  const plan = planR2Gc({ ...input, keepCanaryHistory: 3 });
  for (const key of ["channels/v2/beta.json", "channels/v2/stable.json", "channels/v2/canary.json", "channels/history/beta/p-0.json", "channels/history/beta/p-2.json", "channels/history/stable/s-0.json", "channels/history/stable/s-1.json", "channels/history/canary/c-0.json", "channels/history/canary/c-7.json", "channels/history/canary/c-6.json"]) assert.ok(!plan.deletions.some(item => item.key === key), key);
  for (const key of ["channels/history/canary/c-4.json", "objects/old.tar.gz", "channels/beta.json", "blobs/cli/dead.zip", "blobs/cli/unused-portable.zip", "installers/canary/old.exe", "installers/beta/old.exe"]) assert.ok(plan.deletions.some(item => item.key === key), key);
  assert.ok(plan.byPrefix["objects/"].deleteCount > 0);
  assert.equal(plan.deleteCount, plan.deletions.length);
});

test("GC protects the six immutable migration Node and Git blobs and prints every deletion", () => {
  const input = setup();
  const fixture = JSON.parse(readFileSync("scripts/release/fixtures/e608a4c.json", "utf8"));
  const objects = ["linux-x64", "darwin-arm64", "win32-x64"].flatMap(platform => ["node", "git"].map(part => {
    const hash = fixture[`${platform}-${part}`];
    const ext = platform === "win32-x64" ? "zip" : "tar.gz";
    return { key: `blobs/${part}/${hash.slice(0, 2)}/${hash}.${ext}`, size: 100, last_modified: "2025-01-01T00:00:00Z" };
  }));
  const plan = planR2Gc({ ...input, objects, now: Date.parse("2026-12-29T00:00:00Z"), minAgeHours: 24 });
  assert.equal(plan.deleteCount, 0);
  assert.match(readFileSync("scripts/release/gc-r2.mjs", "utf8"), /deletions: plan\.deletions\.map/);
});

test("GC retires legacy preview pointer, history, and unreferenced preview installers once past grace window", () => {
  const input = setup();
  const legacyPreviewKeys = [
    "channels/v2/preview.json",
    "channels/history/preview/prev-live.json",
    "installers/preview/darwin-arm64/qbase-0.1.0-beta.2-arm64.dmg",
    "installers/preview/win32-x64/qbase-setup-0.1.0-beta.2.exe",
  ];
  const objects = [
    ...input.objects,
    ...legacyPreviewKeys.map(key => ({ key, size: 1024, last_modified: "2020-01-01T00:00:00.000Z" })),
  ];
  const plan = planR2Gc({ objects, v2Channels: input.v2Channels, historyPlans: input.historyPlans, keepCanaryHistory: 3 });
  const deleted = new Set(plan.deletions.map(item => item.key));
  for (const key of legacyPreviewKeys) assert.ok(deleted.has(key), `expected retired preview object deletable: ${key}`);
});

test("GC fails closed for corrupt active manifests and needs beta or canary", () => {
  const input = setup();
  assert.throws(() => planR2Gc({ ...input, v2Channels: { ...input.v2Channels, stable: { schema_version: 1 } } }), /Invalid active v2 manifest/);
  assert.throws(() => planR2Gc({ ...input, v2Channels: { stable: input.v2Channels.stable } }), /beta or canary/);
});

test("manual workflow defaults to dry-run and is restricted to main", () => {
  const workflow = readFileSync(".github/workflows/r2-gc.yml", "utf8");
  assert.match(workflow, /dry_run:\s+type: boolean\s+default: true/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /actions\/setup-node@v7/);
  assert.match(workflow, /\^\[1-9\]\[0-9\]\*\$/);
  assert.match(workflow, /min_age_hours:\s+type: string\s+default: "24"/);
  assert.match(workflow, /--min-age-hours "\$MIN_AGE_HOURS"/);
});

test("GC protects old Skill archives across channels, retained history and independent rollback", () => {
  const input = setup();
  const attach = (target, n) => {
    target.components.skill = skillPackage(n, target.channel).ref;
  };
  const history = id => input.historyPlans[`channels/history/${id}.json`].v2;
  attach(input.v2Channels.beta, 1);
  attach(history("beta/p-1"), 2);
  attach(history("stable/s-0"), 3);
  attach(history("canary/c-7"), 4);
  attach(history("canary/c-1"), 5);
  attach(history("canary/c-2"), 6);
  attach(input.v2Channels.stable, 5);
  attach(history("canary/c-3"), 7);
  attach(input.v2Channels.canary, 7);
  const objects = [1,2,3,4,5,6,7].map(n => ({ key: skillPackage(n).ref.path, size: 7, last_modified: "2020-01-01T00:00:00Z" }));
  assert.deepEqual(planR2Gc({ ...input, objects, keepCanaryHistory: 2 }).deletions, [objects[5]]);
});

test("GC aborts on invalid Skill references before filtering history", () => {
  const { ref } = skillPackage();
  for (const skill of [null, 1, [], {}, { ...ref, path: undefined }, { ...ref, path: "blobs/skill/../x.tar.gz" },
    { ...ref, entry_sha256: "broken" }, { ...ref, size: 0 }]) {
    const input = setup();
    for (const target of [input.v2Channels.beta, input.historyPlans["channels/history/beta/p-1.json"].v2,
      input.historyPlans["channels/history/canary/c-1.json"].v2]) {
      target.components.skill = skill;
      assert.throws(() => planR2Gc(input), /Skill/);
      delete target.components.skill;
    }
  }
});
