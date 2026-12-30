import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const cliFiles = new Set([
  "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "LICENSE",
  "scripts/release/ui.mjs", "scripts/release/stage.mjs", "scripts/release/publish-cli.mjs",
  "scripts/release/release.mjs", ".github/workflows/release-canary.yml",
]);
const skillFiles = new Set([
  "scripts/release/skill-archive.mjs", "scripts/release/skill-bundle.mjs",
  "scripts/release/publish-skill.mjs", "scripts/release/canary-paths.mjs",
  ".github/workflows/release-skill.yml",
]);

export function canaryTargets(paths) {
  return {
    cli: paths.some(path => cliFiles.has(path) || /^packages\/(core|runtime-node|ui)\//.test(path)),
    skill: paths.some(path => skillFiles.has(path) || path.startsWith("skills/qbase-vault/")),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_EVENT_NAME, BEFORE, GITHUB_SHA } = process.env;
  let targets = { cli: true, skill: false };
  if (GITHUB_EVENT_NAME === "push") {
    const paths = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", BEFORE, GITHUB_SHA, "--"],
      { encoding: "utf8", maxBuffer: 32 * 1024 ** 2 });
    targets = canaryTargets(paths.split("\0"));
  }
  console.log("cli=" + targets.cli);
  console.log("skill=" + targets.skill);
}
