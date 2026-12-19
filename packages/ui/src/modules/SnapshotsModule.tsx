import { decodeHistory, type Vault } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { formatRelativeTime } from "../format";
import { useRead } from "../hooks";

export type SnapshotsProps = {
  client: Client;
  vault: Vault;
  revision: number;
  showHeader?: boolean;
};

export default function SnapshotsModule({ client, vault, revision, showHeader = true }: SnapshotsProps) {
  const history = useRead(client, `vaults/${vault.vaultKey}/snapshots?limit=50`, decodeHistory, revision);

  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>版本历史</h1>
          {history.data && <span className="muted-copy">共 {history.data.length} 条记录</span>}
        </div>
      )}

      <section className="card">
        <div className="card-head">
          <h2>最近版本</h2>
          {history.data && <span className="muted-copy">共 {history.data.length} 条</span>}
        </div>
        {history.data?.length ? (
          <div className="list-stack">
            {history.data.map((item) => (
              <div className="list-row" key={item.commit}>
                <code className="commit-hash">{item.commit.slice(0, 8)}</code>
                <div className="list-main">
                  <span className="list-title">{item.message || "（无备注）"}</span>
                </div>
                <time className="muted-copy" title={new Date(item.date).toLocaleString()}>
                  {formatRelativeTime(item.date)}
                </time>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted-copy">{history.error ?? (history.data ? "暂无历史版本" : "正在读取版本历史…")}</p>
        )}
      </section>
    </div>
  );
}
