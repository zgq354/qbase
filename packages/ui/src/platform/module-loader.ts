export function loadLazyModule<T>(loader: () => Promise<T>): Promise<T> {
  return loader();
}

export function preloadLazyModule(loader: () => Promise<unknown>): void {
  void loader();
}
