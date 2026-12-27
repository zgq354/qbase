import { randomUUID } from "node:crypto";
import { lstat, mkdir, readlink, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { rejectLinks } from "../vault/pinned-root.js";

const validHash = (hash: string) => /^[a-f0-9]{64}$/.test(hash);
export function runtimePartDir(root: string, part: "node" | "git", hash: string): string {
  if (!validHash(hash)) throw Error("Invalid runtime hash");
  return join(root, "runtime", `${part}.${hash}`);
}

async function plain(path: string, dir: boolean): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return !!info && (dir ? info.isDirectory() : info.isFile());
}

async function safeTree(dir: string, allowedLinks = new Set<string>()): Promise<boolean> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      if (!allowedLinks.has(path) || await readlink(path) !== "git") return false;
    } else if (info.isDirectory()) {
      if (!await safeTree(path, allowedLinks)) return false;
    } else if (!info.isFile()) return false;
  }
  return true;
}

async function verifyDir(dir: string, part: "node" | "git"): Promise<boolean> {
  try {
    if (!await plain(dir, true)) return false;
    const base = part === "node"
      ? process.platform === "win32" ? dir : join(dir, "bin")
      : join(dir, "git", "bin");
    const executable = join(base, part === "node" ? process.platform === "win32" ? "node.exe" : "node" : process.platform === "win32" ? "git.exe" : "git");
    if (!await plain(executable, false)) return false;
    if (process.platform !== "win32") {
      const info = await lstat(executable);
      if ((info.mode & 0o111) === 0) return false;
    }
    if (part === "node") return await plain(join(dir, "node.LICENSE"), false) && safeTree(dir);
    if (process.platform === "win32") {
      if (!await plain(join(dir, "git", "LICENSE.txt"), false)) return false;
      for (const dll of ["libiconv-2.dll", "libintl-8.dll", "libpcre2-8-0.dll", "libz-1.dll"]) {
        if (!await plain(join(base, dll), false)) return false;
      }
      return safeTree(dir);
    }
    if (!await plain(join(dir, "git", "COPYING"), false)) return false;
    for (const helper of ["git-upload-pack", "git-receive-pack"]) {
      const link = await lstat(join(base, helper));
      if (!link.isSymbolicLink()) return false;
      if (await readlink(join(base, helper)) !== "git") return false;
    }
    return safeTree(dir, new Set([join(base, "git-upload-pack"), join(base, "git-receive-pack")]));
  } catch { return false; }
}

export async function verifyRuntimePart(root: string, part: "node" | "git", hash: string): Promise<boolean> {
  if (!validHash(hash)) return false;
  const runtime = join(root, "runtime");
  try {
    await rejectLinks(runtime);
    if (!await plain(runtime, true)) return false;
    return verifyDir(runtimePartDir(root, part, hash), part);
  } catch { return false; }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !["EBUSY", "EPERM", "EACCES"].includes(code) || attempt >= 8) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(50 * attempt, 400)));
    }
  }
}

export async function publishSharedRuntime(
  root: string,
  part: "node" | "git",
  hash: string,
  tmpDir: string,
): Promise<{ dir: string; reused: boolean }> {
  const dir = runtimePartDir(root, part, hash);
  const runtime = join(root, "runtime");
  if (dirname(tmpDir) !== runtime) throw Error("Invalid runtime staging path");
  await rejectLinks(runtime);
  if (!await plain(runtime, true) || !await verifyDir(tmpDir, part)) throw Error("Invalid staged runtime");
  const targetInfo = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (targetInfo) {
    if (await verifyRuntimePart(root, part, hash)) return { dir, reused: true };
    throw Error("Invalid shared runtime target");
  }
  try { await renameWithRetry(tmpDir, dir); }
  catch (error) {
    if (await verifyRuntimePart(root, part, hash)) return { dir, reused: true };
    throw error;
  }
  return { dir, reused: false };
}

export async function ensureSharedRuntime(
  root: string,
  part: "node" | "git",
  hash: string,
  populate: (tmpDir: string) => Promise<void>,
): Promise<{ dir: string; reused: boolean }> {
  const dir = runtimePartDir(root, part, hash);
  if (await verifyRuntimePart(root, part, hash)) return { dir, reused: true };
  const runtime = join(root, "runtime");
  await rejectLinks(runtime);
  await mkdir(runtime, { recursive: true });
  const tmpDir = join(runtime, `.tmp-${part}.${hash}.${randomUUID().slice(0, 8)}`);
  await mkdir(tmpDir);
  try {
    await populate(tmpDir);
    return await publishSharedRuntime(root, part, hash, tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
