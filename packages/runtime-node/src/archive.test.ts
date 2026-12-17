import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { extractTar } from "./archive.js";

function entry(name: string, type = "0", size = 0, target = "") {
  const bytes = Buffer.alloc(512);
  bytes.write(name);
  bytes.write("0000644", 100);
  bytes.write("0000000", 108);
  bytes.write("0000000", 116);
  bytes.write(size.toString(8).padStart(11, "0"), 124);
  bytes.write("00000000000", 136);
  bytes.fill(32, 148, 156);
  bytes.write(type, 156);
  bytes.write(target, 157);
  bytes.write("ustar\x0000", 257);
  bytes.write(
    bytes
      .reduce((a, b) => a + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return bytes;
}

test("bounded ustar rejects malformed paths, collisions, links, extensions, truncation and expansion", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qbase-tar-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "ui.tar.gz");
  const end = Buffer.alloc(1024);
  let i = 0;
  for (const headers of [
    [entry("assets/con.js")],
    [entry("assets/LpT1.a.css")],
    [entry("../index.html")],
    [entry("/index.html")],
    [entry("assets/A.js"), entry("assets/a.js")],
    [entry("index.html"), entry("index.html")],
    ...["1", "2", "3", "6", "x", "g", "L", "K"].map((k) => [entry("index.html", k)]),
    [entry("ui-manifest.json", "0", 65537)],
    [entry("assets/a.css", "0", 8388609)],
    [entry("index.html").subarray(0, 200)],
    [entry("index.html", "0", 1024)],
    [Buffer.alloc(32 * 1024 * 1024)],
    Array.from({ length: 257 }, (_, k) => entry("assets/" + k + ".js")),
  ]) {
    await writeFile(file, gzipSync(Buffer.concat([...headers, end])));
    await assert.rejects(extractTar(file, join(dir, String(i++)), "ui"));
  }
  if (process.platform !== "win32") {
    const name = "git/bin/git-upload-pack";
    await writeFile(file, gzipSync(Buffer.concat([entry(name, "2", 0, "git"), end])));
    await extractTar(file, dir, "git");
    assert.equal(await readlink(join(dir, name)), "git");
    await writeFile(file, gzipSync(Buffer.concat([entry(name, "2", 0, "../git"), end])));
    await assert.rejects(extractTar(file, join(dir, "other"), "git"));
  }
});
