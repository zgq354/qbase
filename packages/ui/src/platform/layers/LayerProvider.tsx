import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createLayerStore, type LayerName, type LayerStore } from "./LayerStore";

type LayerCtx = {
  store: LayerStore;
  container: HTMLDivElement | null;
};

const LayerContext = createContext<LayerCtx | null>(null);

export function LayerProvider({ children }: { children: ReactNode }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [store] = useState(createLayerStore);

  const value = useMemo(
    () => ({ store, container }),
    [container, store],
  );

  return (
    <>
      {createPortal(<div id="layer-container" ref={setContainer} />, document.body)}
      <LayerContext.Provider value={value}>{children}</LayerContext.Provider>
    </>
  );
}

export function useLayer(name: LayerName, active: boolean, order = 0) {
  const ctx = useContext(LayerContext);
  if (!ctx) throw new Error("useLayer must be used inside LayerProvider");
  const { store, container } = ctx;

  const layerId = useId();

  // Register after commit. Registering during render can notify sibling layers
  // while React is still rendering another shell.
  useLayoutEffect(() => {
    if (!active) return;
    store.register(layerId, name, order);
    return () => store.unregister(layerId);
  }, [active, layerId, name, order, store]);

  const getZIndex = useCallback(
    () => active ? store.getZIndex(layerId) : null,
    [active, layerId, store],
  );
  const zIndex = useSyncExternalStore(store.subscribe, getZIndex, () => null);

  return {
    style: (active && zIndex !== null ? { zIndex } : {}) as React.CSSProperties,
    container,
  };
}

export function useLayerContainer(): HTMLDivElement | null {
  const ctx = useContext(LayerContext);
  return ctx?.container ?? null;
}

export function useLayerPresence(name: LayerName): boolean {
  const ctx = useContext(LayerContext);
  if (!ctx) throw new Error("useLayerPresence must be used inside LayerProvider");
  const { store } = ctx;
  const getSnapshot = useCallback(() => store.hasLayer(name), [name, store]);
  return useSyncExternalStore(store.subscribe, getSnapshot, () => false);
}
