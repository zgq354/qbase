import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { diagnostic, failureCode } from "../vault/diagnostics-log.js";

export const site = "https://qbase.zgq.me";
export const distributionBase = "https://dl-qbase.zgq.me";
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export class DownloadHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class MissingManifest extends DownloadHttpError {
  constructor(message: string) { super(message, 404); }
}

// Gateway, proxy and CDN hiccups are worth a bounded retry; a plain 500 is not.
const transientStatuses = [429, 502, 503, 504];
const transientCodes = [
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
  "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_DESTROYED",
];

function codeOf(error: unknown) {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

// Only idempotent GET failures qualify. Redirect rejections, 4xx, size limits and
// checksum mismatches are deterministic and must surface immediately.
export function transientFailure(error: unknown) {
  if (error instanceof DownloadHttpError) return transientStatuses.includes(error.status);
  if (!(error instanceof Error)) return false;
  const cause = error.cause instanceof Error ? error.cause : undefined;
  if (/redirect/i.test(error.message) || (cause !== undefined && /redirect/i.test(cause.message))) return false;
  if (/unexpected download size/i.test(error.message)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  if ([codeOf(error), codeOf(cause)].some(code => code !== undefined && transientCodes.includes(code))) return true;
  return error instanceof TypeError && error.message === "fetch failed";
}

async function downloadOnce(url: string, maxBytes: number, timeoutMs: number) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) throw new MissingManifest(url + ": HTTP 404");
  if (!response.ok || !response.body) throw new DownloadHttpError(`${url}: HTTP ${response.status}`, response.status);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Unexpected download size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function download(url: string, maxBytes = 2 ** 20, timeoutMs = 15000,
  retryDelaysMs: readonly number[] = [300, 900]): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await downloadOnce(url, maxBytes, timeoutMs);
    } catch (error) {
      const delay = retryDelaysMs[attempt - 1];
      if (delay === undefined || !transientFailure(error)) throw error;
      diagnostic("daemon.update", "download_retry", "WARN", { attempt, code: failureCode(error) });
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function replaceFile(path: string, content: Buffer | string, temporary = `${path}.${randomUUID()}.tmp`) {
  try {
    await writeFile(temporary, content, { flush: true, flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(temporary, { force: true });
    throw error;
  }
}
