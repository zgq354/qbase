import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { validateReleaseNotes } from "./release.mjs";

const script = resolve("scripts/release/prepare-release.mjs");
const tag = "v0.1.0-beta.3";
const args = ["--from", tag, "--version", "0.1.0-beta.4"];
function run(cwd, ...options) {
  return spawnSync(process.execPath, [script, ...options], { cwd, encoding: "utf8" });
}
function report(cwd, ...options) {
  const result = run(cwd, ...options, "--json");
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "qbase-prep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...argv) => execFileSync("git", argv, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.org");
  git("config", "user.name", "Test");
  const put = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "--no-gpg-sign", "-qm", "test: fixture (#42)");
  };
  for (const file of ["docs/releases/skill.json", "site/manifest.json", "docs/spec/capability-and-compatibility.md"]) {
    put(file, readFileSync(file));
  }
  commit();
  git("tag", tag);
  return { cwd, git, put, commit, out: join(root, "drafts") };
}

test("分类、Draft 告警、真实清单与确定性草案", t => {
  const { cwd, git, put, commit, out } = fixture(t);
  const delta = "docs/spec/changes/example.md";
  put(delta, "- **Status**: Draft\n");
  for (const file of ["packages/shell-tauri/src/main.rs", "packages/runtime-node/src/vault/backup.ts",
    "packages/core/src/a.ts", "packages/ui/src/a.ts", "skills/qbase-vault/SKILL.md",
    "README.md", ".github/workflows/example.yml", "scripts/release/example.mjs"]) put(file, "example");
  commit();
  const result = report(cwd, ...args);
  assert.deepEqual(result.areas, ["shell", "runtime", "core", "ui", "skill", "spec", "docs", "workflows", "release"]);
  assert.equal(result.commits[0].pr, 42);
  assert.deepEqual(result.draftDeltas, [delta]);
  assert.ok(result.activeBaselines.includes(tag));
  assert.ok(result.skillConsistent && result.needsDesktopShellRelease && result.needsSkillRelease && result.touchesStorageOrProtocol);
  assert.ok(result.docConsistencyReview.auditTargets.includes("AGENTS.md"));
  assert.ok(result.docConsistencyReview.auditTargets.includes("docs/quickstart.md"));
  assert.deepEqual(report(cwd, ...args, "--out-dir", out), result);
  const read = name => readFileSync(join(out, name), "utf8");
  const { drafts, ...summary } = result;
  assert.deepEqual(JSON.parse(read("readiness-report.json")), summary);
  for (const [name, body] of Object.entries(drafts)) assert.equal(read(name), body);
  assert.match(validateReleaseNotes(JSON.parse(read("beta-notes.draft.json"))).url, /beta\.4$/);
  assert.match(read("changelog.draft.md"), /^## \[0\.1\.0-beta\.4\] - \d{4}-\d\d-\d\d/);
  assert.match(read("github-release.draft.md"), /### shell.*#42.*### runtime.*SHA256SUMS.txt/s);
  assert.equal(git("status", "--porcelain"), "");
  put("site/manifest.json", '{"skill":{}}');
  commit();
  assert.equal(report(cwd, ...args).skillConsistent, false);
  assert.equal(report(cwd, ...args, "--to", "HEAD~1").skillConsistent, true);
});

test("四次单面不触发，第五次、双面或单个关键路径触发", t => {
  const { cwd, put, commit } = fixture(t);
  for (let i = 1; i <= 5; i++) {
    put("README.md", String(i));
    commit();
    if (i >= 4) assert.equal(report(cwd, ...args).docConsistencyReview.required, i === 5);
  }
  put("packages/ui/view.ts", "example");
  commit();
  const last = n => report(cwd, "--from", "HEAD~" + n, "--version", args[3]);
  assert.equal(last(2).docConsistencyReview.required, true);
  assert.equal(last(1).docConsistencyReview.required, false);
  for (const path of ["docs/spec/test.md", "docs/spec/capabilities.json", "packages/runtime-node/src/cli.ts",
    "skills/qbase-vault/a", ".github/workflows/a.yml", "scripts/release/a", "packages/shell-tauri/src/a.rs"]) {
    put(path, "example");
    commit();
    const review = last(1).docConsistencyReview;
    assert.ok(review.required && review.reasons.includes(path));
  }
});

test("严格版本、参数与输出保护", t => {
  const { cwd, out } = fixture(t);
  assert.equal(report(cwd, "--from", tag, "--version", "0.1.0", "--channel", "stable").channel, "stable");
  assert.equal(report(cwd, "--from", tag, "--version", "0.1.0-beta.10").commitCount, 0);
  mkdirSync(out);
  symlinkSync(cwd, join(out, "repo"), "junction");
  const file = join(out, "beta-notes.draft.json");
  writeFileSync(file, "keep");
  for (const argv of [[], args.slice(0, 2), args.slice(2), [...args, "--json", "--json"], [...args, ...args],
    [...args, "--to", ""], [...args, "--unknown"], [...args, "--channel", "canary"],
    ...["0.1.0", "0.1.0-beta.01", "0.1.0-beta.2", "0.1.0-beta.3", "1.0.0-beta.1+x"].map(v => ["--from", tag, "--version", v]),
    ...["docs", ".git/new", "../escape", join(out, "repo", "site"), out].map(dir => [...args, "--out-dir", dir])]) {
    assert.equal(run(cwd, ...argv).status, 1, JSON.stringify(argv));
  }
  assert.equal(readFileSync(file, "utf8"), "keep");
  assert.equal(existsSync(join(cwd, ".git/new")), false);
});

test("真实仓只读干跑，浅克隆可用 HEAD 自检", () => {
  const git = (...argv) => execFileSync("git", argv, { encoding: "utf8" });
  const before = git("status", "--porcelain");
  const from = git("tag", "--list", tag).trim() || "HEAD";
  const result = report(".", "--from", from, "--version", args[3]);
  assert.ok(result.skillConsistent && result.activeBaselines.length);
  assert.equal(result.commitCount, Number(git("rev-list", "--count", from + "..HEAD")));
  assert.equal(git("status", "--porcelain"), before);
});
