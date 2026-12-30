import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checksum, project, onTrack, type SkillRef } from "./manifest-v2.js";
import { LinkedPathError, rejectLinks } from "../vault/pinned-root.js";
import { compareStrictSemver } from "@qbase/core/daemon-protocol";
import { resolveInstallIdentity, type Channel } from "./install-identity.js";
import { readReleaseReceiptPath } from "./legacy-preview-compat.js";
import { readOptional, distributionBase, download, site } from "./distribution-io.js";

export const MAX_SKILL_FILE_BYTES = 256 * 1024;

export async function readSkillFile(path: string, limit = MAX_SKILL_FILE_BYTES): Promise<Buffer | undefined> {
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
  if (info.size > limit || info.nlink !== 1) throw new SkillLocalChangesError(path);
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

export type RemoteSkillReference = { blocked?: boolean; version: string | null; sha256: string; bundle?: SkillRef; channel?: Channel };

// Single validation site for the published Skill reference: the install digest and
// the remote update check must agree on what a valid manifest entry looks like.
export type SkillFetchOptions = { timeoutMs?: number; installDir?: string; retryDelaysMs?: readonly number[] };

export async function fetchRemoteSkillReference(options?: SkillFetchOptions): Promise<RemoteSkillReference> {
  const identity = resolveInstallIdentity(options?.installDir);
  const { channel, installDir } = identity;
  if (process.env.QBASE_CHANNEL !== undefined && process.env.QBASE_CHANNEL !== channel)
    throw new SkillInstallError("CONFLICT", "请先运行 qbase update 完成本地服务切轨，再安装 Skill");
  const bytes = await download(`${distributionBase}/channels/v2/${channel}.json`, 2 ** 20, options?.timeoutMs, options?.retryDelaysMs);
  const { skill } = project(JSON.parse(bytes.toString()), channel, `${process.platform}-${process.arch}`);
  const reference = await projectedReference(channel, skill, options);
  if (skill) {
    const local = await readOptional(readReleaseReceiptPath(installDir));
    const installed = local && JSON.parse(local.toString().replace(/^\uFEFF/, ""));
    if (identity.kind === "source" || !compatible(channel, installed?.version, skill))
      throw new SkillInstallError("CONFLICT", "requires_cli_update: 请先运行 qbase update 更新同轨本地服务，再安装 Skill（源码构建无法确认发行版本）");
  }
  return reference;
}

export function compatible(channel: Channel, version: string, ref: Pick<SkillRef, "min_cli_version" | "requires_capabilities">) {
  return !ref.requires_capabilities?.length && onTrack(version, channel) && onTrack(ref.min_cli_version, channel) &&
    compareStrictSemver(version, ref.min_cli_version)! >= 0;
}

export async function projectedReference(channel: Channel, ref: SkillRef | null | undefined,
  options?: SkillFetchOptions): Promise<RemoteSkillReference> {
  if (ref) return { version: ref.skill_version, sha256: ref.entry_sha256, bundle: ref, channel };
  if (ref === null || channel !== "beta") throw Error("Skill unavailable on this channel");
  const manifest = JSON.parse((await download(`${site}/manifest.json`, 2 ** 20, options?.timeoutMs, options?.retryDelaysMs)).toString());
  if (manifest.schema_version !== 1 || manifest.skill?.name !== "qbase-vault" || manifest.skill.url !== skillUrl ||
      (manifest.skill.channel !== undefined && manifest.skill.channel !== "beta")) {
    throw new Error("Invalid qbase Skill manifest");
  }
  const sha256 = checksum(manifest.skill.sha256);
  const version = typeof manifest.skill.version === "string" ? manifest.skill.version.trim() : "";
  return { version: version || null, sha256 };
}

export async function skillDigest(options?: SkillFetchOptions): Promise<string> {
  return (await fetchRemoteSkillReference(options)).sha256;
}

const ANTIGRAVITY_SHARED_DIR = "config";
const ANTIGRAVITY_LEGACY_DIRS = ["antigravity", "antigravity-cli", "antigravity-ide"];

// Antigravity 2.0, the Antigravity embedded in Gemini.app, Antigravity IDE and the Antigravity
// CLI all read one shared Skill directory. The legacy per-surface homes stay candidates only so
// an existing copy is detected and migrated, never so a new copy lands there.
export function antigravityHomes(home = homedir(), env = process.env): string[] {
  if (env.AGY_HOME) return [env.AGY_HOME];
  const gemini = join(home, ".gemini");
  return [join(gemini, ANTIGRAVITY_SHARED_DIR), ...ANTIGRAVITY_LEGACY_DIRS.map(name => join(gemini, name))];
}

export function antigravityPrimaryHome(home = homedir(), env = process.env): string {
  return antigravityHomes(home, env)[0]!;
}

// A legacy home joins a write only when it already holds a copy, or when any path the probe
// inspects is a link: upgrades stay idempotent without seeding duplicates, and linked homes
// reach the write guard instead of being skipped, so detection and writes fail closed together.
async function antigravityLegacyTargets(legacy: string[]): Promise<string[]> {
  const flags = await Promise.all(legacy.map(async dir => {
    for (const candidate of [dir, join(dir, "skills"), join(dir, "skills", "qbase-vault")]) {
      try {
        await rejectLinks(candidate);
      } catch (error) {
        if (error instanceof LinkedPathError) return true;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        break;
      }
    }
    try {
      // lstat (not stat) keeps a linked copy visible to the write guard.
      await lstat(join(dir, "skills", "qbase-vault"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }));
  return legacy.filter((_, index) => flags[index]);
}

export async function antigravityTargetHomes(home = homedir(), env = process.env): Promise<string[]> {
  const [primary, ...legacy] = antigravityHomes(home, env);
  return [primary!, ...(await antigravityLegacyTargets(legacy))];
}

// The shared home decides whether an install is complete; legacy copies only matter when they
// already exist. An empty legacy home must never turn a current install into an outdated one.
export function antigravityCopiesOutdated(primaryInstalled: boolean, installedCopiesOutdated: boolean[]): boolean {
  return installedCopiesOutdated.length > 0 && (!primaryInstalled || installedCopiesOutdated.some(Boolean));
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
    agy: antigravityPrimaryHome(),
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
      const existing = await existingHomes(name === "agy" ? antigravityHomes() : [home]);
      if (!existing.length) continue;
      // Antigravity detection looks at every candidate, while writes use the shared home plus
      // legacy homes that already hold a copy.
      groups.push([name, name === "agy" ? await antigravityTargetHomes() : [home]]);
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

export async function installedSkillCompatible(requirements: { channel: string; minimum: string }[]) {
  if (!requirements.length) return true;
  const identity = resolveInstallIdentity();
  const local = await readOptional(readReleaseReceiptPath(identity.installDir));
  const installed = local && JSON.parse(local.toString().replace(/^\uFEFF/, ""));
  return requirements.every(r => r.channel !== identity.channel ||
    (identity.kind !== "source" && compatible(identity.channel, installed?.version, { min_cli_version: r.minimum })));
}
