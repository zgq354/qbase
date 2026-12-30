import { readReleaseReceiptPath } from "./legacy-preview-compat.js";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checksum, fullUi, project, validateReceipt } from "./manifest-v2.js";
import { parseChannel, type Channel, resolveInstallIdentity, version } from "./install-identity.js";
import { download, MissingManifest, distributionBase, readOptional } from "./distribution-io.js";
import { type RemoteSkillReference, compatible, detected, projectedReference } from "./skill-files.js";
import { inspectCopy } from "./skill-bundle.js";

export const parts = ["node", "git", "cli"] as const;

export function route(currentChannel: Channel, cli?: string) {
  const override = cli ?? process.env.QBASE_CHANNEL;
  const targetChannel = override === undefined ? currentChannel : parseChannel(override);
  const channelSource = cli !== undefined ? "--channel" : override !== undefined ? "QBASE_CHANNEL" : "installed";
  return { currentChannel, targetChannel, channelSource };
}

export async function planUpdate(installDir: string, routing: ReturnType<typeof route>, onReference?: (ref: RemoteSkillReference) => void) {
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
    if (!v2) throw Error("Missing v2 Skill channel");
    const channel = routing.targetChannel;
    const ref = await projectedReference(channel, v2.skill, { timeoutMs: 4000, retryDelaysMs: [] });
    skillSha256 = ref.sha256;
    const blocked = routing.currentChannel !== channel || (v2.skill && !compatible(channel, installed?.version, v2.skill));
    onReference?.({ ...ref, channel, blocked: !!blocked });
    if (blocked) components.skill = "requires_cli_update";
    // HTTP callers project live clients from the connector registry on every read.
    const groups = onReference ? [] : await detected(name => { components[`skill:${name}`] = "unavailable"; });
    for (const [name, directories] of groups) {
      const key = `skill:${name}`;
      try {
        const copies = await Promise.all(directories.map(home => inspectCopy(join(home, "skills", "qbase-vault"))));
        const present = copies.filter(copy => copy.present);
        if (present.some(({ receipt }) => receipt?.channel === routing.currentChannel && receipt.min_cli_version &&
            !compatible(receipt.channel, installed?.version, { min_cli_version: receipt.min_cli_version }))) {
          components[key] = "installed_skill_incompatible";
        } else if (blocked) components[key] = "requires_cli_update";
        else if (!present.length) components[key] = "not-installed";
        else if (!copies[0]?.present || present.some(copy => copy.damaged || copy.sha !== ref.sha256 ||
            (ref.bundle && ref.bundle.manifest_sha256 !== copy.receipt?.manifest_sha256))) {
          components[key] = "different";
          outdatedSkills.push(name);
        } else components[key] = "current";
      } catch {
        components[key] = "unavailable";
      }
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

export async function checkUpdates(options?: { installDir?: string; channel?: string; onReference?: (ref: RemoteSkillReference) => void }) {
  const identity = resolveInstallIdentity(options?.installDir);
  return (await planUpdate(identity.installDir, route(identity.channel, options?.channel), options?.onReference)).report;
}

export function supportedManagedPlatform(): string {
  const key = `${process.platform}-${process.arch}`;
  if (key === "linux-x64" || key === "darwin-arm64" || key === "win32-x64") return key;
  throw new Error(`Unsupported qbase managed platform: ${key}`);
}
