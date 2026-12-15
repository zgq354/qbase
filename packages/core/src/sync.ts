import { parse, stringify } from "yaml";
import {
  formatBlobKey,
  normalizeExtension,
  sortRepresentationsCanonical,
  type AssetBlobKey,
  type AssetIndex,
  type AssetRecord,
  type AssetRepresentation,
} from "./asset-model.js";

export type BlobAvailabilityStatus =
  | "present"
  | "deferred"
  | "pending"
  | "missing"
  | "corrupt"
  | "unknown";

export interface LocalBlobAvailabilityEntry {
  key: AssetBlobKey;
  status: BlobAvailabilityStatus;
  remoteId?: string;
  verifiedAt?: string;
  verifiedCommit?: string;
  sizeBytes?: number;
}

export interface LocalBlobAvailabilityIndex {
  schemaVersion: 1;
  remoteId?: string;
  entries: Record<string, LocalBlobAvailabilityEntry>;
}

export interface WorkspaceRecord {
  workspaceId: string;
  slug: string;
  status: "active" | "archived";
  /** Legacy single-device path kept for backward compatibility with older clients. */
  devicePath: string;
  /** Multi-device portable path map keyed by stable device_id. */
  devicePaths?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  project?: string;
}

export interface WorkspaceIndex {
  workspaces: Record<string, WorkspaceRecord>;
}

export type AssetConflictKind =
  | "field-conflict"
  | "delete-edit-conflict"
  | "representation-metadata-conflict"
  | "invalid-head";

export interface AssetMergeConflict {
  assetId: string;
  kind: AssetConflictKind;
  field: string;
  base?: unknown;
  ours?: unknown;
  theirs?: unknown;
  message: string;
}

export type WorkspaceConflictKind =
  | "field-conflict"
  | "device-path-conflict"
  | "duplicate-active-slug";

export interface WorkspaceMergeConflict {
  workspaceId: string;
  kind: WorkspaceConflictKind;
  field: string;
  base?: unknown;
  ours?: unknown;
  theirs?: unknown;
  message: string;
}

export interface MergeResult<TIndex, TConflict> {
  merged: TIndex;
  conflicts: TConflict[];
  clean: boolean;
}

const WORKSPACE_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function formatWorkspaceIdFromBytes(bytes: Uint8Array): string {
  if (bytes.length < 16) {
    throw new Error("formatWorkspaceIdFromBytes requires at least 16 random bytes");
  }
  let suffix = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = bytes[i] ?? 0;
    suffix += WORKSPACE_ID_ALPHABET[byte % 36];
  }
  return `ws_${suffix}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractLegacyDevicePath(devicePath: string): { deviceId: string; path: string } | null {
  const idx = devicePath.indexOf(":");
  if (idx <= 0) return null;
  const deviceId = devicePath.slice(0, idx).trim();
  const path = devicePath.slice(idx + 1).trim();
  if (!deviceId || !path) return null;
  return { deviceId, path };
}

export function normalizeWorkspaceDevicePaths(record: Pick<WorkspaceRecord, "devicePath" | "devicePaths">): Record<string, string> {
  const map: Record<string, string> = {};
  if (record.devicePaths) {
    for (const key of Object.keys(record.devicePaths).sort()) {
      const val = record.devicePaths[key];
      if (typeof val === "string" && val.trim().length > 0) {
        map[key] = val.trim();
      }
    }
  }
  const legacy = extractLegacyDevicePath(record.devicePath);
  if (legacy && map[legacy.deviceId] === undefined) {
    map[legacy.deviceId] = legacy.path;
  }
  const ordered: Record<string, string> = {};
  for (const key of Object.keys(map).sort()) {
    const val = map[key];
    if (val !== undefined) ordered[key] = val;
  }
  return ordered;
}

function canonicalizeWorkspaceRecord(record: WorkspaceRecord): WorkspaceRecord {
  const devicePaths = normalizeWorkspaceDevicePaths(record);
  const hasDevicePaths = Object.keys(devicePaths).length > 0;
  return {
    workspaceId: record.workspaceId,
    slug: record.slug,
    status: record.status,
    devicePath: record.devicePath,
    ...(hasDevicePaths ? { devicePaths } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.project !== undefined ? { project: record.project } : {}),
  };
}

export function parseWorkspaceIndexYamlStrict(source: string): WorkspaceIndex {
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    return { workspaces: {} };
  }
  const raw = parse(source) as unknown;
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid workspace index YAML: expected top-level mapping");
  }
  if (raw.workspaces === undefined || raw.workspaces === null) {
    throw new Error("Invalid workspace index YAML: missing 'workspaces' mapping");
  }
  if (!isPlainRecord(raw.workspaces)) {
    throw new Error("Invalid workspace index YAML: 'workspaces' must be a mapping");
  }

  const workspaces: Record<string, WorkspaceRecord> = {};
  for (const [key, value] of Object.entries(raw.workspaces)) {
    if (!isPlainRecord(value)) {
      throw new Error(`Invalid workspace record "${key}": expected mapping`);
    }
    if (typeof value.workspaceId !== "string" || value.workspaceId.trim().length === 0) {
      throw new Error(`Invalid workspace record "${key}": missing workspaceId`);
    }
    if (value.workspaceId !== key) {
      throw new Error(`Invalid workspace record "${key}": workspaceId "${value.workspaceId}" does not match key`);
    }
    if (typeof value.slug !== "string" || value.slug.trim().length === 0) {
      throw new Error(`Invalid workspace record "${key}": missing slug`);
    }
    if (value.status !== "active" && value.status !== "archived") {
      throw new Error(`Invalid workspace record "${key}": invalid status "${String(value.status)}"`);
    }
    if (typeof value.devicePath !== "string" || value.devicePath.trim().length === 0) {
      throw new Error(`Invalid workspace record "${key}": missing devicePath`);
    }
    if (typeof value.createdAt !== "string" || value.createdAt.trim().length === 0) {
      throw new Error(`Invalid workspace record "${key}": missing createdAt`);
    }
    if (typeof value.updatedAt !== "string" || value.updatedAt.trim().length === 0) {
      throw new Error(`Invalid workspace record "${key}": missing updatedAt`);
    }
    if (value.project !== undefined && typeof value.project !== "string") {
      throw new Error(`Invalid workspace record "${key}": project must be a string`);
    }
    let devicePaths: Record<string, string> | undefined;
    if (value.devicePaths !== undefined) {
      if (!isPlainRecord(value.devicePaths)) {
        throw new Error(`Invalid workspace record "${key}": devicePaths must be a mapping`);
      }
      devicePaths = {};
      for (const [devId, devPath] of Object.entries(value.devicePaths)) {
        if (typeof devPath !== "string" || devPath.trim().length === 0) {
          throw new Error(`Invalid workspace record "${key}": devicePaths["${devId}"] must be a non-empty string`);
        }
        devicePaths[devId] = devPath.trim();
      }
    }

    workspaces[key] = canonicalizeWorkspaceRecord({
      workspaceId: value.workspaceId,
      slug: value.slug,
      status: value.status,
      devicePath: value.devicePath,
      ...(devicePaths ? { devicePaths } : {}),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      ...(value.project !== undefined ? { project: value.project } : {}),
    });
  }

  return { workspaces };
}

export function serializeWorkspaceIndexYaml(index: WorkspaceIndex): string {
  const ordered: Record<string, WorkspaceRecord> = {};
  for (const key of Object.keys(index.workspaces).sort()) {
    const rec = index.workspaces[key];
    if (rec) ordered[key] = canonicalizeWorkspaceRecord(rec);
  }
  const header = "# Managed by `qbase workspace`.\n";
  return header + stringify({ workspaces: ordered });
}

function mergeScalarThreeWay<T>(
  baseVal: T | undefined,
  oursVal: T | undefined,
  theirsVal: T | undefined,
): { ok: true; value: T | undefined } | { ok: false } {
  if (oursVal === theirsVal) return { ok: true, value: oursVal };
  if (oursVal === baseVal) return { ok: true, value: theirsVal };
  if (theirsVal === baseVal) return { ok: true, value: oursVal };
  return { ok: false };
}

function pickLaterIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function pickEarlierIso(a: string, b: string): string {
  return a <= b ? a : b;
}

function representationsEqual(a: readonly AssetRepresentation[], b: readonly AssetRepresentation[]): boolean {
  const sa = sortRepresentationsCanonical(a);
  const sb = sortRepresentationsCanonical(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) {
    const ra = sa[i]!;
    const rb = sb[i]!;
    if (
      ra.sha256 !== rb.sha256 ||
      ra.ext !== rb.ext ||
      ra.sizeBytes !== rb.sizeBytes ||
      ra.createdAt !== rb.createdAt
    ) {
      return false;
    }
  }
  return true;
}

function assetRecordsContentEqual(a: AssetRecord, b: AssetRecord): boolean {
  return (
    a.assetId === b.assetId &&
    a.originalName === b.originalName &&
    a.head.toLowerCase() === b.head.toLowerCase() &&
    a.status === b.status &&
    a.summary === b.summary &&
    representationsEqual(a.representations, b.representations)
  );
}

function mergeRepresentations(
  assetId: string,
  oursReps: readonly AssetRepresentation[],
  theirsReps: readonly AssetRepresentation[],
  conflicts: AssetMergeConflict[],
): AssetRepresentation[] {
  const byKey = new Map<string, AssetRepresentation>();
  const addRep = (rep: AssetRepresentation, side: "ours" | "theirs"): void => {
    const clean: AssetRepresentation = {
      sha256: rep.sha256.toLowerCase(),
      ext: normalizeExtension(rep.ext),
      sizeBytes: rep.sizeBytes,
      createdAt: rep.createdAt,
    };
    const key = formatBlobKey({ sha256: clean.sha256, ext: clean.ext });
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, clean);
      return;
    }
    if (prev.sizeBytes !== clean.sizeBytes) {
      conflicts.push({
        assetId,
        kind: "representation-metadata-conflict",
        field: `representations[${key}].sizeBytes`,
        ours: side === "theirs" ? prev.sizeBytes : clean.sizeBytes,
        theirs: side === "theirs" ? clean.sizeBytes : prev.sizeBytes,
        message: `Conflicting sizeBytes for representation ${key} on asset ${assetId}`,
      });
    }
    byKey.set(key, {
      ...prev,
      createdAt: pickEarlierIso(prev.createdAt, clean.createdAt),
    });
  };

  for (const r of oursReps) addRep(r, "ours");
  for (const r of theirsReps) addRep(r, "theirs");
  return sortRepresentationsCanonical([...byKey.values()]);
}

function sortAssetConflicts(conflicts: AssetMergeConflict[]): AssetMergeConflict[] {
  return [...conflicts].sort((a, b) => {
    const byId = a.assetId.localeCompare(b.assetId);
    if (byId !== 0) return byId;
    const byKind = a.kind.localeCompare(b.kind);
    if (byKind !== 0) return byKind;
    return a.field.localeCompare(b.field);
  });
}

export function mergeAssetIndexes(
  base: AssetIndex,
  ours: AssetIndex,
  theirs: AssetIndex,
): MergeResult<AssetIndex, AssetMergeConflict> {
  const allIds = new Set<string>([
    ...Object.keys(base.assets),
    ...Object.keys(ours.assets),
    ...Object.keys(theirs.assets),
  ]);
  const sortedIds = [...allIds].sort();
  const mergedAssets: Record<string, AssetRecord> = {};
  const conflicts: AssetMergeConflict[] = [];

  for (const assetId of sortedIds) {
    const b = base.assets[assetId];
    const o = ours.assets[assetId];
    const t = theirs.assets[assetId];

    // Existence-level three-way handling
    if (!o && !t) {
      continue;
    }
    if (o && !t) {
      if (!b) {
        mergedAssets[assetId] = o;
      } else if (assetRecordsContentEqual(b, o)) {
        // Removed on theirs, unmodified on ours -> accept removal
        continue;
      } else {
        conflicts.push({
          assetId,
          kind: "delete-edit-conflict",
          field: "record",
          base: b,
          ours: o,
          theirs: undefined,
          message: `Asset ${assetId} was modified on one side and removed on the other`,
        });
        mergedAssets[assetId] = o;
      }
      continue;
    }
    if (!o && t) {
      if (!b) {
        mergedAssets[assetId] = t;
      } else if (assetRecordsContentEqual(b, t)) {
        // Removed on ours, unmodified on theirs -> accept removal
        continue;
      } else {
        conflicts.push({
          assetId,
          kind: "delete-edit-conflict",
          field: "record",
          base: b,
          ours: undefined,
          theirs: t,
          message: `Asset ${assetId} was removed on one side and modified on the other`,
        });
        mergedAssets[assetId] = t;
      }
      continue;
    }

    // Both ours and theirs exist
    const oursRec = o!;
    const theirsRec = t!;

    // Detect soft-delete vs concurrent content edit
    const oursSoftDeleted = oursRec.status === "deleted" && b?.status !== "deleted";
    const theirsSoftDeleted = theirsRec.status === "deleted" && b?.status !== "deleted";
    const oursEditedContent = b ? !assetRecordsContentEqual({ ...oursRec, status: b.status }, b) : true;
    const theirsEditedContent = b ? !assetRecordsContentEqual({ ...theirsRec, status: b.status }, b) : true;

    if (oursSoftDeleted && !theirsSoftDeleted && theirsEditedContent) {
      conflicts.push({
        assetId,
        kind: "delete-edit-conflict",
        field: "status",
        base: b?.status,
        ours: oursRec.status,
        theirs: theirsRec.status,
        message: `Asset ${assetId} was soft-deleted on one side while edited on the other`,
      });
    } else if (theirsSoftDeleted && !oursSoftDeleted && oursEditedContent) {
      conflicts.push({
        assetId,
        kind: "delete-edit-conflict",
        field: "status",
        base: b?.status,
        ours: oursRec.status,
        theirs: theirsRec.status,
        message: `Asset ${assetId} was edited on one side while soft-deleted on the other`,
      });
    }

    const reps = mergeRepresentations(assetId, oursRec.representations, theirsRec.representations, conflicts);

    const originalNameMerge = mergeScalarThreeWay(b?.originalName, oursRec.originalName, theirsRec.originalName);
    let originalName = oursRec.originalName;
    if (originalNameMerge.ok && originalNameMerge.value !== undefined) {
      originalName = originalNameMerge.value;
    } else {
      conflicts.push({
        assetId,
        kind: "field-conflict",
        field: "originalName",
        base: b?.originalName,
        ours: oursRec.originalName,
        theirs: theirsRec.originalName,
        message: `Conflicting originalName on asset ${assetId}`,
      });
      originalName = oursRec.originalName <= theirsRec.originalName ? oursRec.originalName : theirsRec.originalName;
    }

    const headMerge = mergeScalarThreeWay(
      b?.head.toLowerCase(),
      oursRec.head.toLowerCase(),
      theirsRec.head.toLowerCase(),
    );
    let head = oursRec.head.toLowerCase();
    if (headMerge.ok && headMerge.value !== undefined) {
      head = headMerge.value;
    } else {
      conflicts.push({
        assetId,
        kind: "field-conflict",
        field: "head",
        base: b?.head.toLowerCase(),
        ours: oursRec.head.toLowerCase(),
        theirs: theirsRec.head.toLowerCase(),
        message: `Conflicting head revision on asset ${assetId}`,
      });
      head =
        oursRec.head.toLowerCase() <= theirsRec.head.toLowerCase()
          ? oursRec.head.toLowerCase()
          : theirsRec.head.toLowerCase();
    }

    const statusMerge = mergeScalarThreeWay(b?.status, oursRec.status, theirsRec.status);
    let status: "active" | "deleted" = oursRec.status;
    if (statusMerge.ok && statusMerge.value !== undefined) {
      status = statusMerge.value;
    } else {
      // Only push field-conflict if not already captured as delete-edit-conflict
      const hasDeleteEdit = conflicts.some((c) => c.assetId === assetId && c.kind === "delete-edit-conflict");
      if (!hasDeleteEdit) {
        conflicts.push({
          assetId,
          kind: "field-conflict",
          field: "status",
          base: b?.status,
          ours: oursRec.status,
          theirs: theirsRec.status,
          message: `Conflicting status on asset ${assetId}`,
        });
      }
      status = "active";
    }

    const summaryMerge = mergeScalarThreeWay(b?.summary, oursRec.summary, theirsRec.summary);
    let summary: string | undefined = oursRec.summary;
    if (summaryMerge.ok) {
      summary = summaryMerge.value;
    } else {
      conflicts.push({
        assetId,
        kind: "field-conflict",
        field: "summary",
        base: b?.summary,
        ours: oursRec.summary,
        theirs: theirsRec.summary,
        message: `Conflicting summary on asset ${assetId}`,
      });
      summary =
        (oursRec.summary ?? "") <= (theirsRec.summary ?? "") ? oursRec.summary : theirsRec.summary;
    }

    if (!reps.some((r) => r.sha256 === head)) {
      conflicts.push({
        assetId,
        kind: "invalid-head",
        field: "head",
        ours: oursRec.head,
        theirs: theirsRec.head,
        message: `Merged head "${head}" is not present in representations for asset ${assetId}`,
      });
    }

    const updatedAt = pickLaterIso(oursRec.updatedAt, theirsRec.updatedAt);
    const deletedAt =
      status === "deleted" ? pickLaterIso(oursRec.deletedAt, theirsRec.deletedAt) : undefined;

    mergedAssets[assetId] = {
      assetId,
      originalName,
      head,
      status,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(deletedAt !== undefined ? { deletedAt } : {}),
      ...(summary !== undefined ? { summary } : {}),
      representations: reps,
    };
  }

  const sortedConflicts = sortAssetConflicts(conflicts);
  return {
    merged: { assets: mergedAssets },
    conflicts: sortedConflicts,
    clean: sortedConflicts.length === 0,
  };
}

function sortWorkspaceConflicts(conflicts: WorkspaceMergeConflict[]): WorkspaceMergeConflict[] {
  return [...conflicts].sort((a, b) => {
    const byId = a.workspaceId.localeCompare(b.workspaceId);
    if (byId !== 0) return byId;
    const byKind = a.kind.localeCompare(b.kind);
    if (byKind !== 0) return byKind;
    return a.field.localeCompare(b.field);
  });
}

export function mergeWorkspaceIndexes(
  base: WorkspaceIndex,
  ours: WorkspaceIndex,
  theirs: WorkspaceIndex,
): MergeResult<WorkspaceIndex, WorkspaceMergeConflict> {
  const allIds = new Set<string>([
    ...Object.keys(base.workspaces),
    ...Object.keys(ours.workspaces),
    ...Object.keys(theirs.workspaces),
  ]);
  const sortedIds = [...allIds].sort();
  const mergedWorkspaces: Record<string, WorkspaceRecord> = {};
  const conflicts: WorkspaceMergeConflict[] = [];

  for (const workspaceId of sortedIds) {
    const b = base.workspaces[workspaceId];
    const o = ours.workspaces[workspaceId];
    const t = theirs.workspaces[workspaceId];

    if (!o && !t) continue;
    if (o && !t) {
      mergedWorkspaces[workspaceId] = canonicalizeWorkspaceRecord(o);
      continue;
    }
    if (!o && t) {
      mergedWorkspaces[workspaceId] = canonicalizeWorkspaceRecord(t);
      continue;
    }

    const oursRec = canonicalizeWorkspaceRecord(o!);
    const theirsRec = canonicalizeWorkspaceRecord(t!);
    const baseRec = b ? canonicalizeWorkspaceRecord(b) : undefined;

    const slugMerge = mergeScalarThreeWay(baseRec?.slug, oursRec.slug, theirsRec.slug);
    let slug = oursRec.slug;
    if (slugMerge.ok && slugMerge.value !== undefined) {
      slug = slugMerge.value;
    } else {
      conflicts.push({
        workspaceId,
        kind: "field-conflict",
        field: "slug",
        base: baseRec?.slug,
        ours: oursRec.slug,
        theirs: theirsRec.slug,
        message: `Conflicting slug on workspace ${workspaceId}`,
      });
      slug = oursRec.slug <= theirsRec.slug ? oursRec.slug : theirsRec.slug;
    }

    const statusMerge = mergeScalarThreeWay(baseRec?.status, oursRec.status, theirsRec.status);
    let status: "active" | "archived" = oursRec.status;
    if (statusMerge.ok && statusMerge.value !== undefined) {
      status = statusMerge.value;
    } else {
      conflicts.push({
        workspaceId,
        kind: "field-conflict",
        field: "status",
        base: baseRec?.status,
        ours: oursRec.status,
        theirs: theirsRec.status,
        message: `Conflicting status on workspace ${workspaceId}`,
      });
      status = "active";
    }

    const projectMerge = mergeScalarThreeWay(baseRec?.project, oursRec.project, theirsRec.project);
    let project = oursRec.project;
    if (projectMerge.ok) {
      project = projectMerge.value;
    } else {
      conflicts.push({
        workspaceId,
        kind: "field-conflict",
        field: "project",
        base: baseRec?.project,
        ours: oursRec.project,
        theirs: theirsRec.project,
        message: `Conflicting project binding on workspace ${workspaceId}`,
      });
      project = (oursRec.project ?? "") <= (theirsRec.project ?? "") ? oursRec.project : theirsRec.project;
    }

    // Per-device path three-way merge
    const basePaths = baseRec ? normalizeWorkspaceDevicePaths(baseRec) : {};
    const oursPaths = normalizeWorkspaceDevicePaths(oursRec);
    const theirsPaths = normalizeWorkspaceDevicePaths(theirsRec);
    const allDeviceIds = new Set<string>([
      ...Object.keys(basePaths),
      ...Object.keys(oursPaths),
      ...Object.keys(theirsPaths),
    ]);
    const mergedPaths: Record<string, string> = {};
    for (const devId of [...allDeviceIds].sort()) {
      const m = mergeScalarThreeWay(basePaths[devId], oursPaths[devId], theirsPaths[devId]);
      if (m.ok) {
        if (m.value !== undefined) mergedPaths[devId] = m.value;
      } else {
        conflicts.push({
          workspaceId,
          kind: "device-path-conflict",
          field: `devicePaths.${devId}`,
          base: basePaths[devId],
          ours: oursPaths[devId],
          theirs: theirsPaths[devId],
          message: `Conflicting workspace path for device "${devId}" on workspace ${workspaceId}`,
        });
        const chosen = (oursPaths[devId] ?? "") <= (theirsPaths[devId] ?? "") ? oursPaths[devId] : theirsPaths[devId];
        if (chosen !== undefined) mergedPaths[devId] = chosen;
      }
    }

    const firstDeviceId = Object.keys(mergedPaths)[0];
    const fallbackDevicePath =
      firstDeviceId !== undefined
        ? `${firstDeviceId}:${mergedPaths[firstDeviceId]}`
        : oursRec.devicePath <= theirsRec.devicePath
          ? oursRec.devicePath
          : theirsRec.devicePath;

    mergedWorkspaces[workspaceId] = canonicalizeWorkspaceRecord({
      workspaceId,
      slug,
      status,
      devicePath: fallbackDevicePath,
      ...(Object.keys(mergedPaths).length > 0 ? { devicePaths: mergedPaths } : {}),
      createdAt: pickEarlierIso(oursRec.createdAt, theirsRec.createdAt),
      updatedAt: pickLaterIso(oursRec.updatedAt, theirsRec.updatedAt) ?? oursRec.updatedAt,
      ...(project !== undefined ? { project } : {}),
    });
  }

  // Flag distinct active workspaces sharing the same slug (do not silently merge distinct entities)
  const activeBySlug = new Map<string, string[]>();
  for (const rec of Object.values(mergedWorkspaces)) {
    if (rec.status !== "active") continue;
    const list = activeBySlug.get(rec.slug) ?? [];
    list.push(rec.workspaceId);
    activeBySlug.set(rec.slug, list);
  }
  for (const [slug, ids] of activeBySlug.entries()) {
    if (ids.length > 1) {
      const sorted = [...ids].sort();
      for (const id of sorted) {
        conflicts.push({
          workspaceId: id,
          kind: "duplicate-active-slug",
          field: "slug",
          message: `Multiple active workspaces share slug "${slug}": ${sorted.join(", ")}`,
        });
      }
    }
  }

  const sortedConflicts = sortWorkspaceConflicts(conflicts);
  return {
    merged: { workspaces: mergedWorkspaces },
    conflicts: sortedConflicts,
    clean: sortedConflicts.length === 0,
  };
}
