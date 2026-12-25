import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

export const site = "https://qbase.zgq.me";
export const distributionBase = "https://dl-qbase.zgq.me";
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export class MissingManifest extends Error {}
export async function download(url: string, maxBytes = 2 ** 20, timeoutMs = 15000): Promise<Buffer> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) throw new MissingManifest(url + ": HTTP 404");
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Unexpected download size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function replaceFile(path: string, content: Buffer | string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flush: true, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
