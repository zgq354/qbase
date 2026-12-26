import { pinnedRoot } from "./pinned-root.js";
import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

declare const QBASE_BUNDLED: boolean;
const bundled = typeof QBASE_BUNDLED !== "undefined" && QBASE_BUNDLED;
const bin = join(import.meta.dirname, "git", "bin");
const executable = bundled ? join(bin, process.platform === "win32" ? "git.exe" : "git") : "git";
const execute = promisify(execFile);

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: bundled ? bin : process.env.PATH,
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
    env.GIT_EXEC_PATH = bin;
    if (process.platform === "linux") env.LD_LIBRARY_PATH = join(bin, "..", "lib");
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
  const { stdout } = await execute(executable, ["config", "--file", config, "--no-includes", "--null", "--name-only", "--list"], {
    cwd: bundled ? bin : dirname(import.meta.dirname), env: { ...env, GIT_DIR: "/dev/null" }, windowsHide: true,
  });
  if (stdout.split("\0").some(key => key && !allowedKey.test(key))) {
    throw new Error("Unsupported local Git config; use a plain repository without includes, filters or URL rewrites");
  }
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
    return execute(executable, [...args, "--template="], { cwd, env, windowsHide: true });
  }
  await checkRepository(dir, env, "local");
  return execute(executable, [`--git-dir=${dir}`, `--work-tree=${cwd}`, ...args],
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
    const countRes = await execute(
      executable,
      [`--git-dir=${mirror}`, "rev-list", "--count", "refs/heads/main"],
      { cwd: mirror, env, timeout: 4000, windowsHide: true },
    );
    const snapshotCount = Number.parseInt(countRes.stdout.trim(), 10);
    if (!Number.isInteger(snapshotCount) || snapshotCount < 0) return null;
    const filesRes = await execute(
      executable,
      [`--git-dir=${mirror}`, "ls-tree", "-r", "--name-only", "-z", "refs/heads/main"],
      { cwd: mirror, env, timeout: 4000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const noteFileCount = filesRes.stdout
      ? filesRes.stdout.split("\0").filter((p) => p && isDocumentPath(p)).length
      : 0;
    return { snapshotCount, noteFileCount };
  } catch {
    return null;
  }
}
