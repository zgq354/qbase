import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { parseStrictSemver } from "../../packages/core/dist/daemon-protocol.js";
import { validateSkillRef, validateSkillVersion } from "./release.mjs";
import { reference, sha256 } from "./ui.mjs";

const { parse } = createRequire(new URL("../../packages/core/package.json", import.meta.url))("yaml");
const manifestPath = "skill-manifest.json";
const entryLimit = 256 * 1024;
const manifestLimit = 64 * 1024;
const totalLimit = 8 * 1024 ** 2;

export function validateSkillPath(path) {
  if (Buffer.byteLength(path) > 100 || path.split("/").some(segment =>
    !/^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$/.test(segment) || segment.endsWith(".") ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment))) {
    throw Error("Unsafe Skill path: " + path);
  }
}

function injectVersion(bytes, version) {
  const source = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const header = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(source);
  if (!header || header.index !== 0) throw Error("Invalid Skill frontmatter");
  const field = /^version:[ \t]+([^\s]+)[ \t]*$/gm;
  const matches = [...header[1].matchAll(field)];
  const old = matches[0]?.[1];
  if (matches.length !== 1 || !parseStrictSemver(old) || parse(header[1])?.version !== old)
    throw Error("Invalid Skill frontmatter version");
  const result = Buffer.from(header[0].replace(field, () => "version: " + version) + source.slice(header[0].length));
  if (result.length > entryLimit) throw Error("Oversized SKILL.md");
  return result;
}

function archive(files) {
  const blocks = [];
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path);
    const header = Buffer.alloc(512);
    const octal = (offset, width, value) => header.write(value.toString(8).padStart(width - 1, "0"), offset);
    header.write(path);
    octal(100, 8, 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.length);
    octal(136, 12, 0);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\x0000", 257);
    octal(148, 7, header.reduce((sum, byte) => sum + byte, 0));
    header[154] = 0;
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), { level: 9 });
}

export function packSkill({ dir = "skills/qbase-vault", channel, version, summary }) {
  validateSkillVersion(version, channel, "skill_version");
  dir = resolve(dir);
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid Skill directory");
  const files = new Map();
  const seen = new Set([manifestPath]);
  let metadata;
  let total = 0;
  // 64 个普通文件和 8 MiB 正文均含包内清单，不计 tar 头和填充。
  function walk(prefix) {
    for (const name of readdirSync(join(dir, prefix)).sort()) {
      const path = prefix + name;
      validateSkillPath(path);
      const key = path.toLowerCase();
      if (seen.has(key)) throw Error("Duplicate Skill path: " + path);
      seen.add(key);
      const file = join(dir, path);
      const stat = lstatSync(file);
      if (stat.isDirectory()) {
        walk(path + "/");
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw Error("Unsafe Skill file: " + path);
      if (path === "skill.json") {
        if (stat.size > manifestLimit) throw Error("Oversized skill.json");
        metadata = JSON.parse(readFileSync(file));
        continue;
      }
      if (files.size >= 63) throw Error("Too many Skill files");
      if (path === "SKILL.md" && stat.size > entryLimit) throw Error("Oversized SKILL.md");
      if (stat.size > totalLimit - total) throw Error("Oversized Skill contents");
      const raw = readFileSync(file);
      const bytes = path === "SKILL.md" ? injectVersion(raw, version) : raw;
      total += bytes.length;
      files.set(path, bytes);
    }
  }
  walk("");
  const entryBytes = files.get("SKILL.md");
  if (!entryBytes || metadata?.schema_version !== 1 || metadata.name !== "qbase-vault" || metadata.protocol !== "qbase/v0")
    throw Error("Invalid skill.json or missing SKILL.md");
  const { name, protocol, min_cli_versions, requires_capabilities } = metadata;
  const min_cli_version = min_cli_versions?.[channel];
  validateSkillVersion(min_cli_version, channel, "min_cli_version");
  const manifest = {
    schema_version: 1, name, skill_version: version,
    files: [...files.keys()].sort().map(path => ({ path, sha256: sha256(files.get(path)), size: files.get(path).length })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest) + "\n");
  if (manifestBytes.length > manifestLimit || total + manifestBytes.length > totalLimit) throw Error("Oversized Skill contents");
  files.set(manifestPath, manifestBytes);
  const bytes = archive(files);
  const ref = {
    ...reference("skill", bytes, "tar.gz"), name, protocol, skill_version: version, min_cli_version,
    manifest_sha256: sha256(manifestBytes), entry_sha256: sha256(entryBytes),
    ...(summary !== undefined && { summary }), ...(requires_capabilities !== undefined && { requires_capabilities }),
  };
  validateSkillRef(ref, channel);
  return { ref, bytes, manifestBytes, entryBytes };
}
