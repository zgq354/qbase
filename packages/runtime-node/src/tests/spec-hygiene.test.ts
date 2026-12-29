import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const specDir = resolve(repoRoot, "docs/spec");
const changesDir = resolve(specDir, "changes");
const siteDir = resolve(repoRoot, "site");
const siteSpecDir = resolve(siteDir, "spec");
const manifestPath = resolve(siteDir, "manifest.json");

const MAX_LINE_LENGTH = 600;
const FORBIDDEN_INTERNAL_CODES = /\b(?:D[1-4][a-e]?|R0|S0|T[1-4])\b|形态\s*A|\bOption\s*B\b|L3\s*保活/g;
const GFM_TABLE_SEPARATOR = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function listMarkdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function listTreeFiles(dir: string, extensions: ReadonlySet<string>): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...listTreeFiles(path, extensions));
    else if (entry.isFile() && extensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) files.push(path);
  }
  return files;
}

test("public docs and distribution pointers do not reference retired v1 endpoints", () => {
  const docsRoot = resolve(repoRoot, "docs");
  const publicDocs = listTreeFiles(docsRoot, new Set([".md"]))
    .filter((file) => relative(changesDir, file).startsWith(".."));
  const siteChanges = resolve(siteDir, "spec/changes");
  const publicSite = listTreeFiles(siteDir, new Set([".md", ".html", ".txt"]))
    .filter((file) => relative(siteChanges, file).startsWith(".."));
  const files = [
    resolve(repoRoot, "README.md"),
    ...publicDocs,
    ...publicSite,
    resolve(repoRoot, "scripts/sync-site.mjs"),
    resolve(repoRoot, ".github/workflows/release-macos-native.yml"),
  ];
  const retiredChannel = /(?:https?:\/\/dl-qbase\.zgq\.me\/)?channels\/(?:preview|canary|stable)\.json/i;
  const retiredObjects = /dl-qbase\.zgq\.me\/objects\//i;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, retiredChannel, relative(repoRoot, file));
    assert.doesNotMatch(text, retiredObjects, relative(repoRoot, file));
  }
});

function matchFenceOpen(line: string): { char: "`" | "~"; length: number } | null {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0] as "`" | "~";
  // Backtick info strings cannot contain backticks per CommonMark.
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: { char: "`" | "~"; length: number }): boolean {
  const re = fence.char === "`" ? /^\s{0,3}(`{3,})\s*$/ : /^\s{0,3}(~{3,})\s*$/;
  const match = line.match(re);
  return Boolean(match && match[1]!.length >= fence.length);
}

function classifyLines(markdown: string): Array<{ line: number; text: string; inCode: boolean; inTable: boolean }> {
  const rawLines = markdown.split(/\r?\n/);
  const result: Array<{ line: number; text: string; inCode: boolean; inTable: boolean }> = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const text = rawLines[i] ?? "";
    if (activeFence) {
      result.push({ line: i + 1, text, inCode: true, inTable: false });
      if (isFenceClose(text, activeFence)) activeFence = null;
      continue;
    }
    const open = matchFenceOpen(text);
    if (open) {
      activeFence = open;
      result.push({ line: i + 1, text, inCode: true, inTable: false });
      continue;
    }
    result.push({ line: i + 1, text, inCode: false, inTable: false });
  }

  // Mark genuine GFM tables: header row with '|' immediately followed by separator row.
  for (let i = 0; i + 1 < result.length; i += 1) {
    const cur = result[i]!;
    const next = result[i + 1]!;
    if (cur.inCode || next.inCode) continue;
    if (cur.text.includes("|") && GFM_TABLE_SEPARATOR.test(next.text)) {
      cur.inTable = true;
      next.inTable = true;
      let j = i + 2;
      while (j < result.length) {
        const row = result[j]!;
        if (row.inCode || row.text.trim() === "" || !row.text.includes("|")) break;
        row.inTable = true;
        j += 1;
      }
      i = j - 1;
    }
  }

  return result;
}

function normalizeRelativeLinkTarget(rawTarget: string): string | null {
  const trimmed = rawTarget.trim().replace(/^<|>$/g, "").split(/\s+/)[0] ?? "";
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("/")
  ) {
    return null;
  }
  const cleanPath = trimmed.split("#")[0]?.split("?")[0] ?? "";
  return cleanPath || null;
}

function extractRelativeMarkdownLinks(markdown: string): Array<{ line: number; target: string }> {
  const results: Array<{ line: number; target: string }> = [];
  for (const entry of classifyLines(markdown)) {
    if (entry.inCode) continue;

    // Reference-style link definition: [id]: target
    const refDef = entry.text.match(/^\s{0,3}\[[^\]]+\]:\s*(\S+)/);
    if (refDef) {
      const target = normalizeRelativeLinkTarget(refDef[1] ?? "");
      if (target) results.push({ line: entry.line, target });
      continue;
    }

    // Strip inline code spans so code examples don't trigger false positives.
    const sanitized = entry.text.replace(/`[^`]*`/g, "");
    const inlinePattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = inlinePattern.exec(sanitized)) !== null) {
      const target = normalizeRelativeLinkTarget(match[1] ?? "");
      if (target) results.push({ line: entry.line, target });
    }
  }
  return results;
}

test("spec-hygiene: forbidden code regex and markdown classifier handle edge cases", () => {
  const mustMatch = ["D1a", "D2b", "D4", "R0", "S0", "T3", "形态 A", "Option B", "L3 保活"];
  for (const sample of mustMatch) {
    assert.ok(sample.match(FORBIDDEN_INTERNAL_CODES), `expected forbidden match for: ${sample}`);
  }

  const mustNotMatch = ["Option Builder", "S3", "R2", "HTTP/1.1", "T5", "D5", "daemon-d2a-loopback-http.md"];
  for (const sample of mustNotMatch) {
    assert.equal(sample.match(FORBIDDEN_INTERNAL_CODES), null, `unexpected forbidden match for: ${sample}`);
  }

  const sampleMd = [
    "| fake pipe line without separator",
    "| colA | colB |",
    "|---|---|",
    "| v1 | v2 |",
    "~~~text",
    "```",
    "[inside-tilde](missing.md)",
    "~~~",
    "[ref]: ./real.md#sec",
  ].join("\n");
  const classified = classifyLines(sampleMd);
  assert.equal(classified[0]?.inTable, false, "pipe line without separator must not be treated as a table");
  assert.equal(classified[1]?.inTable, true);
  assert.equal(classified[3]?.inTable, true);
  assert.equal(classified[6]?.inCode, true, "tilde fence must ignore inner backticks");

  const links = extractRelativeMarkdownLinks(sampleMd);
  assert.deepEqual(links, [{ line: 9, target: "./real.md" }]);
});

test("spec-hygiene: top-level docs/spec/*.md non-table/non-code lines stay within 600 chars", () => {
  const files = listMarkdownFiles(specDir);
  assert.ok(files.length >= 6, `expected at least 6 top-level spec files, found ${files.length}`);

  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(resolve(specDir, file), "utf8");
    for (const entry of classifyLines(content)) {
      if (entry.inCode || entry.inTable) continue;
      if (entry.text.length > MAX_LINE_LENGTH) {
        violations.push(`docs/spec/${file}:${entry.line} (${entry.text.length} chars > ${MAX_LINE_LENGTH})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Overlong lines in top-level specs:\n${violations.join("\n")}`);
});

test("spec-hygiene: top-level docs/spec/*.md contain zero internal milestone or option codes", () => {
  const files = listMarkdownFiles(specDir);
  const violations: string[] = [];

  for (const file of files) {
    const lines = readFileSync(resolve(specDir, file), "utf8").split(/\r?\n/);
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

test("spec-hygiene: docs/spec/*.md, site/spec/*.md, and site/manifest.json spec.modules stay bidirectionally synced", () => {
  const docFiles = listMarkdownFiles(specDir);
  assert.ok(docFiles.includes("capability-and-compatibility.md"));
  assert.ok(docFiles.includes("diagnostics.md"));
  const siteFiles = listMarkdownFiles(siteSpecDir);
  assert.deepEqual(siteFiles, docFiles, "site/spec/*.md file set must exactly match docs/spec/*.md");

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

  const manifestIds = manifest.spec.modules.map((m) => `${m.id}.md`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(manifestIds, docFiles, "site/manifest.json spec.modules must match docs/spec/*.md");

  const moduleById = new Map(manifest.spec.modules.map((m) => [m.id, m]));
  for (const file of docFiles) {
    const srcHash = sha256File(resolve(specDir, file));
    const dstHash = sha256File(resolve(siteSpecDir, file));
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
    ...listMarkdownFiles(specDir).map((file) => resolve(specDir, file)),
    ...listMarkdownFiles(changesDir).map((file) => resolve(changesDir, file)),
  ];

  const broken: string[] = [];
  for (const filePath of targets) {
    const content = readFileSync(filePath, "utf8");
    for (const { line, target } of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(dirname(filePath), target);
      if (!existsSync(resolved)) {
        broken.push(`${relative(repoRoot, filePath)}:${line} -> ${target}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken relative Markdown links:\n${broken.join("\n")}`);
});

test("spec-hygiene: published site/spec/*.md relative Markdown links resolve strictly inside site/", () => {
  const siteFiles = listMarkdownFiles(siteSpecDir);
  const invalid: string[] = [];

  for (const file of siteFiles) {
    const filePath = resolve(siteSpecDir, file);
    const content = readFileSync(filePath, "utf8");
    for (const { line, target } of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(dirname(filePath), target);
      const relToSite = relative(siteDir, resolved);
      if (relToSite.startsWith("..") || isAbsolute(relToSite) || !existsSync(resolved)) {
        invalid.push(`site/spec/${file}:${line} -> ${target} (resolved outside site/ or missing)`);
      }
    }
  }

  assert.deepEqual(invalid, [], `Invalid published site/spec/ links:\n${invalid.join("\n")}`);
});

test("spec-hygiene: public copy stays free of internal codes and obsolete examples", () => {
  for (const file of [
    "CHANGELOG.md", "README.md", "docs/quickstart.md", "docs/onboarding.md",
    "docs/skill.md", "docs/roadmap.md", "docs/methodology.md", "site/index.html", "skills/qbase-vault/SKILL.md",
    "site/index.md", "site/llms.txt",
  ]) {
    const content = readFileSync(resolve(repoRoot, file), "utf8");
    assert.doesNotMatch(content, FORBIDDEN_INTERNAL_CODES, file);
    assert.doesNotMatch(content, /Desktop\s+v0|六种交互模式|scripts\/preview|~\/my-(?:vault|qbase)|桌面壳|登记簿/, file);
  }
  assert.doesNotMatch(readFileSync(resolve(repoRoot, "docs/onboarding.md"), "utf8"), /`zones`/);
});

test("spec-hygiene: site indexes link directly to diagnostics", () => {
  const link = "](https://qbase.zgq.me/spec/diagnostics.md)";
  for (const file of ["index.md", "llms.txt"]) {
    assert.ok(readFileSync(resolve(siteDir, file), "utf8").includes(link), file);
  }
});

test("spec-hygiene: protocol routing table links every top-level sub-spec", () => {
  const protocol = readFileSync(resolve(specDir, "protocol-v0.md"), "utf8");
  const lines = classifyLines(protocol);
  const header = lines.findIndex(({ inTable, text }) => inTable && /^\|\s*子规范\s*\|/.test(text));
  assert.ok(header >= 0, "missing sub-spec routing table");
  const routes: string[] = [];
  for (const row of lines.slice(header + 2)) {
    if (!row.inTable) break;
    const target = row.text.match(/^\|\s*\[[^\]]+\]\(([^)]+)\)\s*\|/)?.[1];
    assert.ok(target, row.text);
    routes.push(target);
  }
  assert.deepEqual(routes.sort(), listMarkdownFiles(specDir).filter((file) => file !== "protocol-v0.md"));
});

function findInternalUiCopy(file: string, source: string): number[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const lines: number[] = [];
  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) &&
      /桌面壳|登记簿|受管核心|受管 CLI|Desktop\s+v0|\bD[1-4][a-e]?\b/.test(node.text)
    ) {
      lines.push(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return lines;
}

test("spec-hygiene: UI strings and JSX use public terms, ignoring comments", () => {
  const sample = [
    "// 桌面壳",
    'throw new Error("当前桌面壳版本暂不支持原生目录选择");',
    "const label = `当前${version}桌面壳`;",
    "const view = <span>桌面壳</span>;",
    'const title = "Desktop  v0";',
    'type Color = "D1";',
    'import { palette } from "D2";',
    'export { palette } from "D3";',
    'const caption: "D4" = "D4";',
  ].join("\n");
  assert.deepEqual(findInternalUiCopy("sample.tsx", sample), [2, 3, 4, 5, 9]);

  const dir = resolve(repoRoot, "packages/ui/src");
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
  assert.ok(files.includes("client.ts"));
  for (const file of files) {
    const lines = findInternalUiCopy(file, readFileSync(resolve(dir, file), "utf8"));
    assert.deepEqual(lines, [], file);
  }
});
