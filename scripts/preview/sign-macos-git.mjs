import { authorizePublish } from "./release.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BASE_URL = "https://dl-qbase.zgq.me";
export const CHANNEL_KEY = "channels/preview.json";
export const UPSTREAM_DUGITE = {
  version: "v2.56.1",
  url: "https://github.com/desktop/dugite-native/releases/download/v2.56.1/dugite-native-v2.56.1-238326e-macOS-arm64.tar.gz",
  archiveSha256: "a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79",
  gitBinarySha256: "af6e97b53f239d948114493c8585788dd2a1e32ddcf4191c55962b3c7e66f11f",
};
export const GPL2_COPYING_SHA256 = "edaef632cbb643e4e7a221717a6c441a4c1a7c918e6e4d56debc3d8739b233f6";
export const REQUIRED_DARWIN_GIT_ENTRIES = [
  "git/COPYING",
  "git/bin/git",
  "git/bin/git-receive-pack",
  "git/bin/git-upload-pack",
];

export const shaBytes = (buf) => createHash("sha256").update(buf).digest("hex");
export const shaFile = (path) => shaBytes(readFileSync(path));

export function parseArgs(argv) {
  let mode = "";
  let outDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run" || arg === "--publish") {
      if (mode) throw new Error("Specify exactly one of --dry-run or --publish");
      mode = arg;
    } else if (arg === "--out-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--out-dir requires a directory path");
      outDir = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!mode) throw new Error("Usage: node scripts/preview/sign-macos-git.mjs <--dry-run|--publish> [--out-dir <dir>]");
  return { publish: mode === "--publish", outDir };
}

export async function fetchVerified(url, expectedSha, { allowRedirect = false } = {}) {
  const res = await fetch(url, {
    redirect: allowRedirect ? "follow" : "error",
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (expectedSha && shaBytes(bytes) !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${url}`);
  }
  return bytes;
}

const DETERMINISTIC_TAR_PY = `
import gzip, os, stat, sys, tarfile

cwd, out_file, root_name = sys.argv[1], sys.argv[2], sys.argv[3]
os.chdir(cwd)

def collect(path):
    entries = [path]
    if os.path.isdir(path) and not os.path.islink(path):
        for name in sorted(os.listdir(path)):
            entries.extend(collect(os.path.join(path, name)))
    return entries

with open(out_file, "wb") as raw:
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            for rel in collect(root_name):
                info = tar.gettarinfo(rel, arcname=rel)
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                info.mtime = 0
                if info.isdir():
                    info.mode = 0o755
                    tar.addfile(info)
                elif info.issym():
                    info.mode = 0o777
                    tar.addfile(info)
                elif info.isreg():
                    st = os.lstat(rel)
                    info.mode = 0o755 if (st.st_mode & stat.S_IXUSR) else 0o644
                    with open(rel, "rb") as fh:
                        tar.addfile(info, fh)
                else:
                    raise RuntimeError(f"Unsupported file type: {rel}")
`;

export function packDeterministicTarGz(cwd, outFile, rootEntry = "git") {
  execFileSync("python3", ["-c", DETERMINISTIC_TAR_PY, cwd, outFile, rootEntry], { stdio: "inherit" });
}

export function verifyDarwinGitArchive(archivePath) {
  const list = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
  const entries = list
    .split("\n")
    .map((line) => line.replace(/^\.\//, ""))
    .filter((name) => name && !name.endsWith("/"));
  const missing = new Set(REQUIRED_DARWIN_GIT_ENTRIES);
  for (const name of entries) {
    if (!missing.delete(name)) {
      throw new Error(`Unexpected or duplicate darwin-arm64-git archive entry: ${name}`);
    }
  }
  if (missing.size > 0) {
    throw new Error(`Missing darwin-arm64-git archive entries: ${[...missing].join(", ")}`);
  }
}

export function buildNextManifest(currentManifest, newDarwinGitSha) {
  if (currentManifest.schema_version !== 1 || currentManifest.channel !== "preview") {
    throw new Error("Invalid remote preview.json");
  }
  if (!/^[a-f0-9]{64}$/.test(newDarwinGitSha)) {
    throw new Error(`Invalid darwin-arm64-git digest: ${newDarwinGitSha}`);
  }
  return {
    ...currentManifest,
    "darwin-arm64-git": newDarwinGitSha,
  };
}

export function signMachO(binaryPath, identity) {
  if (!identity) throw new Error("MACOS_SIGN_IDENTITY is required");
  execFileSync(
    "codesign",
    ["--force", "--options", "runtime", "--timestamp", "--sign", identity, "--verbose=4", binaryPath],
    { stdio: "inherit" },
  );
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", binaryPath], { stdio: "inherit" });
  const inspect = spawnSync("codesign", ["-dvv", binaryPath], { encoding: "utf8" });
  if (inspect.status !== 0) {
    throw new Error(`codesign -dvv failed (${inspect.status}): ${inspect.stderr || inspect.stdout}`);
  }
  const details = `${inspect.stdout ?? ""}${inspect.stderr ?? ""}`;
  if (!details.includes("runtime") || !details.includes("Timestamp=")) {
    throw new Error(`Signed binary missing Hardened Runtime or secure timestamp:\n${details}`);
  }
  return details;
}

export function notarizeArtifact(targetPath, { keyPath, keyId, issuerId, workDir, isContainer = false }) {
  if (!keyPath || !keyId || !issuerId) {
    throw new Error("APPLE_NOTARY_KEY_PATH, APPLE_NOTARY_KEY_ID, and APPLE_NOTARY_ISSUER_ID are required");
  }
  let submissionPath = targetPath;
  const needsZip = !isContainer || targetPath.endsWith(".app");
  if (needsZip) {
    submissionPath = join(workDir, `${basename(targetPath)}-notarize.zip`);
    execFileSync("ditto", ["-c", "-k", "--keepParent", targetPath, submissionPath], { stdio: "inherit" });
  }
  const raw = execFileSync(
    "xcrun",
    [
      "notarytool",
      "submit",
      submissionPath,
      "--key",
      keyPath,
      "--key-id",
      keyId,
      "--issuer",
      issuerId,
      "--wait",
      "--timeout",
      "15m",
      "--output-format",
      "json",
    ],
    { encoding: "utf8" },
  );
  const result = JSON.parse(raw);
  if (result.status !== "Accepted") {
    if (result.id) {
      try {
        const log = execFileSync(
          "xcrun",
          ["notarytool", "log", result.id, "--key", keyPath, "--key-id", keyId, "--issuer", issuerId],
          { encoding: "utf8" },
        );
        console.error(`[notarytool log ${result.id}]\n${log}`);
      } catch (err) {
        console.error(`[notarytool log failed]: ${err.message}`);
      }
    }
    throw new Error(`Notarization failed with status=${result.status} (id=${result.id ?? "unknown"})`);
  }
  if (isContainer) {
    execFileSync("xcrun", ["stapler", "staple", targetPath], { stdio: "inherit" });
    execFileSync("xcrun", ["stapler", "validate", targetPath], { stdio: "inherit" });
  }
  return result;
}

async function resolveCopyingFile(currentManifest, workDir) {
  const localGpl = "/usr/share/common-licenses/GPL-2";
  if (existsSync(localGpl) && shaFile(localGpl) === GPL2_COPYING_SHA256) {
    return localGpl;
  }
  const existingDigest = currentManifest["darwin-arm64-git"];
  if (typeof existingDigest !== "string" || !/^[a-f0-9]{64}$/.test(existingDigest)) {
    throw new Error("Invalid remote darwin-arm64-git digest for COPYING extraction");
  }
  const existingTar = join(workDir, "existing-darwin-git.tar.gz");
  const bytes = await fetchVerified(`${BASE_URL}/objects/${existingDigest}.tar.gz`, existingDigest);
  writeFileSync(existingTar, bytes);
  const extractDir = join(workDir, "existing-git");
  mkdirSync(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", existingTar, "-C", extractDir, "git/COPYING"]);
  const copyingPath = join(extractDir, "git/COPYING");
  if (shaFile(copyingPath) !== GPL2_COPYING_SHA256) {
    throw new Error("Extracted git/COPYING SHA-256 mismatch");
  }
  return copyingPath;
}

async function verifyUpstreamNodeSignature(currentManifest, workDir) {
  const nodeDigest = currentManifest["darwin-arm64-node"];
  if (typeof nodeDigest !== "string" || !/^[a-f0-9]{64}$/.test(nodeDigest)) {
    throw new Error("Invalid remote darwin-arm64-node digest");
  }
  const nodeTar = join(workDir, "darwin-arm64-node.tar.gz");
  const bytes = await fetchVerified(`${BASE_URL}/objects/${nodeDigest}.tar.gz`, nodeDigest);
  writeFileSync(nodeTar, bytes);
  const nodeDir = join(workDir, "node-check");
  mkdirSync(nodeDir, { recursive: true });
  execFileSync("tar", ["-xzf", nodeTar, "-C", nodeDir, "bin/node"]);
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", join(nodeDir, "bin/node")], {
    stdio: "inherit",
  });
  console.log(`[macos-git] Verified upstream darwin-arm64-node signature (${nodeDigest.slice(0, 12)}) without re-signing.`);
}

async function main() {
  const { publish, outDir } = parseArgs(process.argv.slice(2));
  if (publish) authorizePublish("macos", "preview");
  if (process.platform !== "darwin") {
    throw new Error("scripts/preview/sign-macos-git.mjs must run on macOS");
  }
  const identity = process.env.MACOS_SIGN_IDENTITY ?? "";
  const keyPath = process.env.APPLE_NOTARY_KEY_PATH ?? "";
  const keyId = process.env.APPLE_NOTARY_KEY_ID ?? "";
  const issuerId = process.env.APPLE_NOTARY_ISSUER_ID ?? "";

  console.log(`[macos-git] Fetching current channel manifest from ${BASE_URL}/${CHANNEL_KEY}...`);
  const currentManifest = JSON.parse((await fetchVerified(`${BASE_URL}/${CHANNEL_KEY}`)).toString("utf8"));
  if (currentManifest.schema_version !== 1 || currentManifest.channel !== "preview") {
    throw new Error("Invalid remote preview.json");
  }

  const work = mkdtempSync(join(tmpdir(), "qbase-macos-git-"));
  try {
    // 1. Verify official upstream darwin-arm64-node signature (read-only check, never re-sign)
    await verifyUpstreamNodeSignature(currentManifest, work);

    // 2. Download and verify pinned dugite-native macOS arm64 archive
    console.log(`[macos-git] Downloading pinned dugite-native ${UPSTREAM_DUGITE.version}...`);
    const dugiteTar = join(work, "mac.tar.gz");
    const dugiteBytes = await fetchVerified(UPSTREAM_DUGITE.url, UPSTREAM_DUGITE.archiveSha256, { allowRedirect: true });
    writeFileSync(dugiteTar, dugiteBytes);

    const stageDir = join(work, "stage");
    const gitRoot = join(stageDir, "git");
    const gitBinDir = join(gitRoot, "bin");
    mkdirSync(gitBinDir, { recursive: true });

    execFileSync("tar", ["-xzf", dugiteTar, "-C", gitRoot, "./bin/git"]);
    const gitBinary = join(gitBinDir, "git");
    const rawGitSha = shaFile(gitBinary);
    if (rawGitSha !== UPSTREAM_DUGITE.gitBinarySha256) {
      throw new Error(`Unexpected upstream bin/git SHA-256: ${rawGitSha}`);
    }
    chmodSync(gitBinary, 0o755);

    // 3. Sign bin/git with Developer ID Application + Hardened Runtime + secure timestamp
    console.log("[macos-git] Signing git/bin/git with Hardened Runtime and secure timestamp...");
    signMachO(gitBinary, identity);

    // 4. Submit signed bin/git to Apple Notary service and wait for Accepted
    console.log("[macos-git] Submitting git/bin/git for Apple notarization...");
    const notaryResult = notarizeArtifact(gitBinary, { keyPath, keyId, issuerId, workDir: work, isContainer: false });
    console.log(`[macos-git] Notarization accepted (id=${notaryResult.id}).`);

    // 5. Assemble slim darwin-arm64-git directory and pack deterministically
    const copyingPath = await resolveCopyingFile(currentManifest, work);
    copyFileSync(copyingPath, join(gitRoot, "COPYING"));
    for (const helper of ["git-receive-pack", "git-upload-pack"]) {
      symlinkSync("git", join(gitBinDir, helper));
    }

    const archivePath = join(work, "darwin-arm64-git.tar.gz");
    packDeterministicTarGz(stageDir, archivePath, "git");
    verifyDarwinGitArchive(archivePath);
    const archiveSha = shaFile(archivePath);
    const archiveBytes = readFileSync(archivePath).length;
    console.log(`[macos-git] Packed deterministic darwin-arm64-git (${archiveBytes} bytes, sha256=${archiveSha}).`);

    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      const outArchive = join(outDir, `${archiveSha}.tar.gz`);
      copyFileSync(archivePath, outArchive);
      writeFileSync(
        join(outDir, "darwin-arm64-git.json"),
        JSON.stringify(
          {
            component: "darwin-arm64-git",
            upstream_dugite_version: UPSTREAM_DUGITE.version,
            upstream_archive_sha256: UPSTREAM_DUGITE.archiveSha256,
            upstream_git_sha256: UPSTREAM_DUGITE.gitBinarySha256,
            signed_git_sha256: shaFile(gitBinary),
            archive_sha256: archiveSha,
            archive_bytes: archiveBytes,
            notary_id: notaryResult.id,
            notary_status: notaryResult.status,
            published: publish,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      console.log(`[macos-git] Wrote verification artifacts to ${outDir}`);
    }

    if (!publish) {
      console.log(`[macos-git] DRY RUN OK: archive ${archiveSha}.tar.gz ready for Mac quarantine verification.`);
      return;
    }

    const objectKey = `objects/${archiveSha}.tar.gz`;
    console.log(`[macos-git] Uploading ${objectKey}...`);
    execFileSync(
      "wrangler",
      [
        "r2",
        "object",
        "put",
        `dl-qbase/${objectKey}`,
        "--remote",
        "--file",
        archivePath,
        "--content-type",
        "application/octet-stream",
        "--cache-control",
        "public, max-age=31536000, immutable",
      ],
      { stdio: "inherit" },
    );
    await fetchVerified(`${BASE_URL}/${objectKey}`, archiveSha);
    console.log(`[macos-git] Verified HTTPS readback: ${BASE_URL}/${objectKey}`);

    // Re-read the latest channel manifest immediately before updating to avoid stale writes after notarization
    console.log(`[macos-git] Refreshing latest channel manifest from ${BASE_URL}/${CHANNEL_KEY}...`);
    const latestManifest = JSON.parse((await fetchVerified(`${BASE_URL}/${CHANNEL_KEY}`)).toString("utf8"));
    const nextManifest = buildNextManifest(latestManifest, archiveSha);
    const manifestFile = join(work, "preview.json");
    writeFileSync(manifestFile, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");

    console.log(`[macos-git] Uploading ${CHANNEL_KEY}...`);
    execFileSync(
      "wrangler",
      [
        "r2",
        "object",
        "put",
        `dl-qbase/${CHANNEL_KEY}`,
        "--remote",
        "--file",
        manifestFile,
        "--content-type",
        "application/json",
        "--cache-control",
        "no-store",
      ],
      { stdio: "inherit" },
    );
    await fetchVerified(`${BASE_URL}/${CHANNEL_KEY}`, shaFile(manifestFile));
    console.log(`[macos-git] Verified HTTPS readback: ${BASE_URL}/${CHANNEL_KEY}`);
    console.log(`[macos-git] Published signed darwin-arm64-git (${archiveSha}) to ${BASE_URL}/${CHANNEL_KEY}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
