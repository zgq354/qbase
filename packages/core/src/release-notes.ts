export type ReleaseNotes = {
  summary?: string;
  items?: string[];
  url?: string;
};

// 仅声明跨平台 WHATWG URL 的只读子集，保持 core 无 DOM 类型依赖。
declare const URL: new (raw: string) => Record<
  "href" | "protocol" | "username" | "password" | "port" | "hostname" | "pathname", string
>;

const asciiControl = /[\x00-\x1f\x7f]/;
const loneSurrogate = /[\uD800-\uDFFF]/u;

function fitsUrlLimit(value: string): boolean {
  // 每个百分号转义对应一个 UTF-8 字节，未转义的 ASCII 也各占一个字节。
  return value.length <= 512 && !asciiControl.test(value) && !loneSurrogate.test(value) &&
    encodeURI(value).replace(/%../g, "_").length <= 512;
}

function canonicalReleaseNotesUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !fitsUrlLimit(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !fitsUrlLimit(url.href)) return;
    if ((url.hostname === "qbase.zgq.me" && url.pathname.startsWith("/")) ||
        (url.hostname === "github.com" && url.pathname.startsWith("/zgq354/qbase/"))) {
      return url.href;
    }
  } catch {
    return;
  }
}

export function isAllowedReleaseNotesUrl(value: unknown): value is string {
  return canonicalReleaseNotesUrl(value) !== undefined;
}

function canonicalGuiDownloadUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !fitsUrlLimit(value) || value.includes("?") || value.includes("#")) return;
  try {
    const url = new URL(value);
    if (url.href !== value || url.protocol !== "https:" || url.username || url.password || url.port ||
        /%(?:2e|2f|5c)/i.test(url.pathname) || url.pathname.split("/").some(part => part === "..")) return;
    const installer = url.hostname === "dl-qbase.zgq.me" &&
      /^\/installers\/(?:canary|preview|stable)\/win32-x64\/[A-Za-z0-9._-]+\.exe$/.test(url.pathname);
    const release = url.hostname === "github.com" && /^\/zgq354\/qbase\/releases\/.+/.test(url.pathname);
    return installer || release ? value : undefined;
  } catch { return; }
}

export function isAllowedGuiDownloadUrl(value: unknown): value is string {
  return canonicalGuiDownloadUrl(value) !== undefined;
}

function validNoteText(value: unknown, limit: number): value is string {
  if (typeof value !== "string" || asciiControl.test(value) || loneSurrogate.test(value)) return false;
  const text = value.trim();
  return text.length > 0 && text.length <= limit * 2 && [...text].length <= limit;
}

export function parseReleaseNotes(value: unknown): ReleaseNotes | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { summary, items, url } = value as Record<string, unknown>;
  const notes: ReleaseNotes = {};
  if (validNoteText(summary, 280)) notes.summary = summary.trim();
  if (Array.isArray(items) && items.length >= 1 && items.length <= 20 &&
      Array.from(items).every(item => validNoteText(item, 240))) {
    notes.items = items.map(item => item.trim());
  }
  const href = canonicalReleaseNotesUrl(url);
  if (href) notes.url = href;
  return Object.keys(notes).length ? notes : undefined;
}

export function isValidReleaseNotes(value: unknown): value is ReleaseNotes {
  const notes = parseReleaseNotes(value);
  return !!notes && Object.keys(value as object).every(key => Object.hasOwn(notes, key));
}
