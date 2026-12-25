import { directoryStore,publisher, remoteStore, authorizePublish, checkGitPackage } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync,mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const mode = process.argv[2];
if (!["--check", "--local", "--publish-reviewed-preview"].includes(mode)) throw new Error("Specify --check, --local or --publish-reviewed-preview");
const remote = mode === "--publish-reviewed-preview";
if (remote) authorizePublish("stage", "preview");
const root = resolve("build/preview");
const channel = "channels/preview.json";
const staged=await publisher(directoryStore(root,true),"preview");
if(!staged.active)throw Error("Rebuild the dual-manifest preview before staging");
const manifest=staged.base;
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
const location = ["--local", "--persist-to", resolve("build/r2-local")];
const local = {
  read(key) {
    const file=join(work,"read");
    try {
      execFileSync("wrangler",["r2","object","get","dl-qbase/"+key,...location,"--file",file],{stdio:"pipe"});
      return readFileSync(file);
    } catch(error){
      if(/specified key does not exist|NoSuchKey|object does not exist|key .* not found/i.test(String(error.stderr)))return null;
      throw error;
    }
  },
  write(key,bytes,immutable) {
    const file=join(work,"upload");
    writeFileSync(file,bytes);
    execFileSync("wrangler",["r2","object","put","dl-qbase/"+key,...location,"--file",file,
      "--content-type",key.endsWith(".json")?"application/json":"application/octet-stream",
      "--cache-control",immutable?"public, max-age=31536000, immutable":"no-store"],{stdio:"inherit"});
  }
};
try {
  const initFrom=!remote&&!local.read(channel)?"scripts/release/fixtures/e608a4c.json":undefined;
  const writer=await publisher(remote?remoteStore(work):local,"preview",initFrom);
  const files={get:key=>objects.has(key)?readFileSync(join(root,key)):undefined};
  await writer.commit(manifest,files,{stagedUi:staged.active.v2.components.ui});
} finally {
  rmSync(work, { recursive: true, force: true });
}
