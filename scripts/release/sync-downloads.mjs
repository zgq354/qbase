import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateGuiInstallerRef } from "./release.mjs";
import { validateDownloads } from "./downloads-schema.mjs";

export const DEFAULT_MANIFEST_URL = "https://dl-qbase.zgq.me/channels/v2/beta.json";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const versionPattern = /^\d+\.\d+\.\d+-beta\.[1-9]\d*$/;

export function parseSyncDownloadsArgs(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--check" || arg === "--sync-site") {
      if (values.has(arg)) throw new Error(`Duplicate argument: ${arg}`);
      values.set(arg, true);
    } else if (["--manifest", "--manifest-url", "--version", "--published-at", "--out-downloads", "--out-checksums"].includes(arg)) {
      if (values.has(arg) || !args[i + 1]?.trim() || args[i + 1].startsWith("--")) throw new Error(`Invalid or duplicate argument: ${arg}`);
      values.set(arg, args[++i]);
    } else throw new Error(`Invalid argument: ${arg}`);
  }
  if (values.has("--manifest") && values.has("--manifest-url")) throw new Error("--manifest and --manifest-url are mutually exclusive");
  if (values.has("--check") && values.has("--sync-site")) throw new Error("--check cannot be combined with --sync-site");
  return {
    manifestPath: values.get("--manifest"),
    manifestUrl: values.get("--manifest-url") ?? (!values.has("--manifest") ? DEFAULT_MANIFEST_URL : undefined),
    version: values.get("--version"),
    publishedAt: values.get("--published-at"),
    outDownloads: values.get("--out-downloads") ?? "docs/releases/downloads.json",
    outChecksums: values.get("--out-checksums"),
    check: values.has("--check"),
    syncSite: values.has("--sync-site"),
  };
}

function fail(message) { throw new Error(`Cannot sync downloads: ${message}`); }

function publishedDate(value) {
  if (typeof value !== "string") fail("published_at must be an ISO timestamp");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) fail("published_at must include a UTC offset");
  return parsed.toISOString().slice(0, 10);
}

function installerName(ref) {
  const name = basename(ref.path);
  if (!name || name === "." || name === ".." || name !== ref.path.split("/").at(-1)) fail("installer filename is invalid");
  return name;
}

export function deriveDownloads(v2, { version: requestedVersion, publishedAt: requestedDate } = {}) {
  if (!v2 || typeof v2 !== "object" || Array.isArray(v2) || v2.schema_version !== 2 || v2.channel !== "beta") {
    fail("manifest must be schema_version 2 on beta channel");
  }
  const version = requestedVersion ?? v2.version;
  if (typeof version !== "string" || !versionPattern.test(version)) fail("version must be a numeric beta version");
  if (v2.version !== version) fail("manifest version does not match target version");
  const published_at = requestedDate ?? publishedDate(v2.published_at);
  const dateValue = typeof published_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(published_at)
    ? new Date(`${published_at}T00:00:00Z`)
    : undefined;
  if (!dateValue || !Number.isFinite(dateValue.getTime()) || dateValue.toISOString().slice(0, 10) !== published_at) {
    fail("published date must be a valid YYYY-MM-DD");
  }
  const platforms = v2.components?.platforms;
  const mac = platforms?.["darwin-arm64"];
  const win = platforms?.["win32-x64"];
  if (!mac?.gui || !mac.gui_installer || !win?.gui_installer) fail("macOS GUI and both desktop installers must be published");
  for (const component of [mac.gui, mac.gui_installer, win.gui_installer]) {
    if (component.gui_version !== version) fail("all GUI components must match target version");
  }
  validateGuiInstallerRef("darwin-arm64", "beta", mac.gui_installer);
  validateGuiInstallerRef("win32-x64", "beta", win.gui_installer);

  const releaseUrl = `https://github.com/zgq354/qbase/releases/tag/v${version}`;
  const checksumUrl = `https://github.com/zgq354/qbase/releases/download/v${version}/SHA256SUMS.txt`;
  const records = [
    {
      id: "darwin-arm64", os_hint: "macos", name: "macOS", arch: "Apple Silicon (arm64)", format: "dmg",
      filename: installerName(mac.gui_installer), size_bytes: mac.gui_installer.size, sha256: mac.gui_installer.sha256,
      signature_note: "已通过 Apple Developer ID 签名与公证",
      install_note: "打开 .dmg 将 qbase 拖入「应用程序」，首次启动按引导自动安装本地服务与命令行入口。",
      verify_command: `shasum -a 256 ${installerName(mac.gui_installer)}`,
      sources: [
        { id: "r2", label: "官方直链（推荐）", url: mac.gui_installer.url, primary: true },
        { id: "github", label: "GitHub Releases 备源", url: `https://github.com/zgq354/qbase/releases/download/v${version}/${installerName(mac.gui_installer)}`, primary: false },
      ],
    },
    {
      id: "win32-x64", os_hint: "windows", name: "Windows", arch: "x64 (NSIS 安装包)", format: "exe",
      filename: installerName(win.gui_installer), size_bytes: win.gui_installer.size, sha256: win.gui_installer.sha256,
      signature_note: "暂未签发代码签名，功能完整（详见下方安全与校验说明）",
      install_note: "双击安装器即可安装或覆盖更新；安装程序与运行数据独立存放，重装与升级均保留本地知识库。",
      verify_command: `Get-FileHash -Algorithm SHA256 .\\${installerName(win.gui_installer)}`,
      sources: [
        { id: "r2", label: "官方直链（推荐）", url: win.gui_installer.url, primary: true },
        { id: "github", label: "GitHub Releases 备源", url: `https://github.com/zgq354/qbase/releases/download/v${version}/${installerName(win.gui_installer)}`, primary: false },
      ],
    },
  ];
  return validateDownloads({
    schema_version: 1, channel: "beta", version, published_at,
    release_url: releaseUrl, checksums_url: checksumUrl,
    manifest_url: DEFAULT_MANIFEST_URL,
    platforms: records,
  });
}

export function renderChecksums(v2, version) {
  const platforms = v2?.components?.platforms;
  const refs = [platforms?.["darwin-arm64"]?.gui_installer, platforms?.["win32-x64"]?.gui_installer];
  const byName = new Map();
  for (const ref of refs) {
    if (!ref) fail("both desktop installers are required for checksums");
    if (ref.gui_version !== version) fail("checksum installer version does not match target version");
    const name = installerName(ref);
    const previous = byName.get(name);
    if (previous && previous !== ref.sha256) fail(`conflicting SHA-256 values for ${name}`);
    if (!/^[a-f0-9]{64}$/.test(ref.sha256)) fail(`invalid SHA-256 for ${name}`);
    byName.set(name, ref.sha256);
  }
  return [...byName].sort(([a], [b]) => a.localeCompare(b, "en")).map(([name, sha]) => `${sha}  ${name}\n`).join("");
}

async function readManifest(options) {
  if (options.manifestPath) return JSON.parse(readFileSync(resolve(options.manifestPath), "utf8"));
  let url;
  try { url = new URL(options.manifestUrl); } catch { fail("manifest URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password) fail("manifest URL must be an unauthenticated HTTPS URL");
  const response = await fetch(url);
  if (!response.ok) fail(`manifest request returned HTTP ${response.status}`);
  return response.json();
}

export async function syncDownloads(options) {
  const manifest = await readManifest(options);
  const downloads = deriveDownloads(manifest, { version: options.version, publishedAt: options.publishedAt });
  const downloadsBytes = `${JSON.stringify(downloads, null, 2)}\n`;
  const checksumsBytes = options.outChecksums ? renderChecksums(manifest, downloads.version) : undefined;
  const outDownloads = resolve(root, options.outDownloads);
  const outChecksums = options.outChecksums ? resolve(root, options.outChecksums) : undefined;
  if (options.check) {
    let existingDownloads;
    try { existingDownloads = readFileSync(outDownloads, "utf8"); } catch { throw new Error(`${options.outDownloads} is missing or unreadable`); }
    if (existingDownloads !== downloadsBytes) throw new Error(`${options.outDownloads} is out of sync`);
    if (outChecksums) {
      let existingChecksums;
      try { existingChecksums = readFileSync(outChecksums, "utf8"); } catch { throw new Error(`${options.outChecksums} is missing or unreadable`); }
      if (existingChecksums !== checksumsBytes) throw new Error(`${options.outChecksums} is out of sync`);
    }
    return { downloads, checked: true };
  }
  writeFileSync(outDownloads, downloadsBytes, "utf8");
  if (outChecksums) {
    mkdirSync(dirname(outChecksums), { recursive: true });
    writeFileSync(outChecksums, checksumsBytes, "utf8");
  }
  if (options.syncSite) {
    const result = spawnSync("pnpm", ["site:sync"], { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`pnpm site:sync failed with status ${result.status}`);
  }
  return { downloads, checked: false };
}

async function main() {
  const options = parseSyncDownloadsArgs(process.argv.slice(2));
  const result = await syncDownloads(options);
  console.log(result.checked ? "downloads.json matches the manifest" : `Synced downloads for ${result.downloads.version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
