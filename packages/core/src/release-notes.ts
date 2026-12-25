export type ReleaseNotes = {
  summary?: string;
  items?: string[];
  url?: string;
};

// 仅声明跨平台 WHATWG URL 的只读子集，保持 core 无 DOM 类型依赖。
declare const URL: new (raw: string) => Record<
  "protocol" | "username" | "password" | "port" | "hostname" | "pathname", string
>;

const asciiControl = /[\x00-\x1f\x7f]/;
export function isAllowedReleaseNotesUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512 || asciiControl.test(value)) return false;
  try {
    // 每个百分号转义对应一个 UTF-8 字节，未转义的 ASCII 也各占一个字节。
    if (encodeURI(value).replace(/%../g, "_").length > 512) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ((url.hostname === "qbase.zgq.me" && url.pathname.startsWith("/")) ||
       (url.hostname === "github.com" && url.pathname.startsWith("/zgq354/qbase/")));
  } catch {
    return false;
  }
}

function validNoteText(value: unknown, limit: number): value is string {
  if (typeof value !== "string" || asciiControl.test(value)) return false;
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
  if (isAllowedReleaseNotesUrl(url)) notes.url = url;
  return Object.keys(notes).length ? notes : undefined;
}

export function isValidReleaseNotes(value: unknown): value is ReleaseNotes {
  const notes = parseReleaseNotes(value);
  return !!notes && Object.keys(value as object).every(key => Object.hasOwn(notes, key));
}
