import { checkDerived, pinnedRoot, rejectLinks } from "./pinned-root.js";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  formatAssetIdFromBytes,
  parseAssetIndexYaml,
  serializeAssetIndexYaml,
  type AssetIndex,
} from "@qbase/core/asset-model";
import { formatVaultIdFromBytes, parseConfigYaml, type QbaseConfig } from "@qbase/core/config";
import type { MarkdownFileSnapshot } from "@qbase/core/check";
import { formatWorkspaceIdFromBytes } from "@qbase/core/sync";

export const QBASE_CONFIG_REL = ".qbase/config.yaml";
export const QBASE_ASSETS_INDEX_REL = ".qbase/data/assets/index.yaml";
export const QBASE_ASSETS_SCHEMA_REL = ".qbase/data/assets/schema.yaml";

export async function findQbaseRoot(startDir: string): Promise<string> {
  const pinned = pinnedRoot.getStore();
  if (pinned) {
    if (pinned !== startDir) throw Error("Vault root changed");
    await loadConfig(pinned);
    return pinned;
  }
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, QBASE_CONFIG_REL);
    try {
      await stat(candidate);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        throw new Error(`Not inside a qbase repository (missing ${QBASE_CONFIG_REL})`);
      }
      current = parent;
    }
  }
}

export async function loadConfig(repoRoot: string): Promise<QbaseConfig> {
  await checkDerived(repoRoot, QBASE_CONFIG_REL);
  const source = await readFile(join(repoRoot, QBASE_CONFIG_REL), "utf8");
  return parseConfigYaml(source);
}

export async function loadAssetIndex(repoRoot: string): Promise<AssetIndex> {
  await checkDerived(repoRoot, QBASE_ASSETS_INDEX_REL);
  try {
    const source = await readFile(join(repoRoot, QBASE_ASSETS_INDEX_REL), "utf8");
    return parseAssetIndexYaml(source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { assets: {} };
    }
    throw err;
  }
}

export async function saveAssetIndex(repoRoot: string, index: AssetIndex): Promise<void> {
  await checkDerived(repoRoot, QBASE_ASSETS_INDEX_REL);
  const target = join(repoRoot, QBASE_ASSETS_INDEX_REL);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, serializeAssetIndexYaml(index), "utf8");
}

export async function hashFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number; bytes: Buffer }> {
  const bytes = await readFile(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, sizeBytes: bytes.byteLength, bytes };
}

export function generateAssetId(): string {
  return formatAssetIdFromBytes(randomBytes(24));
}

export function generateVaultId(): string {
  return formatVaultIdFromBytes(randomBytes(24));
}

export function generateWorkspaceId(): string {
  return formatWorkspaceIdFromBytes(randomBytes(16));
}

export async function writeReadOnlyBlob(repoRoot: string, blobRelPath: string, bytes: Buffer): Promise<void> {
  await checkDerived(repoRoot, blobRelPath);
  const absTarget = join(repoRoot, blobRelPath);
  try {
    await stat(absTarget);
    // Content-addressed blob already exists; ensure read-only mode and skip rewrite.
    await chmod(absTarget, 0o444);
    return;
  } catch {
    await mkdir(dirname(absTarget), { recursive: true });
    await writeFile(absTarget, bytes);
    await chmod(absTarget, 0o444);
  }
}

const IGNORED_SCAN_DIRS = new Set([".git", ".obsidian", ".qbase", ".workbuddy", "node_modules"]);

export function isIgnoredSystemFile(fileName: string): boolean {
  if (fileName === ".DS_Store" || fileName.startsWith("._")) return true;
  const lower = fileName.toLowerCase();
  return lower === "thumbs.db" || lower === "desktop.ini";
}

// Scanned paths use "/" on every platform. Colons are ordinary POSIX filename characters.
export async function checkedMarkdownPath(repoRoot: string, rel: string): Promise<string> {
  if (rel.includes("\\") || rel.split("/").some(part => !part || part === "." || part === "..") ||
      (process.platform === "win32" && rel.includes(":"))) {
    throw Error("Unsafe derived path");
  }
  const path = join(repoRoot, rel);
  await rejectLinks(path);
  return path;
}

export async function scanRepositoryFiles(repoRoot: string, blobsDir: string): Promise<{
  blobsOnDisk: string[];
  allFilesOnDisk: Set<string>;
  markdownFiles: MarkdownFileSnapshot[];
  systemJunkFiles: string[];
}> {
  const blobsOnDisk: string[] = [];
  const allFilesOnDisk = new Set<string>();
  const markdownFiles: MarkdownFileSnapshot[] = [];
  const systemJunkFiles: string[] = [];
  const cleanBlobsDir = blobsDir.replace(/^\/+|\/+$/g, "");

  async function walk(absDir: string): Promise<void> {
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
      const absChild = join(absDir, entry.name);
      if (entry.isDirectory()) {
        await walk(absChild);
      } else if (entry.isFile()) {
        const rel = relative(repoRoot, absChild).split(sep).join("/");
        if (isIgnoredSystemFile(entry.name)) {
          systemJunkFiles.push(rel);
          continue;
        }
        allFilesOnDisk.add(rel);
        if (rel.startsWith(`${cleanBlobsDir}/`)) {
          blobsOnDisk.push(rel);
        } else if (entry.name.toLowerCase().endsWith(".md")) {
          const content = await readFile(await checkedMarkdownPath(repoRoot, rel), "utf8");
          markdownFiles.push({ relPath: rel, content });
        }
      }
    }
  }

  await walk(repoRoot);
  blobsOnDisk.sort();
  markdownFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  systemJunkFiles.sort();

  return { blobsOnDisk, allFilesOnDisk, markdownFiles, systemJunkFiles };
}

export function toRepoRelativePath(repoRoot: string, maybeRelativePath: string): string {
  const abs = resolve(maybeRelativePath);
  const rel = relative(repoRoot, abs).split(sep).join("/");
  if (rel.startsWith("../") || rel === "..") {
    throw new Error(`Path escapes repository root: ${maybeRelativePath}`);
  }
  return rel;
}

export function getBaseName(filePath: string): string {
  return basename(filePath);
}
