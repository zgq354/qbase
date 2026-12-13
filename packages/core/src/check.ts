import type { AssetIndex } from "./asset-model.js";
import { computeBlobRelativePath, computeRelativePath } from "./asset-model.js";
import type { QbaseConfig } from "./config.js";
import {
  extractLocalLinks,
  isManagedBinaryExtension,
  parseBlobLink,
  resolveRelativePosix,
} from "./markdown-links.js";

export interface MarkdownFileSnapshot {
  relPath: string;
  content: string;
}

export interface BrokenBlobLinkIssue {
  markdownPath: string;
  rawTarget: string;
  expectedTarget: string;
  sha256: string;
}

export interface UnmanagedAttachmentIssue {
  markdownPath: string;
  rawTarget: string;
  resolvedPath: string;
  existsOnDisk: boolean;
}

export interface CheckInput {
  config: QbaseConfig;
  index: AssetIndex;
  blobsOnDisk: string[];
  allFilesOnDisk: Set<string>;
  markdownFiles: MarkdownFileSnapshot[];
}

export interface CheckReport {
  ok: boolean;
  missingBlobs: string[];
  orphanBlobs: string[];
  brokenBlobLinks: BrokenBlobLinkIssue[];
  unmanagedAttachments: UnmanagedAttachmentIssue[];
}

export function runPureCheck(input: CheckInput): CheckReport {
  const blobsDir = input.config.assets.blobsDir;
  const diskBlobSet = new Set(input.blobsOnDisk);
  const indexedBlobSet = new Set<string>();

  for (const record of Object.values(input.index.assets)) {
    if (record.status === "deleted") continue;
    for (const rep of record.representations) {
      indexedBlobSet.add(computeBlobRelativePath(blobsDir, rep.sha256, rep.ext));
    }
  }

  const missingBlobs: string[] = [];
  for (const expectedPath of indexedBlobSet) {
    if (!diskBlobSet.has(expectedPath)) {
      missingBlobs.push(expectedPath);
    }
  }
  missingBlobs.sort();

  const orphanBlobs: string[] = [];
  for (const diskPath of diskBlobSet) {
    if (!indexedBlobSet.has(diskPath)) {
      orphanBlobs.push(diskPath);
    }
  }
  orphanBlobs.sort();

  const brokenBlobLinks: BrokenBlobLinkIssue[] = [];
  const unmanagedAttachments: UnmanagedAttachmentIssue[] = [];

  for (const md of input.markdownFiles) {
    const links = extractLocalLinks(md.content);
    for (const link of links) {
      const parsedBlob = parseBlobLink(link.cleanTarget, blobsDir);
      if (parsedBlob) {
        const canonicalBlobRel = computeBlobRelativePath(blobsDir, parsedBlob.sha256, parsedBlob.ext);
        const expectedTarget = computeRelativePath(md.relPath, canonicalBlobRel);
        if (link.cleanTarget !== expectedTarget) {
          brokenBlobLinks.push({
            markdownPath: md.relPath,
            rawTarget: link.rawTarget,
            expectedTarget,
            sha256: parsedBlob.sha256,
          });
        }
        continue;
      }

      if (link.isImage || isManagedBinaryExtension(link.cleanTarget)) {
        const resolved = resolveRelativePosix(md.relPath, link.cleanTarget);
        if (resolved && !resolved.startsWith(`${blobsDir}/`)) {
          unmanagedAttachments.push({
            markdownPath: md.relPath,
            rawTarget: link.rawTarget,
            resolvedPath: resolved,
            existsOnDisk: input.allFilesOnDisk.has(resolved),
          });
        }
      }
    }
  }

  const ok =
    missingBlobs.length === 0 &&
    orphanBlobs.length === 0 &&
    brokenBlobLinks.length === 0 &&
    unmanagedAttachments.length === 0;

  return {
    ok,
    missingBlobs,
    orphanBlobs,
    brokenBlobLinks,
    unmanagedAttachments,
  };
}
