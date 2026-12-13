import { computeBlobRelativePath, computeRelativePath, toPosixPath } from "./asset-model.js";

export interface MarkdownLinkMatch {
  fullMatch: string;
  isImage: boolean;
  label: string;
  rawTarget: string;
  cleanTarget: string;
  startIndex: number;
  endIndex: number;
}

export interface ParsedBlobRef {
  sha256: string;
  ext: string;
}

const MARKDOWN_LINK_RE = /(!?)\[([^\]]*)\]\(([^)\n]+)\)/g;
const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|data:|tel:|obsidian:|#)/i;

const BINARY_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "bmp",
  "ico",
  "pdf",
  "mp4",
  "mov",
  "webm",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "zip",
  "tar",
  "gz",
  "docx",
  "pptx",
  "xlsx",
]);

export function isManagedBinaryExtension(filePath: string): boolean {
  const clean = filePath.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  const ext = clean.slice(dot + 1).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function extractLocalLinks(markdown: string): MarkdownLinkMatch[] {
  const matches: MarkdownLinkMatch[] = [];
  MARKDOWN_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_LINK_RE.exec(markdown)) !== null) {
    const bang = match[1] ?? "";
    const label = match[2] ?? "";
    const rawInner = (match[3] ?? "").trim();
    if (!rawInner) continue;

    // Strip optional angle brackets <path with spaces> or title "title"
    let rawTarget = rawInner;
    if (rawTarget.startsWith("<") && rawTarget.includes(">")) {
      rawTarget = rawTarget.slice(1, rawTarget.indexOf(">"));
    } else {
      const spaceIdx = rawTarget.search(/\s/);
      if (spaceIdx > 0) {
        rawTarget = rawTarget.slice(0, spaceIdx);
      }
    }

    if (EXTERNAL_SCHEME_RE.test(rawTarget)) continue;

    const cleanTarget = toPosixPath(decodeURIComponentSafe(rawTarget.split(/[?#]/)[0] ?? ""));
    if (!cleanTarget) continue;

    matches.push({
      fullMatch: match[0],
      isImage: bang === "!",
      label,
      rawTarget,
      cleanTarget,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
  }
  return matches;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseBlobLink(targetPath: string, blobsDir: string): ParsedBlobRef | undefined {
  const cleanDir = blobsDir.replace(/^\/+|\/+$/g, "");
  const escapedDir = cleanDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|/)${escapedDir}/([a-f0-9]{2})/([a-f0-9]{64})\\.([a-z0-9]+)$`, "i");
  const match = toPosixPath(targetPath).match(re);
  if (!match) return undefined;
  const bucket = (match[1] ?? "").toLowerCase();
  const sha256 = (match[2] ?? "").toLowerCase();
  const ext = (match[3] ?? "").toLowerCase();
  if (sha256.slice(0, 2) !== bucket) return undefined;
  return { sha256, ext };
}

export function resolveRelativePosix(fromFileRelPath: string, relativeTarget: string): string | undefined {
  if (relativeTarget.startsWith("/")) {
    return undefined;
  }
  const baseSegments = toPosixPath(fromFileRelPath).replace(/^\/+/, "").split("/");
  baseSegments.pop();
  const targetSegments = toPosixPath(relativeTarget).split("/");

  const stack = [...baseSegments];
  for (const seg of targetSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return undefined;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

export interface LinkRewrite {
  markdownPath: string;
  oldTarget: string;
  newTarget: string;
  sha256: string;
}

export function rewriteBrokenBlobLinks(
  markdownPath: string,
  content: string,
  blobsDir: string,
): { updatedContent: string; rewrites: LinkRewrite[] } {
  const links = extractLocalLinks(content);
  const rewrites: LinkRewrite[] = [];
  let cursor = 0;
  let out = "";

  for (const link of links) {
    const parsed = parseBlobLink(link.cleanTarget, blobsDir);
    if (!parsed) continue;

    const canonicalBlobRel = computeBlobRelativePath(blobsDir, parsed.sha256, parsed.ext);
    const expectedRel = computeRelativePath(markdownPath, canonicalBlobRel);

    if (link.cleanTarget !== expectedRel) {
      out += content.slice(cursor, link.startIndex);
      const prefix = link.isImage ? "!" : "";
      out += `${prefix}[${link.label}](${expectedRel})`;
      cursor = link.endIndex;
      rewrites.push({
        markdownPath,
        oldTarget: link.rawTarget,
        newTarget: expectedRel,
        sha256: parsed.sha256,
      });
    }
  }

  out += content.slice(cursor);
  return { updatedContent: out, rewrites };
}
