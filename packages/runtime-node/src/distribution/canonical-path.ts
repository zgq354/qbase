import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export function canonicalPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
