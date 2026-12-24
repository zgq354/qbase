import { existsSync, constants } from "node:fs";
import { lstat, mkdir, open, rmdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { checksum } from "../distribution/manifest-v2.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { resolveLocalDataHome } from "../vault/backup.js";
import { digest, download, replaceFile, site } from "../distribution/distribution-io.js";

export const MAX_SKILL_FILE_BYTES = 256 * 1024;

export async function readSkillFile(path: string): Promise<Buffer | undefined> {
  try {
    await rejectLinks(path);
  } catch (error) {
    if (error instanceof LinkedPathError) throw new SkillTargetLinkedError("Linked Skill file");
    throw error;
  }
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile()) throw new SkillInstallError("BAD_REQUEST", "Expected a regular Skill file");
  if (info.size > MAX_SKILL_FILE_BYTES) throw new SkillLocalChangesError(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) throw Error("Skill file changed");
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw Error("Skill file changed");
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

const skillUrl = `${site}/skills/qbase-vault/SKILL.md`;
export async function skillDigest(): Promise<string> {
  const manifest = JSON.parse((await download(`${site}/manifest.json`)).toString());
  if (manifest.schema_version !== 1 || manifest.skill?.name !== "qbase-vault" || manifest.skill.url !== skillUrl) {
    throw new Error("Invalid qbase Skill manifest");
  }
  return checksum(manifest.skill.sha256);
}

export function skillClientHomes(): Record<string, string> {
  return {
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    agy: process.env.AGY_HOME || join(homedir(), ".gemini", "antigravity-cli"),
    pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
    workbuddy: process.env.WORKBUDDY_HOME || join(homedir(), ".workbuddy"),
  };
}

function clients(): Record<string, string> {
  return skillClientHomes();
}

export function detected() {
  return Object.entries(clients()).filter(([, path]) => existsSync(path));
}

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

export class SkillInstallError extends Error {
  constructor(readonly code: "BAD_REQUEST" | "CONFLICT", message: string) {
    super(message);
  }
}

export class SkillTargetLinkedError extends SkillInstallError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
  override name = "SkillTargetLinkedError";
}

export class SkillLocalChangesError extends SkillInstallError {
  override name = "SkillLocalChangesError";
  constructor(file: string) {
    super("CONFLICT", `Local changes in ${file}; move the file aside or pass --force to uninstall`);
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
