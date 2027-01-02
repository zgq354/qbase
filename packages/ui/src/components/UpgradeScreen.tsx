import { useState } from "react";
import type { UpgradeRequired } from "../store/app-store";

export function UpgradeScreen({ desktop, state }: { desktop: boolean; state: UpgradeRequired }) {
  const [attempted, setAttempted] = useState(false);
  const reload = !attempted && !desktop && state.canReload && state.target === "ui" && state.reload?.available() && state.reload;

  return (
    <main className="expired-screen">
      <div className="card empty-card">
        <h2>{reload ? "页面需要重新加载" : "请更新或重启 qbase"}</h2>
        <p>当前页面和本地服务的版本不兼容。你的知识库文件夹、笔记和 Git 历史都保留在本机，不受影响。</p>
        {desktop ? (
          <p>请关闭此窗口，从系统托盘重新打开。如果仍有提示，请从 <strong>https://<wbr />qbase.zgq.me/</strong> 下载最新版。</p>
        ) : reload ? (
          <button type="button" className="primary" onClick={() => { setAttempted(true); reload.run(); }}>重新加载页面</button>
        ) : (
          <p>请更新并重启 qbase，然后从应用重新打开页面。</p>
        )}
      </div>
    </main>
  );
}
