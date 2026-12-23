import type { ReactNode } from "react";

export type BeforeCloseGuard = (kind: "close" | "dismiss") => boolean | Promise<boolean>;

type WindowActions<T> = {
  close: (value: T) => void;
  dismiss: (reason?: unknown) => void;
};

export type WindowContext<T = void> = WindowActions<T> & {
  signal: AbortSignal;
  setBeforeClose: (guard: BeforeCloseGuard | null) => void;
};

export type WindowHandle<T = void> = WindowActions<T> & {
  id: string;
  result: Promise<T>;
};

type WindowEntry = {
  occurrenceId: number;
  id: string;
  render: () => ReactNode;
  ctx: Omit<WindowContext, "close">;
  guarded: boolean;
  discard: (reason: string) => void;
};

export function createWindowStore() {
  let nextId = 0;
  const entries = new Map<number, WindowEntry>();
  const listeners = new Set<() => void>();
  let snapshot: readonly WindowEntry[] = [];
  const publish = () => {
    snapshot = Array.from(entries.values());
    listeners.forEach(listener => listener());
  };

  function open<T = void>(factory: (ctx: WindowContext<T>) => ReactNode, label?: string): WindowHandle<T> {
    const occurrenceId = ++nextId;
    const id = label ?? `window-${occurrenceId}`;
    const controller = new AbortController();
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const result = new Promise<T>((accept, decline) => {
      resolve = accept;
      reject = decline;
    });
    // Dismissal is also normal for callers that never await the handle.
    void result.catch(() => {});
    let guard: BeforeCloseGuard | null = null;
    let guarding = false;

    function settle(complete: () => void) {
      if (!entries.delete(occurrenceId)) return;
      controller.abort();
      complete();
      publish();
    }

    async function request(kind: "close" | "dismiss", complete: () => void) {
      if (guarding || controller.signal.aborted) return;
      if (guard) {
        guarding = true;
        try {
          if (!(await guard(kind))) return;
        } catch (error) {
          console.error("Window close guard failed", error);
          return;
        } finally {
          guarding = false;
        }
      }
      settle(complete);
    }

    const ctx: WindowContext<T> = {
      signal: controller.signal,
      close: value => void request("close", () => resolve(value)),
      dismiss: reason => void request("dismiss", () => reject(reason)),
      setBeforeClose(next) {
        const entry = entries.get(occurrenceId);
        if (!entry) return;
        guard = next;
        if (entry.guarded !== Boolean(next)) {
          entries.set(occurrenceId, { ...entry, guarded: Boolean(next) });
          publish();
        }
      },
    };
    entries.set(occurrenceId, {
      occurrenceId,
      id,
      ctx,
      render: () => factory(ctx),
      guarded: false,
      discard: reason => settle(() => reject(reason)),
    });
    publish();
    return { id, close: ctx.close, dismiss: ctx.dismiss, result };
  }

  function closeAll({ force = false } = {}) {
    for (const entry of snapshot) {
      if (force || !entry.guarded) entry.discard(force ? "closeAll(force)" : "closeAll");
    }
  }

  return {
    actions: { open, closeAll },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    getGuardedSize: () => snapshot.filter(entry => entry.guarded).length,
    onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      const top = snapshot.at(-1);
      if (!top) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      top.ctx.dismiss("Escape");
    },
    unmount() {
      for (const entry of snapshot) entry.discard("provider-unmount");
    },
  };
}
