import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checksum } from "./manifest-v2.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { download, site } from "./distribution-io.js";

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

export const skillUrl = `${site}/skills/qbase-vault/SKILL.md`;

export type RemoteSkillReference = { version: string | null; sha256: string };

// Single validation site for the published Skill reference: the install digest and
// the remote update check must agree on what a valid manifest entry looks like.
export async function fetchRemoteSkillReference(): Promise<RemoteSkillReference> {
  const manifest = JSON.parse((await download(`${site}/manifest.json`)).toString());
  if (manifest.schema_version !== 1 || manifest.skill?.name !== "qbase-vault" || manifest.skill.url !== skillUrl) {
    throw new Error("Invalid qbase Skill manifest");
  }
  const sha256 = checksum(manifest.skill.sha256);
  const version = typeof manifest.skill.version === "string" ? manifest.skill.version.trim() : "";
  return { version: version || null, sha256 };
}

export async function skillDigest(): Promise<string> {
  return (await fetchRemoteSkillReference()).sha256;
}

export function antigravityHomes(home = homedir(), env = process.env): string[] {
  if (env.AGY_HOME) return [env.AGY_HOME];
  return ["antigravity", "antigravity-cli"].map(name => join(home, ".gemini", name));
}

// Keep linked candidates visible so a write cannot silently skip a managed path.
export async function existingHomes(candidates: string[]): Promise<string[]> {
  const homes: string[] = [];
  for (const home of candidates) {
    try {
      await rejectLinks(home);
      if ((await lstat(home)).isDirectory()) homes.push(home);
    } catch (error) {
      if (error instanceof LinkedPathError) homes.push(home);
      else if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return homes;
}

export function skillClientHomes(): Record<string, string> {
  return {
    codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    agy: antigravityHomes()[0]!,
    pi: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    dsh: process.env.DSH_HOME || join(homedir(), ".dsh"),
    workbuddy: process.env.WORKBUDDY_HOME || join(homedir(), ".workbuddy"),
  };
}

export function clients(): Record<string, string> {
  return skillClientHomes();
}

export async function detected(onUnavailable?: (name: string) => void) {
  const groups: [string, string[]][] = [];
  for (const [name, home] of Object.entries(clients())) {
    // Discovery can skip one inaccessible client. Explicit writes still check every candidate.
    try {
      const homes = await existingHomes(name === "agy" ? antigravityHomes() : [home]);
      if (homes.length) groups.push([name, homes]);
    } catch {
      onUnavailable?.(name);
    }
  }
  return groups;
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
