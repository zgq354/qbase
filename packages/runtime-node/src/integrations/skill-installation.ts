import { lstat, mkdir, rmdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  antigravityTargetHomes, clients, detected, fetchRemoteSkillReference, MAX_SKILL_FILE_BYTES, readSkillFile,
  skillUrl, SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError, type RemoteSkillReference,
} from "../distribution/skill-files.js";
export {
  MAX_SKILL_FILE_BYTES, readSkillFile, skillClientHomes, SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError,
} from "../distribution/skill-files.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { resolveLocalDataHome } from "../vault/backup.js";
import { digest, download, replaceFile } from "../distribution/distribution-io.js";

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
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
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
  return uninstallSkillDirectories(await selectDirectories(options, true), force);
}

export async function uninstallSkillDirectories(dirs: string[], force = false) {
  const removals = await Promise.all(dirs.map(dir => prepareRemoval(dir, force)));
  const results = [];
  for (const remove of removals) results.push(await remove());
  return results.join("\n");
}

async function prepareRemoval(skillsDir: string, force: boolean) {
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

  const present = await verify();
  return async () => {
    // Recheck the path and contents immediately before removing the file.
    const installed = present && (await verify());
    if (installed) await rm(file);
    await assertSkillReceiptSafe(receipt);
    await rm(receipt, { force: true });
    await assertSkillTargetSafe(skillsDir, directory, file);
    await rmdir(directory).catch((err) => {
      if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
    });
    return `${installed ? "Uninstalled" : "Not installed"}: ${file}`;
  };
}

export async function installSkill(args: string[]) {
  return installSkillDirectories(await selectDirectories(args));
}

export async function installSkillDirectories(
  dirs: string[],
  onReference?: (reference: RemoteSkillReference) => void,
) {
  const targets = await Promise.all(dirs.map(inspectInstallation));
  const reference = await fetchRemoteSkillReference();
  const expected = reference.sha256;
  let downloadPromise: Promise<Buffer> | undefined;
  const getBytes = () => downloadPromise ??= download(skillUrl, MAX_SKILL_FILE_BYTES);
  const results = [];
  for (const { current, file, receipt } of targets) {
    if (current && digest(current) !== expected && digest(current) !== (await readSkillFile(receipt))?.toString()) {
      throw new Error(`Local changes in ${file}; move the file aside before installing`);
    }
  }
  for (const target of targets) results.push(await installInto(target, expected, getBytes));
  // Report the reference only once every target holds it, so callers comparing later
  // reads against it never adopt something that was not written.
  onReference?.(reference);
  return results.join("\n");
}

async function inspectInstallation(skillsDir: string) {
  const directory = join(skillsDir, "qbase-vault");
  const file = join(directory, "SKILL.md");
  const state = join(resolveLocalDataHome(), "skills");
  const receipt = join(state, digest(file));
  await assertSkillTargetSafe(skillsDir, directory, file);
  await assertSkillReceiptSafe(receipt);
  const current = await readSkillFile(file);
  return { skillsDir, directory, file, state, receipt, current };
}

async function installInto(
  target: Awaited<ReturnType<typeof inspectInstallation>>,
  expected: string,
  getBytes: () => Promise<Buffer>,
) {
  const { skillsDir, directory, file, state, receipt, current } = target;
  if (current && digest(current) === expected) {
    await assertSkillTargetSafe(skillsDir, directory, file);
    await assertSkillReceiptSafe(receipt);
    if ((await readSkillFile(receipt))?.toString() !== expected) {
      await mkdir(state, { recursive: true });
      await replaceFile(receipt, expected);
    }
    return `Already current: ${file}`;
  }
  const bytes = await getBytes();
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
