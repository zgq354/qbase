import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { skillTar } from "./skill-archive.mjs";
import { packSkill } from "./skill-bundle.mjs";
import { refreshSnapshot, syncSkillSite } from "./sync-skill-site.mjs";
import { reference, sha256 } from "./ui.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "qbase-site-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "skills/qbase-vault");
  cpSync("skills/qbase-vault", dir, { recursive: true });
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "references/test.md"), "optional\r\n");
  mkdirSync(join(root, "docs/releases"), { recursive: true });
  const bundle = packSkill({ dir, channel: "beta", version: "0.1.0-beta.10" });
  const plan = { channel: "beta", release_plan_id: "fixture", components: { skill: bundle.ref } };
  return { root, dir, plan, ...bundle };
}

test("committed snapshot and all public bytes match before site generation", () => {
  syncSkillSite(process.cwd(), { check: true });
});

test("offline promotion ignores source edits and downloads, removes stale output and checks without repair", t => {
  const { root, dir, plan, bytes, entryBytes } = fixture(t);
  refreshSnapshot(root, plan, bytes);
  const snapshot = JSON.parse(readFileSync(join(root, "docs/releases/skill.json")));
  assert.equal(snapshot.source_plan_id, "fixture");
  writeFileSync(join(dir, "SKILL.md"), "unreleased");
  const site = join(root, "site/skills/qbase-vault");
  const manifest = join(root, "site/manifest.json");
  const check = () => syncSkillSite(root, { check: true });
  const skill = syncSkillSite(root);
  assert.equal(skill.version, "0.1.0-beta.10");
  assert.equal(skill.sha256, sha256(entryBytes));
  assert.deepEqual(readFileSync(join(site, "SKILL.md")), entryBytes);
  const guide = join(site, "references/test.md");
  assert.equal(readFileSync(guide, "utf8"), "optional\r\n");
  writeFileSync(manifest, JSON.stringify({ skill: { ...skill, url: "wrong" } }));
  assert.throws(check, /site manifest/);
  writeFileSync(manifest, JSON.stringify({ skill }));
  check();
  writeFileSync(guide, "edited");
  assert.throws(check, /site files/);
  assert.equal(readFileSync(guide, "utf8"), "edited");
  syncSkillSite(root);
  const stale = join(site, "obsolete");
  writeFileSync(stale, "");
  assert.throws(check, /site files/);
  syncSkillSite(root);
  assert.ok(!existsSync(stale));
  check();
  assert.ok(!existsSync(join(root, "docs/releases/downloads.json")));
  const source = join(root, "docs/releases/skill/references/test.md");
  writeFileSync(source, "edited");
  assert.throws(() => syncSkillSite(root), /inventory/);
  assert.equal(readFileSync(guide, "utf8"), "optional\r\n");
  if (process.platform !== "win32") {
    rmSync(source);
    symlinkSync(join(dir, "references/test.md"), source);
    assert.throws(check, /test.md/);
  }
});

test("reject mismatched digests, incompatible releases and unsafe archives before writing", t => {
  const { root, ref, plan, bytes, manifestBytes, entryBytes } = fixture(t);
  function reject(changes, error, archive = bytes) {
    const components = { skill: { ...ref, ...changes } };
    assert.throws(() => refreshSnapshot(root, { ...plan, components }, archive), error);
    assert.ok(!existsSync(join(root, "docs/releases/skill")));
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
