import { randomBytes } from "node:crypto";
import { checkDerived } from "./pinned-root.js";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse, stringify } from "yaml";
import {
  computeBlobRelativePath,
  computeRelativePath,
  resolveAssetHeadPath,
  toPosixPath,
} from "@qbase/core/asset-model";
import { extractLocalLinks, parseBlobLink } from "@qbase/core/markdown-links";
import {
  normalizeWorkspaceDevicePaths,
  parseWorkspaceIndexYamlStrict,
  serializeWorkspaceIndexYaml,
  type WorkspaceRecord,
} from "@qbase/core/sync";
import {
  findQbaseRoot,
  generateWorkspaceId,
  hashFileSha256,
  isIgnoredSystemFile,
  loadAssetIndex,
  loadConfig,
  saveAssetIndex,
  scanRepositoryFiles,
  writeReadOnlyBlob,
} from "./repo-fs.js";
import { resolveFromCwd, withVaultWriteLock } from "./vault-lock.js";

export type { WorkspaceRecord };

const CHECKOUT_DIR_REL = ".qbase/local/checkout";
const DEVICE_FILE_REL = ".qbase/local/device.yaml";
const WORKSPACES_SCHEMA_REL = ".qbase/data/workspaces/schema.yaml";
const WORKSPACES_INDEX_REL = ".qbase/data/workspaces/index.yaml";

const DEFAULT_WORKSPACES_SCHEMA = `module: workspaces
schema_version: 1
format: yaml
primary_key: workspaceId
sharding: none
description: 外部活跃作业区台账（代码仓与高频办公草稿在 qbase 目录树之外）
`;

export interface AssetCheckoutSession {
  sessionId: string;
  assetId: string;
  baseSha256: string;
  ext: string;
  originalName: string;
  editPath: string;
  createdAt: string;
}

export interface AssetCommitResult {
  sessionId: string;
  assetId: string;
  changed: boolean;
  oldSha256: string;
  newSha256: string;
  newBlobRelPath: string;
  updatedMarkdownFiles: string[];
}

export interface WorkspaceInitResult {
  record: WorkspaceRecord;
  absPath: string;
  createdDir: boolean;
}

export interface EjectResult {
  outDir: string;
  exportedFiles: number;
  exportedAssets: number;
  rewrittenLinks: number;
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw).replace(/[\\/:\0]/g, "_").trim();
  return base && !/^(?:\.{1,2}|session\.json)$/i.test(base) ? base : "asset.bin";
}

function expandHomeDir(pathStr: string): string {
  if (pathStr === "~") return homedir();
  if (pathStr.startsWith("~/") || pathStr.startsWith("~\\")) {
    return join(homedir(), pathStr.slice(2));
  }
  return pathStr;
}

function formatPortablePath(absPath: string): string {
  const home = resolve(homedir());
  const resolved = resolve(absPath);
  if (resolved === home) return "~";
  const rel = relative(home, resolved);
  if (rel && !rel.startsWith("..") && !rel.startsWith("/") && !/^[a-zA-Z]:/.test(rel)) {
    return `~/${toPosixPath(rel)}`;
  }
  return toPosixPath(resolved);
}

async function resolveOrCreateDeviceId(repoRoot: string): Promise<string> {
  const absFile = join(repoRoot, DEVICE_FILE_REL);
  try {
    const raw = await readFile(absFile, "utf8");
    const parsed = parse(raw) as { device_id?: unknown } | null;
    if (parsed && typeof parsed.device_id === "string" && parsed.device_id.trim().length > 0) {
      return parsed.device_id.trim();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  const fallbackId =
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "local-device";
  await mkdir(dirname(absFile), { recursive: true });
  await writeFile(absFile, stringify({ device_id: fallbackId }), "utf8");
  return fallbackId;
}

async function loadWorkspacesIndex(repoRoot: string): Promise<Record<string, WorkspaceRecord>> {
  const absFile = join(repoRoot, WORKSPACES_INDEX_REL);
  try {
    const raw = await readFile(absFile, "utf8");
    return parseWorkspaceIndexYamlStrict(raw).workspaces;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw err;
  }
}

async function saveWorkspacesIndex(repoRoot: string, workspaces: Record<string, WorkspaceRecord>): Promise<void> {
  const absSchema = join(repoRoot, WORKSPACES_SCHEMA_REL);
  const absIndex = join(repoRoot, WORKSPACES_INDEX_REL);
  await mkdir(dirname(absIndex), { recursive: true });
  try {
    await stat(absSchema);
  } catch {
    await writeFile(absSchema, DEFAULT_WORKSPACES_SCHEMA, "utf8");
  }
  await writeFile(absIndex, serializeWorkspaceIndexYaml({ workspaces }), "utf8");
}

function replaceBlobLinksInMarkdown(
  markdownContent: string,
  markdownRelPath: string,
  blobsDir: string,
  targetSha256: string,
  newTargetRelPath: string,
): { content: string; replacedCount: number } {
  const links = extractLocalLinks(markdownContent);
  let replacedCount = 0;
  let updated = markdownContent;
  const seenTargets = new Set<string>();

  for (const link of links) {
    const parsed = parseBlobLink(link.cleanTarget, blobsDir);
    if (!parsed || parsed.sha256 !== targetSha256.toLowerCase()) continue;
    if (seenTargets.has(link.rawTarget)) continue;
    seenTargets.add(link.rawTarget);
    const replacement = computeRelativePath(markdownRelPath, newTargetRelPath);
    if (replacement !== link.rawTarget) {
      const next = updated.split(link.rawTarget).join(replacement);
      if (next !== updated) {
        updated = next;
        replacedCount += 1;
      }
    }
  }
  return { content: updated, replacedCount };
}

export async function runAssetCheckout(startDir: string, assetId: string): Promise<AssetCheckoutSession> {
  const repoRoot = await findQbaseRoot(startDir);
  return withVaultWriteLock(repoRoot, { command: "asset checkout", cwd: startDir }, async () => {
  const config = await loadConfig(repoRoot);
  const index = await loadAssetIndex(repoRoot);
  const record = index.assets[assetId];
  if (!record) {
    throw new Error(`Asset not found: ${assetId}`);
  }
  const headRelPath = resolveAssetHeadPath(index, config.assets.blobsDir, assetId);
  if (!headRelPath) {
    throw new Error(`Head representation missing for asset ${assetId}`);
  }
  const headRep = record.representations.find((r) => r.sha256.toLowerCase() === record.head.toLowerCase());
  if (!headRep) {
    throw new Error(`Head representation missing for asset ${assetId}`);
  }

  const sessionId = `chk_${randomBytes(4).toString("hex")}`;
  const sessionDir = join(repoRoot, CHECKOUT_DIR_REL, sessionId);
  await checkDerived(repoRoot, CHECKOUT_DIR_REL);
  await mkdir(join(repoRoot, CHECKOUT_DIR_REL), { recursive: true });
  await mkdir(sessionDir, { mode: 0o700 });

  const safeName = sanitizeFileName(record.originalName);
  const editPath = join(sessionDir, safeName);
  await copyFile(join(repoRoot, headRelPath), editPath);
  await chmod(editPath, 0o644);

  const session: AssetCheckoutSession = {
    sessionId,
    assetId,
    baseSha256: record.head.toLowerCase(),
    ext: headRep.ext,
    originalName: record.originalName,
    editPath,
    createdAt: new Date().toISOString(),
  };
  await writeFile(join(sessionDir, "session.json"), JSON.stringify(session, null, 2) + "\n", "utf8");
  return session;
  });
}

export function assertSessionId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^chk_[0-9a-f]{8}$/.test(value)) throw Error("Invalid checkout sessionId");
}

export async function runAssetCommit(startDir: string, sessionId: string): Promise<AssetCommitResult> {
  assertSessionId(sessionId);
  const repoRoot = await findQbaseRoot(startDir);
  return withVaultWriteLock(repoRoot, { command: "asset commit", cwd: startDir }, async () => {
  const config = await loadConfig(repoRoot);
  const sessionDir = join(repoRoot, CHECKOUT_DIR_REL, sessionId);
  const metadata = join(sessionDir, "session.json");
  async function inspectSession() {
    await checkDerived(repoRoot, join(CHECKOUT_DIR_REL, sessionId, "session.json"));
    const dir = await lstat(sessionDir);
    const file = await lstat(metadata);
    if (!dir.isDirectory() || !file.isFile() || file.size > 65536) throw Error("Invalid checkout session");
    return { dir, file };
  }
  const owner = await inspectSession();
  const sessionRaw = await readFile(metadata, "utf8");
  const session: AssetCheckoutSession = JSON.parse(sessionRaw);
  if (session?.sessionId !== sessionId || typeof session.assetId !== "string" ||
      typeof session.baseSha256 !== "string" || !/^[a-f0-9]{64}$/.test(session.baseSha256) ||
      typeof session.createdAt !== "string" || !Number.isFinite(Date.parse(session.createdAt)) ||
      typeof session.originalName !== "string" || typeof session.ext !== "string" ||
      session.editPath !== join(sessionDir, sanitizeFileName(session.originalName)) ||
      !(await lstat(session.editPath)).isFile()) {
    throw Error("Invalid checkout metadata or editPath");
  }

  async function cleanup() {
    const current = await inspectSession();
    if (current.dir.dev !== owner.dir.dev || current.dir.ino !== owner.dir.ino ||
        current.file.dev !== owner.file.dev || current.file.ino !== owner.file.ino ||
        await readFile(metadata, "utf8") !== sessionRaw) throw Error("Checkout session changed");
    await rm(sessionDir, { recursive: true });
  }

  const index = await loadAssetIndex(repoRoot);
  const record = index.assets[session.assetId];
  if (!record) {
    throw new Error(`Asset not found for checkout session ${sessionId}: ${session.assetId}`);
  }

  if (record.originalName !== session.originalName ||
      !record.representations.some(r => r.sha256.toLowerCase() === session.baseSha256 && r.ext === session.ext)) {
    throw Error("Checkout metadata does not match asset");
  }
  await checkDerived(repoRoot, config.assets.blobsDir);
  const { sha256, sizeBytes, bytes } = await hashFileSha256(session.editPath);
  const newBlobRelPath = computeBlobRelativePath(config.assets.blobsDir, sha256, session.ext);

  if (sha256.toLowerCase() === session.baseSha256.toLowerCase()) {
    await cleanup();
    return {
      sessionId,
      assetId: session.assetId,
      changed: false,
      oldSha256: session.baseSha256,
      newSha256: sha256,
      newBlobRelPath,
      updatedMarkdownFiles: [],
    };
  }

  const scan = await scanRepositoryFiles(repoRoot, config.assets.blobsDir);
  await writeReadOnlyBlob(repoRoot, newBlobRelPath, bytes);

  const nowIso = new Date().toISOString();
  if (!record.representations.some((r) => r.sha256.toLowerCase() === sha256.toLowerCase())) {
    record.representations.push({
      sha256: sha256.toLowerCase(),
      ext: session.ext,
      sizeBytes,
      createdAt: nowIso,
    });
  }
  record.head = sha256.toLowerCase();
  record.updatedAt = nowIso;
  await saveAssetIndex(repoRoot, index);

  const updatedMarkdownFiles: string[] = [];
  for (const md of scan.markdownFiles) {
    const res = replaceBlobLinksInMarkdown(
      md.content,
      md.relPath,
      config.assets.blobsDir,
      session.baseSha256,
      newBlobRelPath,
    );
    if (res.replacedCount > 0) {
      await checkDerived(repoRoot, md.relPath);
      await writeFile(join(repoRoot, md.relPath), res.content, "utf8");
      updatedMarkdownFiles.push(md.relPath);
    }
  }

  await cleanup();

  return {
    sessionId,
    assetId: session.assetId,
    changed: true,
    oldSha256: session.baseSha256,
    newSha256: sha256.toLowerCase(),
    newBlobRelPath,
    updatedMarkdownFiles,
  };
  });
}

export async function runWorkspaceInit(
  startDir: string,
  slug: string,
  options?: { rootDir?: string; project?: string },
): Promise<WorkspaceInitResult> {
  const cleanSlug = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cleanSlug)) {
    throw new Error(`Invalid workspace slug "${slug}": use lowercase letters, digits, '-' or '_'`);
  }

  const repoRoot = await findQbaseRoot(startDir);
  return withVaultWriteLock(repoRoot, { command: "workspace init", cwd: startDir }, async () => {
  const config = await loadConfig(repoRoot);
  const baseRoot = resolveFromCwd(startDir, expandHomeDir(options?.rootDir ?? config.workspaces.defaultRoot));
  const absPath = join(baseRoot, cleanSlug);

  // Never allow external workspace inside the vault itself.
  const relFromVault = relative(repoRoot, absPath);
  if (!relFromVault.startsWith("..") && !relFromVault.startsWith("/") && !/^[a-zA-Z]:/.test(relFromVault)) {
    throw new Error(`External workspace must live outside the qbase vault: ${absPath}`);
  }

  let createdDir = false;
  try {
    await stat(absPath);
  } catch {
    await mkdir(absPath, { recursive: true });
    createdDir = true;
  }

  const deviceId = await resolveOrCreateDeviceId(repoRoot);
  const portablePath = formatPortablePath(absPath);
  const devicePath = `${deviceId}:${portablePath}`;
  const workspaces = await loadWorkspacesIndex(repoRoot);
  const legacyKey = `ws_${cleanSlug}`;
  const existing =
    workspaces[legacyKey] ??
    Object.values(workspaces).find((rec) => rec.slug === cleanSlug && rec.status === "active") ??
    Object.values(workspaces).find((rec) => rec.slug === cleanSlug);
  const workspaceId = existing?.workspaceId ?? generateWorkspaceId();
  const existingPaths = existing ? normalizeWorkspaceDevicePaths(existing) : {};
  const devicePaths: Record<string, string> = {
    ...existingPaths,
    [deviceId]: portablePath,
  };
  const now = new Date().toISOString();
  const record: WorkspaceRecord = {
    workspaceId,
    slug: cleanSlug,
    status: "active",
    devicePath,
    devicePaths,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(options?.project ? { project: options.project } : existing?.project ? { project: existing.project } : {}),
  };
  workspaces[workspaceId] = record;
  await saveWorkspacesIndex(repoRoot, workspaces);

  return { record, absPath, createdDir };
  });
}

export async function runWorkspaceList(startDir: string): Promise<WorkspaceRecord[]> {
  const repoRoot = await findQbaseRoot(startDir);
  const workspaces = await loadWorkspacesIndex(repoRoot);
  return Object.values(workspaces).sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function runWorkspaceArchive(startDir: string, slugOrId: string): Promise<WorkspaceRecord> {
  const repoRoot = await findQbaseRoot(startDir);
  return withVaultWriteLock(repoRoot, { command: "workspace archive", cwd: startDir }, async () => {
  const workspaces = await loadWorkspacesIndex(repoRoot);
  const trimmed = slugOrId.trim();
  const lower = trimmed.toLowerCase();
  const record =
    workspaces[trimmed] ??
    workspaces[`ws_${lower}`] ??
    Object.values(workspaces).find((rec) => rec.slug === lower && rec.status === "active") ??
    Object.values(workspaces).find((rec) => rec.slug === lower);
  if (!record) {
    throw new Error(`Workspace not found: ${slugOrId}`);
  }
  record.status = "archived";
  record.updatedAt = new Date().toISOString();
  await saveWorkspacesIndex(repoRoot, workspaces);
  return record;
  });
}

const EJECT_EXCLUDED_TOP_DIRS = new Set([".git", ".qbase", ".obsidian", ".workbuddy", "node_modules"]);

export async function runEject(startDir: string, outDirInput: string): Promise<EjectResult> {
  const repoRoot = await findQbaseRoot(startDir);
  const config = await loadConfig(repoRoot);
  const outDir = resolveFromCwd(startDir, outDirInput);

  const relFromVault = relative(repoRoot, outDir);
  if (
    relFromVault === "" ||
    (!relFromVault.startsWith("..") && !relFromVault.startsWith("/") && !/^[a-zA-Z]:/.test(relFromVault))
  ) {
    throw new Error(`Eject destination must be outside the qbase vault: ${outDir}`);
  }

  try {
    const existing = await readdir(outDir);
    if (existing.length > 0) {
      throw new Error(`Eject destination is not empty: ${outDir}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  await mkdir(outDir, { recursive: true });

  const index = await loadAssetIndex(repoRoot);
  const shaToExportRel = new Map<string, string>();
  const usedExportNames = new Set<string>();
  let exportedAssets = 0;

  for (const record of Object.values(index.assets)) {
    if (record.status !== "active") continue;
    for (const rep of record.representations) {
      const sha = rep.sha256.toLowerCase();
      if (shaToExportRel.has(sha)) continue;
      const srcRel = computeBlobRelativePath(config.assets.blobsDir, sha, rep.ext);
      const srcAbs = join(repoRoot, srcRel);
      try {
        await stat(srcAbs);
      } catch {
        continue;
      }
      const baseName = sanitizeFileName(record.originalName);
      let candidate = baseName;
      if (usedExportNames.has(candidate.toLowerCase())) {
        const dotIdx = baseName.lastIndexOf(".");
        candidate =
          dotIdx > 0
            ? `${baseName.slice(0, dotIdx)}-${sha.slice(0, 8)}${baseName.slice(dotIdx)}`
            : `${baseName}-${sha.slice(0, 8)}`;
      }
      usedExportNames.add(candidate.toLowerCase());
      const exportRel = `assets/${candidate}`;
      const dstAbs = join(outDir, exportRel);
      await mkdir(dirname(dstAbs), { recursive: true });
      await copyFile(srcAbs, dstAbs);
      shaToExportRel.set(sha, exportRel);
      exportedAssets += 1;
    }
  }

  const cleanBlobsDir = config.assets.blobsDir.replace(/^\/+|\/+$/g, "");
  let exportedFiles = 0;
  let rewrittenLinks = 0;

  async function copyTree(absDir: string): Promise<void> {
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const absChild = join(absDir, entry.name);
      const rel = toPosixPath(relative(repoRoot, absChild));
      if (EJECT_EXCLUDED_TOP_DIRS.has(entry.name)) continue;
      if (rel === cleanBlobsDir || rel.startsWith(`${cleanBlobsDir}/`)) continue;

      if (entry.isDirectory()) {
        await copyTree(absChild);
      } else if (entry.isFile()) {
        if (isIgnoredSystemFile(entry.name)) continue;
        const dstAbs = join(outDir, rel);
        await mkdir(dirname(dstAbs), { recursive: true });
        if (entry.name.toLowerCase().endsWith(".md")) {
          let content = await readFile(absChild, "utf8");
          const links = extractLocalLinks(content);
          const replacedTargets = new Set<string>();
          for (const link of links) {
            const parsed = parseBlobLink(link.cleanTarget, config.assets.blobsDir);
            if (!parsed) continue;
            const exportRel = shaToExportRel.get(parsed.sha256);
            if (!exportRel || replacedTargets.has(link.rawTarget)) continue;
            replacedTargets.add(link.rawTarget);
            const newRel = computeRelativePath(rel, exportRel);
            const next = content.split(link.rawTarget).join(newRel);
            if (next !== content) {
              content = next;
              rewrittenLinks += 1;
            }
          }
          await writeFile(dstAbs, content, "utf8");
        } else {
          await copyFile(absChild, dstAbs);
        }
        exportedFiles += 1;
      }
    }
  }

  await copyTree(repoRoot);

  return {
    outDir,
    exportedFiles,
    exportedAssets,
    rewrittenLinks,
  };
}
