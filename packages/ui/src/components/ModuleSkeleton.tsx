import { useEffect, useState, type ReactNode } from "react";
import { Brand } from "./Brand";

export const DEFAULT_SKELETON_REVEAL_DELAY_MS = 120;

export function DelayedFallback({
  delayMs = DEFAULT_SKELETON_REVEAL_DELAY_MS,
  placeholder = null,
  children,
}: {
  delayMs?: number;
  placeholder?: ReactNode;
  children: ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = setTimeout(() => setRevealed(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  return delayMs <= 0 || revealed ? children : placeholder;
}

export function BootScreen({ label = "正在读取知识库" }: { label?: string }) {
  return (
    <DelayedFallback delayMs={DEFAULT_SKELETON_REVEAL_DELAY_MS}>
      <div className="boot-screen" role="status" aria-busy="true" aria-label={label}>
        <Brand />
        <div className="skeleton-bar" />
      </div>
    </DelayedFallback>
  );
}

type ModuleSkeletonProps = {
  preset?: "overview" | "cards" | "settings" | "onboarding";
  label?: string;
  revealDelayMs?: number;
  mode?: "welcome" | "dialog";
};

export function ModuleSkeleton({
  preset = "cards",
  label = "正在加载页面内容",
  revealDelayMs = DEFAULT_SKELETON_REVEAL_DELAY_MS,
  mode = "welcome",
}: ModuleSkeletonProps) {
  const frame = preset === "onboarding" ? `onboarding-${mode}-inner` : "module-stack";
  return (
    <DelayedFallback
      delayMs={revealDelayMs}
      placeholder={
        preset === "onboarding" && mode === "dialog" ? (
          <div className="onboarding-dialog-inner" aria-hidden="true" />
        ) : null
      }
    >
      <div className={frame} role="status" aria-busy="true" aria-label={label}>
        {preset === "onboarding" ? (
          <>
            <div className="onboarding-mode-grid">
              <div className="skeleton-card" />
              <div className="skeleton-card" />
            </div>
            <div className="skeleton-bar wide" />
            <div className="skeleton-bar narrow" />
          </>
        ) : (
          <>
            {preset === "overview" && (
              <section className="card accumulation-card">
                <div className="accumulation-skeleton">
                  <div className="skeleton-bar narrow" />
                  <div className="skeleton-bar wide" />
                </div>
              </section>
            )}
            <SkeletonCard />
            {preset === "settings" ? <SkeletonCard compact /> : <SkeletonCard />}
          </>
        )}
      </div>
    </DelayedFallback>
  );
}

function SkeletonCard({ compact = false }) {
  return (
    <section className="card">
      <div className="card-head">
        <span className="skeleton-bar narrow" />
        <span className="skeleton-pill" />
      </div>
      <div className="skeleton-stack">
        <div className="skeleton-bar wide" />
        {!compact && <div className="skeleton-bar narrow" />}
      </div>
    </section>
  );
}
