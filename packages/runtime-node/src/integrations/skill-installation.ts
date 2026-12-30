import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  antigravityTargetHomes, clients, detected, fetchRemoteSkillReference, readSkillFile,
  type RemoteSkillReference,
} from "../distribution/skill-files.js";
export {
  MAX_SKILL_FILE_BYTES, readSkillFile, skillClientHomes, SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError,
} from "../distribution/skill-files.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { receiptPath, stageSkill } from "../distribution/skill-bundle.js";
import { transactSkills } from "./skill-transaction.js";

async function uninstallTargets() {
  const available = await detected();
  const installed: typeof available = [];
  for (const [name, homes] of available) {
    const holding: string[] = [];
    for (const home of homes) {
      const file = resolve(home, "skills", "qbase-vault", "SKILL.md");
      try {
        await rejectLinks(file);
        if (!(await lstat(file)).isFile()) continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (await readSkillFile(receiptPath(dirname(file)))) holding.push(home);
          continue;
        }
        if (!(err instanceof LinkedPathError)) throw err;
      }
      holding.push(home);
    }
    if (holding.length) installed.push([name, holding]);
  }
  return installed.length ? installed : available;
}

async function selectDirectories(args: string[], uninstall = false): Promise<string[]> {
  if (args.length === 2 && args[1] && !args[1].startsWith("-")) {
    if (args[0] === "--dir") return [resolve(args[1])];
    if (args[0] === "--target" && Object.hasOwn(clients(), args[1])) {
      if (args[1] === "agy") return (await antigravityTargetHomes()).map(home => resolve(home, "skills"));
      return [resolve(clients()[args[1]]!, "skills")];
    }
  }
  if (args.length) throw new Error(`Usage: qbase skill ${uninstall ? "uninstall" : "install"} [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]${uninstall ? " [--force]" : ""}`);
  const available = uninstall ? await uninstallTargets() : await detected();
  if (available.length === 1) return available[0]![1].map(home => resolve(home, "skills"));
  if (available.length > 1 && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const name = await terminal.question(`Choose target (${available.map(([name]) => name).join("/")}): `);
      return selectDirectories(["--target", name.trim()], uninstall);
    } finally {
      terminal.close();
    }
  }
  throw new Error("Specify --target codex|claude|agy|pi|dsh|workbuddy or --dir <skills-dir>");
}

export async function uninstallSkill(args: string[]): Promise<string> {
  const options = [...args];
  const force = options[0] === "--force" || options.at(-1) === "--force";
  if (force) options.splice(options[0] === "--force" ? 0 : -1, 1);
  return uninstallSkillDirectories(await selectDirectories(options, true), force);
}

export async function uninstallSkillDirectories(dirs: string[], force = false) {
  return transactSkills(dirs, undefined, force);
}

export async function installSkill(args: string[]) {
  return installSkillDirectories(await selectDirectories(args));
}

export async function installSkillDirectories(
  dirs: string[],
  onReference?: (reference: RemoteSkillReference) => void,
  installDir?: string,
) {
  const entries = await Promise.all(dirs.map(dir => readSkillFile(resolve(dir, "qbase-vault", "SKILL.md"))));
  const reference = await fetchRemoteSkillReference(installDir ? { installDir } : {});
  const bundle = await stageSkill(reference, entries[0]);
  const result = await transactSkills(dirs, bundle);
  onReference?.(reference);
  return result;
}
