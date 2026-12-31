import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parsePublishArgs, validateReleaseNotes } from "./release.mjs";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function parseArgs(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (values.has(key)) throw Error(`重复参数 ${key}`);
    if (key === "--json") values.set(key, true);
    else {
      const value = args[++i];
      if (!["--from", "--to", "--channel", "--version", "--out-dir"].includes(key) ||
          !value?.trim() || value.trim() !== value || value.startsWith("-")) throw Error(`无效参数 ${key}`);
      values.set(key, value);
    }
  }
  const from = values.get("--from");
  const version = values.get("--version");
  const channel = values.get("--channel") ?? "beta";
  if (!from || !version || !["beta", "stable"].includes(channel)) throw Error("请提供 --from 和 --version，通道仅支持 beta / stable");
  parsePublishArgs(["--dry-run", "--channel", channel, "--version", version]);
  return { from, version, channel, to: values.get("--to") ?? "HEAD", out: values.get("--out-dir"), json: values.has("--json") };
}

// 同一提交可能有多个标签。比较数字分量，正式版高于同一基础版本的预发布版。
function versionParts(version) {
  const [major, minor, patch, suffix, sequence] = version.split(/[-.]/);
  const rank = { beta: 0n, canary: 1n };
  return [BigInt(major), BigInt(minor), BigInt(patch), rank[suffix] ?? 2n, BigInt(sequence ?? 0)];
}

function checkVersion(from, oid, version) {
  const refs = [from.replace(/^refs\/tags\//, ""), ...git("tag", "--points-at", oid).split("\n")];
  const target = versionParts(version);
  for (const ref of refs) {
    const base = ref.replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+(?:-(?:beta|canary)\.\d+)?$/.test(base)) continue;
    const previous = versionParts(base);
    const index = target.findIndex((part, i) => part !== previous[i]);
    if (index < 0 || target[index] < previous[index]) throw Error(`目标版本须高于 ${base}`);
  }
}

const surfaces = {
  shell: /^packages\/shell-tauri\//, runtime: /^packages\/runtime-node\//,
  core: /^packages\/core\//, ui: /^packages\/ui\//, skill: /^skills\/qbase-vault\//,
  spec: /^docs\/spec\//, docs: /^(?:README\.md|CHANGELOG\.md|docs\/[^/]+\.md)$/,
  workflows: /^\.github\/workflows\//, release: /^scripts\/release\//,
};
function classify(files) {
  return Object.keys(surfaces).filter(key => files.some(file => surfaces[key].test(file)));
}

function review(files, areas, count) {
  const reasons = files.filter(file =>
    /^(?:docs\/spec\/(?:[^/]+\.md|capabilities\.json)$|packages\/runtime-node\/src\/cli\.ts$|packages\/shell-tauri\/src\/)/.test(file)
    || surfaces.skill.test(file) || surfaces.workflows.test(file) || surfaces.release.test(file));
  if (count >= 5) reasons.push(`提交数 ${count} ≥ 5`);
  if (areas.length >= 2) reasons.push(`改动面 ${areas.join(", ")} ≥ 2`);
  const auditTargets = [];
  if (areas.some(key => ["workflows", "release"].includes(key))) auditTargets.push("AGENTS.md", "scripts/release/README.md");
  if (areas.some(key => !["workflows", "release"].includes(key))) {
    auditTargets.push("README.md", "docs/quickstart.md", "docs/onboarding.md", "docs/skill.md",
      "docs/roadmap.md", "skills/qbase-vault/SKILL.md", "docs/spec/*.md");
  }
  if (!auditTargets.length && reasons.length) auditTargets.push("README.md", "AGENTS.md");
  return { required: reasons.length > 0, reasons, auditTargets };
}

function checks(to) {
  const read = path => git("show", `${to}:${path}`);
  const draftDeltas = git("ls-tree", "-r", "-z", "--name-only", to, "docs/spec/changes").split("\0")
    .filter(path => /^docs\/spec\/changes\/[^/]+\.md$/.test(path) &&
      /^\s*(?:- )?\**Status\**\s*[:：]\s*[*` ]*Draft\b/im.test(read(path)));
  const ledger = read("docs/spec/capability-and-compatibility.md").split(/^### 6\.2\s/m)[1]?.split(/^#{2,3} /m)[0];
  const activeBaselines = [...new Set(Array.from(ledger?.matchAll(/^\|\s*`?(v?\d+\.\d+\.\d+(?:-[\w.-]+)?)/gm) ?? [], m => m[1]))];
  if (!activeBaselines.length) throw Error("未读到 §6.2 活跃兼容基线");
  const source = JSON.parse(read("docs/releases/skill.json"));
  const { skill } = JSON.parse(read("site/manifest.json"));
  const skillConsistent = Boolean(source.skill_version && source.skill_version === skill?.version &&
    /^[a-f0-9]{64}$/.test(source.entry_sha256) && source.entry_sha256 === skill.sha256);
  const warnings = draftDeltas.map(path => `Draft: ${path}`);
  if (!skillConsistent) warnings.push("Skill 版本或摘要不一致");
  return { activeBaselines, draftDeltas, skillConsistent, warnings };
}

function scan({ from, to, version, channel }) {
  const commit = ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
  const start = commit(from), end = commit(to);
  checkVersion(from, start, version);
  const range = start + ".." + end;
  const files = git("diff", "--no-renames", "--name-only", "-z", range, "--").split("\0").filter(Boolean);
  const areas = classify(files);
  const commits = git("log", "--format=%H%x00%s", range, "--").split("\n").filter(Boolean).map(line => {
    const [hash, subject] = line.split("\0");
    const pr = subject.match(/(?:Merge pull request #|\(#)(\d+)\b/)?.[1];
    const paths = git("diff-tree", "--root", "--diff-merges=first-parent", "--no-commit-id", "--no-renames",
      "-r", "--name-only", "-z", hash).split("\0");
    return { hash, subject, pr: pr ? Number(pr) : null, areas: classify(paths) };
  });
  const date = new Date(Number(git("show", "-s", "--format=%ct", end)) * 1000).toISOString().slice(0, 10);
  return {
    from, to, start, end, date, version, channel, files, areas, commits, commitCount: commits.length,
    needsDesktopShellRelease: areas.includes("shell"), needsSkillRelease: areas.includes("skill"),
    touchesStorageOrProtocol: files.some(path => path === "packages/core/src/config.ts" || /\/(?:protocol-v0\.md|(?:backup|vault|skill-bundle|skill-transaction)\.ts)$/.test(path)),
    docConsistencyReview: review(files, areas, commits.length), ...checks(end),
  };
}

const format = value => JSON.stringify(value, null, 2) + "\n";
function render({ commits, version, date, areas, activeBaselines }) {
  const summary = "【待填写用户可感知的变化】";
  const notes = validateReleaseNotes({
    summary,
    items: areas.length ? areas.map(area =>
      `${area} · ${commits.filter(c => c.areas.includes(area)).length} 个相关提交（待审定）`
    ) : [`${commits.length} 个提交（待审定）`],
    url: `https://github.com/zgq354/qbase/releases/tag/v${version}`,
  });
  const fact = c => `- ${c.hash.slice(0, 12)} ${c.subject}`;
  const groups = [...Object.keys(surfaces), "其他"].map(area => {
    const rows = commits.filter(c => c.areas.length ? c.areas.includes(area) : area === "其他");
    return rows.length ? `### ${area}\n\n${rows.map(fact).join("\n")}\n` : "";
  }).filter(Boolean);
  return {
    "beta-notes.draft.json": format(notes),
    "changelog.draft.md": `## [${version}] - ${date}\n\n${summary}\n\n${commits.map(fact).join("\n")}\n`,
    "github-release.draft.md": `## 用户摘要\n\n${summary}\n\n## 变更清单\n\n${groups.join("\n")}
## 兼容与升级

活跃基线 ${activeBaselines.join("、")}
【填写升级步骤、单向落盘边界及降级注意事项】

请对照 SHA256SUMS.txt 核验安装包。\n`,
  };
}

function writeDrafts(out, report, drafts) {
  if (out.split(/[\\/]/).includes("..")) throw Error("输出路径禁止包含 ..");
  let parent = resolve(out);
  while (!existsSync(parent)) {
    if (parent === dirname(parent)) throw Error("无法访问输出目录");
    parent = dirname(parent);
  }
  const dir = resolve(realpathSync(parent), relative(parent, resolve(out)));
  const root = realpathSync(git("rev-parse", "--show-toplevel").trim());
  const rel = relative(root, dir);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw Error("请使用仓库外临时目录");
  mkdirSync(dir, { recursive: true });
  const outputs = { ...drafts, "readiness-report.json": format(report) };
  for (const name of Object.keys(outputs)) {
    if (existsSync(resolve(dir, name))) throw Error(`输出已存在 ${name}`);
  }
  for (const [name, contents] of Object.entries(outputs)) {
    writeFileSync(resolve(dir, name), contents, { flag: "wx" });
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  const report = scan(options);
  const drafts = render(report);
  if (options.out) writeDrafts(options.out, report, drafts);
  if (options.json) process.stdout.write(format({ ...report, drafts }));
  else {
    const { commits, files, ...summary } = report;
    process.stdout.write(format(summary));
    if (!options.out) for (const [name, body] of Object.entries(drafts)) console.log(name, body);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
