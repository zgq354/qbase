import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const mode = process.argv[2];
if (!["--check", "--local", "--publish-reviewed-preview"].includes(mode)) throw new Error("Specify --check, --local or --publish-reviewed-preview");
const remote = mode === "--publish-reviewed-preview";
const root = resolve("build/preview");
const channel = "channels/preview.json";
const manifest = JSON.parse(readFileSync(join(root, channel), "utf8"));
if (manifest.schema_version !== 1 || manifest.channel !== "preview" || !/^\d+\.\d+\.\d+-preview\.[0-9a-f]+(\.local)?$/.test(manifest.version)) {
  throw new Error("Invalid preview manifest");
}
if (remote && manifest.version.endsWith(".local")) throw new Error("Refusing to publish an uncommitted build");
const objects = new Set();
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function checkGitPackage(platform, file, portable) {
  const windows = platform === "win32-x64";
  const list = windows ? execFileSync("unzip", ["-Z1", file]) : execFileSync("tar", ["-tzf", file]);
  const entries = list.toString().split("\n").filter(name => name && !name.endsWith("/"));
  const required = windows ? [
    "git/LICENSE.txt", "git/bin/git.exe", "git/bin/git-receive-pack.exe", "git/bin/git-upload-pack.exe",
    "git/bin/busybox.exe", "git/bin/sh.exe", "git/bin/libiconv-2.dll", "git/bin/libintl-8.dll",
    "git/bin/libpcre2-8-0.dll", "git/bin/libz-1.dll",
  ] : ["git/COPYING", "git/bin/git", "git/bin/git-receive-pack", "git/bin/git-upload-pack"];
  if (platform === "linux-x64") required.push("git/lib/libpcre2-8.so.0", "git/lib/libz.so.1",
    "git/git.copyright", "git/libpcre2-8-0.copyright", "git/zlib1g.copyright");
  if (portable) required.push("node.exe", "node.LICENSE", "cli.mjs", "LICENSE", "yaml.LICENSE", "preview.json", "qbase.cmd");
  const missing = new Set(required);
  for (const name of entries) {
    if (windows && name.startsWith("git/ucrt64/share/licenses/") && !name.includes("..") && !/\.(exe|dll|cmd|bat|ps1)$/i.test(name)) continue;
    if (!missing.delete(name)) throw new Error(`Unexpected or duplicate ${platform} archive entry: ${name}`);
  }
  if (missing.size) throw new Error(`Missing ${platform} archive entries: ${[...missing].join(", ")}`);
}

for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
  const windows = platform === "win32-x64";
  for (const component of windows ? ["node", "git", "cli", "portable"] : ["node", "git", "cli"]) {
    const digest = manifest[`${platform}-${component}`];
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`Invalid digest: ${platform}-${component}`);
    const key = `objects/${digest}.${windows ? "zip" : "tar.gz"}`;
    if (hash(readFileSync(join(root, key))) !== digest) throw new Error(`Corrupt component: ${key}`);
    if (component === "git" || component === "portable") checkGitPackage(platform, join(root, key), component === "portable");
    objects.add(key);
  }
}
if (mode === "--check") {
  console.log(`${manifest.version}: ${objects.size} unique objects verified; slim Git on all three platforms and Windows portable`);
  process.exit(0);
}
const work = mkdtempSync(join(tmpdir(), "qbase-stage-"));
const location = remote ? ["--remote"] : ["--local", "--persist-to", resolve("build/r2-local")];
function object(action, key, file, ...options) {
  execFileSync("wrangler", ["r2", "object", action, `dl-qbase/${key}`, ...location, "--file", file, ...options], { stdio: "inherit" });
}
try {
  for (const key of [...objects, channel]) {
    const file = join(root, key);
    const index = key === channel;
    object("put", key, file, "--content-type", index ? "application/json" : "application/octet-stream",
      "--cache-control", index ? "no-store" : "public, max-age=31536000, immutable");
    const expected = hash(readFileSync(file));
    if (remote) {
      const response = await fetch(`https://dl-qbase.zgq.me/${key}`, { redirect: "error", signal: AbortSignal.timeout(180000) });
      if (!response.ok || hash(await response.bytes()) !== expected) throw new Error(`HTTPS readback failed: ${key}`);
    } else {
      const result = join(work, expected);
      object("get", key, result);
      if (hash(readFileSync(result)) !== expected) throw new Error(`R2 readback failed: ${key}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
