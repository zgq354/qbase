import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { compareStrictSemver } from "@qbase/core/daemon-protocol";
import { digest, replaceFile } from "../distribution/distribution-io.js";
import { checkSkillPath } from "../distribution/archive.js";
import { onTrack } from "../distribution/manifest-v2.js";
import { inspectCopy, parseReceipt, receiptPath, type Bundle, type Receipt } from "../distribution/skill-bundle.js";
import { readSkillFile, SkillInstallError, SkillLocalChangesError, SkillTargetLinkedError } from "../distribution/skill-files.js";
import { resolveLocalDataHome } from "../vault/data-home.js";
import { rejectLinks } from "../vault/pinned-root.js";
import { withSqliteLock } from "../vault/sqlite-lock.js";

const entry = "SKILL.md";
// Outside both base64 (backups) and hex (new file digests). null means absent.
const directory = ":directory";
type Node = Buffer | typeof directory | undefined;
type Change = { path: string | null; before: string | null; after: string | null };
type Target = { dir: string; changes: Change[]; nonce?: string };
const hash = (node: Node) => node === directory ? directory : node ? digest(node) : null;
const location = (dir: string, path: string | null) => path === null ? receiptPath(dir) : join(dir, path);

function checkUpgrade(old: Receipt, next: Receipt) {
  if (old.channel !== next.channel || !old.skill_version || !onTrack(old.skill_version, old.channel)) return;
  if (!next.skill_version || !onTrack(next.skill_version, old.channel)) throw Error("Unknown Skill version");
  const order = compareStrictSemver(old.skill_version, next.skill_version);
  if (order === 1 || (order === 0 && old.manifest_sha256 !== next.manifest_sha256 && !(old.site && !next.site && old.entry_sha256 === next.entry_sha256)))
    throw Error("Refusing Skill downgrade or same-version replacement");
}

function folders(files: Iterable<string>) {
  const result = new Set<string>();
  for (const path of files) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) result.add(path.slice(0, i));
  }
  return result;
}

async function inspect(file: string): Promise<Node> {
  try {
    await rejectLinks(file);
    if ((await lstat(file)).isDirectory()) return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Keep readSkillFile's typed errors for linked or non-regular files.
  }
  return readSkillFile(file, 2 ** 23);
}

async function prepare(dir: string, bundle: Bundle | undefined, force: boolean) {
  const raw = await readSkillFile(receiptPath(dir)).catch(error => {
    if (error instanceof SkillTargetLinkedError)
      throw new SkillTargetLinkedError(`Skill receipt path contains a symbolic link: ${receiptPath(dir)}`);
    throw error;
  });
  const old = raw && parseReceipt(raw);
  if (old && typeof old !== "string" && bundle) checkUpgrade(old, bundle.receipt);
  const owned = new Map<string, string>();
  if (typeof old === "string") owned.set(entry, old);
  else for (const file of old?.files ?? []) owned.set(file.path, file.sha256);
  const next = bundle?.contents ?? new Map<string, Buffer>();
  const oldDirs = folders(owned.keys());
  const newDirs = folders(next.keys());
  const collapsing = [...next.keys()].filter(path => oldDirs.has(path));
  const removedDirs = [...oldDirs].filter(path => collapsing.some(root => path === root || path.startsWith(root + "/")));
  const paths = new Set([entry, ...owned.keys(), ...next.keys(), ...removedDirs, ...newDirs]);
  const changes: Change[] = [];
  let present = false;
  function record(path: string | null, before: Node, after: Node) {
    if (hash(before) !== hash(after))
      changes.push({ path, before: before === directory ? directory : before?.toString("base64") ?? null, after: hash(after) });
  }
  // Owned leaves are checked first. Only an authenticated, retiring file can
  // make its future children logically absent despite ENOTDIR on disk.
  const expanding: string[] = [];
  for (const path of paths) {
    const file = join(dir, path);
    const bytes = expanding.some(root => path.startsWith(root + "/")) ? undefined : await inspect(file);
    if (bytes === directory) {
      if (path === entry) throw new SkillInstallError("BAD_REQUEST", "Expected a regular Skill file");
      if (newDirs.has(path) && !owned.has(path)) continue;
      if (!removedDirs.includes(path)) throw new SkillLocalChangesError(file);
      for (const name of await readdir(file)) {
        const child = path + "/" + name;
        if (!owned.has(child) && !oldDirs.has(child)) throw new SkillLocalChangesError(join(file, name));
      }
    } else if (bytes) {
      present = true;
      if (path === entry && typeof old === "string" && bundle) {
        const version = /^---\r?\n([\s\S]*?)\n---/.exec(bytes.toString())?.[1]?.match(/^version:[ \t]+(\S+)/m)?.[1];
        const next = bundle.receipt;
        if (version && onTrack(version, next.channel) && (!next.skill_version || !onTrack(next.skill_version, next.channel) ||
            compareStrictSemver(version, next.skill_version) === 1)) throw Error("Refusing legacy Skill downgrade");
      }
      if (!owned.has(path) || (!force && digest(bytes) !== owned.get(path))) throw new SkillLocalChangesError(file);
      if (newDirs.has(path)) expanding.push(path);
    } else if (path === entry && typeof old === "string" && bundle) throw new SkillLocalChangesError(file);
    record(path, bytes, newDirs.has(path) ? directory : next.get(path));
  }
  record(null, raw, bundle && Buffer.from(JSON.stringify(bundle.receipt)));
  const status = bundle ? changes.length ? "Installed" : "Already current" : present ? "Uninstalled" : "Not installed";
  return { dir, changes, nonce: randomUUID(), message: `${status}: ${join(dir, entry)}` };
}

// Forward and reverse replay share the same ordering. Remove children before
// parents, then create parents before children. File replacements stay atomic.
async function applyTarget({ dir, changes, nonce }: Target, bundle: Bundle | undefined, undo: boolean) {
  if (resolve(dir) !== dir || basename(dir) !== "qbase-vault") throw Error("Invalid Skill transaction");
  const steps = changes.map(({ path, before, after }) => {
    if (path !== null) checkSkillPath(path);
    const file = location(dir, path);
    const previous = before === directory ? directory : before === null ? undefined : Buffer.from(before, "base64");
    const from = undo ? after : hash(previous);
    const to = undo ? hash(previous) : after;
    const bytes = undo ? previous : path === null ? bundle && Buffer.from(JSON.stringify(bundle.receipt)) : bundle?.contents.get(path);
    return { path, file, from, to, bytes, depth: path === null ? Infinity : path.split("/").length };
  });
  // One scratch file per target, outside any subtree that may need to
  // collapse. Old journals have no nonce. Never infer ownership by globbing.
  if (nonce !== undefined && !/^[a-f0-9-]{36}$/.test(nonce)) throw Error("Invalid Skill transaction nonce");
  const scratch = nonce && join(dir, `.qbase-${nonce}.tmp`);
  if (undo && scratch) {
    const pending = await readSkillFile(scratch, 2 ** 23);
    if (pending) {
      const sha = digest(pending);
      if (!steps.some(step => step.path && (step.from === sha || step.to === sha)))
        throw new SkillLocalChangesError(scratch);
      await unlink(scratch);
    }
  }
  const writes = [];
  for (const step of steps.sort((a, b) => b.depth - a.depth)) {
    const { file, from, to } = step;
    // New leaves are checked when written, after any parent file has retired.
    if (from === null && !undo) {
      writes.push(step);
      continue;
    }
    const current = await inspect(file).catch(error => {
      // An interrupted expansion may still have the original parent file.
      if (undo && (to === null || from === null) && error.code === "ENOTDIR" &&
          steps.some(parent => (parent.from === directory || parent.to === directory) && step.path?.startsWith(parent.path + "/")))
        return undefined;
      throw error;
    });
    if (undo && hash(current) === to) continue;
    const switching = from !== null && to !== null && (from === directory || to === directory);
    // Crashes between removing one kind and creating the other leave an empty slot.
    if (hash(current) !== from && !(undo && switching && !current)) throw new SkillLocalChangesError(file);
    if (current && (to === null || switching)) {
      await rejectLinks(file);
      if (current === directory) await rmdir(file);
      else await unlink(file);
    }
    if (to !== null) writes.push(step);
  }
  for (const { path, file, from, to, bytes } of writes.sort((a, b) => a.depth - b.depth)) {
    await rejectLinks(file);
    await mkdir(dirname(file), { recursive: true });
    if (to === directory) {
      await mkdir(file);
    } else {
      const current = await readSkillFile(file, 2 ** 23);
      if (hash(current) !== (from === directory ? null : from) || !Buffer.isBuffer(bytes) || hash(bytes) !== to)
        throw new SkillLocalChangesError(file);
      await replaceFile(file, bytes, path === null ? undefined : scratch);
    }
  }
}

async function rollback(targets: Target[]) {
  for (const target of targets.toReversed()) await applyTarget(target, undefined, true);
}

async function withLocks<T>(root: string, dirs: string[], fn: () => Promise<T>): Promise<T> {
  const [dir, ...rest] = dirs;
  if (!dir) return fn();
  const lock = join(root, digest(dir) + ".sqlite");
  await rejectLinks(lock);
  return withSqliteLock(lock, () => withLocks(root, rest, fn));
}

async function cleanEmpty(dir: string, changes: Change[]) {
  const parents = new Set([dir]);
  for (const { path, after } of changes) {
    if (!path || after || changes.some(c => c.before === directory && c.after && path.startsWith(c.path + "/"))) continue;
    for (let parent = dirname(join(dir, path)); parent !== dir; parent = dirname(parent)) parents.add(parent);
  }
  for (const parent of [...parents].sort().reverse()) {
    await rejectLinks(parent);
    await rmdir(parent).catch(error => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
  }
}

export async function transactSkills(skillsDirs: string[], bundle?: Bundle, force = false, updateOnly = false) {
  const dirs = [...new Set(skillsDirs.map(dir => resolve(dir, "qbase-vault")))].sort();
  const root = join(resolveLocalDataHome(), "runtime", "skill-transactions");
  const guard = join(root, "writer.sqlite");
  const journal = join(root, "pending.json");
  await rejectLinks(guard);
  await mkdir(root, { recursive: true, mode: 0o700 });
  // A single coordinator lets a retry with a smaller target set restore the entire group.
  return withSqliteLock(guard, async () => {
    const pending = await readSkillFile(journal, 128 * 2 ** 20);
    if (pending) {
      const { targets, checksum } = JSON.parse(pending.toString());
      if (digest(JSON.stringify(targets)) !== checksum) throw Error("Corrupt Skill transaction");
      await withLocks(root, targets.map((t: Target) => t.dir), () => rollback(targets));
      await unlink(journal);
    }
    return withLocks(root, dirs, async () => {
      if (updateOnly) {
        // A concurrent uninstall or edit between discovery and staging must win.
        const copies = await Promise.all(dirs.map(inspectCopy));
        if (!copies.some(c => c.present) || copies.some(c => c.damaged || (c.present && !c.managed)))
          throw new SkillLocalChangesError(dirs[0]!);
      }
      const targets = [];
      for (const dir of dirs) targets.push(await prepare(dir, bundle, force));
      const payload = JSON.stringify({ targets, checksum: digest(JSON.stringify(targets)), next: bundle?.receipt });
      if (Buffer.byteLength(payload) > 128 * 2 ** 20) throw Error("Oversized Skill transaction");
      await replaceFile(journal, payload);
      try {
        for (const target of targets) {
          const { dir, changes } = target;
          await applyTarget(target, bundle, false);
          if (changes.some(change => !change.after)) await cleanEmpty(dir, changes);
        }
        await unlink(journal);
      } catch (error) {
        await rollback(targets);
        await unlink(journal);
        throw error;
      }
      return targets.map(target => target.message).join("\n");
    });
  });
}
