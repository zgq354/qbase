import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import metadata from "./package.json" with { type: "json" };

export const MAX_ENTRY_JS_GZIP_BYTES = 180 * 1024;
export const MAX_TOTAL_DIST_BYTES = 4 * 1024 * 1024;

// Non-network DOM namespace & dummy URL parser base constants used by React / TanStack Router.
// Runtime network isolation is still strictly enforced by loopback CSP (default-src 'self'; connect-src 'self').
const ALLOWED_NON_NETWORK_ORIGINS = new Set(["http://www.w3.org", "http://localhost", "https://localhost"]);
const HTTP_ORIGIN_RE = /https?:\/\/[A-Za-z0-9.-]+(?::\d+)?/g;

function assertNoForbiddenExternalRefs(path, text) {
  assert.doesNotMatch(text, /@qbase\/runtime-node|sourceMappingURL/);
  if (path === "index.html") {
    assert.doesNotMatch(text, /https?:\/\/|(?:src|href)=["']\/\//i, `Forbidden external URL in ${path}`);
    return;
  }
  if (path.endsWith(".css")) {
    assert.doesNotMatch(text, /https?:\/\/|url\(\s*["']?\/\//i, `Forbidden external URL in ${path}`);
    return;
  }
  for (const match of text.matchAll(HTTP_ORIGIN_RE)) {
    const origin = match[0].toLowerCase();
    assert(
      ALLOWED_NON_NETWORK_ORIGINS.has(origin),
      `Forbidden external URL origin in ${path}: ${origin}`,
    );
  }
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const hash = (x) => createHash("sha256").update(x);

// Matches ES static/dynamic relative imports inside emitted dist/assets/*.js chunks.
const JS_RELATIVE_IMPORT_RE = /(?:from\s*|import\s*\(\s*|import\s*)(["'])\.\/([^"']+)\1/g;
const JS_STATIC_IMPORT_RE = /(?:from\s*|import\s*)(["'])\.\/([^"']+)\1/g;
const HTML_REF_RE = /(?:src|href)="([^"]+)"/g;

function extractJsRefs(text, staticOnly = false) {
  const refs = new Set();
  for (const match of text.matchAll(staticOnly ? JS_STATIC_IMPORT_RE : JS_RELATIVE_IMPORT_RE)) {
    refs.add("assets/" + match[2]);
  }
  return Array.from(refs);
}

function extractHtmlRefs(html) {
  const refs = [];
  for (const [, raw] of html.matchAll(HTML_REF_RE)) {
    refs.push(raw);
  }
  return refs;
}

function topoSort(nodes, depsOf) {
  const visited = new Set();
  const visiting = new Set();
  const order = [];
  function visit(node) {
    if (visited.has(node)) return;
    if (visiting.has(node)) throw Error("Circular asset dependency involving " + node);
    visiting.add(node);
    for (const dep of depsOf(node)) {
      if (nodes.has(dep)) visit(dep);
    }
    visiting.delete(node);
    visited.add(node);
    order.push(node);
  }
  for (const node of Array.from(nodes).sort()) visit(node);
  return order;
}

export function runBundle({
  distDir = "dist",
  srcDir = "src",
  verify = false,
  maxEntryJsGzipBytes = MAX_ENTRY_JS_GZIP_BYTES,
  maxTotalDistBytes = MAX_TOTAL_DIST_BYTES,
} = {}) {
  const read = (p) => readFileSync(join(distDir, p), "utf8");

  if (srcDir) {
    for (const file of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) {
        assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /@qbase\/runtime-node/);
      }
    }
  }

  let html = read("index.html");
  if (!verify) {
    const assetNames = readdirSync(join(distDir, "assets")).sort();
    const assetPaths = new Set(assetNames.map((n) => "assets/" + n));
    const texts = new Map();
    const deps = new Map();

    for (const path of assetPaths) {
      let text = read(path);
      if (path.endsWith(".js")) {
        text = text.replaceAll("https://react.dev/errors/", "React error #");
      }
      texts.set(path, text);
      deps.set(path, path.endsWith(".js") ? extractJsRefs(text) : []);
    }

    const order = topoSort(assetPaths, (p) => deps.get(p) ?? []);
    const renamed = new Map();

    for (const oldPath of order) {
      let text = texts.get(oldPath);
      if (oldPath.endsWith(".js")) {
        for (const dep of deps.get(oldPath) ?? []) {
          const nextDep = renamed.get(dep);
          if (!nextDep) throw Error("Unresolved JS chunk dependency: " + dep + " from " + oldPath);
          text = text
            .replaceAll("./" + basename(dep), "./" + basename(nextDep))
            .replaceAll("./" + dep, "./" + nextDep);
        }
      }
      const nextPath = "assets/" + hash(text).digest("hex") + extname(oldPath);
      writeFileSync(join(distDir, oldPath), text);
      if (oldPath !== nextPath) {
        renameSync(join(distDir, oldPath), join(distDir, nextPath));
      }
      renamed.set(oldPath, nextPath);
    }

    for (const [oldPath, nextPath] of renamed) {
      html = html.replaceAll("./" + oldPath, "./" + nextPath);
    }
    writeFileSync(join(distDir, "index.html"), html);
  }

  const files = [];
  const fileByPath = new Map();
  const textByPath = new Map();

  for (const p of readdirSync(distDir, { recursive: true }).sort()) {
    const path = p.replaceAll("\\", "/");
    if (path === "assets" || path === "ui-manifest.json") continue;
    const text = read(path);
    assertNoForbiddenExternalRefs(path, text);
    const sha256 = hash(text).digest("hex");
    if (path !== "index.html") {
      assert.match(path, /^assets\/[a-f0-9]{64}\.(css|js)$/);
      assert.equal(path, "assets/" + sha256 + extname(path));
    }
    const entry = {
      path,
      sha256,
      size: Buffer.byteLength(text),
      mime: types[extname(path)] + "; charset=utf-8",
    };
    files.push(entry);
    fileByPath.set(path, entry);
    textByPath.set(path, text);
  }

  assert(fileByPath.has("index.html"), "Missing dist/index.html");
  const htmlRefs = extractHtmlRefs(html);
  const visited = new Set(["index.html"]);
  const queue = [];
  const entryJsPaths = new Set();

  for (const ref of htmlRefs) {
    assert(ref.startsWith("./assets/"), "Unexpected HTML asset ref: " + ref);
    const normalized = ref.slice(2);
    assert(fileByPath.has(normalized), "Dangling HTML asset ref: " + ref);
    if (normalized.endsWith(".js")) entryJsPaths.add(normalized);
    if (!visited.has(normalized)) {
      visited.add(normalized);
      queue.push(normalized);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current.endsWith(".js")) continue;
    for (const dep of extractJsRefs(textByPath.get(current))) {
      assert(fileByPath.has(dep), "Dangling JS chunk ref: " + dep + " from " + current);
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }

  for (const f of files) {
    assert(visited.has(f.path), "Orphan asset unreachable from index.html: " + f.path);
  }

  assert(entryJsPaths.size > 0, "index.html must reference at least one entry JS chunk");
  const initialJsVisited = new Set(entryJsPaths);
  const initialQueue = Array.from(entryJsPaths);
  while (initialQueue.length > 0) {
    const current = initialQueue.shift();
    for (const dep of extractJsRefs(textByPath.get(current), true)) {
      if (dep.endsWith(".js") && !initialJsVisited.has(dep)) {
        initialJsVisited.add(dep);
        initialQueue.push(dep);
      }
    }
  }
  const entryJsBytes = Array.from(initialJsVisited).reduce((sum, p) => sum + fileByPath.get(p).size, 0);
  const entryJsGzipBytes = Array.from(initialJsVisited).reduce(
    (sum, p) => sum + gzipSync(Buffer.from(textByPath.get(p), "utf8")).length,
    0,
  );
  const totalDistBytes = files.reduce((sum, f) => sum + f.size, 0);
  assert(
    entryJsGzipBytes <= maxEntryJsGzipBytes,
    `Entry JS gzip budget exceeded: ${entryJsGzipBytes} > ${maxEntryJsGzipBytes} bytes`,
  );
  assert(
    totalDistBytes <= maxTotalDistBytes,
    `Total dist budget exceeded: ${totalDistBytes} > ${maxTotalDistBytes} bytes`,
  );

  const csp_style_hashes = Array.from(
    html.matchAll(/<style>([\s\S]*?)<\/style>/g),
    (m) => "sha256-" + hash(m[1]).digest("base64"),
  );
  assert(csp_style_hashes.length && files.some((f) => f.path.endsWith(".js")));

  const manifest = {
    schema_version: 1,
    ui_version: metadata.version,
    api_compat: 1,
    entry: "index.html",
    files,
    csp_style_hashes,
  };

  if (verify) assert.deepEqual(JSON.parse(read("ui-manifest.json")), manifest);
  else writeFileSync(join(distDir, "ui-manifest.json"), JSON.stringify(manifest, null, 2));

  return { manifest, entryJsBytes, entryJsGzipBytes, totalDistBytes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packageDir = dirname(fileURLToPath(import.meta.url));
  runBundle({
    distDir: join(packageDir, "dist"),
    srcDir: join(packageDir, "src"),
    verify: process.argv.includes("--verify"),
  });
}
