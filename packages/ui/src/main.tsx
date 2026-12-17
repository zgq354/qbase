import { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  decodeVaults,
  decodeStatus,
  decodeHistory,
  decodeCheck,
  decodeBackups,
  type GuiUpdate,
  type Vault,
} from "@qbase/core/daemon-protocol";
import { connect, expired, type Client } from "./client";
import { describe } from "./result";
import "./style.css";

function useRead<T>(client: Client, path: string, decode: (value: unknown) => T, revision: number) {
  const [state, set] = useState<{ path: string; data?: T; error?: string }>({ path: "" });
  useEffect(() => {
    if (!path) return;
    const c = new AbortController();
    client.read(path, decode, c.signal).then(
      (data) => {
        if (!c.signal.aborted) set({ path, data });
      },
      (e) => {
        if (!c.signal.aborted) set({ path, error: String(e) });
      },
    );
    return () => c.abort();
  }, [path, revision, client, decode]);
  return state.path === path ? state : { path };
}
const labels = { ready: "正常", missing: "目录缺失", conflict: "身份冲突", unavailable: "不可用" };
const gui_update: GuiUpdate = { state: "unavailable" };
function App({ client }: { client: Client }) {
  const [revision, bump] = useState(0);
  const refresh = () => bump((n) => n + 1);
  const [subscription, restart] = useState(0);
  const [selected, select] = useState("");
  const [connection, setConnection] = useState("连接中");
  const [degraded, degrade] = useState(false);
  const list = useRead(client, "vaults", decodeVaults, revision);
  const vault = list.data?.find((v) => v.vaultKey === selected) ?? list.data?.[0];
  const key = vault?.status === "ready" ? vault.vaultKey : "";
  const [results, setResults] = useState<Record<string, string>>({});
  const busy = useRef(false);
  const [pending, setPending] = useState("");
  useEffect(() => {
    const c = new AbortController();
    let timer: number | undefined;
    function queue() {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        refresh();
      }, 180);
    }
    window.addEventListener("focus", queue, { signal: c.signal });
    void client.events(
      key,
      c.signal,
      (e) => {
        if (e.type === "ready") {
          setConnection("已连接");
          degrade(["disabled", "os_limit", "preempted"].includes(String(e.payload.watch)));
        }
        if (e.type === "watch.degraded") degrade(true);
        if (!e.vaultKey || e.vaultKey === key) queue();
      },
      () => setConnection("重新连接中"),
    );
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [client, key, subscription]);
  async function submit(op: "snapshot" | "backup/sync", fingerprint: string, options: object) {
    if (busy.current || !key) return;
    busy.current = true;
    setPending(key);
    try {
      const message = describe(await client.write(key, op, fingerprint, options));
      setResults((r) => ({ ...r, [key]: message }));
    } finally {
      busy.current = false;
      setPending("");
      refresh();
    }
  }
  return (
    <div className="desk">
      <aside>
        <strong>qbase</strong>
        <h2>本地仓库</h2>
        {list.data?.map((v) => (
          <button className="vault" aria-pressed={v === vault} key={v.vaultKey} onClick={() => select(v.vaultKey)}>
            {v.name}
            <small>
              {labels[v.status]} · {v.writable ? "可写" : "只读"}
            </small>
            {v.warnings.map((w, i) => (
              <small key={i}>{w.code}</small>
            ))}
          </button>
        ))}
      </aside>
      <main>
        <header>
          <span>
            {connection} · {client.scope === "read" ? "只读" : "可读写"}
          </span>
          {gui_update.state === "available" && <span>有新版本</span>}
          {degraded && (
            <>
              <span>自动监视受限</span>
              <button onClick={() => restart((n) => n + 1)}>重新订阅</button>
            </>
          )}
          <button onClick={refresh}>刷新</button>
        </header>
        {!vault ? (
          <p>{list.error ?? (list.data ? "暂无登记仓库" : "正在读取仓库…")}</p>
        ) : (
          <>
            <h1>{vault.name}</h1>
            <output aria-live="polite">{pending === key ? "操作进行中…" : results[vault.vaultKey]}</output>
            {key ? (
              <Workspace
                key={key}
                {...{ client, vault, revision, submit }}
                disabled={!!pending || connection !== "已连接" || !vault.writable || client.scope !== "read_write"}
              />
            ) : (
              <p>{labels[vault.status]}，请检查仓库登记信息。</p>
            )}
          </>
        )}
      </main>
    </div>
  );
}

function Workspace({
  client,
  vault,
  revision,
  disabled,
  submit,
}: {
  client: Client;
  vault: Vault;
  revision: number;
  disabled: boolean;
  submit: (op: "snapshot" | "backup/sync", fingerprint: string, options: object) => void;
}) {
  const path = "vaults/" + vault.vaultKey + "/";
  const status = useRead(client, path + "status", decodeStatus, revision);
  const history = useRead(client, path + "snapshots?limit=20", decodeHistory, revision);
  const backups = useRead(client, path + "backups", decodeBackups, revision);
  const [run, check] = useState(0);
  const report = useRead(client, run ? path + "check" : "", decodeCheck, run);
  const [message, edit] = useState("");
  const s = status.data;
  const fp = s?.vaultFingerprint;
  const blocked = disabled || !fp || fp !== vault.vaultFingerprint;
  return (
    <>
      <section>
        <h2>工作区改动</h2>
        {!s ? (
          (status.error ?? "正在读取改动…")
        ) : (
          <>
            <small>
              {s.clean
                ? "工作区干净"
                : s.entries.length + " 项改动 · " + s.staged + " 项已暂存 · " + s.untracked + " 项未跟踪"}
            </small>
            <div className="files">
              {s.entries.map((e, i) => (
                <div key={i}>
                  <code>{e.status}</code>
                  {e.path}
                </div>
              ))}
            </div>
            <div className="row">
              <input
                aria-label="快照说明"
                placeholder="快照说明（可选）"
                value={message}
                disabled={blocked}
                onChange={(e) => edit(e.target.value)}
              />
              <button
                className="primary"
                disabled={blocked}
                onClick={() => fp && submit("snapshot", fp, message.trim() ? { message } : {})}
              >
                创建快照
              </button>
            </div>
          </>
        )}
      </section>
      <section>
        <h2>最近快照</h2>
        {history.data?.length
          ? history.data.map((h) => (
              <div className="row" key={h.commit}>
                <code>{h.commit.slice(0, 8)}</code>
                <span>{h.message}</span>
                <time>{new Date(h.date).toLocaleString()}</time>
              </div>
            ))
          : (history.error ?? (history.data ? "暂无快照" : "正在读取历史…"))}
      </section>
      <section>
        <div className="row">
          <h2>本地备份</h2>
          <button disabled={blocked || !backups.data?.length} onClick={() => fp && submit("backup/sync", fp, {})}>
            同步全部
          </button>
        </div>
        {backups.data?.length
          ? backups.data.map((b) => (
              <div className="row" key={b.name}>
                <span>{b.name}</span>
                <small>
                  {b.online ? "在线" : "离线"}
                  {b.autoOnSnapshot ? " · 自动备份" : ""}
                </small>
                <button disabled={blocked} onClick={() => fp && submit("backup/sync", fp, { targetName: b.name })}>
                  同步
                </button>
              </div>
            ))
          : (backups.error ?? (backups.data ? "尚未配置备份目标" : "正在读取备份…"))}
      </section>
      <section>
        <div className="row">
          <h2>仓库体检</h2>
          <button onClick={() => check((n) => n + 1)}>立即体检</button>
        </div>
        {run > 0 &&
          (report.data ? (
            <>
              <p>{report.data.report.ok ? "检查通过" : "发现需要处理的问题"}</p>
              <pre>{JSON.stringify(report.data, null, 2)}</pre>
            </>
          ) : (
            (report.error ?? "正在检查…")
          ))}
      </section>
    </>
  );
}
const root = createRoot(document.getElementById("app")!);
const stop = () => root.render(<main role="alert">{expired}。若有未完成操作，结果未知，请核对历史与备份。</main>);
connect(stop)
  .then((client) => root.render(<App client={client} />))
  .catch(stop);
