import { Component, type ErrorInfo, type ReactNode } from "react";
import { ErrorFallbackCard } from "./ErrorFallbackCard";
import type { ClientErrorInput, ClientErrorSurface } from "../platform/error-reporting";

export type ErrorBoundaryProps = {
  children: ReactNode;
  surface: ClientErrorSurface;
  onError?: (input: ClientErrorInput) => void;
  onOpenLogs?: (() => void) | undefined;
};

type ErrorBoundaryState = { failed: boolean };

// 最外层兜底：路由内层边界之外（窗口槽位、通知层、Provider 装配）的渲染错误。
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
    return <ErrorFallbackCard onReload={this.reload} onOpenLogs={this.props.onOpenLogs} />;
  }
}
