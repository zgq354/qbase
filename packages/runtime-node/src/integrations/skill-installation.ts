import { lstat, mkdir, rmdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  clients, detected, MAX_SKILL_FILE_BYTES, readSkillFile, skillDigest, skillUrl,
  SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError,
} from "../distribution/skill-files.js";
export {
  MAX_SKILL_FILE_BYTES, readSkillFile, skillClientHomes, SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError,
} from "../distribution/skill-files.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { resolveLocalDataHome } from "../vault/backup.js";
import { digest, download, replaceFile } from "../distribution/distribution-io.js";

async function uninstallTargets() {
  const available: [string, string][] = [];
  const installed: [string, string][] = [];
  for (const entry of Object.entries(clients())) {
    const home = entry[1];
    const file = resolve(home, "skills", "qbase-vault", "SKILL.md");
    try {
      await rejectLinks(home);
      if (!(await lstat(home)).isDirectory()) continue;
      available.push(entry);
      await rejectLinks(file);
      if ((await lstat(file)).isFile()) installed.push(entry);
    } catch (err) {
      // A linked target may be installed. Never silently pick another in its place.
      if (err instanceof LinkedPathError) {
        if (!available.includes(entry)) available.push(entry);
        installed.push(entry);
      } else if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return installed.length ? installed : available;
}

async function selectDirectory(args: string[], uninstall = false): Promise<string> {
  if (args.length === 2 && args[1] && !args[1].startsWith("-")) {
    if (args[0] === "--dir") return resolve(args[1]);
    if (args[0] === "--target" && Object.hasOwn(clients(), args[1])) return resolve(clients()[args[1]]!, "skills");
  }
  if (args.length) throw new Error(`Usage: qbase skill ${uninstall ? "uninstall" : "install"} [--target codex|claude|agy|pi|dsh|workbuddy | --dir <skills-dir>]${uninstall ? " [--force]" : ""}`);
  const available = uninstall ? await uninstallTargets() : detected();
  if (available.length === 1) return resolve(available[0]![1], "skills");
  if (available.length > 1 && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const name = await terminal.question(`Choose target (${available.map(([name]) => name).join("/")}): `);
      return selectDirectory(["--target", name.trim()], uninstall);
    } finally {
      terminal.close();
    }
  }
  throw new Error("Specify --target codex|claude|agy|pi|dsh|workbuddy or --dir <skills-dir>");
}

async function assertSkillTargetSafe(skillsDir: string, directory: string, file: string): Promise<void> {
  try {
    await rejectLinks(dirname(skillsDir));
    await rejectLinks(skillsDir);
    await rejectLinks(directory);
    await rejectLinks(file);
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(`Skill target path contains a symbolic link: ${file}`);
    }
    throw err;
  }
}

async function assertSkillReceiptSafe(receipt: string): Promise<void> {
  try {
    await rejectLinks(receipt);
  } catch (err) {
    if (err instanceof LinkedPathError) {
      throw new SkillTargetLinkedError(`Skill receipt path contains a symbolic link: ${receipt}`);
    }
    throw err;
  }
}

export async function uninstallSkill(args: string[]): Promise<string> {
  const options = [...args];
  const force = options[0] === "--force" || options.at(-1) === "--force";
  if (force) options.splice(options[0] === "--force" ? 0 : -1, 1);
  const skillsDir = await selectDirectory(options, true);
  const directory = join(skillsDir, "qbase-vault");
  const file = join(directory, "SKILL.md");
  const receipt = join(resolveLocalDataHome(), "skills", digest(file));

  async function verify() {
    await assertSkillTargetSafe(skillsDir, directory, file);
    await assertSkillReceiptSafe(receipt);
    const info = await lstat(file).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!info) return false;
    if (!info.isFile()) throw new SkillInstallError("BAD_REQUEST", `Expected a regular file: ${file}`);
    if (!force) {
      const expected = (await readSkillFile(receipt))?.toString().trim();
      if (!expected || digest((await readSkillFile(file)) ?? "") !== expected) throw new SkillLocalChangesError(file);
    }
    return true;
  }

  // Recheck the path and contents immediately before removing the file.
  const installed = (await verify()) && (await verify());
  if (installed) await rm(file);
  await assertSkillReceiptSafe(receipt);
  await rm(receipt, { force: true });
  await assertSkillTargetSafe(skillsDir, directory, file);
  await rmdir(directory).catch((err) => {
    if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
  });
  return `${installed ? "Uninstalled" : "Not installed"}: ${file}`;
}

export async function installSkill(args: string[]) {
  const skillsDir = await selectDirectory(args);
  const directory = join(skillsDir, "qbase-vault");
  const file = join(directory, "SKILL.md");
  const state = join(resolveLocalDataHome(), "skills");
  const receipt = join(state, digest(file));
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  const current = await readSkillFile(file);
  const expected = await skillDigest();
  if (current && digest(current) === expected) {
    if ((await readSkillFile(receipt))?.toString() !== expected) {
      await mkdir(state, { recursive: true });
      await replaceFile(receipt, expected);
    }
    return `Already current: ${file}`;
  }
  if (current && digest(current) !== (await readSkillFile(receipt))?.toString()) {
    throw new Error(`Local changes in ${file}; move the file aside before installing`);
  }
  const bytes = await download(skillUrl, MAX_SKILL_FILE_BYTES);
  if (digest(bytes) !== expected) throw new Error("Skill SHA-256 mismatch");
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  await mkdir(directory, { recursive: true });
  await mkdir(state, { recursive: true });
  const latest = await readSkillFile(file);
  if (latest ? !current?.equals(latest) : current) throw new Error("Skill changed during installation");
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  await replaceFile(file, bytes);
  await replaceFile(receipt, expected);
  return `Installed: ${file}`;
}
