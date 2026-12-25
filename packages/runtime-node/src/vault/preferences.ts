import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePreferences, type UserPreferences, type UserPreferencesPatch } from "@qbase/core/daemon-protocol";
import { resolveLocalDataHome } from "./backup.js";

const defaults: UserPreferences = { theme: "system", preferredAiLauncher: null };
const limit = 64 * 1024;

export function decodePreferencesPatch(input: Record<string, unknown>): UserPreferencesPatch {
  const keys = Object.keys(input);
  if (!keys.length || keys.some(key => key !== "theme" && key !== "preferredAiLauncher"))
    throw Error("Invalid preference fields");
  decodePreferences({ ...defaults, ...input });
  return input;
}

async function load(home: string, writing: boolean): Promise<UserPreferences> {
  const path = join(home, "preferences.json");
  let raw;
  try {
    if (!(await lstat(home)).isDirectory()) throw Error("Unsafe preferences directory");
    const info = await lstat(path);
    if (!info.isFile() || info.size > limit) throw Error("Unsafe preferences file");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const current = await file.stat();
      if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev)
        throw Error("Preferences file changed");
      const bytes = Buffer.alloc(limit + 1);
      let size = 0;
      while (size <= limit) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > limit) throw Error("Preferences too large");
      raw = bytes.subarray(0, size);
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    throw error;
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return { ...defaults };
  }
  if (writing && data?.schema_version > 1) throw Error("Newer preferences schema version");
  if (data?.schema_version !== 1) return { ...defaults };
  try {
    return decodePreferences({ ...defaults, ...data });
  } catch {
    return { ...defaults };
  }
}

export function readPreferences(home = resolveLocalDataHome()) {
  return load(home, false);
}

let queue = Promise.resolve();
export function writePreferences(patch: UserPreferencesPatch, home = resolveLocalDataHome()) {
  const task = queue.then(async () => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const changes = decodePreferencesPatch(patch);
    const next = decodePreferences({ ...await load(home, true), ...changes });
    const tmp = join(home, ".preferences-" + randomUUID());
    try {
      await writeFile(tmp, JSON.stringify({ schema_version: 1, ...next }, null, 2) + "\n",
        { mode: 0o600, flag: "wx", flush: true });
      await rename(tmp, join(home, "preferences.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(tmp).catch(() => {});
      throw error;
    }
    return next;
  });
  queue = task.then(() => {}, () => {});
  return task;
}
