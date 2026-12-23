const slow = new URLSearchParams(window.location.search).get("slow") === "1";
const cache = new WeakMap<() => Promise<unknown>, Promise<unknown>>();

export function loadLazyModule<T>(loader: () => Promise<T>): Promise<T> {
  const cached = cache.get(loader);
  if (cached) return cached as Promise<T>;

  const pending = slow
    ? Promise.all([loader(), new Promise<void>((resolve) => setTimeout(resolve, 700))]).then(([value]) => value)
    : loader();
  cache.set(loader, pending);
  void pending.catch(() => cache.delete(loader));
  return pending;
}

export function startLazyModule(loader: () => Promise<unknown>): void {
  void loadLazyModule(loader);
}

export function preloadLazyModule(loader: () => Promise<unknown>): void {
  if (!slow) startLazyModule(loader);
}
