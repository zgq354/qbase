import { readReleaseNotesFile, publisher, remoteStore, dryRunStore, authorizePublish, parsePublishArgs, validateManifest, assertFullGitHistory, resolveCanaryVersion, resolvePublishVersion } from "./release.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import metadata from "../../packages/runtime-node/package.json" with { type: "json" };

const shaBytes = (buf) => createHash("sha256").update(buf).digest("hex");
const shaFile = (path) => shaBytes(readFileSync(path));

export async function runPublishCli({ argv = process.argv.slice(2), entryPoint = "packages/runtime-node/dist/cli.js", store: suppliedStore, version: suppliedVersion } = {}) {
  const { publish, channel, initFrom, rollback, notesFile, version: explicitVersion } = parsePublishArgs(argv);
  const releaseNotes = notesFile && readReleaseNotesFile(notesFile);
  if (publish) authorizePublish("cli", channel);

  let version = suppliedVersion;
  if (!rollback && !version) {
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
    const writerStore = suppliedStore ?? (publish ? remoteStore(work, { originRead: publish }) : dryRunStore(remoteStore(work, { originRead: publish })));
    const writer = await publisher(writerStore, channel, initFrom);
    if (rollback) return await writer.commit(null, new Map(), { rollback });

    const currentManifest = writer.base;
    // 1. Bundle CLI with esbuild (matching scripts/release/build.mjs)
    const cliFile = join(work, "cli.mjs");
    await build({
      entryPoints: [resolve(entryPoint)],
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
    delete nextManifest["win32-x64-portable"];

    validateManifest(nextManifest, channel);
    const plan = await writer.commit(nextManifest, new Map([
      [`blobs/cli/${unixCliHash.slice(0,2)}/${unixCliHash}.tar.gz`, readFileSync(unixCliTar)],
      [`blobs/cli/${winCliHash.slice(0,2)}/${winCliHash}.zip`, readFileSync(winCliZip)],
    ]), { releaseNotes });
    if (!publish) console.log(`[release-cli] DRY RUN OK for ${version}: ${plan.release_plan_id}`);
    return plan;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runPublishCli();
