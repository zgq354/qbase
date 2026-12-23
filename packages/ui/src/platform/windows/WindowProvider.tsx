import { createContext, Fragment, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLayerContainer } from "../layers/LayerProvider";
import { createWindowStore } from "./WindowStore";

export type { BeforeCloseGuard, WindowContext, WindowHandle } from "./WindowStore";

const StoreContext = createContext<ReturnType<typeof createWindowStore> | null>(null);

function useWindowStore() {
  const store = useContext(StoreContext);
  if (!store) throw new Error("Window hooks require WindowProvider");
  return store;
}

export function WindowProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createWindowStore);
  const guardedSize = useSyncExternalStore(store.subscribe, store.getGuardedSize);

  useEffect(() => {
    document.addEventListener("keydown", store.onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", store.onKeyDown, true);
      store.unmount();
    };
  }, [store]);

  useEffect(() => {
    if (!guardedSize) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [guardedSize]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useWindows() {
  return useWindowStore().actions;
}

function useEntries() {
  const store = useWindowStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useOpenWindowIds(): string[] {
  return useEntries().map(entry => entry.id);
}

export function WindowSlot() {
  const entries = useEntries();
  const container = useLayerContainer();
  if (!container || !entries.length) return null;
  return createPortal(
    entries.map(entry => <Fragment key={entry.occurrenceId}>{entry.render()}</Fragment>),
    container,
  );
}
