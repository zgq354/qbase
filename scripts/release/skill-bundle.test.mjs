import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import paths from "./fixtures/skill-paths.json" with { type: "json" };
import { packSkill, validateSkillPath } from "./skill-bundle.mjs";
import { sha256 } from "./ui.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "qbase-skill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync("skills/qbase-vault", dir, { recursive: true });
  return { dir, channel: "beta", version: "0.1.0-beta.10" };
}

function unpack(bytes) {
  assert.equal(bytes.readUInt32LE(4), 0);
  const tar = gunzipSync(bytes);
  const files = new Map();
  let offset = 0;
  while (offset < tar.length - 1024) {
    const h = tar.subarray(offset, offset + 512);
    const octal = (start, end) => parseInt(h.toString("ascii", start, end), 8);
    const path = h.toString("latin1", 0, 100).replace(/\0+$/, "");
    const size = octal(124, 136);
    assert.equal(h.toString("latin1", 257, 265), "ustar\x0000");
    assert.equal(h[156], 48);
    assert.ok(h.subarray(345).every(x => !x));
    assert.deepEqual([octal(100, 108), octal(108, 116), octal(116, 124), octal(136, 148)], [0o644, 0, 0, 0]);
    const sum = octal(148, 156);
    h.fill(32, 148, 156);
    assert.equal(h.reduce((a, b) => a + b), sum);
    assert.ok(!files.has(path));
    offset += 512;
    files.set(path, tar.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(tar.subarray(offset), Buffer.alloc(1024));
  return files;
}

test("deterministic USTAR, exact file digests and memory-only version injection", t => {
  const options = fixture(t);
  const { dir, version } = options;
  mkdirSync(join(dir, "references"));
  const path = "references/" + "a".repeat(89);
  writeFileSync(join(dir, path), "示例");
  writeFileSync(join(dir, "references/z.md"), "z");
  const snapshot = () => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(x => x.isFile()).map(x => readFileSync(join(x.parentPath, x.name)));
  const before = snapshot();
  const bundle = packSkill(options);
  assert.deepEqual(packSkill(options), bundle);
  assert.deepEqual(snapshot(), before);
  const { bytes, ref, entryBytes, manifestBytes } = bundle;
  const files = unpack(bytes);
  assert.deepEqual([...files.keys()], ["SKILL.md", path, "references/z.md", "skill-manifest.json"]);
  assert.deepEqual(files.get("skill-manifest.json"), manifestBytes);
  assert.deepEqual(files.get("SKILL.md"), entryBytes);
  assert.equal(entryBytes.toString(), readFileSync(join(dir, "SKILL.md"), "utf8").replace(/^version: .*$/m, "version: " + version));
  assert.deepEqual([ref.sha256, ref.entry_sha256, ref.manifest_sha256], [bytes, entryBytes, manifestBytes].map(sha256));
  assert.deepEqual(JSON.parse(manifestBytes), {
    schema_version: 1, name: "qbase-vault", skill_version: version,
    files: ["SKILL.md", path, "references/z.md"].map(path => ({ path, size: files.get(path).length, sha256: sha256(files.get(path)) })),
  });
});

test("portable paths and channel-specific metadata", t => {
  paths.valid.forEach(validateSkillPath);
  for (const path of [...paths.invalid, "x".repeat(101)]) assert.throws(() => validateSkillPath(path), /Unsafe/);
  const options = fixture(t);
  assert.throws(() => packSkill({ ...options, version: "0.1.0-canary.1" }), /skill_version/);
  assert.throws(() => packSkill({ ...options, channel: "stable", version: "0.1.0" }), /min_cli_version/);
  assert.equal(packSkill({ ...options, channel: "canary", version: "0.1.0-canary.236" }).ref.min_cli_version, "0.1.0-canary.200");
});

test("reject unsafe source entries and oversized bundles", t => {
  for (const [create, error] of [
    [dir => symlinkSync("SKILL.md", join(dir, "link")), /Unsafe/],
    [dir => linkSync(join(dir, "SKILL.md"), join(dir, "link")), /Unsafe/],
    [dir => writeFileSync(join(dir, ".env"), ""), /Unsafe/],
    [dir => writeFileSync(join(dir, "SKILL-MANIFEST.json"), ""), /Duplicate/],
    [dir => { mkdirSync(join(dir, "Docs")); mkdirSync(join(dir, "docs")); }, /Duplicate|EEXIST/],
    [dir => writeFileSync(join(dir, "SKILL.md"), Buffer.alloc(262145)), /Oversized SKILL/],
    [dir => writeFileSync(join(dir, "big"), randomBytes(2 * 1024 ** 2)), /Skill size/],
    [dir => writeFileSync(join(dir, "big"), Buffer.alloc(8 * 1024 ** 2)), /Oversized Skill/],
    [dir => { for (let i = 0; i < 63; i++) writeFileSync(join(dir, String(i)), ""); }, /Too many/],
  ]) {
    const options = fixture(t);
    assert.throws(() => { create(options.dir); packSkill(options); }, error);
  }
});

test("reject absent, malformed or duplicate frontmatter version", t => {
  const options = fixture(t);
  for (const header of ["name: test", "version: bad", "version: 1.0.0\nversion: 1.0.0", " version: 1.0.0"]) {
    writeFileSync(join(options.dir, "SKILL.md"), "---\n" + header + "\n---\nversion: 1.0.0");
    assert.throws(() => packSkill(options), /frontmatter/);
  }
});
