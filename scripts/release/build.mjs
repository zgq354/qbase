import { directoryStore,publisher } from "./release.mjs";
import { packPortable } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };

const input = resolve("build/preview-input");
const fullMac = process.argv[2] === "--mac-full-git";
if (process.argv.length > (fullMac ? 3 : 2)) throw new Error("Usage: node scripts/release/build.mjs [--mac-full-git]");
const output = resolve(fullMac ? "build/preview-mac-full" : "build/preview");
const objects = join(output, "objects");
const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--porcelain", "--", "packages", "scripts/release/build.mjs", "pnpm-lock.yaml"]).length > 0;
const version = `${metadata.version}-preview.${revision}${fullMac ? ".full.local" : dirty ? ".local" : ""}`;
const manifest = { schema_version: 1, channel: "preview", version };
const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const sources = {
  "node-v24.22.1-linux-x64.tar.xz": "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6",
  "node-v24.22.1-darwin-arm64.tar.gz": "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
  "node-v24.22.1-win-x64.zip": "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
  "mac.tar.gz": "a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79",
  "git.zip": "5384d777e7254568dc79a137e7d04e2b6070076af399d574bff06c3f3ffa53f0",
  "/usr/bin/git": "356db14e102d68a1a37d8a1ac577dfd678d45d46e92f468bef8b7154e7bfdc60",
  "/lib/x86_64-linux-gnu/libpcre2-8.so.0": "8ee551e7f9645d6212c017df0938062ba046608a5378aab7d7c01c47b81a9f50",
  "/lib/x86_64-linux-gnu/libz.so.1": "85590dd58edf5445e18bc7193e5ebc01ac5841f1ae187e97705a662e90c6421e",
};
for (const [name, expected] of Object.entries(sources)) {
  if (fullMac && name !== "mac.tar.gz" && !name.includes("darwin-arm64")) continue;
  if (sha(resolve(input, name)) !== expected) throw new Error(`Unexpected preview input: ${name}`);
}
mkdirSync(objects, { recursive: true });
mkdirSync(join(output, "channels"), { recursive: true });
const work = mkdtempSync(join(output, ".stage-"));

function archive(platform, name, cwd, files) {
  const windows = platform === "win32-x64";
  const extension = windows ? "zip" : "tar.gz";
  const file = join(work, `component.${extension}`);
  if (windows) {
    execFileSync("find", [...files, "-exec", "touch", "-d", "@946684800", "{}", "+"], { cwd });
    execFileSync("python3", ["-m", "zipfile", "-c", file, ...files], { cwd, env: { ...process.env, TZ: "UTC" } });
  } else {
    execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "-czf", file, ...files], { cwd });
  }
  const hash = sha(file);
  renameSync(file, join(objects, `${hash}.${extension}`));
  manifest[`${platform}-${name}`] = hash;
}

function prepareGit(platform, cwd) {
  const bin = join(cwd, "git/bin");
  mkdirSync(bin, { recursive: true });
  if (fullMac) {
    execFileSync("tar", ["-xzf", join(input, "mac.tar.gz")], { cwd: join(cwd, "git") });
    return;
  }
  if (platform === "win32-x64") {
    const files = ["git.exe", "git-receive-pack.exe", "git-upload-pack.exe", "busybox.exe", "libiconv-2.dll", "libintl-8.dll", "libpcre2-8-0.dll", "libz-1.dll"];
    execFileSync("unzip", ["-jq", join(input, "git.zip"), ...files.map(file => `ucrt64/bin/${file}`)], { cwd: bin });
    copyFileSync(join(bin, "busybox.exe"), join(bin, "sh.exe"));
    execFileSync("unzip", ["-q", join(input, "git.zip"), "LICENSE.txt", "ucrt64/share/licenses/*"], { cwd: join(cwd, "git") });
    return;
  }
  if (platform === "linux-x64") {
    copyFileSync("/usr/bin/git", join(bin, "git"));
    mkdirSync(join(cwd, "git/lib"));
    for (const lib of ["libpcre2-8.so.0", "libz.so.1"]) copyFileSync(`/lib/x86_64-linux-gnu/${lib}`, join(cwd, "git/lib", lib));
    for (const pkg of ["git", "libpcre2-8-0", "zlib1g"]) copyFileSync(`/usr/share/doc/${pkg}/copyright`, join(cwd, `git/${pkg}.copyright`));
  } else {
    execFileSync("tar", ["-xzf", join(input, "mac.tar.gz"), "./bin/git"], { cwd: join(cwd, "git") });
  }
  copyFileSync("/usr/share/common-licenses/GPL-2", join(cwd, "git/COPYING"));
  for (const helper of ["git-receive-pack", "git-upload-pack"]) symlinkSync("git", join(bin, helper));
}

try {
  const store=directoryStore(output);
  const init=store.read("channels/preview.json") ? undefined : "scripts/release/fixtures/e608a4c.json";
  const writer=!fullMac && await publisher(store,"preview",init);
  await build({
    entryPoints: ["packages/runtime-node/dist/cli.js"], outfile: join(work, "cli.mjs"),
    platform: "node", target: "node24", format: "esm", bundle: true, minify: true,
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    define: { QBASE_BUNDLED: "true", QBASE_TEAM_ID: JSON.stringify(process.env.QBASE_TEAM_ID ?? ""), QBASE_WINDOWS_PUBLISHER: JSON.stringify(process.env.QBASE_WINDOWS_PUBLISHER ?? ""), QBASE_VERSION: JSON.stringify(version) },
  });
  copyFileSync("LICENSE", join(work, "LICENSE"));
  copyFileSync("packages/runtime-node/node_modules/yaml/LICENSE", join(work, "yaml.LICENSE"));
  const platforms = fullMac ? ["darwin-arm64"] : ["linux-x64", "darwin-arm64", "win32-x64"];
  for (const platform of platforms) {
    const cwd = join(work, platform);
    mkdirSync(cwd);
    const windows = platform === "win32-x64";
    const node = `node-v24.22.1-${windows ? "win-x64" : platform}`;
    if (windows) {
      execFileSync("unzip", ["-jq", join(input, `${node}.zip`), `${node}/node.exe`, `${node}/LICENSE`], { cwd });
    } else {
      const suffix = platform === "linux-x64" ? "tar.xz" : "tar.gz";
      execFileSync("tar", ["-xf", join(input, `${node}.${suffix}`), "--strip-components=1", `${node}/bin/node`, `${node}/LICENSE`], { cwd });
    }
    renameSync(join(cwd, "LICENSE"), join(cwd, "node.LICENSE"));
    archive(platform, "node", cwd, [windows ? "node.exe" : "bin/node", "node.LICENSE"]);
    prepareGit(platform, cwd);
    archive(platform, "git", cwd, ["git"]);
    archive(platform, "cli", work, ["cli.mjs", "LICENSE", "yaml.LICENSE"]);
  }
  if (!fullMac) {
    const portable = join(work, "win32-x64");
    for (const name of ["cli.mjs", "LICENSE", "yaml.LICENSE"]) copyFileSync(join(work, name), join(portable, name));
    const zip = join(work, "portable.zip");
    packPortable(portable, manifest, zip);
    const digest = sha(zip);
    renameSync(zip, join(objects, `${digest}.zip`));
    manifest["win32-x64-portable"] = digest;
  }
  if(writer) await writer.commit(manifest);
  else {
    // Standalone upstream Mac Git inspection never creates a channel plan.
    writeFileSync(join(work, "channel.json"), JSON.stringify(manifest, null, 2) + "\n");
    renameSync(join(work, "channel.json"), join(output, "channels/preview.json"));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
