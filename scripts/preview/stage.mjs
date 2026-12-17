import { publisher, remoteStore, authorizePublish, checkGitPackage } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const mode = process.argv[2];
if (!["--check", "--local", "--publish-reviewed-preview"].includes(mode)) throw new Error("Specify --check, --local or --publish-reviewed-preview");
const remote = mode === "--publish-reviewed-preview";
if (remote) authorizePublish("stage", "preview");
const root = resolve("build/preview");
const channel = "channels/preview.json";
const manifest = JSON.parse(readFileSync(join(root, channel), "utf8"));
if (manifest.schema_version !== 1 || manifest.channel !== "preview" || !/^\d+\.\d+\.\d+-preview\.[0-9a-f]+(\.local)?$/.test(manifest.version)) {
  throw new Error("Invalid preview manifest");
}
if (remote && !manifest.version.endsWith("." + execFileSync("git", ["rev-parse", "--short", "HEAD"]).toString().trim())) throw new Error("Refusing to publish an uncommitted build");
const objects = new Set();
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

for (const platform of ["linux-x64", "darwin-arm64", "win32-x64"]) {
  const windows = platform === "win32-x64";
  for (const component of windows ? ["node", "git", "cli", "portable"] : ["node", "git", "cli"]) {
    const digest = manifest[`${platform}-${component}`];
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`Invalid digest: ${platform}-${component}`);
    const key = `objects/${digest}.${windows ? "zip" : "tar.gz"}`;
    if (hash(readFileSync(join(root, key))) !== digest) throw new Error(`Corrupt component: ${key}`);
    if (component === "git" || component === "portable") checkGitPackage(platform, join(root, key), component === "portable", manifest);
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
  if (remote) {
    const writer = await publisher(remoteStore(work),"preview");
    await writer.commit(manifest,new Map([...objects].map(key=>[key,readFileSync(join(root,key))])));
  } else for (const key of [...objects, channel]) {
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
