import { createLayerStore } from "../../src/platform/layers/LayerStore.ts";
import { shellPage, defaultViewport, VIEWPORT_PRESETS, type PreviewSurface, type PreviewViewport } from "../config.ts";

export type Rect = { x: number; y: number; width: number; height: number };
export type DesktopEntry = {
  surface: PreviewSurface;
  rect: Rect;
  preset: PreviewViewport | null;
  minimized: boolean;
  maximized: boolean;
  zIndex: number;
};
export const directions = ["n", "ne", "e", "se", "s", "sw", "w", "nw"] as const;
export type Gesture = (typeof directions)[number] | "move";

// Both simulated desktop title bars include their bottom border.
const auxiliaryChrome = 35;
const minimum: Record<PreviewSurface, [number, number]> = {
  main: [380, 480],
  settings: [520, 440],
  "shell-install": [320, 200 + auxiliaryChrome],
  "shell-wait": [320, 200 + auxiliaryChrome],
  "shell-retry": [320, 200 + auxiliaryChrome],
  "shell-upgrade": [320, 200 + auxiliaryChrome],
};
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function frontWindow(windows: DesktopEntry[]) {
  return windows.filter(entry => !entry.minimized).sort((a, b) => b.zIndex - a.zIndex)[0];
}

export function createDesktopWindowStore() {
  const layers = createLayerStore();
  layers.register("wallpaper", "content", 0);
  layers.register("bar", "content", 1);
  layers.register("dock", "floating-dock", 0);
  layers.register("backdrop", "drawer-backdrop", 0);
  layers.register("menu", "popover", 0);
  layers.register("directory", "dialog", 0);
  layers.register("toast", "toast", 0);
  let area = { x: 0, y: 0, width: 0, height: 0 };
  // Preserve insertion order: moving an iframe in the DOM reloads its document.
  const entries = new Map<PreviewSurface, Omit<DesktopEntry, "zIndex">>();
  const listeners = new Set<() => void>();
  let snapshot: DesktopEntry[] = [];
  const z = (id: string) => layers.getZIndex(id) ?? 0;
  function fit(surface: PreviewSurface, rect: Rect) {
    const [w, h] = minimum[surface];
    const width = clamp(rect.width, w, area.width);
    const minHeight = shellPage(surface) ? Math.min(h, Math.floor(area.height * 0.85)) : h;
    const height = clamp(rect.height, minHeight, area.height);
    return {
      width,
      height,
      x: clamp(rect.x, Math.min(0, -width + 120), Math.max(0, area.width - 120)),
      y: clamp(rect.y, 0, Math.max(0, area.height - 36)),
    };
  }
  function publish() {
    snapshot = Array.from(entries.values(), (entry) => ({
      ...entry,
      rect: entry.maximized ? area : fit(entry.surface, entry.rect),
      zIndex: z(entry.surface),
    }));
    listeners.forEach((fn) => fn());
  }
  function open(surface: PreviewSurface, preset?: PreviewViewport) {
    const existing = entries.get(surface);
    if (!existing || preset) {
      const viewport = preset ?? defaultViewport(surface);
      const size = VIEWPORT_PRESETS[viewport];
      const width = size.width ?? area.width,
        height = size.height === null ? area.height :
          size.height + (shellPage(surface) && viewport.startsWith("aux-") ? auxiliaryChrome : 0);
      const main = snapshot.find((w) => w.surface === "main" && !w.minimized)?.rect;
      const x =
        surface === "settings" && main
          ? clamp(main.x + main.width + 16, 0, Math.max(0, area.width - width - 24))
          : Math.max(0, (area.width - width) / 2);
      const y = Math.max(0, (area.height - height) / 2);
      entries.set(surface, {
        surface,
        preset: viewport,
        rect: { x, y, width, height },
        minimized: false,
        maximized: false,
      });
    } else existing.minimized = false;
    layers.register(surface, "screen", 0);
    publish();
  }
  function transform(surface: PreviewSurface, start: Rect, dir: Gesture, dx: number, dy: number) {
    const entry = entries.get(surface);
    if (!entry || entry.maximized) return;
    let { x, y, width, height } = start;
    if (dir === "move") {
      entry.rect = fit(surface, { ...start, x: x + dx, y: y + dy });
    } else {
      entry.preset = null;
      const [w, h] = minimum[surface];
      let right = x + width,
        bottom = y + height;
      if (dir.includes("w")) x = clamp(x + dx, 0, right - Math.min(w, area.width));
      if (dir.includes("n")) y = clamp(y + dy, 0, bottom - Math.min(h, area.height));
      if (dir.includes("e")) right = clamp(right + dx, x + w, area.width);
      if (dir.includes("s")) bottom = clamp(bottom + dy, y + h, area.height);
      entry.rect = fit(surface, { x, y, width: right - x, height: bottom - y });
    }
    publish();
  }
  return {
    z,
    open,
    transform,
    fitContentHeight(surface: PreviewSurface, contentHeight: number) {
      const entry = entries.get(surface);
      if (!entry || !shellPage(surface) || entry.minimized || entry.maximized ||
          !entry.preset?.startsWith("aux-") || !Number.isFinite(contentHeight) || contentHeight <= 0) return;
      const rect = fit(surface, entry.rect);
      const height = Math.min(
        clamp(contentHeight, 200, 760) + auxiliaryChrome,
        Math.floor(area.height * 0.85),
        // Keep fully visible windows on screen, but preserve a deliberate overhang.
        rect.y + rect.height <= area.height ? area.height - rect.y : area.height,
      );
      if (rect.height === height) return;
      entry.rect = { ...rect, height };
      publish();
    },
    reset(surface: PreviewSurface, preset?: PreviewViewport) {
      for (const id of entries.keys()) layers.unregister(id);
      entries.clear();
      // Forget the old main rect before positioning a standalone settings window.
      snapshot = [];
      open(surface, preset);
    },
    applyPreset(viewport: PreviewViewport, fallback: PreviewSurface) {
      open(frontWindow(snapshot)?.surface ?? fallback, viewport);
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => snapshot,
    setBounds(width: number, height: number) {
      area = { x: 0, y: 0, width, height };
      publish();
    },
    minimize(surface: PreviewSurface) {
      const entry = entries.get(surface);
      if (entry) {
        entry.minimized = true;
        publish();
      }
    },
    toggleMaximize(surface: PreviewSurface) {
      const entry = entries.get(surface);
      if (entry) {
        entry.maximized = !entry.maximized;
        open(surface);
      }
    },
    close(surface: PreviewSurface) {
      entries.delete(surface);
      layers.unregister(surface);
      publish();
    },
  };
}
export type DesktopStore = ReturnType<typeof createDesktopWindowStore>;
