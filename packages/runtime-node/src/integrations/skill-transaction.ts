import { mkdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { compareStrictSemver } from "@qbase/core/daemon-protocol";
import { digest, replaceFile } from "../distribution/distribution-io.js";
import { checkSkillPath } from "../distribution/archive.js";
import { onTrack } from "../distribution/manifest-v2.js";
import { parseReceipt, receiptPath, type Bundle, type Receipt } from "../distribution/skill-bundle.js";
import { readSkillFile, SkillLocalChangesError, SkillTargetLinkedError } from "../distribution/skill-files.js";
import { resolveLocalDataHome } from "../vault/data-home.js";
import { rejectLinks } from "../vault/pinned-root.js";
import { withSqliteLock } from "../vault/sqlite-lock.js";

const entry = "SKILL.md";
type Change = { path: string | null; before: string | null; after: string | null };
type Target = { dir: string; changes: Change[] };
const hash = (bytes?: Buffer) => bytes ? digest(bytes) : null;
const location = (dir: string, path: string | null) => path === null ? receiptPath(dir) : join(dir, path);

function checkUpgrade(old: Receipt, next: Receipt) {
  if (old.channel !== next.channel || !old.skill_version || !onTrack(old.skill_version, old.channel)) return;
  if (!next.skill_version || !onTrack(next.skill_version, old.channel)) throw Error("Unknown Skill version");
  const order = compareStrictSemver(old.skill_version, next.skill_version);
  if (order === 1 || (order === 0 && old.manifest_sha256 !== next.manifest_sha256 && !(old.site && !next.site && old.entry_sha256 === next.entry_sha256)))
    throw Error("Refusing Skill downgrade or same-version replacement");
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
  const paths = new Set([entry, ...owned.keys(), ...(bundle?.contents.keys() ?? [])]);
  const changes: Change[] = [];
  let present = false;
  function record(path: string | null, before?: Buffer, after?: Buffer) {
    if (hash(before) !== hash(after))
      changes.push({ path, before: before?.toString("base64") ?? null, after: hash(after) });
  }
  for (const path of paths) {
    const file = join(dir, path);
    const bytes = await readSkillFile(file, 2 ** 23);
    if (bytes) {
      present = true;
      if (path === entry && typeof old === "string" && bundle) {
        const version = /^---\r?\n([\s\S]*?)\n---/.exec(bytes.toString())?.[1]?.match(/^version:[ \t]+(\S+)/m)?.[1];
        const next = bundle.receipt;
        if (version && onTrack(version, next.channel) && (!next.skill_version || !onTrack(next.skill_version, next.channel) ||
            compareStrictSemver(version, next.skill_version) === 1)) throw Error("Refusing legacy Skill downgrade");
      }
      if (!owned.has(path) || (!force && digest(bytes) !== owned.get(path))) throw new SkillLocalChangesError(file);
    } else if (path === entry && typeof old === "string" && bundle) throw new SkillLocalChangesError(file);
    record(path, bytes, bundle?.contents.get(path));
  }
  record(null, raw, bundle && Buffer.from(JSON.stringify(bundle.receipt)));
  const status = bundle ? changes.length ? "Installed" : "Already current" : present ? "Uninstalled" : "Not installed";
  return { dir, changes, message: `${status}: ${join(dir, entry)}` };
}

async function apply(file: string, bytes?: Buffer) {
  if (bytes) {
    await mkdir(dirname(file), { recursive: true });
    await rejectLinks(file);
    await replaceFile(file, bytes);
  } else {
    await rejectLinks(file);
    await unlink(file);
  }
}

// Rollback is idempotent. A third value is never assumed to be ours.
async function rollback(targets: Target[]) {
  for (const { dir, changes } of targets.toReversed()) {
    if (resolve(dir) !== dir || basename(dir) !== "qbase-vault") throw Error("Invalid Skill transaction");
    for (const { path, before, after } of changes.toReversed()) {
      if (path !== null) checkSkillPath(path);
      const file = location(dir, path);
      const current = hash(await readSkillFile(file, 2 ** 23));
      const previous = before === null ? undefined : Buffer.from(before, "base64");
      if (current === hash(previous)) continue;
      if (current !== after) throw new SkillLocalChangesError(file);
      await apply(file, previous);
    }
  }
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
    if (!path || after) continue;
    for (let parent = dirname(join(dir, path)); parent !== dir; parent = dirname(parent)) parents.add(parent);
  }
  for (const parent of [...parents].sort().reverse()) {
    await rejectLinks(parent);
    await rmdir(parent).catch(error => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
  }
}

export async function transactSkills(skillsDirs: string[], bundle?: Bundle, force = false) {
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
      const targets = [];
      for (const dir of dirs) targets.push(await prepare(dir, bundle, force));
      const payload = JSON.stringify({ targets, checksum: digest(JSON.stringify(targets)), next: bundle?.receipt });
      if (Buffer.byteLength(payload) > 128 * 2 ** 20) throw Error("Oversized Skill transaction");
      await replaceFile(journal, payload);
      try {
        for (const { dir, changes } of targets) {
          for (const { path, before } of changes) {
            const file = location(dir, path);
            const current = await readSkillFile(file, 2 ** 23);
            if ((current?.toString("base64") ?? null) !== before) throw new SkillLocalChangesError(file);
            await apply(file, path === null ? bundle && Buffer.from(JSON.stringify(bundle.receipt)) : bundle?.contents.get(path));
          }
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
