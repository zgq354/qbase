export type LayerName =
  | "content"
  | "screen"
  | "floating-dock"
  | "sheet"
  | "drawer-backdrop"
  | "drawer"
  | "popover"
  | "dialog"
  | "toast";

const LAYER_ORDER: readonly LayerName[] = [
  "content",
  "screen",
  "floating-dock",
  "sheet",
  "drawer-backdrop",
  "drawer",
  "popover",
  "dialog",
  "toast",
];
const LAYER_RANK = Object.fromEntries(
  LAYER_ORDER.map((name, i) => [name, i]),
) as Record<LayerName, number>;

const Z_STEP = 10;

type Entry = { id: string; layer: LayerName; order: number; ord: number };

export type LayerStore = {
  register: (id: string, name: LayerName, order: number) => void;
  unregister: (id: string) => void;
  subscribe: (cb: () => void) => () => void;
  getZIndex: (id: string) => number | null;
  hasLayer: (name: LayerName) => boolean;
};

export function createLayerStore(): LayerStore {
  let nextOrd = 0;
  let entries: Entry[] = [];
  const listeners = new Set<() => void>();

  const notify = () => listeners.forEach((cb) => cb());

  return {
    register(id, name, order) {
      const ord = nextOrd++;
      entries = [
        ...entries.filter((entry) => entry.id !== id),
        { id, layer: name, order, ord },
      ];
      notify();
    },
    unregister(id) {
      entries = entries.filter((entry) => entry.id !== id);
      notify();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getZIndex(id) {
      if (entries.length === 0) return null;
      const sorted = [...entries].sort((left, right) => {
        const rank = LAYER_RANK[left.layer] - LAYER_RANK[right.layer];
        if (rank !== 0) return rank;
        if (left.order !== right.order) return left.order - right.order;
        return left.ord - right.ord;
      });
      const position = sorted.findIndex((entry) => entry.id === id);
      return position < 0 ? null : (position + 1) * Z_STEP;
    },
    hasLayer(name) {
      return entries.some((entry) => entry.layer === name);
    },
  };
}
