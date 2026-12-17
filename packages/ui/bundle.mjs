import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join, extname } from "node:path";
import metadata from "./package.json" with { type: "json" };
const verify = process.argv.includes("--verify");
const hash = (x) => createHash("sha256").update(x);
const read = (p) => readFileSync(join("dist", p), "utf8");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
for (const file of readdirSync("src", { recursive: true, withFileTypes: true })) {
  if (file.isFile())
    assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /@qbase\/runtime-node/);
}
let html = read("index.html");
if (!verify) {
  for (const name of readdirSync("dist/assets")) {
    const path = "assets/" + name;
    let text = read(path);
    if (name.endsWith(".js")) {
      // React's namespace constants are DOM identifiers and must survive unchanged at runtime.
      text = text
        .replaceAll("https://react.dev/errors/", "React error #")
        .replaceAll("http://www.w3.org/", "http:\\x2f\\x2fwww.w3.org/");
      writeFileSync("dist/" + path, text);
    }
    const next = "assets/" + hash(text).digest("hex") + extname(name);
    renameSync("dist/" + path, "dist/" + next);
    html = html.replaceAll("./" + path, "./" + next);
  }
  writeFileSync("dist/index.html", html);
}
const files = [];
for (const p of readdirSync("dist", { recursive: true }).sort()) {
  const path = p.replaceAll("\\", "/");
  if (path === "assets" || path === "ui-manifest.json") continue;
  const text = read(path);
  assert.doesNotMatch(text, /\/\/|@qbase\/runtime-node|sourceMappingURL/);
  const sha256 = hash(text).digest("hex");
  if (path !== "index.html") {
    assert.match(path, /^assets\/[a-f0-9]{64}\.(css|js)$/);
    assert.equal(path, "assets/" + sha256 + extname(path));
    assert(html.includes('"./' + path + '"'));
  }
  files.push({ path, sha256, size: Buffer.byteLength(text), mime: types[extname(path)] + "; charset=utf-8" });
}
for (const [, path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert(files.some((f) => "./" + f.path === path));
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
else writeFileSync("dist/ui-manifest.json", JSON.stringify(manifest, null, 2));
