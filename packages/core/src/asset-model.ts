import { parse, stringify } from "yaml";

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
  representations: AssetRepresentation[];
  summary?: string;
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
      ordered[id] = rec;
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
