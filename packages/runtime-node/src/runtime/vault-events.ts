import { diagnostic } from "../vault/diagnostics-log.js";
import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { encode, type DaemonEvent } from "@qbase/core/daemon-protocol";
import { registryEntries, resolveRegisteredVaultStrict, type VaultRegistryEntry } from "./runtime-registry.js";

// Self-contained so the preview CLI's single-file bundle needs no sidecar.
async function workerMain() {
  const { parentPort, workerData: root } = await import("node:worker_threads");
  const { watch, lstatSync } = await import("node:fs");
  const { join } = await import("node:path");
  function ignore(name: string) {
    const parts = name.split(/[\\/]/);
    return parts.some(
      (p, i) =>
        [".git", ".obsidian", ".workbuddy", "node_modules"].includes(p) || (p === "local" && parts[i - 1] === ".qbase"),
    );
  }
  const watcher = watch(
    root,
    {
      recursive: true,
      ignore: (name: string) => {
        if (ignore(name)) return true;
        try {
          return lstatSync(join(root, name)).isSymbolicLink();
        } catch {
          return false;
        }
      },
    },
    (_, name) => {
      if (!name) parentPort!.postMessage("uncertain");
      else if (!ignore(name)) parentPort!.postMessage("dirty");
    },
  );
  watcher.on("error", () => parentPort!.postMessage("error"));
  parentPort!.postMessage("listening");
}

type Slot = {
  key: string;
  path: string;
  state: "starting" | "listening";
  worker?: Worker;
  fingerprint?: string;
  grace?: NodeJS.Timeout;
  timer?: NodeJS.Timeout;
  first?: number;
  echoUntil: number;
  dirtyPending: boolean;
};
type Subscriber = { key: string; send: (text: string) => void; close: () => void };
const maxWatchedVaults = 2;

function frame(type: DaemonEvent["type"], key = "", payload: Record<string, unknown> = {}) {
  return (
    "event: " +
    type +
    "\ndata: " +
    encode({ v: 1, type, ts: Date.now(), ...(key ? { vaultKey: key } : {}), payload }) +
    "\n\n"
  );
}

async function fingerprint(key: string) {
  const entry = await resolveRegisteredVaultStrict(key);
  if (!entry.watchEnabled) throw Error("Disabled");
  const info = await stat(entry.path, { bigint: true });
  return info.dev + ":" + info.ino + ":" + info.birthtimeNs;
}

export class VaultEvents {
  private slots = new Map<string, Slot>();
  private streams = new Set<Subscriber>();
  private stopping = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private last = Date.now();
  private snapshot: string | undefined;
  private checking = Promise.resolve();
  private closed = false;

  constructor(
    private spawn = (path: string) => new Worker("(" + workerMain.toString() + ")()", { eval: true, workerData: path }),
  ) {}

  get size() {
    return this.streams.size;
  }
  get watched() {
    return [...this.slots.keys()];
  }

  preferencesChanged() { this.emit("preferences.changed"); }

  private emit(type: DaemonEvent["type"], key = "", payload: Record<string, unknown> = {}) {
    const text = frame(type, key, payload);
    for (const stream of this.streams) if (!key || stream.key === key) stream.send(text);
  }

  private drop(slot: Slot, reason?: "os_limit" | "preempted") {
    if (this.slots.get(slot.key) !== slot) return;
    this.slots.delete(slot.key);
    clearTimeout(slot.timer);
    clearTimeout(slot.grace);
    if (slot.worker) {
      const done = slot.worker.terminate();
      this.stopping = Promise.allSettled([this.stopping, done]).then(() => {});
    }
    if (reason) {
      this.emit("vault.dirty", slot.key);
      diagnostic("daemon.watch", "watch.degraded", "WARN", { reason });
      this.emit("watch.degraded", slot.key, { reason });
    }
  }

  private async start(slot: Slot) {
    const active = () => this.slots.get(slot.key) === slot;
    try {
      await this.stopping;
      if (!active()) return;
      slot.fingerprint = await fingerprint(slot.key);
      if (!active()) return;
      const worker = (slot.worker = this.spawn(slot.path));
      const fail = () => {
        if (active()) void this.recheck(slot, true);
      };
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.on("message", (message) => {
        if (!active()) return;
        if (message === "listening") {
          slot.state = "listening";
          this.emit("vault.dirty", slot.key, { watch: "listening" });
        } else if (message === "dirty") this.dirty(slot);
        else fail();
      });
    } catch {
      this.drop(slot, "os_limit");
    }
  }

  private async recheck(slot: Slot, uncertain = false) {
    try {
      const current = await fingerprint(slot.key);
      if (this.slots.get(slot.key) !== slot) return;
      if (uncertain || (slot.fingerprint && current !== slot.fingerprint)) this.drop(slot, "os_limit");
    } catch {
      this.drop(slot, "os_limit");
    }
  }

  private activate(entry: VaultRegistryEntry) {
    const key = entry.vaultKey;
    const existing = this.slots.get(key);
    if (existing) {
      clearTimeout(existing.grace);
      delete existing.grace;
      this.slots.delete(key);
      this.slots.set(key, existing);
      return existing;
    }
    if (this.slots.size >= maxWatchedVaults) {
      const order = [...this.slots.values()];
      const victim = order.find((s) => s.grace) ?? order[0]!;
      this.drop(victim, victim.grace ? undefined : "preempted");
    }
    const slot: Slot = { key, path: entry.path, state: "starting", echoUntil: 0, dirtyPending: false };
    this.slots.set(key, slot);
    void this.start(slot);
    return slot;
  }

  private dirty(slot: Slot) {
    const now = Date.now();
    slot.first ??= now;
    slot.dirtyPending = true;
    clearTimeout(slot.timer);
    const due = Math.min(slot.first + 1000, slot.echoUntil > now ? slot.echoUntil : now + 275);
    slot.timer = setTimeout(() => {
      delete slot.first;
      slot.dirtyPending = false;
      this.emit("vault.dirty", slot.key);
      void this.recheck(slot);
    }, due - now);
  }

  mutated(key: string) {
    this.emit("vault.mutated", key);
    const slot = this.slots.get(key);
    if (slot) {
      slot.echoUntil = Date.now() + 400;
      if (slot.dirtyPending) this.dirty(slot);
    }
  }

  registryChanged() {
    this.checking = this.checking
      .then(async () => {
        if (this.closed || !this.size) return;
        const entries = await registryEntries();
        const snapshot = JSON.stringify(
          entries.map(({ lastSeenAt, ...rest }) => rest).sort((a, b) => a.vaultKey.localeCompare(b.vaultKey)),
        );
        if (this.snapshot !== undefined && snapshot !== this.snapshot) {
          for (const slot of this.slots.values()) {
            if (!entries.some((e) => e.vaultKey === slot.key && e.watchEnabled && !e.conflict))
              this.drop(slot, "os_limit");
            else void this.recheck(slot);
          }
          this.emit("vaults.changed");
        }
        this.snapshot = snapshot;
      })
      .catch(() => {
        this.emit("vaults.changed");
      });
    return this.checking;
  }

  private tick() {
    const now = Date.now();
    const wake = now - this.last > 5000;
    this.last = now;
    void this.registryChanged();
    for (const slot of this.slots.values()) void this.recheck(slot, wake);
  }

  open(instance_id: string, signal: AbortSignal, session: Set<() => void>, entry?: VaultRegistryEntry) {
    const key = entry?.vaultKey ?? "";
    let close: () => void;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          const encoder = new TextEncoder();
          const send = (text: string) => {
            if ((controller.desiredSize ?? 0) <= 0) return close();
            controller.enqueue(encoder.encode(text));
          };
          const heartbeat = setInterval(() => send(": heartbeat\n\n"), 15000);
          close = () => {
            if (!this.streams.delete(sub)) return;
            session.delete(close);
            signal.removeEventListener("abort", close);
            clearInterval(heartbeat);
            if (!cancelled) controller.close();
            const slot = this.slots.get(key);
            if (slot && ![...this.streams].some((s) => s.key === key))
              slot.grace = setTimeout(() => this.drop(slot), 5000);
            if (!this.size) {
              clearInterval(this.timer);
              delete this.timer;
              this.snapshot = undefined;
            }
          };
          const sub = { key, send, close };
          const slot = entry?.watchEnabled ? this.activate(entry) : undefined;
          session.add(close);
          this.streams.add(sub);
          signal.addEventListener("abort", close, { once: true });
          if (!this.timer) {
            this.last = Date.now();
            this.timer = setInterval(() => this.tick(), 1000);
            void this.registryChanged();
          }
          send(frame("ready", key, { instance_id, watch: slot?.state ?? (entry ? "disabled" : "global") }));
          if (signal.aborted || this.closed) close();
        },
        cancel: () => {
          cancelled = true;
          close();
        },
      },
      { highWaterMark: 16 },
    );
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" } });
  }

  drain() {
    this.closed = true;
    this.emit("daemon.draining");
    for (const s of this.streams) s.close();
    for (const slot of this.slots.values()) this.drop(slot);
    return this.stopping;
  }
}
