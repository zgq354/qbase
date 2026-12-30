import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { skillTar } from "./skill-archive.mjs";
import { packSkill } from "./skill-bundle.mjs";
import { refreshSnapshot, readPublicSkill } from "./sync-skill-site.mjs";
import { reference, sha256 } from "./ui.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "qbase-site-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "skills/qbase-vault");
  cpSync("skills/qbase-vault", dir, { recursive: true });
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "references/test.md"), "optional\n");
  mkdirSync(join(root, "docs/releases"), { recursive: true });
  mkdirSync(join(root, "site/skills"), { recursive: true });
  const bundle = packSkill({ dir, channel: "beta", version: "0.1.0-beta.10" });
  const plan = { channel: "beta", release_plan_id: "fixture", components: { skill: bundle.ref } };
  return { root, dir, plan, ...bundle };
}

test("committed snapshot and all public bytes match before site generation", () => {
  readPublicSkill(process.cwd(), { check: true });
});

test("offline promotion ignores source edits and downloads, removes stale output and checks without repair", t => {
  const { root, dir, plan, bytes, entryBytes } = fixture(t);
  refreshSnapshot(root, plan, bytes);
  const snapshot = JSON.parse(readFileSync(join(root, "docs/releases/skill.json")));
  assert.equal(snapshot.source_plan_id, "fixture");
  writeFileSync(join(dir, "SKILL.md"), "unreleased");
  const site = join(root, "site/skills/qbase-vault");
  const manifest = join(root, "site/manifest.json");
  const check = () => readPublicSkill(root, { check: true });
  const skill = readPublicSkill(root);
  assert.equal(skill.version, "0.1.0-beta.10");
  assert.equal(skill.sha256, sha256(entryBytes));
  assert.deepEqual(readFileSync(join(site, "SKILL.md")), entryBytes);
  const guide = join(site, "references/test.md");
  assert.equal(readFileSync(guide, "utf8"), "optional\n");
  writeFileSync(manifest, JSON.stringify({ skill: { ...skill, url: "wrong" } }));
  assert.throws(check, /site manifest/);
  writeFileSync(manifest, JSON.stringify({ skill }));
  check();
  writeFileSync(guide, "edited");
  assert.throws(check, /inventory/);
  assert.equal(readFileSync(guide, "utf8"), "edited");
  rmSync(guide);
  assert.throws(check);
  if (process.platform !== "win32") {
    symlinkSync(join(dir, "references/test.md"), guide);
    assert.throws(check, /test.md/);
  }
  refreshSnapshot(root, plan, bytes);
  const stale = join(site, "obsolete");
  writeFileSync(stale, "");
  assert.throws(check, /inventory/);
  assert.throws(() => readPublicSkill(root), /inventory/);
  assert.ok(existsSync(stale));
  refreshSnapshot(root, plan, bytes);
  assert.ok(!existsSync(stale));
  check();
  assert.ok(!existsSync(join(root, "docs/releases/downloads.json")));
  assert.ok(!existsSync(join(root, "docs/releases/skill")));
});

test("pnpm site:sync rejects a hand-edited public entry before writing any output", t => {
  const { root, plan, bytes } = fixture(t);
  refreshSnapshot(root, plan, bytes);
  mkdirSync(join(root, "scripts"));
  cpSync("scripts/sync-site.mjs", join(root, "scripts/sync-site.mjs"));
  symlinkSync(resolve("scripts/release"), join(root, "scripts/release"), "junction");
  const script = JSON.parse(readFileSync("package.json")).scripts["site:sync"];
  writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, scripts: { "site:sync": script } }));
  const entry = join(root, "site/skills/qbase-vault/SKILL.md");
  const metadata = join(root, "docs/releases/skill.json");
  const original = readFileSync(metadata);
  writeFileSync(entry, "edited");
  const result = spawnSync("pnpm", ["site:sync"], {
    cwd: root, encoding: "utf8", shell: process.platform === "win32",
    env: { ...process.env, npm_config_offline: "true", npm_config_verify_deps_before_run: "false" },
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /SKILL.md digest.*sync-skill-site\.mjs --manifest/);
  assert.equal(readFileSync(entry, "utf8"), "edited");
  assert.deepEqual(readFileSync(metadata), original);
  assert.ok(!existsSync(join(root, "site/manifest.json")));
});

test("failed metadata commit restores the previous tree and successful promotion retires references", t => {
  const { root, dir, plan, bytes } = fixture(t);
  refreshSnapshot(root, plan, bytes);
  const before = readPublicSkill(root);
  rmSync(join(dir, "references/test.md"));
  const next = packSkill({ dir, channel: "beta", version: "0.1.0-beta.11" });
  const promote = () => refreshSnapshot(root, { ...plan, components: { skill: next.ref } }, next.bytes);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(root, "docs/releases/skill.json")) throw Error("metadata write failed");
    rename(from, to);
  });
  assert.throws(promote, /metadata write failed/);
  mock.mock.restore();
  assert.deepEqual(readPublicSkill(root), before);
  const guide = join(root, "site/skills/qbase-vault/references/test.md");
  assert.ok(existsSync(guide));
  promote();
  assert.equal(readPublicSkill(root).version, "0.1.0-beta.11");
  assert.ok(!existsSync(guide));
});

test("reject mismatched digests, incompatible releases and unsafe archives before writing", t => {
  const { root, ref, plan, bytes, manifestBytes, entryBytes } = fixture(t);
  function reject(changes, error, archive = bytes) {
    const components = { skill: { ...ref, ...changes } };
    assert.throws(() => refreshSnapshot(root, { ...plan, components }, archive), error);
    assert.ok(!existsSync(join(root, "site/skills/qbase-vault")));
    assert.ok(!existsSync(join(root, "docs/releases/skill.json")));
  }
  const bad = "0".repeat(64);
  reject({ sha256: bad, path: "blobs/skill/00/" + bad + ".tar.gz" }, /archive digest/);
  reject({ manifest_sha256: bad }, /manifest digest/);
  reject({ entry_sha256: bad }, /SKILL.md digest/);
  for (const min_cli_version of ["0.1.0-beta.4", "0.1.0-beta.10", "0.2.0-beta.1"]) {
    reject({ min_cli_version }, /CLI baseline/);
  }
  reject({ requires_capabilities: ["future"] }, /required capabilities/);
  reject({ skill_version: "0.1.0-beta.11" }, /frontmatter/);
  for (const [path, error] of [["../escape", /Unsafe/], ["references/test.md", /inventory/], ["skill.json", /skill.json/], [null, /SKILL.md/]]) {
    const files = new Map([["skill-manifest.json", manifestBytes]]);
    if (path) {
      files.set("SKILL.md", entryBytes);
      files.set(path, Buffer.from("changed"));
    }
    const archive = gzipSync(skillTar(files));
    reject(reference("skill", archive, "tar.gz"), error, archive);
  }
});
