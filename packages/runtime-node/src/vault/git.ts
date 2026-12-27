import { pinnedRoot } from "./pinned-root.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

declare const QBASE_BUNDLED: boolean;
const bundled = typeof QBASE_BUNDLED !== "undefined" && QBASE_BUNDLED;
type BundledGit = { bin: string; executable: string };
let bundledGit: BundledGit | undefined;
const regular = (path: string) => { const info = lstatSync(path, { throwIfNoEntry: false }); return !!info?.isFile() && !info.isSymbolicLink(); };
const directory = (path: string) => { const info = lstatSync(path, { throwIfNoEntry: false }); return !!info?.isDirectory() && !info.isSymbolicLink(); };

export function resolveBundledGitBin(releaseDir: string, platform = process.platform, arch = process.arch): BundledGit {
  if (!directory(releaseDir)) throw Error("Bundled Git is unavailable");
  const gitExe = platform === "win32" ? "git.exe" : "git";
  const embedded = join(releaseDir, "git");
  const embeddedBin = join(embedded, "bin");
  if (directory(embedded) && directory(embeddedBin) && regular(join(embeddedBin, gitExe)))
    return { bin: embeddedBin, executable: join(embeddedBin, gitExe) };
  if (!/^release\.[\w-]+$/.test(releaseDir.split(/[\\/]/).at(-1) ?? "")) throw Error("Bundled Git is unavailable");
  const receiptPath = join(releaseDir, "release.json");
  if (!regular(receiptPath) || lstatSync(receiptPath).size > 65536) throw Error("Bundled Git receipt is invalid");
  let receipt: Record<string, unknown>;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8").replace(/^\uFEFF/, "")); } catch { throw Error("Bundled Git receipt is invalid"); }
  const hash = receipt[`${platform === "win32" ? "win32" : platform}-${arch}-git`];
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw Error("Bundled Git hash is invalid");
  const v2Path = join(releaseDir, "release-v2.json");
  const v2stat = lstatSync(v2Path, { throwIfNoEntry: false });
  if (v2stat) {
    if (!v2stat.isFile() || v2stat.isSymbolicLink() || v2stat.size > 65536) throw Error("Bundled Git receipt is invalid");
    let v2: Record<string, unknown>;
    try { v2 = JSON.parse(readFileSync(v2Path, "utf8").replace(/^\uFEFF/, "")); } catch { throw Error("Bundled Git receipt is invalid"); }
    if (v2.git !== hash) throw Error("Bundled Git hash mismatch");
  }
  const runtime = join(releaseDir, "..", "runtime");
  const dir = join(runtime, `git.${hash}`);
  const git = join(dir, "git");
  const bin = join(git, "bin");
  if (![runtime, dir, git, bin].every(directory) || !regular(join(bin, gitExe))) throw Error("Bundled Git is unavailable");
  return { bin, executable: join(bin, gitExe) };
}
function getBundledGit(): BundledGit {
  if (!bundledGit) bundledGit = resolveBundledGitBin(import.meta.dirname);
  return bundledGit;
}
const gitBin = () => bundled ? getBundledGit().bin : "";
const gitExecutable = () => bundled ? getBundledGit().executable : "git";
const execute = promisify(execFile);
let subprocessCount = 0;
const configHashes = new Map<string, true>();
const inspectCache = new Map<string, { snapshotCount: number; noteFileCount: number }>();
const cacheResets = new Set<() => void>();
const MAX_CACHE = 64;
const MAX_OBJECT_FINGERPRINT_ENTRIES = 50_000;

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key); cache.set(key, value);
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
}
async function runFile(file: string, args: string[], options: Parameters<typeof execute>[2]) {
  subprocessCount++;
  return execute(file, args, { ...options, encoding: "utf8", windowsHide: true });
}
export function registerGitCacheReset(fn: () => void): void { cacheResets.add(fn); }
export function gitTestStats(): { subprocessCount: number } { return { subprocessCount }; }
export function resetGitTestState(): void {
  bundledGit = undefined; subprocessCount = 0; configHashes.clear(); inspectCache.clear();
  for (const reset of cacheResets) reset();
}

async function safeBytes(file: string, maxBytes: number): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const bytes = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    return bytesRead <= maxBytes ? bytes.subarray(0, bytesRead) : null;
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

export async function hasHistoryShapingMetadata(gitDir: string): Promise<boolean> {
  for (const file of [join(gitDir, "shallow"), join(gitDir, "info", "grafts")]) {
    const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      return { present: true };
    });
    if (entry) return true;
  }
  const replaceDir = join(gitDir, "refs", "replace");
  let replaceInfo;
  try { replaceInfo = await lstat(replaceDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true; }
  if (replaceInfo) {
    if (!replaceInfo.isDirectory()) return true;
    let directory;
    try {
      directory = await opendir(replaceDir);
      if (await directory.read()) return true;
    } catch { return true; }
    finally { await directory?.close().catch(() => {}); }
  }
  const packedPath = join(gitDir, "packed-refs");
  let packedInfo;
  try { packedInfo = await lstat(packedPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; return true; }
  if (!packedInfo.isFile() || packedInfo.size > 1024 * 1024) return true;
  const packed = await safeBytes(packedPath, 1024 * 1024);
  return !packed || / refs\/replace\//.test(packed.toString("ascii"));
}

export async function gitObjectsFingerprint(
  gitDir: string,
  headSha: string,
  maxEntries = MAX_OBJECT_FINGERPRINT_ENTRIES,
): Promise<string | null> {
  if (!/^[0-9a-f]{40,64}$/.test(headSha)) return null;
  const objectsDir = join(gitDir, "objects");
  const objectsInfo = await lstat(objectsDir, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!objectsInfo) return null;
  if (!objectsInfo.isDirectory()) throw new Error("Unsupported linked or special Git objects directory");
  const hash = createHash("sha256");
  const roots = await readdir(objectsDir, { withFileTypes: true });
  if (roots.length > Math.min(maxEntries, 260)) return null;
  roots.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  let entriesSeen = roots.length;
  const indexDirs: Array<{ name: "info" | "pack"; path: string }> = [];
  const buckets: Array<{ name: string; path: string }> = [];
  for (const entry of roots) {
    if (entry.isSymbolicLink()) throw new Error("Unsupported linked Git object storage");
    const path = join(objectsDir, entry.name);
    if (entry.name === "info" || entry.name === "pack") {
      if (!entry.isDirectory()) throw new Error("Unsupported special Git object storage");
      indexDirs.push({ name: entry.name, path });
    } else if (/^[0-9a-f]{2}$/.test(entry.name)) {
      if (!entry.isDirectory()) throw new Error("Unsupported special Git object bucket");
      buckets.push({ name: entry.name, path });
    } else {
      return null;
    }
  }
  for (const bucket of buckets) {
    const info = await lstat(bucket.path, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Unsupported linked Git object bucket");
    const entries = await readdir(bucket.path, { withFileTypes: true });
    entriesSeen += entries.length;
    if (entriesSeen > maxEntries) return null;
    let fileCount = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error("Unsupported linked Git object");
      if (!entry.isFile()) return null;
      fileCount++;
    }
    hash.update(`${bucket.name}/\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}\0${fileCount}\n`);
  }
  for (const indexDir of indexDirs) {
    const entries = await readdir(indexDir.path, { withFileTypes: true });
    entriesSeen += entries.length;
    if (entries.length > 256 || entriesSeen > maxEntries) return null;
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error("Unsupported linked Git object index");
      if (!entry.isFile()) return null;
      const path = join(indexDir.path, entry.name);
      const info = await lstat(path, { bigint: true });
      if (info.isSymbolicLink() || !info.isFile()) throw new Error("Unsupported special Git object index");
      hash.update(`${indexDir.name}/${entry.name}\0${info.ino}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\n`);
    }
  }
  const headObjectPath = join(objectsDir, headSha.slice(0, 2), headSha.slice(2));
  const headObject = await lstat(headObjectPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (headObject?.isSymbolicLink() || (headObject && !headObject.isFile())) {
    throw new Error("Unsupported linked or special HEAD object");
  }
  hash.update(headObject
    ? `head\0${headObject.ino}\0${headObject.size}\0${headObject.mtimeNs}\0${headObject.ctimeNs}\n`
    : "head\0missing\n");
  return hash.digest("hex");
}

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: bundled ? gitBin() : process.env.PATH,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "qbase",
    GIT_COMMITTER_NAME: "qbase",
    GIT_AUTHOR_EMAIL: "qbase@local",
    GIT_COMMITTER_EMAIL: "qbase@local",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "commit.gpgSign",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.fsmonitor",
    GIT_CONFIG_VALUE_2: "false",
    LC_ALL: "C",
  };
  if (bundled) {
    env.GIT_EXEC_PATH = gitBin();
    if (process.platform === "linux") env.LD_LIBRARY_PATH = join(gitBin(), "..", "lib");
  }
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    env.TEMP = process.env.TEMP;
    env.TMP = process.env.TMP;
  }
  return env;
}

const allowedKey = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|longpaths|hookspath|fsmonitor)|user\.(?:name|email)|commit\.gpgsign|remote\.[\w.-]+\.(?:url|fetch|pushurl)|branch\..+\.(?:remote|merge))$/;

// Both local Git and receive-pack can create files below arbitrary object,
// ref and reflog subdirectories. Walk without following directory links.
async function checkGitStorage(dir: string, budget?: { visited: number; limit: number }): Promise<void> {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (budget && ++budget.visited > budget.limit) throw new Error("Git storage inspection limit exceeded");
    if (item.isDirectory()) await checkGitStorage(join(dir, item.name), budget);
    else if (!item.isFile()) throw new Error("Unsupported linked or special Git storage");
  }
}

async function checkRepository(dir: string, env: NodeJS.ProcessEnv, kind: "local" | "mirror", maxEntries?: number): Promise<void> {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a local Git directory");
  if (kind === "mirror" || pinnedRoot.getStore()) {
    await checkGitStorage(dir, maxEntries === undefined ? undefined : { visited: 0, limit: maxEntries });
  }
  for (const name of ["commondir", "objects/info/alternates", "config.worktree"]) {
    const entry = await lstat(join(dir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry) throw new Error(`Unsupported Git metadata: ${name}`);
  }
  const config = join(dir, "config");
  if (!(await lstat(config)).isFile()) throw new Error("Expected a regular Git config");
  const bytes = await safeBytes(config, 64 * 1024);
  const hash = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
  if (hash && configHashes.has(hash)) { remember(configHashes, hash, true); return; }
  const { stdout } = await runFile(gitExecutable(), ["config", "--file", config, "--no-includes", "--null", "--name-only", "--list"], {
    cwd: bundled ? gitBin() : dirname(import.meta.dirname), env: { ...env, GIT_DIR: "/dev/null" }, windowsHide: true,
  });
  if (stdout.split("\0").some(key => key && !allowedKey.test(key))) {
    throw new Error("Unsupported local Git config; use a plain repository without includes, filters or URL rewrites");
  }
  const after = await safeBytes(config, 64 * 1024);
  if (hash && after && createHash("sha256").update(after).digest("hex") === hash) remember(configHashes, hash, true);
}
export async function validateGitRepository(cwd: string): Promise<string> {
  checkLocalPath(cwd);
  const dir = join(cwd, ".git");
  await checkRepository(dir, environment(), "local");
  return await realpath(dir);
}

const validRef = (name: string) => name.startsWith("refs/") && !name.includes("..") && !name.includes("@{") &&
  !/[\x00-\x20~^:?*\\[]/.test(name) && !name.endsWith(".") && !name.endsWith("/");
export async function resolveRefCommit(gitDir: string, refName: string): Promise<string | null> {
  if (!validRef(refName) || isAbsolute(refName)) return null;
  const base = await realpath(gitDir).catch(() => null); if (!base) return null;
  const path = join(base, ...refName.split("/"));
  const rel = relative(base, path); if (rel.startsWith(`..${sep}`) || rel === "..") return null;
  let cursor = base;
  for (const part of refName.split("/")) {
    cursor = join(cursor, part);
    const info = await lstat(cursor).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink()) return null;
    if (cursor !== path && !info.isDirectory()) return null;
  }
  const loose = await safeBytes(path, 1024);
  if (loose) { const sha = loose.toString("ascii").trim(); return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null; }
  const packed = await safeBytes(join(base, "packed-refs"), 1024 * 1024);
  if (!packed) return null;
  for (const line of packed.toString("ascii").split(/\r?\n/)) {
    if (line.startsWith("#") || line.startsWith("^")) continue;
    const [sha, ref] = line.split(" ");
    if (ref === refName && /^[0-9a-f]{40,64}$/.test(sha ?? "")) return sha!;
  }
  return null;
}
export async function resolveHeadCommit(cwd: string): Promise<string | null> {
  const dir = join(cwd, ".git");
  const head = await safeBytes(join(dir, "HEAD"), 1024); if (!head) return null;
  const value = head.toString("ascii").trim();
  if (/^[0-9a-f]{40,64}$/.test(value)) return value;
  const match = /^ref: (.+)$/.exec(value);
  return match ? resolveRefCommit(dir, match[1]!) : null;
}
export async function canonicalGitDir(cwd: string): Promise<string | null> {
  return realpath(join(cwd, ".git")).catch(() => null);
}

export function checkLocalPath(path: string): void {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || /[\r\n\0]/.test(path) ||
      (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(path))) {
    throw new Error("Expected an absolute local path");
  }
}

export async function git(cwd: string, args: string[], envOverrides?: NodeJS.ProcessEnv) {
  checkLocalPath(cwd);
  const env = envOverrides ? { ...environment(), ...envOverrides } : environment();
  const bare = args.includes("--bare") && args[0] === "init";
  const dir = bare ? cwd : join(cwd, ".git");
  if (args[0] === "init") {
    const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing && (!bare || !existing.isDirectory() || (await readdir(dir)).length)) {
      throw new Error("Refusing to reinitialize an existing Git repository");
    }
    return runFile(gitExecutable(), [...args, "--template="], { cwd, env, windowsHide: true });
  }
  await checkRepository(dir, env, "local");
  return runFile(gitExecutable(), [`--git-dir=${dir}`, `--work-tree=${cwd}`, ...args],
    { cwd, env, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
}

export async function pushMirror(cwd: string, mirror: string): Promise<void> {
  checkLocalPath(mirror);
  await checkRepository(mirror, environment(), "mirror");
  await git(cwd, ["push", "--quiet", "--no-verify", "--receive-pack=git -c core.hooksPath=/dev/null receive-pack",
    "--", mirror, "HEAD:refs/heads/main"]);
}

export async function hasGitHead(cwd: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === 1)) throw error;
    await git(cwd, ["symbolic-ref", "HEAD"]);
    return false;
  }
}

function isDocumentPath(relPath: string): boolean {
  const segments = relPath.split("/");
  if (segments.some((s) => !s || s.startsWith("."))) return false;
  if (relPath.startsWith("assets/blobs/")) return false;
  return true;
}

export async function inspectBareRepo(
  mirror: string,
  maxEntries?: number,
): Promise<{ snapshotCount: number; noteFileCount: number } | null> {
  try {
    checkLocalPath(mirror);
    const env = environment();
    await checkRepository(mirror, env, "mirror", maxEntries);
    const mainSha = await resolveRefCommit(mirror, "refs/heads/main");
    const canonical = await realpath(mirror);
    const historyShaped = await hasHistoryShapingMetadata(mirror);
    const objectsFingerprint = mainSha && !historyShaped
      ? await gitObjectsFingerprint(mirror, mainSha, maxEntries)
      : null;
    const cacheKey = mainSha && objectsFingerprint && !historyShaped
      ? `${canonical}\0${mainSha}\0${objectsFingerprint}`
      : "";
    const cached = cacheKey ? inspectCache.get(cacheKey) : undefined;
    if (cached) { remember(inspectCache, cacheKey, cached); return { ...cached }; }
    const countRes = await runFile(
      gitExecutable(),
      [`--git-dir=${mirror}`, "rev-list", "--count", "refs/heads/main"],
      { cwd: mirror, env, timeout: 4000, windowsHide: true },
    );
    const snapshotCount = Number.parseInt(countRes.stdout.trim(), 10);
    if (!Number.isInteger(snapshotCount) || snapshotCount < 0) return null;
    const filesRes = await runFile(
      gitExecutable(),
      [`--git-dir=${mirror}`, "ls-tree", "-r", "--name-only", "-z", "refs/heads/main"],
      { cwd: mirror, env, timeout: 4000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const noteFileCount = filesRes.stdout
      ? filesRes.stdout.split("\0").filter((p) => p && isDocumentPath(p)).length
      : 0;
    const result = { snapshotCount, noteFileCount };
    if (cacheKey && await resolveRefCommit(mirror, "refs/heads/main") === mainSha &&
        !await hasHistoryShapingMetadata(mirror) &&
        await gitObjectsFingerprint(mirror, mainSha!, maxEntries) === objectsFingerprint) remember(inspectCache, cacheKey, result);
    return result;
  } catch {
    return null;
  }
}
