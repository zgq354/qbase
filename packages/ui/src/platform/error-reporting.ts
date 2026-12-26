export type ClientErrorKind = "react_boundary" | "window_error" | "unhandled_rejection";
export type ClientErrorSurface = "main" | "settings" | "browser";

// Only summary fields travel to the local service. See docs/spec/diagnostics.md §4.
export type ClientErrorReport = {
  kind: ClientErrorKind;
  surface: ClientErrorSurface;
  module?: string;
  name?: string;
  message?: string;
  location?: string;
};

export type ClientErrorInput = {
  kind: ClientErrorKind;
  module?: string | undefined;
  name?: string | undefined;
  message?: string | undefined;
  filename?: string | undefined;
  lineno?: number | undefined;
  colno?: number | undefined;
  stack?: string | undefined;
};

const messageLimit = 240;
const modulePattern = /^[a-z0-9_-]{1,32}$/;
const namePattern = /^[A-Za-z0-9_.$:-]{1,64}$/;
const assetPattern = /^[A-Za-z0-9._-]{1,80}\.(?:js|mjs|ts|tsx|css)$/;
// Structural path shapes: file URIs, Windows UNC shares, Windows drive letters and any
// multi-segment Unix absolute path. qbase's own short API routes (/v1/...) stay readable.
// The leading group captures the boundary character, which keeps this free of lookbehind.
const pathStartPattern =
  /(?:^|[^\w:/\\])(file:\/\/|\\\\[^\s/\\]+\\[^\s/\\]+|[A-Za-z]:[\/\\]|\/(?!v1\/)[^\s/\\]+\/[^\s/\\]+)/;
const documentExtensionPattern = /\.(?:md|markdown|canvas|txt|pdf|docx?|xlsx?|png|jpe?g|gif|webp|svg)$/iu;
// Quoted values keep their spaces, so redact the whole quoted span instead of one word.
const quotedSpanPattern = /(['"`「『“])([^'"`」』”\n]{1,400})(['"`」』”])/g;
// A run of non-whitespace, non-delimiter characters ending in a document or image extension.
// Unicode-aware: bare CJK names such as "私人日记.md" must be redacted too, not only ASCII ones.
const privateFilePattern = /[^\s"'`()<>[\]{}|,:;/\\]+\.(?:md|markdown|canvas|txt|pdf|docx?|xlsx?|png|jpe?g|gif|webp|svg)/giu;
const trailingPunctuationPattern = /[.,;:!?…]+$/u;
const queryOrFragmentPattern = /[?#]\S*/g;
const maxSpanTokens = 16;

type Labels = { path: string; file: string };
const framePattern = /^(?:at\s+)?(?:.*?\()?(.*?):(\d{1,6}):(\d{1,6})\)?$/;

function assetName(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/[?#].*$/, "").replace(/\\/g, "/");
  if (!trimmed) return undefined;
  const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  return assetPattern.test(base) ? base : undefined;
}

function frameLocation(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split("\n")) {
    const match = framePattern.exec(line.trim());
    if (!match) continue;
    const base = assetName(match[1]);
    if (!base) continue;
    if (Number(match[2]) < 1 || Number(match[3]) < 1) continue;
    return `${base}:${Number(match[2])}:${Number(match[3])}`;
  }
  return undefined;
}

function sourceLocation(input: ClientErrorInput): string | undefined {
  const base = assetName(input.filename);
  const line = Math.trunc(input.lineno ?? 0);
  const column = Math.trunc(input.colno ?? 0);
  if (base && line > 0 && column > 0) return `${base}:${line}:${column}`;
  return frameLocation(input.stack);
}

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

function scrubText(raw: string): string | undefined {
  const labels: Labels = { path: "[路径]", file: "[文件]" };
  const text = redactPrivatePaths(redactQuotedSpans(raw, labels), labels)
    .replace(privateFilePattern, labels.file)
    .replace(queryOrFragmentPattern, "")
    .replace(/\s+/g, " ")
    .trim();
  const points = [...text];
  return points.length > messageLimit ? points.slice(0, messageLimit).join("") : text;
}

function cleanName(raw: string | undefined): string | undefined {
  const value = (raw ?? "").replace(/[^A-Za-z0-9_.$:-]/g, "").slice(0, 64);
  return namePattern.test(value) ? value : undefined;
}

export function buildClientErrorPayload(surface: ClientErrorSurface, input: ClientErrorInput): ClientErrorReport | undefined {
  const payload: ClientErrorReport = { kind: input.kind, surface };
  if (input.module !== undefined && modulePattern.test(input.module)) payload.module = input.module;
  const name = cleanName(input.name);
  if (name) payload.name = name;
  const location = sourceLocation(input);
  if (location) payload.location = location;
  const message = scrubText(input.message ?? "");
  if (message) payload.message = message;
  return payload;
}

export type ClientErrorGate = { allow(key: string, now: number): boolean };

// Suppress repeats of one fingerprint and bound the total reports of a single page load.
export function createClientErrorGate(options: { dedupeMs?: number; limit?: number } = {}): ClientErrorGate {
  const dedupeMs = options.dedupeMs ?? 10_000;
  const limit = options.limit ?? 20;
  const seen = new Map<string, number>();
  let sent = 0;
  return {
    allow(key, now) {
      if (sent >= limit) return false;
      const last = seen.get(key);
      if (last !== undefined && now - last < dedupeMs) return false;
      for (const [previous, at] of seen) if (now - at >= dedupeMs) seen.delete(previous);
      seen.set(key, now);
      sent += 1;
      return true;
    },
  };
}

const pageGate = createClientErrorGate();

export type ClientErrorReporter = {
  report(input: ClientErrorInput): void;
  installGlobal(): () => void;
};

export function createClientErrorReporter(options: {
  surface: ClientErrorSurface;
  getModule?: (() => string | undefined) | undefined;
  report: (payload: ClientErrorReport) => void;
  now?: (() => number) | undefined;
  gate?: ClientErrorGate | undefined;
}): ClientErrorReporter {
  const gate = options.gate ?? pageGate;
  const now = options.now ?? (() => Date.now());
  function report(input: ClientErrorInput) {
    try {
      const module = input.module ?? options.getModule?.();
      const payload = buildClientErrorPayload(options.surface, { ...input, module });
      if (!payload) return;
      const fingerprint = [payload.kind, payload.surface, payload.module ?? "", payload.name ?? "", payload.location ?? ""].join("|");
      if (!gate.allow(fingerprint, now())) return;
      options.report(payload);
    } catch {
      // Error reporting must never raise a second error.
    }
  }
  function installGlobal() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
    function onError(event: Event) {
      const detail = event as ErrorEvent;
      const error = detail.error instanceof Error ? detail.error : undefined;
      report({
        kind: "window_error",
        name: error?.name ?? "Error",
        message: detail.message || error?.message,
        filename: detail.filename,
        lineno: detail.lineno,
        colno: detail.colno,
        stack: error?.stack,
      });
    }
    function onRejection(event: Event) {
      const reason = (event as PromiseRejectionEvent).reason;
      report({
        kind: "unhandled_rejection",
        name: reason instanceof Error ? reason.name : typeof reason,
        ...(reason instanceof Error ? { message: reason.message, stack: reason.stack } : {}),
        ...(typeof reason === "string" ? { message: reason } : {}),
      });
    }
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }
  return { report, installGlobal };
}

export function installGlobalErrorReporting(options: {
  surface: ClientErrorSurface;
  getModule?: (() => string | undefined) | undefined;
  report: (payload: ClientErrorReport) => void;
}): () => void {
  return createClientErrorReporter(options).installGlobal();
}
