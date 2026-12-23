const cache = new WeakMap<() => Promise<unknown>, Promise<unknown>>();

export function loadLazyModule<T>(loader: () => Promise<T>): Promise<T> {
  const cached = cache.get(loader);
  if (cached) return cached as Promise<T>;

  const pending = loader();
  cache.set(loader, pending);
  void pending.catch(() => cache.delete(loader));
  return pending;
}

export function startLazyModule(loader: () => Promise<unknown>): void {
  void loadLazyModule(loader);
}

export function preloadLazyModule(loader: () => Promise<unknown>): void {
  startLazyModule(loader);
}
