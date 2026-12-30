import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { compareStrictSemver } from "../../packages/core/dist/daemon-protocol.js";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };
import { assertFullGitHistory, authorizePublish, dryRunStore, publisher, remoteStore, resolveCanaryVersion, validateSkillVersion } from "./release.mjs";
import { packSkill } from "./skill-bundle.mjs";

function canaryVersion() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  assertFullGitHistory(git("rev-parse", "--is-shallow-repository"));
  return resolveCanaryVersion(metadata.version, git("rev-list", "--count", "HEAD"));
}

function readNotes(path, publish) {
  if (publish) {
    let current = ".";
    for (const segment of path.split("/")) {
      if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(segment)) throw Error("Invalid notes path");
      current = join(current, segment);
      if (lstatSync(current).isSymbolicLink()) throw Error("Linked notes path");
    }
    if (!lstatSync(path).isFile()) throw Error("Invalid notes file");
    execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { stdio: "ignore" });
  }
  return new TextDecoder("utf8", { fatal: true }).decode(readFileSync(path)).replace(/\r?\n$/, "");
}

export async function runPublishSkill({ argv = process.argv.slice(2), store } = {}) {
  const string = { type: "string" };
  const { values, tokens } = parseArgs({ args: argv, tokens: true, options: {
    channel: string, version: string, summary: string, "notes-file": string, "skill-dir": string,
    rollback: string, publish: { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  if (tokens.length !== Object.keys(values).length || Object.values(values).includes("")) throw Error("Duplicate or empty option");
  const { channel, rollback, "dry-run": dryRun, "notes-file": notes, "skill-dir": dir } = values;
  if (dryRun === values.publish) throw Error("Choose exactly one of --dry-run and --publish");
  if (!["canary", "beta", "stable"].includes(channel)) throw Error("Invalid --channel");
  if (notes && values.summary) throw Error("Choose --summary or --notes-file");
  if (rollback && (values.version || values.summary || notes || dir)) throw Error("Conflicting --rollback options");
  if (!rollback && !values.version && channel !== "canary") throw Error("Missing --version");

  if (rollback && !/^[A-Za-z0-9_-]{1,128}$/.test(rollback)) throw Error("Invalid plan id");
  if (values.publish) {
    authorizePublish("skill", channel);
    if (dir) throw Error("--skill-dir requires --dry-run");
  }
  const skill = rollback ? undefined : packSkill({
    dir, channel, version: values.version ?? canaryVersion(),
    summary: notes ? readNotes(notes, values.publish) : values.summary,
  });
  const work = values.publish && !store ? mkdtempSync(join(tmpdir(), "qbase-skill-")) : undefined;
  try {
    const backing = store ?? remoteStore(work, { originRead: Boolean(values.publish) });
    const writer = await publisher(dryRun ? dryRunStore(backing) : backing, channel);
    return await commitSkill(writer, channel, skill, rollback);
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}

function commitSkill(writer, channel, skill, rollback) {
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
    dry_run: process.argv.includes("--dry-run"), channel, version, release_plan_id: plan.release_plan_id,
    previous_plan_id: plan.previous_plan_id, skill_rollback_of: plan.skill_rollback_of, skill: components.skill,
  }, null, 2));
}
