export type ErrorFallbackCardProps = {
  onReload: () => void;
  onOpenLogs?: (() => void) | undefined;
};

// 渲染异常的统一恢复卡。不展示原始堆栈、内部错误码或路径。
export function ErrorFallbackCard({ onReload, onOpenLogs }: ErrorFallbackCardProps) {
  return (
    <main className="error-screen">
      <div className="card empty-card">
        <h2>页面显示遇到异常</h2>
        <p className="muted-copy">
          你的本地知识库与笔记均不受影响。可以尝试重新加载，或打开日志目录查看排查信息。
        </p>
        <div className="action-row">
          <button type="button" className="primary" onClick={onReload}>重新加载</button>
          {onOpenLogs && (
            <button type="button" className="mini-btn" onClick={onOpenLogs}>打开日志目录</button>
          )}
        </div>
      </div>
    </main>
  );
}
