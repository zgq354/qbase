// Remove once all managed installations run shared_runtime_v1 (post-0.1.0-beta.1). Windows portable embedded layout stays permanent in vault/git.ts.
import { existsSync } from "node:fs";
import { cp, lstat, readFile, readdir, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { targetLauncher } from "./legacy-preview-compat.js";
import { runtimePartDir, verifyRuntimePart } from "./shared-runtime.js";

export function embeddedManagedLauncher(dir: string, managedLayout = true): string {
  const name = basename(dir);
  if (process.platform === "win32") {
    return targetLauncher(`@"%~dp0..\\${name}\\node.exe" "%~dp0..\\${name}\\cli.mjs" %*\r\n`, managedLayout);
  }
  const quoted = dir.startsWith("$HOME/") ? dir : dir.replace(/["$`\\]/g, "\\$&");
  return targetLauncher(`#!/bin/sh\n# qbase-managed\ndir="${quoted}"\nexec "$dir/bin/node" "$dir/cli.mjs" "$@"\n`, managedLayout);
}

export function isEmbeddedManagedLauncher(text: string, dir: string): boolean {
  return text === embeddedManagedLauncher(dir) || text === embeddedManagedLauncher(dir, false);
}

export function embeddedManagedNodePath(dir: string): string {
  return join(dir, process.platform === "win32" ? "node.exe" : "bin/node");
}

export async function moveStagedNodeToEmbeddedRelease(tmpDir: string, stageDir: string): Promise<void> {
  for (const name of await readdir(tmpDir)) await rename(join(tmpDir, name), join(stageDir, name));
}

export function shouldOmitPreviousLauncher(managedLayout: boolean, sharedRuntime: boolean): boolean {
  return !managedLayout || !sharedRuntime;
}

export function hasEmbeddedManagedNode(dir: string): boolean {
  return existsSync(embeddedManagedNodePath(dir));
}

export async function prepareEmbeddedRollback(
  installDir: string,
  managedRoot: string,
  nodeHash: string,
  gitHash: string,
): Promise<void> {
  const receiptPath = join(installDir, "release.json");
  const receiptInfo = await lstat(receiptPath);
  if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink() || receiptInfo.size > 65536) {
    throw Error("Invalid rollback release receipt");
  }
  const receipt = JSON.parse((await readFile(receiptPath, "utf8")).replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const platform = `${process.platform}-${process.arch}`;
  const fromNodeHash = receipt[`${platform}-node`];
  const fromGitHash = receipt[`${platform}-git`];
  if (fromNodeHash !== nodeHash || fromGitHash !== gitHash ||
      typeof fromNodeHash !== "string" || !/^[a-f0-9]{64}$/.test(fromNodeHash) ||
      typeof fromGitHash !== "string" || !/^[a-f0-9]{64}$/.test(fromGitHash)) {
    throw Error("Invalid rollback runtime hashes");
  }
  if (!await verifyRuntimePart(managedRoot, "node", fromNodeHash) ||
      !await verifyRuntimePart(managedRoot, "git", fromGitHash)) {
    throw Error("Missing verified rollback runtime");
  }
  const copyOptions = { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true } as const;
  await cp(runtimePartDir(managedRoot, "node", fromNodeHash), installDir, copyOptions);
  await cp(runtimePartDir(managedRoot, "git", fromGitHash), installDir, copyOptions);
}
