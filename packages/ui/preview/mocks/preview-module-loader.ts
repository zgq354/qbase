const slow = new URLSearchParams(window.location.search).get("slow") === "1";

export async function loadLazyModule<T>(loader: () => Promise<T>): Promise<T> {
  if (slow) await new Promise((resolve) => setTimeout(resolve, 700));
  return loader();
}

export function preloadLazyModule(loader: () => Promise<unknown>): void {
  if (!slow) void loader();
}
