const kinds = ["react_boundary", "window_error", "unhandled_rejection"] as const;
const surfaces = ["main", "settings", "browser"] as const;
const allowedKeys = new Set(["kind", "surface", "module", "name", "message", "location"]);
const modulePattern = /^[a-z0-9_-]{1,32}$/;
const namePattern = /^[A-Za-z0-9_.$:-]{1,64}$/;
// Asset filename plus line and column only. Never a filesystem path or URL.
const locationPattern = /^[A-Za-z0-9._-]{1,80}\.(?:js|mjs|ts|tsx|css):\d{1,6}:\d{1,6}$/;
// Structural path shapes: file URIs, Windows UNC shares, Windows drive letters and any
// multi-segment Unix absolute path. qbase's own short API routes (/v1/...) stay readable.
// The leading group captures the boundary character, which keeps this free of lookbehind.
const pathStartPattern =
  /(?:^|[^\w:/\\])(file:\/\/|\\\\[^\s/\\]+\\[^\s/\\]+|[A-Za-z]:[\/\\]|\/(?!v1\/)[^\s/\\]+\/[^\s/\\]+)/;
const documentExtensionPattern = /\.(?:md|markdown|canvas|txt|pdf|docx?|xlsx?|png|jpe?g|gif|webp|svg)$/iu;
// Quoted values keep their spaces, so redact the whole quoted span instead of one word.
const quotedSpanPattern = /(['"`「『“])([^'"`」』”\n]{1,400})(['"`」』”])/g;
// Note and asset filenames never belong in a diagnostic record.
// A run of non-whitespace, non-delimiter characters ending in a document or image extension.
// Unicode-aware: bare CJK names such as "私人日记.md" must be redacted too, not only ASCII ones.
const privateFilePattern = /[^\s"'`()<>[\]{}|,:;/\\]+\.(?:md|markdown|canvas|txt|pdf|docx?|xlsx?|png|jpe?g|gif|webp|svg)/giu;
const trailingPunctuationPattern = /[.,;:!?…]+$/u;
const queryOrFragmentPattern = /[?#]\S*/g;
const maxSpanTokens = 16;

type Labels = { path: string; file: string };

export const CLIENT_ERROR_MESSAGE_LIMIT = 240;
export const CLIENT_ERROR_REPORT_LIMIT = 30;
export const CLIENT_ERROR_REPORT_WINDOW_MS = 60_000;

export type ClientErrorKind = typeof kinds[number];
export type ClientErrorSurface = typeof surfaces[number];
export type ClientErrorReport = {
  kind: ClientErrorKind;
  surface: ClientErrorSurface;
  module?: string;
  name?: string;
  message?: string;
  location?: string;
};

// Offset of the first structural path inside `text`; URL tails and word continuations are skipped.
function pathStartIndex(text: string): number | undefined {
  const match = pathStartPattern.exec(text);
  if (!match) return undefined;
  return match.index + match[0].length - match[1]!.length;
}

function redactQuotedSpans(text: string, labels: Labels) {
  return text.replace(quotedSpanPattern, (whole, open: string, content: string, close: string) => {
    const value = content.trim();
    if (pathStartIndex(value) !== undefined) return open + labels.path + close;
    if (documentExtensionPattern.test(value)) return open + labels.file + close;
    return whole;
  });
}

// Private paths may contain spaces: keep consuming tokens that continue the path or end its name.
function continuesSpan(token: string) {
  const trimmed = token.replace(trailingPunctuationPattern, "");
  if (trimmed.includes("/") || trimmed.includes("\\")) return true;
  return documentExtensionPattern.test(trimmed);
}

function redactPrivatePaths(text: string, labels: Labels) {
  const tokens = text.split(" ");
  const output: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const rootIndex = pathStartIndex(token);
    if (rootIndex === undefined) {
      output.push(token);
      continue;
    }
    let end = index;
    while (end + 1 < tokens.length && end - index < maxSpanTokens) {
      const next = tokens[end + 1]!;
      if (!continuesSpan(next)) break;
      end += 1;
      if (documentExtensionPattern.test(next.replace(trailingPunctuationPattern, ""))) break;
    }
    const trailing = trailingPunctuationPattern.exec(tokens[end]!)?.[0] ?? "";
    output.push(token.slice(0, rootIndex) + labels.path + trailing);
    index = end;
  }
  return output.join(" ");
}

// Summary only: drop private paths, filenames and URL query/fragment before the record is built.
export function scrubClientErrorText(raw: string) {
  const labels: Labels = { path: "[path]", file: "[file]" };
  const text = redactPrivatePaths(redactQuotedSpans(raw, labels), labels)
    .replace(privateFilePattern, labels.file)
    .replace(queryOrFragmentPattern, "")
    .replace(/\s+/g, " ")
    .trim();
  const points = [...text];
  return points.length > CLIENT_ERROR_MESSAGE_LIMIT ? points.slice(0, CLIENT_ERROR_MESSAGE_LIMIT).join("") : text;
}

export function readClientErrorReport(input: Record<string, unknown>): ClientErrorReport | undefined {
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) return undefined;
  const { kind, surface, module, name, message, location } = input;
  if (typeof kind !== "string" || !kinds.includes(kind as ClientErrorKind)) return undefined;
  if (typeof surface !== "string" || !surfaces.includes(surface as ClientErrorSurface)) return undefined;
  const report: ClientErrorReport = { kind: kind as ClientErrorKind, surface: surface as ClientErrorSurface };
  if (module !== undefined) {
    if (typeof module !== "string" || !modulePattern.test(module)) return undefined;
    report.module = module;
  }
  if (name !== undefined) {
    if (typeof name !== "string" || !namePattern.test(name)) return undefined;
    report.name = name;
  }
  if (message !== undefined) {
    if (typeof message !== "string" || [...message].length > CLIENT_ERROR_MESSAGE_LIMIT) return undefined;
    const scrubbed = scrubClientErrorText(message);
    if (scrubbed) report.message = scrubbed;
  }
  if (location !== undefined) {
    if (typeof location !== "string" || !locationPattern.test(location)) return undefined;
    report.location = location;
  }
  return report;
}

// Per loopback server instance. Excess reports are dropped without touching the disk.
export class ClientErrorRateLimit {
  private accepted: number[] = [];
  private limit: number;
  private windowMs: number;
  constructor({ limit = CLIENT_ERROR_REPORT_LIMIT, windowMs = CLIENT_ERROR_REPORT_WINDOW_MS } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  take(now = Date.now()) {
    this.accepted = this.accepted.filter((at) => now - at < this.windowMs);
    if (this.accepted.length >= this.limit) return false;
    this.accepted.push(now);
    return true;
  }
}
