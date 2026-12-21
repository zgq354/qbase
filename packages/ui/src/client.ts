import {
  decodeReply,
  decodeEvent,
  decodeOutcome,
  decodeUpdateCheck,
  type GuiUpdate,
  type Scope,
  type Outcome,
  type DaemonEvent,
  type UpdateCheckReport,
} from "@qbase/core/daemon-protocol";

export type Surface = "main" | "settings";

export type DaemonHealth = {
  pid?: number;
  instance_id?: string;
  install_id?: string;
  release_id?: string;
  channel?: string;
  daemon_version?: string;
  ui_mode?: string;
  ui_version?: string | null;
  max_scope?: string;
  draining?: boolean;
  in_flight?: number;
};

type Grant = {
  token: string;
  scope: Scope;
  gui_update?: GuiUpdate;
  surface?: Surface;
};

declare global {
  interface Window {
    qbaseSession?: string | Grant;
  }
}

function parseSurfaceFromHash(hash: string): Surface {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (trimmed === "/settings" || trimmed.startsWith("/settings?") || trimmed === "surface=settings") {
    return "settings";
  }
  const params = new URLSearchParams(trimmed);
  return params.get("surface") === "settings" ? "settings" : "main";
}

let injected = window.qbaseSession;
delete window.qbaseSession;

export const desktop = !!injected;
export const guiUpdate: GuiUpdate =
  typeof injected === "object" && injected?.gui_update?.state === "available"
    ? { state: "available" }
    : { state: "unavailable" };

const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
const ticket = new URLSearchParams(rawHash).get("ticket");

export const initialSurface: Surface =
  typeof injected === "object" && injected?.surface === "settings"
    ? "settings"
    : desktop
      ? "main"
      : parseSurfaceFromHash(location.hash);

function resolveInitialBrowserUrl(): string {
  if (desktop) return "/";
  if (initialSurface === "settings") return "#/settings";
  if (!ticket && rawHash.startsWith("/")) return "#" + rawHash;
  return "/";
}

history.replaceState(null, "", resolveInitialBrowserUrl());

export function subscribeBrowserSurface(onChange: (surface: Surface) => void): () => void {
  if (desktop) return () => {};
  const handler = () => onChange(parseSurfaceFromHash(location.hash));
  window.addEventListener("hashchange", handler);
  return () => window.removeEventListener("hashchange", handler);
}

export function openSurface(surface: Surface): void {
  if (desktop) {
    if (surface === "settings") {
      window.open(location.origin + "/#surface=settings", "_blank");
    }
    return;
  }
  location.hash = surface === "settings" ? "#/settings" : "";
}

export const expired = desktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui";

async function identity(signal?: AbortSignal) {
  const r = await fetch("/v1/health", { redirect: "error", signal: signal ?? null });
  const id = (await r.json()).data.instance_id;
  if (!r.ok || typeof id !== "string" || !id) throw Error();
  return id;
}

function decodeHealth(value: unknown): DaemonHealth {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid health payload");
  return value as DaemonHealth;
}

export async function connect(stop: () => void) {
  const instance = await identity(AbortSignal.timeout(5000));
  let grant: Grant | undefined = typeof injected === "string" ? { token: injected, scope: "read" } : injected;
  injected = undefined;
  if (!desktop && ticket) {
    const r = await fetch("/v1/auth/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw Error();
    grant = { token: (await r.json()).data.session_token, scope: "read" };
  }
  if (!grant || !/^([a-f0-9]{64})$/.test(grant.token)) throw Error();
  let token = grant.token;
  const end = () => {
    token = "";
    stop();
  };
  async function request(path: string, signal: AbortSignal, body?: unknown) {
    if (!token) throw Error(expired);
    if ((await identity(signal)) !== instance) {
      end();
      throw Error(expired);
    }
    if (!token) throw Error(expired);
    const res = await fetch("/v1/" + path, {
      signal,
      redirect: "error",
      headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401 || res.status === 503) {
      end();
      throw Error(expired);
    }
    return res;
  }
  return {
    scope: grant.scope,
    isActive: () => Boolean(token),
    async read<T>(path: string, decode: (value: unknown) => T, signal: AbortSignal) {
      const reply = decodeReply(
        await (await request(path, AbortSignal.any([signal, AbortSignal.timeout(15000)]))).text(),
      );
      if (!reply.ok) throw Error(reply.code);
      return decode(reply.data);
    },
    async readHealth(signal: AbortSignal): Promise<DaemonHealth> {
      const reply = decodeReply(
        await (await request("health", AbortSignal.any([signal, AbortSignal.timeout(15000)]))).text(),
      );
      if (!reply.ok) throw Error(reply.code);
      return decodeHealth(reply.data);
    },
    async checkUpdates(signal: AbortSignal): Promise<UpdateCheckReport> {
      const reply = decodeReply(
        await (await request("update/check", AbortSignal.any([signal, AbortSignal.timeout(20000)]))).text(),
      );
      if (!reply.ok) throw Error(reply.code);
      return decodeUpdateCheck(reply.data);
    },
    async openBackupDir(key: string, targetName: string): Promise<void> {
      const res = await request("vaults/" + key + "/backup/open", AbortSignal.timeout(10000), { targetName });
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Error(reply.code);
    },
    async openVault(key: string, target: "folder" | "obsidian" = "folder"): Promise<void> {
      const res = await request("vaults/" + key + "/open", AbortSignal.timeout(10000), { target });
      const reply = decodeReply(await res.text());
      if (!reply.ok) throw Error(reply.code);
    },
    async write(
      key: string,
      op: "snapshot" | "backup/sync",
      expectedVaultFingerprint: string,
      options: object,
    ): Promise<Outcome> {
      const requestId = crypto.randomUUID();
      try {
        const res = await request("vaults/" + key + "/" + op, AbortSignal.timeout(60000), {
          requestId,
          expectedVaultFingerprint,
          ...options,
        });
        const source = await res.text();
        return token ? decodeOutcome(res.status, source, op) : { outcome: "unknown" };
      } catch {
        // A lost response may follow a completed commit. Only look up this session's receipt.
        if (token)
          try {
            const r = await request("requests/" + requestId, AbortSignal.timeout(4000));
            const source = await r.text();
            if (token) return decodeOutcome(r.status, source, op, true);
          } catch {}
        return { outcome: "unknown" };
      }
    },
    async events(key: string, signal: AbortSignal, onEvent: (e: DaemonEvent) => void, reconnect: () => void) {
      while (token && !signal.aborted) {
        try {
          const res = await request("events" + (key ? "?vaultKey=" + key : ""), signal);
          if (!res.ok || !res.body) throw Error();
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = "";
          try {
            while (token && !signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += value;
              const frames = buffer.split("\n\n");
              buffer = frames.pop()!;
              for (const frame of frames) {
                const data = frame.split("\n").find((l) => l.startsWith("data: "));
                if (!data) continue;
                const e = decodeEvent(data.slice(6));
                if (e.type === "daemon.draining" || (e.type === "ready" && e.payload.instance_id !== instance)) {
                  end();
                  return;
                }
                if (!signal.aborted) onEvent(e);
              }
            }
          } finally {
            await reader.cancel();
          }
        } catch {}
        if (!signal.aborted && token) {
          reconnect();
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    },
  };
}
export type Client = Awaited<ReturnType<typeof connect>>;
