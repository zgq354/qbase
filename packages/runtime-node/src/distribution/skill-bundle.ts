import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveLocalDataHome } from "../vault/backup.js";
import { checkSkillPath, extractTar } from "./archive.js";
import { digest, distributionBase, download } from "./distribution-io.js";
import { type Channel, parseChannel } from "./install-identity.js";
import { checksum, onTrack } from "./manifest-v2.js";
import { MAX_SKILL_FILE_BYTES, readSkillFile, skillUrl, type RemoteSkillReference } from "./skill-files.js";

type FileRecord = { path: string; sha256: string; size: number };
export interface Receipt {
  schema_version: 2;
  name: "qbase-vault";
  channel: Channel;
  skill_version: string | null;
  manifest_sha256: string;
  entry_sha256: string;
  files: FileRecord[];
  min_cli_version?: string;
  site?: boolean;
}
export type Bundle = { receipt: Receipt; contents: Map<string, Buffer> };
export const receiptPath = (dir: string) =>
  join(resolveLocalDataHome(), "skills", digest(resolve(dir, "SKILL.md")));

function valid(value: unknown): asserts value {
  if (!value) throw Error("Invalid Skill manifest or receipt");
}

function manifestBytes(skill_version: string | null, files: FileRecord[]) {
  return Buffer.from(JSON.stringify({ schema_version: 1, name: "qbase-vault", skill_version, files }) + "\n");
}

export function parseReceipt(bytes: Buffer): Receipt | string {
  const raw = bytes.toString();
  if (/^[a-f0-9]{64}$/.test(raw)) return raw;
  const record: Receipt = JSON.parse(raw);
  const { files, skill_version, channel, min_cli_version } = record;
  parseChannel(channel);
  valid(record.schema_version === 2 && record.name === "qbase-vault" && Array.isArray(files) && files.length <= 63);
  if (record.site === true) {
    valid(channel === "beta" && files.length === 1 && (skill_version === null || typeof skill_version === "string"));
  } else {
    valid(record.site === undefined && skill_version && onTrack(skill_version, channel));
  }
  if (min_cli_version !== undefined) valid(onTrack(min_cli_version, channel));
  const seen = new Set(["skill-manifest.json", "skill.json"]);
  let total = 0;
  let previous = "";
  const canonical = files.map(({ path, sha256, size }) => {
    checkSkillPath(path);
    valid(path > previous && !seen.has(path.toLowerCase()) && Number.isSafeInteger(size) && size >= 0);
    seen.add(path.toLowerCase());
    previous = path;
    total += size;
    if (path === "SKILL.md") valid(size <= MAX_SKILL_FILE_BYTES && sha256 === record.entry_sha256);
    return { path, sha256: checksum(sha256), size };
  });
  const manifest = manifestBytes(skill_version, canonical);
  valid(files.some(file => file.path === "SKILL.md") && manifest.length <= 65536 && total + manifest.length <= 2 ** 23);
  valid(digest(manifest) === record.manifest_sha256);
  return record;
}

export async function stageSkill(reference: RemoteSkillReference, cached?: Buffer): Promise<Bundle> {
  const { bundle, version, sha256 } = reference;
  const contents = new Map<string, Buffer>();
  let manifest: Buffer;
  if (bundle) {
    const archive = await download(`${distributionBase}/${bundle.path}`, bundle.size);
    valid(archive.length === bundle.size && digest(archive) === bundle.sha256);
    const temp = await mkdtemp(join(tmpdir(), "qbase-skill-"));
    try {
      const file = join(temp, "bundle.tar.gz");
      const root = join(temp, "stage");
      await writeFile(file, archive);
      await mkdir(root);
      const paths = await extractTar(file, root, "skill");
      manifest = await readFile(join(root, "skill-manifest.json"));
      valid(digest(manifest) === bundle.manifest_sha256);
      for (const path of paths) {
        if (path !== "skill-manifest.json") contents.set(path, await readFile(join(root, path)));
      }
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  } else {
    const bytes = cached && digest(cached) === sha256 ? cached : await download(skillUrl, MAX_SKILL_FILE_BYTES);
    if (digest(bytes) !== sha256) throw Error("Skill SHA-256 mismatch");
    contents.set("SKILL.md", bytes);
    manifest = manifestBytes(version, [{ path: "SKILL.md", sha256, size: bytes.length }]);
  }
  // Reconstruct from the exact extracted set. Canonical byte equality also rejects
  // duplicate JSON keys, missing/extra files, alternate ordering and wrong sizes.
  const files = [...contents].map(([path, bytes]) => ({ path, sha256: digest(bytes), size: bytes.length }));
  valid(manifest.equals(manifestBytes(version, files)));
  if (bundle) valid(bundle.entry_sha256 === sha256 && bundle.skill_version === version);
  const receipt: Receipt = {
    schema_version: 2, name: "qbase-vault", channel: reference.channel ?? "beta", skill_version: version,
    manifest_sha256: digest(manifest), entry_sha256: sha256, files,
    ...(bundle ? { min_cli_version: bundle.min_cli_version } : { site: true }),
  };
  parseReceipt(Buffer.from(JSON.stringify(receipt)));
  return { receipt, contents };
}

export async function inspectCopy(dir: string) {
  const entry = await readSkillFile(join(dir, "SKILL.md"));
  const bytes = await readSkillFile(receiptPath(dir));
  const sha = entry && digest(entry);
  const record = bytes && parseReceipt(bytes);
  const receipt = typeof record === "string" ? undefined : record;
  let damaged = typeof record === "string" && sha !== record;
  for (const file of receipt?.files ?? []) {
    const data = file.path === "SKILL.md" ? entry : await readSkillFile(join(dir, file.path), 2 ** 23);
    if (!data || data.length !== file.size || digest(data) !== file.sha256) damaged = true;
  }
  return { entry, sha, receipt, managed: !!record, damaged, present: !!entry || !!receipt };
}
