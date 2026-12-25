import { lstatSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export function readReleaseReceiptPath(dir: string) {
  const file = join(dir, "release.json");
  return lstatSync(file, { throwIfNoEntry: false }) ? file : join(dir, "preview.json");
}

export async function writeReleaseReceipt(dir: string, bytes: Uint8Array) {
  await writeFile(join(dir, "release.json"), bytes);
  if (basename(dirname(dir)) === "preview") await writeFile(join(dir, "preview.json"), bytes);
}

export function installLockPathForRoot(root: string) {
  return join(dirname(root), basename(root) === "preview" ? "preview.install.lock" : "managed.install.lock");
}

export function isLegacyManagedLauncher(dir: string, text: string, expected: string) {
  const old = expected.replace("# qbase-managed", "# qbase-preview");
  if (text === old) return true; // Older CLI installed by the current Pages script uses an absolute path.
  const root = join(homedir(), ".local/share/qbase/preview");
  const escaped = root.replace(/["$`\\]/g, "\\$&");
  return dirname(dir) === root && text === old.replace('dir="' + escaped + '/', 'dir="$HOME/.local/share/qbase/preview/');
}

export function forwarderForRoot(root: string, current: string) {
  return basename(root) === "preview"
    ? current.replace("# qbase-managed-forwarder", "# qbase-preview-forwarder").replace("qbase/managed/", "qbase/preview/")
    : current;
}

export function isLegacyForwarder(root: string, text: string, current: string) {
  if (basename(root) !== "preview") return false;
  const legacy = forwarderForRoot(root, current);
  const absolute = legacy.replace("$HOME/.local/share/qbase/preview", () => root.replace(/["$`\\]/g, "\\$&"));
  return text === legacy || text === absolute;
}
