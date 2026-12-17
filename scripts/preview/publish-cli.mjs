import { resolveBase, checkGitPackage, authorizePublish, parsePublishArgs, validateManifest, packPortable } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };

const { publish, channel, initFrom } = parsePublishArgs(process.argv.slice(2));
if (publish) authorizePublish("cli", channel);
const baseUrl = "https://dl-qbase.zgq.me";
const channelKey = `channels/${channel}.json`;
const shaBytes = (buf) => createHash("sha256").update(buf).digest("hex");
const shaFile = (path) => shaBytes(readFileSync(path));

async function fetchVerified(url, expectedSha) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (expectedSha && shaBytes(bytes) !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${url}`);
  }
  return bytes;
}

const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
const version = `${metadata.version}-${channel}.${revision}`;

const url = `${baseUrl}/${channelKey}`;
const currentManifest = await resolveBase(channel, initFrom, () =>
  fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) }));

const work = mkdtempSync(join(tmpdir(), "qbase-preview-cli-"));
try {
  // 1. Bundle CLI with esbuild (matching scripts/preview/build.mjs)
  const cliFile = join(work, "cli.mjs");
  await build({
    entryPoints: ["packages/runtime-node/dist/cli.js"],
    outfile: cliFile,
    platform: "node",
    target: "node24",
    format: "esm",
    bundle: true,
    minify: true,
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    define: { QBASE_BUNDLED: "true", QBASE_VERSION: JSON.stringify(version) },
  });
  copyFileSync("LICENSE", join(work, "LICENSE"));
  copyFileSync("packages/runtime-node/node_modules/yaml/LICENSE", join(work, "yaml.LICENSE"));

  const cliFiles = ["cli.mjs", "LICENSE", "yaml.LICENSE"];

  // 2. Pack Unix CLI (.tar.gz) & Windows CLI (.zip)
  const unixCliTar = join(work, "cli-unix.tar.gz");
  execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "-czf", unixCliTar, ...cliFiles], {
    cwd: work,
  });
  const unixCliHash = shaFile(unixCliTar);

  const winCliZip = join(work, "cli-win.zip");
  execFileSync("find", [...cliFiles, "-exec", "touch", "-d", "@946684800", "{}", "+"], { cwd: work });
  execFileSync("python3", ["-m", "zipfile", "-c", winCliZip, ...cliFiles], {
    cwd: work,
    env: { ...process.env, TZ: "UTC" },
  });
  const winCliHash = shaFile(winCliZip);

  const nextManifest = {
    ...currentManifest,
    version,
    "linux-x64-cli": unixCliHash,
    "darwin-arm64-cli": unixCliHash,
    "win32-x64-cli": winCliHash,
  };

  // 3. Rebuild win32-x64-portable ZIP using already-verified remote node + git components
  const portableDir = join(work, "portable");
  mkdirSync(portableDir, { recursive: true });
  for (const part of ["node", "git"]) {
    const expected = currentManifest[`win32-x64-${part}`];
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
      throw new Error(`Invalid remote win32-x64-${part} digest`);
    }
    const zipPath = join(work, `win32-x64-${part}.zip`);
    console.log(`[preview-cli] Reusing verified win32-x64-${part} (${expected.slice(0, 12)})...`);
    const bytes = await fetchVerified(`${baseUrl}/objects/${expected}.zip`, expected);
    writeFileSync(zipPath, bytes);
    execFileSync("unzip", ["-q", zipPath, "-d", portableDir]);
  }
  for (const f of cliFiles) copyFileSync(join(work, f), join(portableDir, f));
  const portableZip = join(work, "win32-x64-portable.zip");
  packPortable(portableDir, nextManifest, portableZip);
  checkGitPackage("win32-x64", portableZip, true, nextManifest);
  const portableHash = shaFile(portableZip);
  nextManifest["win32-x64-portable"] = portableHash;

  if (initFrom) {
    for (const platform of ["linux-x64", "darwin-arm64"]) {
      for (const part of ["node", "git"]) {
        const expected = currentManifest[`${platform}-${part}`];
        await fetchVerified(`${baseUrl}/objects/${expected}.tar.gz`, expected);
      }
    }
  }
  validateManifest(nextManifest, channel);
  const manifestFile = join(work, "preview.json");
  writeFileSync(manifestFile, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");

  const uploads = [
    { key: `objects/${unixCliHash}.tar.gz`, file: unixCliTar, contentType: "application/octet-stream", cache: "public, max-age=31536000, immutable" },
    { key: `objects/${winCliHash}.zip`, file: winCliZip, contentType: "application/octet-stream", cache: "public, max-age=31536000, immutable" },
    { key: `objects/${portableHash}.zip`, file: portableZip, contentType: "application/octet-stream", cache: "public, max-age=31536000, immutable" },
    { key: channelKey, file: manifestFile, contentType: "application/json", cache: "no-store" },
  ];

  if (!publish) {
    console.log(`[preview-cli] DRY RUN OK for ${version}:`);
    for (const u of uploads) console.log(`  would upload ${u.key} (${readFileSync(u.file).length} bytes)`);
  } else {
    for (const u of uploads) {
      console.log(`[preview-cli] Uploading ${u.key}...`);
      execFileSync(
        "wrangler",
        ["r2", "object", "put", `dl-qbase/${u.key}`, "--remote", "--file", u.file, "--content-type", u.contentType, "--cache-control", u.cache],
        { stdio: "inherit" },
      );
      const expected = shaFile(u.file);
      await fetchVerified(`${baseUrl}/${u.key}`, expected);
      console.log(`[preview-cli] Verified HTTPS readback: ${baseUrl}/${u.key}`);
    }
    console.log(`[preview-cli] Published ${version} to ${baseUrl}/${channelKey}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
