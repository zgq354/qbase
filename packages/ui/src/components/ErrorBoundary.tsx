import { Component, type ErrorInfo, type ReactNode } from "react";
import type { ClientErrorInput, ClientErrorSurface } from "../platform/error-reporting";

export type ErrorBoundaryProps = {
  children: ReactNode;
  surface: ClientErrorSurface;
  onError?: (input: ClientErrorInput) => void;
  onOpenLogs?: (() => void) | undefined;
};

type ErrorBoundaryState = { failed: boolean };

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    try {
      this.props.onError?.({
        kind: "react_boundary",
        name: error.name,
        message: error.message,
        stack: `${error.stack ?? ""}\n${info.componentStack ?? ""}`,
      });
    } catch {
      // Reporting must never break the fallback itself.
    }
  }

  private reload = () => {
    this.setState({ failed: false });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { onOpenLogs } = this.props;
    return (
      <main className="error-screen">
        <div className="card empty-card">
          <h2>页面显示遇到异常</h2>
          <p className="muted-copy">
            你的本地知识库与笔记均不受影响。可以尝试重新加载，或打开日志目录查看排查信息。
          </p>
          <div className="action-row">
            <button type="button" className="primary" onClick={this.reload}>重新加载</button>
            {onOpenLogs && (
              <button type="button" className="mini-btn" onClick={onOpenLogs}>打开日志目录</button>
            )}
          </div>
        </div>
      </main>
    );
  }
}
