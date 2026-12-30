import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { compareStrictSemver } from "../../packages/core/dist/daemon-protocol.js";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };
import { assertFullGitHistory, dryRunStore, publisher, remoteStore, resolveCanaryVersion, validateSkillVersion } from "./release.mjs";
import { packSkill } from "./skill-bundle.mjs";

function canaryVersion() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  assertFullGitHistory(git("rev-parse", "--is-shallow-repository"));
  return resolveCanaryVersion(metadata.version, git("rev-list", "--count", "HEAD"));
}

export async function runPublishSkill({ argv = process.argv.slice(2), store } = {}) {
  const string = { type: "string" };
  const { values, tokens } = parseArgs({ args: argv, tokens: true, options: {
    channel: string, version: string, summary: string, "notes-file": string, "skill-dir": string,
    rollback: string, "dry-run": { type: "boolean" },
  } });
  if (tokens.length !== Object.keys(values).length || Object.values(values).includes("")) throw Error("Duplicate or empty option");
  const { channel, rollback, "dry-run": dryRun, "notes-file": notes, "skill-dir": dir } = values;
  if (!dryRun && !store) throw Error("Only --dry-run is enabled");
  if (!["canary", "beta", "stable"].includes(channel)) throw Error("Invalid --channel");
  if (notes && values.summary) throw Error("Choose --summary or --notes-file");
  if (rollback && (values.version || values.summary || notes || dir)) throw Error("Conflicting --rollback options");
  if (!rollback && !values.version && channel !== "canary") throw Error("Missing --version");

  const skill = rollback ? undefined : packSkill({
    dir, channel, version: values.version ?? canaryVersion(),
    summary: notes ? readFileSync(notes, "utf8").replace(/\r?\n$/, "") : values.summary,
  });
  // 命令行只读取公开对象，所有模拟写入（含历史与指针）均落在内存。
  const writer = await publisher(dryRun ? dryRunStore(store ?? remoteStore(undefined, { originRead: false })) : store, channel);
  const active = writer.active.v2;
  validateSkillVersion(active.version, channel, "active CLI version");
  function checkMinimum(ref) {
    const order = compareStrictSemver(ref.min_cli_version, active.version);
    if (order === null || order > 0)
      throw Error("Skill min_cli_version exceeds active CLI version");
  }
  if (rollback) return writer.commit(null, new Map(), { skillRollback: rollback, validateRollback: checkMinimum });
  checkMinimum(skill.ref);
  const current = active.components.skill;
  if (current) {
    const order = compareStrictSemver(skill.ref.skill_version, current.skill_version);
    if (order === 0 && !isDeepStrictEqual(skill.ref, current)) throw Error("Different Skill at same version");
    if (order === null || order < 0) throw Error("Skill downgrade requires --rollback");
  }
  return writer.commit(null, new Map(), { skill });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = await runPublishSkill();
  const { channel, version, components } = plan.v2;
  console.log(JSON.stringify({
    dry_run: true, channel, version, release_plan_id: plan.release_plan_id,
    previous_plan_id: plan.previous_plan_id, skill_rollback_of: plan.skill_rollback_of, skill: components.skill,
  }, null, 2));
}
