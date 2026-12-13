import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const siteDir = resolve(root, "site");
const baseUrl = "https://qbase.zgq.me";

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function extractFrontmatterVersion(markdownPath) {
  const text = readFileSync(markdownPath, "utf8");
  const match = text.match(/^---\n[\s\S]*?\bversion:\s*["']?([^"'\n]+)["']?/);
  if (!match || !match[1]) {
    throw new Error(`Missing frontmatter version in ${markdownPath}`);
  }
  return match[1].trim();
}

function resolveShortRevision() {
  const cfSha = process.env.CF_PAGES_COMMIT_SHA?.trim();
  if (cfSha && cfSha.length >= 7) return cfSha.slice(0, 7);
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "local";
  }
}

const skillSrc = resolve(root, "skills/qbase-vault/SKILL.md");
const specSrc = resolve(root, "spec/protocol-v0.md");
const changelogSrc = resolve(root, "CHANGELOG.md");
const cliPkgPath = resolve(root, "packages/runtime-node/package.json");

mkdirSync(resolve(siteDir, "skills/qbase-vault"), { recursive: true });
mkdirSync(resolve(siteDir, "spec"), { recursive: true });

copyFileSync(skillSrc, resolve(siteDir, "skills/qbase-vault/SKILL.md"));
copyFileSync(specSrc, resolve(siteDir, "spec/protocol-v0.md"));
copyFileSync(changelogSrc, resolve(siteDir, "changelog.md"));

const skillVersion = extractFrontmatterVersion(skillSrc);
const channel = skillVersion.includes("-") ? "dev" : "stable";
const revision = resolveShortRevision();
const buildId = channel === "dev" ? `${skillVersion}.${revision}` : skillVersion;

const cliPkg = JSON.parse(readFileSync(cliPkgPath, "utf8"));
const cliVersion = typeof cliPkg.version === "string" ? cliPkg.version : "0.1.0";

const manifest = {
  schema_version: 1,
  name: "qbase",
  protocol: "qbase/v0",
  channel,
  version: skillVersion,
  revision,
  build_id: buildId,
  updated_at: new Date().toISOString(),
  site_url: baseUrl,
  changelog_url: `${baseUrl}/changelog.md`,
  spec: {
    version: "v0",
    url: `${baseUrl}/spec/protocol-v0.md`,
    sha256: sha256File(specSrc),
  },
  skill: {
    name: "qbase-vault",
    channel,
    version: skillVersion,
    build_id: buildId,
    url: `${baseUrl}/skills/qbase-vault/SKILL.md`,
    sha256: sha256File(skillSrc),
  },
  cli: {
    version: cliVersion,
    repo_url: "https://github.com/zgq354/qbase",
    quickstart_url: `${baseUrl}/quickstart`,
  },
  highlights: [
    "v0.1-dev 最小自闭环：7 区目录 + LLM-Wiki (wiki/index.md & log.md) + 裸 Obsidian 零插件可读",
    "qbase snapshot save 内置 Binary Guard 防二进制污染 Git，支持 --auto-ingest 与默认本地应用数据目录备份",
    "支持 Agent 通过 manifest.json (sha256 + build_id) 与 changelog.md 持续感知高频 dev 更新",
  ],
};

writeFileSync(resolve(siteDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Synced site endpoints & generated site/manifest.json (build_id=${manifest.build_id})`);
