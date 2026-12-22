import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "../../..");
const specDir = resolve(repoRoot, "docs/spec");
const changesDir = resolve(specDir, "changes");
const siteSpecDir = resolve(repoRoot, "site/spec");
const manifestPath = resolve(repoRoot, "site/manifest.json");

const MAX_LINE_LENGTH = 600;
const FORBIDDEN_INTERNAL_CODES = /\bD[1-4][a-e]?\b|形态\s*A|Option\s*B/g;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function listTopLevelSpecFiles(): string[] {
  return readdirSync(specDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

function extractRelativeMarkdownLinks(markdown: string): Array<{ line: number; target: string }> {
  const results: Array<{ line: number; target: string }> = [];
  const lines = markdown.split(/\r?\n/);
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    if (rawLine.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    // Strip inline code spans so code examples don't trigger false positives.
    const sanitized = rawLine.replace(/`[^`]*`/g, "");
    const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkPattern.exec(sanitized)) !== null) {
      const rawTarget = (match[1] ?? "").trim().split(/\s+/)[0] ?? "";
      if (
        !rawTarget ||
        rawTarget.startsWith("#") ||
        rawTarget.startsWith("http://") ||
        rawTarget.startsWith("https://") ||
        rawTarget.startsWith("mailto:") ||
        rawTarget.startsWith("/")
      ) {
        continue;
      }
      const cleanPath = rawTarget.split("#")[0]?.split("?")[0] ?? "";
      if (cleanPath) {
        results.push({ line: i + 1, target: cleanPath });
      }
    }
  }

  return results;
}

test("spec-hygiene: top-level docs/spec/*.md non-table/non-code lines stay within 600 chars", () => {
  const files = listTopLevelSpecFiles();
  assert.ok(files.length >= 5, `expected at least 5 top-level spec files, found ${files.length}`);

  const violations: string[] = [];
  for (const file of files) {
    const lines = readFileSync(resolve(specDir, file), "utf8").split(/\r?\n/);
    let inCodeBlock = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (line.trimStart().startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock || line.trimStart().startsWith("|")) continue;
      if (line.length > MAX_LINE_LENGTH) {
        violations.push(`docs/spec/${file}:${i + 1} (${line.length} chars > ${MAX_LINE_LENGTH})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Overlong lines in top-level specs:\n${violations.join("\n")}`);
});

test("spec-hygiene: top-level docs/spec/*.md contain zero internal milestone or option codes", () => {
  const files = listTopLevelSpecFiles();
  const violations: string[] = [];

  for (const file of files) {
    const content = readFileSync(resolve(specDir, file), "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const matches = line.match(FORBIDDEN_INTERNAL_CODES);
      if (matches) {
        violations.push(`docs/spec/${file}:${i + 1} matched ${matches.join(", ")}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Forbidden internal codes found in top-level specs:\n${violations.join("\n")}`,
  );
});

test("spec-hygiene: all top-level docs/spec/*.md are synced to site/spec/ and site/manifest.json", () => {
  const files = listTopLevelSpecFiles();
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    spec?: {
      url?: string;
      sha256?: string;
      modules?: Array<{ id: string; url: string; sha256: string }>;
    };
  };

  assert.ok(manifest.spec, "site/manifest.json must contain spec object");
  assert.equal(manifest.spec.url, "https://qbase.zgq.me/spec/protocol-v0.md");
  assert.equal(manifest.spec.sha256, sha256File(resolve(specDir, "protocol-v0.md")));
  assert.ok(Array.isArray(manifest.spec.modules), "site/manifest.json spec.modules must be an array");

  const moduleById = new Map(manifest.spec.modules.map((m) => [m.id, m]));
  assert.equal(
    manifest.spec.modules.length,
    files.length,
    "site/manifest.json spec.modules length must match top-level docs/spec/*.md count",
  );

  for (const file of files) {
    const srcPath = resolve(specDir, file);
    const dstPath = resolve(siteSpecDir, file);
    assert.ok(existsSync(dstPath), `missing synced spec file: site/spec/${file}`);

    const srcHash = sha256File(srcPath);
    const dstHash = sha256File(dstPath);
    assert.equal(dstHash, srcHash, `site/spec/${file} is out of sync with docs/spec/${file}`);

    const id = file.replace(/\.md$/, "");
    const entry = moduleById.get(id);
    assert.ok(entry, `missing spec.modules entry for id=${id}`);
    assert.equal(entry.url, `https://qbase.zgq.me/spec/${file}`);
    assert.equal(entry.sha256, srcHash, `manifest sha256 mismatch for spec module ${id}`);
  }
});

test("spec-hygiene: relative Markdown links in docs/spec/*.md and docs/spec/changes/*.md resolve", () => {
  const targets = [
    ...listTopLevelSpecFiles().map((file) => resolve(specDir, file)),
    ...readdirSync(changesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => resolve(changesDir, entry.name)),
  ];

  const broken: string[] = [];
  for (const filePath of targets) {
    const content = readFileSync(filePath, "utf8");
    const links = extractRelativeMarkdownLinks(content);
    for (const { line, target } of links) {
      const resolved = resolve(dirname(filePath), target);
      if (!existsSync(resolved)) {
        const relFile = filePath.slice(repoRoot.length + 1);
        broken.push(`${relFile}:${line} -> ${target}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken relative Markdown links:\n${broken.join("\n")}`);
});
