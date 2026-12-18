import {
  decodeReply,
  decodeEvent,
  decodeOutcome,
  type GuiUpdate,
  type Scope,
  type Outcome,
  type DaemonEvent,
} from "@qbase/core/daemon-protocol";
type Grant = { token: string; scope: Scope; gui_update?: GuiUpdate };
declare global {
  interface Window {
    qbaseSession?: string | Grant;
  }
}
let injected = window.qbaseSession;
delete window.qbaseSession;
export const guiUpdate: GuiUpdate = typeof injected === "object" && injected?.gui_update?.state === "available"
  ? { state: "available" } : { state: "unavailable" };
const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
history.replaceState(null, "", "/");
export const desktop = !!injected;
export const expired = desktop ? "会话失效，等待桌面端重新连接" : "会话失效，请重新运行 qbase ui";
async function identity(signal?: AbortSignal) {
  const r = await fetch("/v1/health", { redirect: "error", signal: signal ?? null });
  const id = (await r.json()).data.instance_id;
  if (!r.ok || typeof id !== "string" || !id) throw Error();
  return id;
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
    async read<T>(path: string, decode: (value: unknown) => T, signal: AbortSignal) {
      const reply = decodeReply(
        await (await request(path, AbortSignal.any([signal, AbortSignal.timeout(15000)]))).text(),
      );
      if (!reply.ok) throw Error(reply.code);
      return decode(reply.data);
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
