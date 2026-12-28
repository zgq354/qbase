import { lstatSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonicalPath } from "./canonical-path.js";

function legacyRoot(root: string) {
  const name = basename(canonicalPath(root));
  return (process.platform === "win32" ? name.toLowerCase() : name) === "preview";
}

export function isLegacyPreviewRoot(root: string) {
  return legacyRoot(root);
}

export function targetLauncher(current: string, managedLayout: boolean) {
  return managedLayout ? current : current.replace("# qbase-managed", "# qbase-preview");
}

export function readReleaseReceiptPath(dir: string) {
  const file = join(dir, "release.json");
  return lstatSync(file, { throwIfNoEntry: false }) ? file : join(dir, "preview.json");
}

export function releaseReceiptNames() {
  return ["release.json", "preview.json"] as const;
}

export function otherReleaseReceiptPath(dir: string, selected: string) {
  return join(dir, basename(selected) === "release.json" ? "preview.json" : "release.json");
}

export async function writeReleaseReceipt(dir: string, bytes: Uint8Array, managedLayout = true) {
  await writeFile(join(dir, "release.json"), bytes);
  if (!managedLayout || legacyRoot(dirname(dir))) await writeFile(join(dir, "preview.json"), bytes);
}

// A downgraded updater validates the source receipt before it can roll back.
// Never replace an existing file or follow a link at the compatibility path.
export async function prepareRollbackReceipt(dir: string) {
  const current = join(dir, "release.json");
  if (!lstatSync(current, { throwIfNoEntry: false })) return;
  const legacy = join(dir, "preview.json");
  const info = lstatSync(legacy, { throwIfNoEntry: false });
  const bytes = await readFile(current);
  if (!info) {
    await writeFile(legacy, bytes, { flag: "wx", flush: true });
  } else if (!info.isFile() || info.size !== bytes.length || !(await readFile(legacy)).equals(bytes)) {
    throw Error("Conflicting rollback receipt");
  }
}

export function installLockPathForRoot(root: string) {
  return join(dirname(root), legacyRoot(root) ? "preview.install.lock" : "managed.install.lock");
}

export function isLegacyManagedLauncher(dir: string, text: string, expected: string) {
  const old = targetLauncher(expected, false);
  if (text === old) return true; // Older CLI installed by the current Pages script uses an absolute path.
  const root = canonicalPath(join(homedir(), ".local/share/qbase/preview"));
  const escaped = dirname(dir).replace(/["$`\\]/g, "\\$&");
  return canonicalPath(dirname(dir)) === root && text === old.replace('dir="' + escaped + '/', 'dir="$HOME/.local/share/qbase/preview/');
}

export function forwarderForRoot(root: string, current: string) {
  return legacyRoot(root)
    ? current.replace("# qbase-managed-forwarder", "# qbase-preview-forwarder").replace("qbase/managed/", "qbase/preview/")
    : current;
}

export function isLegacyForwarder(root: string, text: string, current: string) {
  if (!legacyRoot(root)) return false;
  const legacy = forwarderForRoot(root, current);
  const absolute = legacy.replace("$HOME/.local/share/qbase/preview", () => root.replace(/["$`\\]/g, "\\$&"));
  const homeRoot = join(homedir(), ".local/share/qbase/preview");
  const homeAbsolute = legacy.replace("$HOME/.local/share/qbase/preview", () => homeRoot.replace(/["$`\\]/g, "\\$&"));
  return text === legacy || text === absolute ||
    (canonicalPath(root) === canonicalPath(homeRoot) && text === homeAbsolute);
}
