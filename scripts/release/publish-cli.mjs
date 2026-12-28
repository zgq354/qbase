import { readReleaseNotesFile, publisher, remoteStore, dryRunStore, checkGitPackage, authorizePublish, parsePublishArgs, validateManifest, packPortable, assertFullGitHistory, resolveCanaryVersion, resolvePublishVersion } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };

const { publish, channel, initFrom, rollback, notesFile, version: explicitVersion } = parsePublishArgs(process.argv.slice(2));
const releaseNotes = notesFile && readReleaseNotesFile(notesFile);
if (publish) authorizePublish("cli", channel);
const baseUrl = "https://dl-qbase.zgq.me";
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

let version;
if (!rollback) {
  if (channel === "canary") {
    assertFullGitHistory(execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim());
    const commitCount = execFileSync("git", ["rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim();
    version = resolveCanaryVersion(metadata.version, commitCount);
  } else {
    const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    version = resolvePublishVersion(metadata.version, channel, revision, explicitVersion);
  }
}

const work = mkdtempSync(join(tmpdir(), "qbase-release-cli-"));
try {
  if (rollback && (!publish || initFrom)) throw Error("Rollback needs --publish and an existing channel");
  const remote = remoteStore(work, { originRead: publish });
  const writer = await publisher(publish ? remote : dryRunStore(remote), channel, initFrom);
  if (rollback) {
    await writer.commit(null,new Map(),{rollback});
  } else {
  const currentManifest = writer.base;
  // 1. Bundle CLI with esbuild (matching scripts/release/build.mjs)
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
    define: { QBASE_BUNDLED: "true", QBASE_TEAM_ID: JSON.stringify(process.env.QBASE_TEAM_ID ?? ""), QBASE_WINDOWS_PUBLISHER: JSON.stringify(process.env.QBASE_WINDOWS_PUBLISHER ?? ""), QBASE_VERSION: JSON.stringify(version) },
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
    console.log(`[release-cli] Reusing verified win32-x64-${part} (${expected.slice(0, 12)})...`);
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
  const plan = await writer.commit(nextManifest, new Map([
    [`objects/${unixCliHash}.tar.gz`, readFileSync(unixCliTar)],
    [`objects/${winCliHash}.zip`, readFileSync(winCliZip)],
    [`objects/${portableHash}.zip`, readFileSync(portableZip)],
  ]), { releaseNotes });
  if (!publish) console.log(`[release-cli] DRY RUN OK for ${version}: ${plan.release_plan_id}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
