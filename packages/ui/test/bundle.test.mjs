import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBundle } from "../bundle.mjs";

function makeFixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "qbase-ui-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
  return dir;
}

const baseHtml = `<!doctype html><html><head><style>body{margin:0}</style><link rel="stylesheet" href="./assets/app.css"></head><body><script type="module" src="./assets/entry.js"></script></body></html>`;

test("rewrites multi-chunk dependency graph bottom-up and verifies cleanly", (t) => {
  const dir = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/shared.js": "export const x = 42;",
    "assets/lazy.js": 'import{x}from"./shared.js";export default ()=>x+1;',
    "assets/entry.js": 'import{x}from"./shared.js";export const load=()=>import("./lazy.js");console.log(x);',
  });

  const first = runBundle({ distDir: dir, srcDir: "" });
  assert.equal(first.manifest.files.length, 5);
  assert.equal(first.manifest.entry, "index.html");

  const verified = runBundle({ distDir: dir, srcDir: "", verify: true });
  assert.deepEqual(verified.manifest, first.manifest);

  const html = readFileSync(join(dir, "index.html"), "utf8");
  assert.doesNotMatch(html, /entry\.js|app\.css/);
});

test("rejects orphan asset unreachable from index.html", (t) => {
  const dir = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/entry.js": "console.log(1);",
    "assets/orphan.js": "console.log(2);",
  });

  assert.throws(() => runBundle({ distDir: dir, srcDir: "" }), /Orphan asset unreachable/);
});

test("rejects dangling JS chunk reference", (t) => {
  const dir = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/entry.js": 'export const load=()=>import("./missing.js");',
  });

  assert.throws(() => runBundle({ distDir: dir, srcDir: "" }), /Unresolved JS chunk dependency/);
});

test("rejects circular JS chunk dependency", (t) => {
  const dir = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/a.js": 'import"./b.js";export const a=1;',
    "assets/b.js": 'import"./a.js";export const b=2;',
    "assets/entry.js": 'import"./a.js";',
  });

  assert.throws(() => runBundle({ distDir: dir, srcDir: "" }), /Circular asset dependency/);
});

test("enforces entry JS gzip budget, total dist budget, and blocks external URL origins", (t) => {
  const randomish = Array.from({ length: 400 }, (_, i) => String.fromCharCode(33 + ((i * 37) % 90))).join("");
  const dir = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/lazy.js": 'export const big = "' + "z".repeat(400) + '";',
    "assets/entry.js": 'export const load=()=>import("./lazy.js");export const pad=' + JSON.stringify(randomish) + ";",
  });

  assert.throws(
    () => runBundle({ distDir: dir, srcDir: "", maxEntryJsGzipBytes: 100, maxTotalDistBytes: 10_000 }),
    /Entry JS gzip budget exceeded/,
  );

  const dir2 = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/lazy.js": 'export const big = "' + "z".repeat(400) + '";',
    "assets/entry.js": 'export const load=()=>import("./lazy.js");',
  });
  assert.throws(
    () => runBundle({ distDir: dir2, srcDir: "", maxEntryJsGzipBytes: 10_000, maxTotalDistBytes: 500 }),
    /Total dist budget exceeded/,
  );

  const dir3 = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/entry.js": 'console.log("https://evil.example/script.js");',
  });
  assert.throws(() => runBundle({ distDir: dir3, srcDir: "" }), /Forbidden external URL origin/);

  const dir4 = makeFixture(t, {
    "index.html": baseHtml,
    "assets/app.css": "body{color:black}",
    "assets/entry.js": 'export const ns = "http://www.w3.org/2000/svg"; export const base = "http://localhost";',
  });
  const ok = runBundle({ distDir: dir4, srcDir: "" });
  assert(ok.entryJsGzipBytes > 0);
});
