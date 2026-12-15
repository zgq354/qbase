import { parse, stringify } from "yaml";

export interface AssetBlobKey {
  sha256: string;
  ext: string;
}

export interface AssetRepresentation {
  sha256: string;
  ext: string;
  sizeBytes: number;
  createdAt: string;
}

export interface AssetRecord {
  assetId: string;
  originalName: string;
  head: string;
  status: "active" | "deleted";
  updatedAt?: string;
  deletedAt?: string;
  summary?: string;
  representations: AssetRepresentation[];
}

export function formatBlobKey(key: AssetBlobKey): string {
  const cleanSha = key.sha256.trim().toLowerCase();
  const cleanExt = normalizeExtension(key.ext);
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) {
    throw new Error(`Invalid sha256 digest: ${key.sha256}`);
  }
  return `${cleanSha}.${cleanExt}`;
}

export interface AssetIndex {
  assets: Record<string, AssetRecord>;
}

const BASE36_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function normalizeExtension(filenameOrExt: string): string {
  const trimmed = filenameOrExt.trim();
  const dotIndex = trimmed.lastIndexOf(".");
  const rawExt = dotIndex >= 0 ? trimmed.slice(dotIndex + 1) : trimmed;
  const lower = rawExt.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (lower === "jpeg") return "jpg";
  if (lower.length === 0) return "bin";
  return lower;
}

export function formatAssetIdFromBytes(bytes: Uint8Array): string {
  if (bytes.length < 24) {
    throw new Error("formatAssetIdFromBytes requires at least 24 random bytes");
  }
  let suffix = "";
  for (let i = 0; i < 24; i += 1) {
    const byte = bytes[i] ?? 0;
    suffix += BASE36_ALPHABET[byte % 36];
  }
  return `a_${suffix}`;
}

export function computeBlobRelativePath(blobsDir: string, sha256: string, ext: string): string {
  const cleanDir = blobsDir.replace(/^\/+|\/+$/g, "");
  const cleanSha = sha256.toLowerCase();
  const cleanExt = normalizeExtension(ext);
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) {
    throw new Error(`Invalid sha256 digest: ${sha256}`);
  }
  return `${cleanDir}/${cleanSha.slice(0, 2)}/${cleanSha}.${cleanExt}`;
}

export function toPosixPath(pathValue: string): string {
  return pathValue.replace(/\\/g, "/").replace(/\/+/g, "/");
}

export function computeRelativePath(fromFileRelPath: string, toFileRelPath: string): string {
  const fromClean = toPosixPath(fromFileRelPath).replace(/^\/+/, "");
  const toClean = toPosixPath(toFileRelPath).replace(/^\/+/, "");
  const fromSegments = fromClean.split("/");
  fromSegments.pop(); // drop markdown filename, keep parent dir segments
  const toSegments = toClean.split("/");

  let common = 0;
  while (
    common < fromSegments.length &&
    common < toSegments.length - 1 &&
    fromSegments[common] === toSegments[common]
  ) {
    common += 1;
  }

  const upCount = fromSegments.length - common;
  const downSegments = toSegments.slice(common);
  const parts = [...Array<string>(upCount).fill(".."), ...downSegments];
  return parts.join("/");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeRepresentation(rep: AssetRepresentation): AssetRepresentation {
  return {
    sha256: rep.sha256.toLowerCase(),
    ext: normalizeExtension(rep.ext),
    sizeBytes: rep.sizeBytes,
    createdAt: rep.createdAt,
  };
}

export function sortRepresentationsCanonical(reps: readonly AssetRepresentation[]): AssetRepresentation[] {
  return reps.map(canonicalizeRepresentation).sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    if (byTime !== 0) return byTime;
    const bySha = a.sha256.localeCompare(b.sha256);
    if (bySha !== 0) return bySha;
    return a.ext.localeCompare(b.ext);
  });
}

function canonicalizeAssetRecord(record: AssetRecord): AssetRecord {
  return {
    assetId: record.assetId,
    originalName: record.originalName,
    head: record.head.toLowerCase(),
    status: record.status,
    ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
    ...(record.deletedAt !== undefined ? { deletedAt: record.deletedAt } : {}),
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    representations: sortRepresentationsCanonical(record.representations),
  };
}

export function parseAssetIndexYamlStrict(source: string): AssetIndex {
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    return { assets: {} };
  }
  const raw = parse(source) as unknown;
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid asset index YAML: expected top-level mapping");
  }
  if (raw.assets === undefined || raw.assets === null) {
    throw new Error("Invalid asset index YAML: missing 'assets' mapping");
  }
  if (!isPlainRecord(raw.assets)) {
    throw new Error("Invalid asset index YAML: 'assets' must be a mapping");
  }

  const assets: Record<string, AssetRecord> = {};
  for (const [key, value] of Object.entries(raw.assets)) {
    if (!isPlainRecord(value)) {
      throw new Error(`Invalid asset record "${key}": expected mapping`);
    }
    if (typeof value.assetId !== "string" || value.assetId.trim().length === 0) {
      throw new Error(`Invalid asset record "${key}": missing assetId`);
    }
    if (value.assetId !== key) {
      throw new Error(`Invalid asset record "${key}": assetId "${value.assetId}" does not match key`);
    }
    if (typeof value.originalName !== "string" || value.originalName.trim().length === 0) {
      throw new Error(`Invalid asset record "${key}": missing originalName`);
    }
    if (typeof value.head !== "string" || !/^[a-f0-9]{64}$/i.test(value.head)) {
      throw new Error(`Invalid asset record "${key}": invalid head sha256`);
    }
    if (value.status !== "active" && value.status !== "deleted") {
      throw new Error(`Invalid asset record "${key}": invalid status "${String(value.status)}"`);
    }
    if (value.updatedAt !== undefined && typeof value.updatedAt !== "string") {
      throw new Error(`Invalid asset record "${key}": updatedAt must be a string`);
    }
    if (value.deletedAt !== undefined && typeof value.deletedAt !== "string") {
      throw new Error(`Invalid asset record "${key}": deletedAt must be a string`);
    }
    if (value.summary !== undefined && typeof value.summary !== "string") {
      throw new Error(`Invalid asset record "${key}": summary must be a string`);
    }
    if (!Array.isArray(value.representations) || value.representations.length === 0) {
      throw new Error(`Invalid asset record "${key}": representations must be a non-empty array`);
    }

    const reps: AssetRepresentation[] = [];
    for (const [idx, item] of value.representations.entries()) {
      if (!isPlainRecord(item)) {
        throw new Error(`Invalid asset record "${key}": representations[${idx}] must be a mapping`);
      }
      if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256)) {
        throw new Error(`Invalid asset record "${key}": representations[${idx}].sha256 is invalid`);
      }
      if (typeof item.ext !== "string" || item.ext.trim().length === 0) {
        throw new Error(`Invalid asset record "${key}": representations[${idx}].ext is invalid`);
      }
      if (typeof item.sizeBytes !== "number" || !Number.isFinite(item.sizeBytes) || item.sizeBytes < 0) {
        throw new Error(`Invalid asset record "${key}": representations[${idx}].sizeBytes is invalid`);
      }
      if (typeof item.createdAt !== "string" || item.createdAt.trim().length === 0) {
        throw new Error(`Invalid asset record "${key}": representations[${idx}].createdAt is invalid`);
      }
      reps.push({
        sha256: item.sha256.toLowerCase(),
        ext: normalizeExtension(item.ext),
        sizeBytes: item.sizeBytes,
        createdAt: item.createdAt,
      });
    }

    const headLower = value.head.toLowerCase();
    if (!reps.some((r) => r.sha256 === headLower)) {
      throw new Error(`Invalid asset record "${key}": head "${headLower}" not found in representations`);
    }

    assets[key] = canonicalizeAssetRecord({
      assetId: value.assetId,
      originalName: value.originalName,
      head: headLower,
      status: value.status,
      ...(value.updatedAt !== undefined ? { updatedAt: value.updatedAt } : {}),
      ...(value.deletedAt !== undefined ? { deletedAt: value.deletedAt } : {}),
      ...(value.summary !== undefined ? { summary: value.summary } : {}),
      representations: reps,
    });
  }

  return { assets };
}

export function parseAssetIndexYaml(source: string): AssetIndex {
  const raw = parse(source) as { assets?: Record<string, AssetRecord> } | null;
  if (!raw || typeof raw !== "object" || !raw.assets || typeof raw.assets !== "object") {
    return { assets: {} };
  }
  return { assets: raw.assets };
}

export function serializeAssetIndexYaml(index: AssetIndex): string {
  const sortedIds = Object.keys(index.assets).sort();
  const ordered: Record<string, AssetRecord> = {};
  for (const id of sortedIds) {
    const rec = index.assets[id];
    if (rec) {
      ordered[id] = canonicalizeAssetRecord(rec);
    }
  }
  const header = "# Managed by `qbase asset`. Do not hand-edit hashes.\n";
  return (
    header +
    stringify(
      { assets: ordered },
      { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "QUOTE_DOUBLE" },
    )
  );
}

export function findAssetBySha256(index: AssetIndex, sha256: string): AssetRecord | undefined {
  const target = sha256.toLowerCase();
  for (const record of Object.values(index.assets)) {
    if (record.representations.some((rep) => rep.sha256.toLowerCase() === target)) {
      return record;
    }
  }
  return undefined;
}

export interface UpsertAssetInput {
  sha256: string;
  ext: string;
  sizeBytes: number;
  originalName: string;
  nowIso: string;
  newAssetId: string;
}

export function upsertAssetBySha256(
  index: AssetIndex,
  input: UpsertAssetInput,
): { index: AssetIndex; record: AssetRecord; created: boolean } {
  const existing = findAssetBySha256(index, input.sha256);
  if (existing) {
    return { index, record: existing, created: false };
  }

  const cleanSha = input.sha256.toLowerCase();
  const cleanExt = normalizeExtension(input.ext);
  const record: AssetRecord = {
    assetId: input.newAssetId,
    originalName: input.originalName,
    head: cleanSha,
    status: "active",
    updatedAt: input.nowIso,
    representations: [
      {
        sha256: cleanSha,
        ext: cleanExt,
        sizeBytes: input.sizeBytes,
        createdAt: input.nowIso,
      },
    ],
  };

  return {
    index: {
      assets: {
        ...index.assets,
        [record.assetId]: record,
      },
    },
    record,
    created: true,
  };
}

export function resolveAssetHeadPath(
  index: AssetIndex,
  blobsDir: string,
  assetId: string,
): string | undefined {
  const record = index.assets[assetId];
  if (!record) return undefined;
  const rep =
    record.representations.find((item) => item.sha256 === record.head) ??
    record.representations[record.representations.length - 1];
  if (!rep) return undefined;
  return computeBlobRelativePath(blobsDir, rep.sha256, rep.ext);
}
