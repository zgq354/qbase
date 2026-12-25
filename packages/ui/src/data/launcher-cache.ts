export const PREFERRED_AI_LAUNCHER_STORAGE_KEY = "qbase:preferred-ai-launcher:v1";

export function readPreferredAiLauncher(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writePreferredAiLauncher(id: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (id && id.trim()) localStorage.setItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY, id.trim());
    else localStorage.removeItem(PREFERRED_AI_LAUNCHER_STORAGE_KEY);
  } catch {}
}
