import { readReleaseReceiptPath } from "./legacy-preview-compat.js";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checksum, fullUi, project, validateReceipt } from "./manifest-v2.js";
import { parseChannel, type Channel, resolveInstallIdentity, version } from "./install-identity.js";
import { digest, download, MissingManifest, distributionBase, readOptional } from "./distribution-io.js";
import {
  antigravitySkillStatus, detected, readSkillFile, skillDigest, type SkillCopyStatus,
} from "./skill-files.js";

export const parts = ["node", "git", "cli"] as const;

export function route(currentChannel: Channel, cli?: string) {
  const override = cli ?? process.env.QBASE_CHANNEL;
  const targetChannel = override === undefined ? currentChannel : parseChannel(override);
  const channelSource = cli !== undefined ? "--channel" : override !== undefined ? "QBASE_CHANNEL" : "installed";
  return { currentChannel, targetChannel, channelSource };
}

export async function planUpdate(installDir: string, routing: ReturnType<typeof route>) {
  const platform = supportedManagedPlatform();
  const receipt = await readOptional(readReleaseReceiptPath(installDir));
  const installed = receipt && JSON.parse(receipt.toString().replace(/^\uFEFF/, ""));
  const marker=await readOptional(join(dirname(installDir),"v2-migrated.json"));
  const local = await readOptional(join(installDir,"release-v2.json"));
  const previous = local && JSON.parse(local.toString());
  if (local) validateReceipt(previous,installed,platform);
  else if (existsSync(join(installDir,"ui")) || (marker && JSON.parse(marker.toString()).release===basename(installDir))) throw Error("Missing v2 receipt");
  let v2: ReturnType<typeof project> | undefined;
  let manifestBytes: Buffer;
  try {
    const bytes = await download(`${distributionBase}/channels/v2/${routing.targetChannel}.json`);
    v2 = project(JSON.parse(bytes.toString()),routing.targetChannel,platform);
    manifestBytes = Buffer.from(JSON.stringify(v2.v1Receipt,null,2)+"\n");
  } catch (error) {
    if (!(error instanceof MissingManifest) || local || marker) throw error;
    manifestBytes = await download(`${distributionBase}/channels/${routing.targetChannel}.json`);
  }
  const manifest = JSON.parse(manifestBytes.toString());
  if (manifest.schema_version !== 1 || manifest.channel !== routing.targetChannel || typeof manifest.version !== "string" || !manifest.version) {
    throw new Error("Invalid channel manifest");
  }
  const components: Record<string, string> = {};
  const hashes: Record<string, string> = {};
  for (const part of parts) {
    const key = `${platform}-${part}`;
    hashes[part] = checksum(manifest[key]);
    components[part] = !installed ? "unknown" : installed[key] === hashes[part] ? "current" : "different";
  }
  if (v2) {
    components.ui = previous && previous.ui_archive_sha256 === v2.receipt.ui_archive_sha256 &&
      previous.ui_manifest_sha256 === v2.receipt.ui_manifest_sha256 && previous.ui_version === v2.receipt.ui_version &&
      await fullUi(installDir,v2.receipt) ? "current" : "different";
  }
  const needsUpdate = components.ui === "different" || routing.currentChannel !== routing.targetChannel || installed?.version !== manifest.version ||
    parts.some(part => components[part] !== "current");
  const outdatedSkills: string[] = [];
  let skillSha256: string | undefined;
  try {
    skillSha256 = await skillDigest({ timeoutMs: 4000, retryDelaysMs: [] });
    const groups = await detected(name => { components[`skill:${name}`] = "unavailable"; });
    for (const [name, directories] of groups) {
      // Antigravity spreads one Skill over several homes, so its status is resolved centrally.
      const status = name === "agy"
        ? await antigravitySkillStatus(skillSha256)
        : await installedCopyStatus(directories, skillSha256);
      components[`skill:${name}`] = status;
      if (status === "different") outdatedSkills.push(name);
    }
  } catch {
    components.skill = "unavailable";
  }
  return { v2, manifestBytes, hashes, outdatedSkills, report: { ...routing, needsUpdate, components, outdatedSkills, skillSha256,
    ...(v2?.releaseNotes && { releaseNotes: v2.releaseNotes }),
    ...(v2 && { gui: v2.hasGui && v2.gui ? { published: true as const, version: v2.gui.version, ...(v2.gui.delivery && { delivery: v2.gui.delivery }),
      ...(v2.gui.downloadUrl && { downloadUrl: v2.gui.downloadUrl }), ...(v2.gui.releaseNotes && { releaseNotes: v2.gui.releaseNotes }) } : { published: false as const } }),
    version: installed?.version ?? version, available: manifest.version as string, channel: routing.targetChannel } };
}

async function installedCopyStatus(directories: string[], expected: string): Promise<SkillCopyStatus> {
  const copies = await Promise.all(directories.map(directory =>
    readSkillFile(join(directory, "skills", "qbase-vault", "SKILL.md")).catch(() => null)));
  return copies.includes(null) ? "unavailable"
    : copies.every(bytes => !bytes) ? "not-installed"
    : copies.every(bytes => bytes && digest(bytes) === expected) ? "current" : "different";
}

export async function checkUpdates(options?: { installDir?: string; channel?: string }) {
  const identity = resolveInstallIdentity(options?.installDir);
  return (await planUpdate(identity.installDir, route(identity.channel, options?.channel))).report;
}

export function supportedManagedPlatform(): string {
  const key = `${process.platform}-${process.arch}`;
  if (key === "linux-x64" || key === "darwin-arm64" || key === "win32-x64") return key;
  throw new Error(`Unsupported qbase managed platform: ${key}`);
}
