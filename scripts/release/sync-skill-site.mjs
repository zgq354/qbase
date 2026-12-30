import fs, { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { validateSkillRef, validateSkillVersion } from "./release.mjs";
import { skillTar, validateSkillPath } from "./skill-archive.mjs";
import { sha256 } from "./ui.mjs";

const { parse } = createRequire(new URL("../../packages/core/package.json", import.meta.url))("yaml");
const limit = 8 * 1024 ** 2;
const manifestPath = "skill-manifest.json";

function requireValid(condition, field) {
  if (!condition) throw Error("Invalid public Skill " + field);
}

function readFile(path, max) {
  const stat = lstatSync(path);
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size <= max, path);
  return readFileSync(path);
}

function readTree(dir) {
  const files = new Map();
  let remaining = limit;
  function visit(prefix) {
    const folder = join(dir, prefix);
    requireValid(lstatSync(folder).isDirectory(), folder);
    const names = readdirSync(folder);
    requireValid(names.length, folder);
    for (const name of names) {
      const path = prefix + name;
      validateSkillPath(path);
      const file = join(dir, path);
      if (lstatSync(file).isDirectory()) visit(path + "/");
      else {
        requireValid(files.size < 63, "file count");
        const bytes = readFile(file, remaining);
        remaining -= bytes.length;
        files.set(path, bytes);
      }
    }
  }
  visit("");
  return files;
}

// 两个版本均已限定为 x.y.z-beta.n，按四个数字分量比较。
function supportsLegacyCli(minimum) {
  const baseline = [0n, 1n, 0n, 3n];
  for (const [index, part] of minimum.split(/-beta\.|\./).entries()) {
    const value = BigInt(part);
    if (value !== baseline[index]) return value < baseline[index];
  }
  return true;
}

function validateSnapshot(snapshot, files) {
  const { schema_version, name, channel, skill_version, min_cli_version, protocol, source_plan_id, entry_sha256 } = snapshot;
  requireValid(schema_version === 1 && name === "qbase-vault" && protocol === "qbase/v0" && channel === "beta", "metadata");
  requireValid(source_plan_id === null || (typeof source_plan_id === "string" && /^[\w-]{1,128}$/.test(source_plan_id)), "source plan");
  validateSkillVersion(skill_version, channel);
  validateSkillVersion(min_cli_version, channel);
  requireValid(supportsLegacyCli(min_cli_version) && !("requires_capabilities" in snapshot), "CLI baseline");

  const entry = files.get("SKILL.md");
  requireValid(entry && entry.length <= 256 * 1024 && sha256(entry) === entry_sha256, "SKILL.md digest");
  const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(entry);
  const header = /^---\r?\n([\s\S]*?)^---\r?\n/m.exec(text);
  requireValid(header?.index === 0 && text.slice(header[0].length).trim(), "SKILL.md body");
  const meta = parse(header[1]);
  requireValid(meta?.name === name && typeof meta.description === "string" && meta.description.trim() &&
    meta.version === skill_version &&
    /^version:[ \t]+(\S+)[ \t]*$/m.exec(header[1])?.[1] === skill_version, "frontmatter");

  const seen = new Map();
  let size = 0;
  const records = [...files.keys()].sort().map(path => {
    validateSkillPath(path);
    requireValid(!/^(skill\.json|skill-manifest\.json)(\/|$)/i.test(path), path);
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const key = prefix.toLowerCase();
      requireValid(!seen.has(key) || seen.get(key) === prefix + "/", path);
      seen.set(key, i === parts.length ? prefix : prefix + "/");
    }
    const bytes = files.get(path);
    size += bytes.length;
    return { path, sha256: sha256(bytes), size: bytes.length };
  });
  requireValid(files.size <= 63 && isDeepStrictEqual(snapshot.files, records), "file inventory");
  const manifest = Buffer.from(JSON.stringify({ schema_version, name, skill_version, files: records }) + "\n");
  requireValid(manifest.length <= 65536 && size + manifest.length <= limit, "size");
  return manifest;
}

// 只在内存中读取受限 USTAR，再与打包器重建的完整字节比较（含类型、权限、校验和与填充）。
function unpack(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: limit + 65 * 1024 });
  const files = new Map();
  for (let offset = 0; offset < tar.length - 1024;) {
    const path = tar.toString("latin1", offset, offset + 100).replace(/\0+$/, "");
    validateSkillPath(path);
    const size = parseInt(tar.toString("latin1", offset + 124, offset + 136), 8);
    offset += 512;
    requireValid(files.size < 64 && !files.has(path) && size >= 0 && offset + size <= tar.length, path);
    files.set(path, tar.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  requireValid(skillTar(files).equals(tar), "USTAR");
  return files;
}

function snapshotPaths(root) {
  for (const path of ["docs", "docs/releases", "site", "site/skills"]) {
    requireValid(lstatSync(join(root, path)).isDirectory(), path);
  }
  return {
    metadata: join(root, "docs/releases/skill.json"),
    target: join(root, "site/skills/qbase-vault"),
  };
}

// 同一工作树只允许一次刷新。目录整体换入，最后一次 rename 提交清单。
function installSnapshot(root, snapshot, files) {
  const { metadata, target } = snapshotPaths(root);
  const stage = join(root, ".skill-site-refresh");
  const next = join(stage, "next");
  const backup = join(stage, "previous");
  const pending = join(stage, "skill.json");
  mkdirSync(stage);
  let preserveBackup = false;
  try {
    for (const [path, bytes] of files) {
      const file = join(next, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: "wx" });
    }
    writeFileSync(pending, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
    validateSnapshot(snapshot, readTree(next));
    if (lstatSync(metadata, { throwIfNoEntry: false })) readFile(metadata, 128 * 1024);
    const old = lstatSync(target, { throwIfNoEntry: false });
    if (old) {
      requireValid(old.isDirectory(), target);
      fs.renameSync(target, backup);
      preserveBackup = true;
    }
    let installed = false;
    try {
      fs.renameSync(next, target);
      installed = true;
      fs.renameSync(pending, metadata);
    } catch (error) {
      if (installed) fs.renameSync(target, next);
      if (old) fs.renameSync(backup, target);
      preserveBackup = false;
      throw error;
    }
    preserveBackup = false;
  } finally {
    if (!preserveBackup) rmSync(stage, { recursive: true, force: true });
  }
}

export function refreshSnapshot(root, plan, bytes) {
  const { channel, release_plan_id: source_plan_id = null } = plan;
  const ref = plan.components?.skill;
  validateSkillRef(ref, channel);
  requireValid(!ref.requires_capabilities?.length, "required capabilities");
  requireValid(bytes.length === ref.size && sha256(bytes) === ref.sha256, "archive digest");
  const files = unpack(bytes);
  const manifest = files.get(manifestPath);
  requireValid(manifest && manifest.length <= 65536 && sha256(manifest) === ref.manifest_sha256, "manifest digest");
  files.delete(manifestPath);
  const { name, skill_version, min_cli_version, protocol, entry_sha256 } = ref;
  const snapshot = {
    schema_version: 1, name, channel, skill_version, min_cli_version, protocol, source_plan_id, entry_sha256,
    files: JSON.parse(manifest).files,
  };
  requireValid(validateSnapshot(snapshot, files).equals(manifest), "bundle manifest");
  installSnapshot(root, snapshot, files);
}

export function readPublicSkill(root, { check = false } = {}) {
  let snapshot;
  try {
    requireValid(!lstatSync(join(root, ".skill-site-refresh"), { throwIfNoEntry: false }), "refresh in progress");
    const { metadata, target } = snapshotPaths(root);
    snapshot = JSON.parse(readFile(metadata, 128 * 1024));
    validateSnapshot(snapshot, readTree(target));
  } catch (cause) {
    throw Error(cause.message + "。请通过 node scripts/release/sync-skill-site.mjs --manifest beta.json --archive skill.tar.gz 从受验发布归档刷新官网快照。", { cause });
  }
  const { name, channel, skill_version: version, entry_sha256: sha256 } = snapshot;
  const skill = { name, channel, version, build_id: version, url: "https://qbase.zgq.me/skills/qbase-vault/SKILL.md", sha256 };
  if (check) {
    const manifest = JSON.parse(readFile(join(root, "site/manifest.json"), 1024 ** 2));
    requireValid(isDeepStrictEqual(manifest.skill, skill), "site manifest");
  }
  return skill;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, "../..");
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check") {
    readPublicSkill(root, { check: true });
    console.log("Public Skill matches the reviewed snapshot");
  } else if (args.length === 4 && args[0] === "--manifest" && args[2] === "--archive") {
    refreshSnapshot(root, JSON.parse(readFile(args[1], 2 * 1024 ** 2)), readFile(args[3], 2 * 1024 ** 2));
    console.log("Review docs/releases/skill.json and site/skills/qbase-vault/, then run pnpm site:sync");
  } else {
    throw Error("Usage: sync-skill-site.mjs --check | --manifest beta.json --archive skill.tar.gz");
  }
}
