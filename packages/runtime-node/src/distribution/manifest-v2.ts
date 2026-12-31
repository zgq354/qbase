import { parseStrictSemver } from "@qbase/core/daemon-protocol";
import { isAllowedGuiDownloadUrl, parseReleaseNotes } from "@qbase/core/daemon-protocol";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveInstallIdentity } from "./install-identity.js";
import { UiBundle } from "./ui-bundle.js";

export const origin = "https://dl-qbase.zgq.me";
export function checksum(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw Error("Invalid component SHA-256");
  return value;
}
export function label(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw Error("Invalid release label");
  return value;
}
export function component(module: string, ref: any, format: string) {
  const sha256 = checksum(ref.sha256);
  const path = `blobs/${module}/${sha256.slice(0, 2)}/${sha256}.${format}`;
  if (
    ref.path !== path ||
    ref.format !== format ||
    !Number.isSafeInteger(ref.size) ||
    ref.size <= 0 ||
    ref.size > (module === "ui" ? 34 : 96) * 1024 ** 2
  )
    throw Error("Invalid component reference");
  return { path, sha256, size: Number(ref.size) };
}
const modules = ["node", "git", "cli"] as const;
export function project(manifest: any, channel: string, platform: string) {
  if (manifest.schema_version !== 2 || manifest.channel !== channel) throw Error("Invalid v2 channel manifest");
  const version = label(manifest.version);
  const release_plan_id = label(manifest.release_plan_id);
  label(manifest.published_at);
  const { ui, platforms } = manifest.components;
  const archive = component("ui", ui, "tar.gz");
  const target = platforms[platform];
  const refs = {} as Record<(typeof modules)[number], ReturnType<typeof component>>;
  const v1Receipt: Record<string, string | number> = { schema_version: 1, channel, version };
  const receipt: Record<string, string | number> = {
    schema_version: 2,
    channel,
    version,
    release_plan_id,
    ui_version: label(ui.ui_version),
    ui_manifest_sha256: checksum(ui.ui_manifest_sha256),
    ui_archive_sha256: archive.sha256,
  };
  for (const part of modules) {
    refs[part] = component(part, target[part], platform.startsWith("win32") ? "zip" : "tar.gz");
    v1Receipt[platform + "-" + part] = receipt[part] = refs[part].sha256;
  }
  let hasGui = false;
  let hasAutoGui = false;
  let gui: { version: string; delivery?: "auto" | "manual"; downloadUrl?: string; releaseNotes?: ReturnType<typeof parseReleaseNotes> } | undefined;
  if (target.gui !== undefined && target.gui !== null) {
    if (typeof target.gui !== "object" || Array.isArray(target.gui)) {
      throw Error("Invalid GUI component reference");
    }
    label(target.gui.gui_version);
    component("gui", target.gui, "zip");
    hasGui = true;
    hasAutoGui = true;
    const guiReleaseNotes = parseReleaseNotes(target.gui.release_notes);
    gui = { version: target.gui.gui_version, ...(guiReleaseNotes && { releaseNotes: guiReleaseNotes }) };
  } else if (target.gui_installer !== undefined && target.gui_installer !== null) {
    const installer = target.gui_installer;
    if (platform !== "win32-x64" || typeof installer !== "object" || Array.isArray(installer)) throw Error("Invalid GUI installer reference");
    label(installer.gui_version);
    checksum(installer.sha256);
    if (installer.format !== "exe" || !Number.isSafeInteger(installer.size) || installer.size <= 0 || installer.size > 96 * 1024 ** 2 ||
        typeof installer.path !== "string" || !installer.path.startsWith(`installers/${channel}/`) || installer.path.includes("..") ||
        !/^installers\/(?:canary|beta|stable)\/win32-x64\/qbase-setup-[A-Za-z0-9._-]+\.exe$/.test(installer.path) ||
        installer.url !== `${origin}/${installer.path}` || !isAllowedGuiDownloadUrl(installer.url)) throw Error("Invalid GUI installer reference");
    hasGui = true;
    const guiReleaseNotes = parseReleaseNotes(installer.release_notes);
    gui = { version: installer.gui_version, delivery: "manual", downloadUrl: installer.url, ...(guiReleaseNotes && { releaseNotes: guiReleaseNotes }) };
  }
  const releaseNotes = parseReleaseNotes(manifest.release_notes);
  return { skill: projectSkill(manifest.components, channel), v1Receipt, receipt, refs, archive, hasGui, hasAutoGui,
    ...(gui && { gui }),
    ...(releaseNotes && { releaseNotes }) };
}
export function validateReceipt(receipt: any, installed: any, platform: string) {
  if (
    receipt.schema_version !== 2 ||
    receipt.channel !== installed.channel ||
    receipt.version !== installed.version ||
    modules.some((part) => checksum(receipt[part]) !== installed[platform + "-" + part])
  )
    throw Error("Conflicting v2 receipt");
  label(receipt.release_plan_id);
  label(receipt.ui_version);
  checksum(receipt.ui_manifest_sha256);
  checksum(receipt.ui_archive_sha256);
}
export async function fullUi(dir: string, expected: any) {
  const ui = new UiBundle(resolveInstallIdentity(dir));
  if (ui.capability.ui_mode !== "full" || ui.capability.ui_version !== expected.ui_version) return false;
  const bytes = await readFile(join(dir, "ui/ui-manifest.json"));
  return createHash("sha256").update(bytes).digest("hex") === expected.ui_manifest_sha256 && ui.check();
}

export function onTrack(version: string, channel: string) {
  const pre = parseStrictSemver(version)?.prerelease;
  return !!pre && (channel === "stable" ? !pre.length :
    (channel === "beta" || channel === "canary") && pre.length === 2 && pre[0] === channel &&
    typeof pre[1] === "bigint" && pre[1] > 0n);
}

export interface SkillRef {
  summary?: string;
  path: string;
  sha256: string;
  size: number;
  manifest_sha256: string;
  entry_sha256: string;
  skill_version: string;
  min_cli_version: string;
  requires_capabilities?: string[];
}

// undefined permits transition fallback. null explicitly forbids it.
function projectSkill(components: any, channel: string): SkillRef | null | undefined {
  if (!Object.hasOwn(components, "skill")) return undefined;
  try {
    const ref = components.skill;
    component("skill", ref, "tar.gz");
    checksum(ref.entry_sha256);
    checksum(ref.manifest_sha256);
    if (ref.name !== "qbase-vault" || ref.protocol !== "qbase/v0" || ref.size > 2 ** 21 ||
        !onTrack(ref.skill_version, channel) || !onTrack(ref.min_cli_version, channel)) return null;
    const { summary, requires_capabilities: caps } = ref;
    if (summary !== undefined && (typeof summary !== "string" || !summary.trim() || [...summary].length > 280 ||
        /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u.test(summary))) return null;
    if (caps !== undefined && (!Array.isArray(caps) || !caps.every(id =>
      typeof id === "string" && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(id)))) return null;
    return ref;
  } catch {
    return null;
  }
}
