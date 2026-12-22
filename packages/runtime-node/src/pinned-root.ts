import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, realpath } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";

export const pinnedRoot = new AsyncLocalStorage<string>();

export class LinkedPathError extends Error {
  readonly code = "LINKED_PATH" as const;
  constructor(message = "Linked vault path") {
    super(message);
    this.name = "LinkedPathError";
  }
}

// Check existing ancestors even when the leaf is still to be created.
export async function rejectLinks(path: string) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(sep)) {
    if (!segment) continue;
    current = join(current, segment);
    const item = await lstat(current).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!item) return;
    if (item.isSymbolicLink()) throw new LinkedPathError("Linked vault path");
  }
}

export async function checkDerived(root: string, relative: string) {
  if (!relative || relative.split(/[\\/]/).some((s) => !s || s === "." || s === ".." || s.includes(":")))
    throw Error("Unsafe derived path");
  await rejectLinks(join(root, relative));
}

export async function verifyRoot(root: string) {
  if ((await realpath(root)) !== root) throw Error("Root changed");
  for (const file of [
    ".qbase/config.yaml",
    ".qbase/data/assets/index.yaml",
    ".qbase/local/backup.yaml",
    ".git",
    ".qbase/local/write.lock.sqlite",
    ".qbase/local/write.lock.info.json",
  ])
    await checkDerived(root, file);
}
