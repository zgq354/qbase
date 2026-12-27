import { useEffect, useState, type ReactNode } from "react";
import { Brand } from "./Brand";

export const DEFAULT_SKELETON_REVEAL_DELAY_MS = 120;
export const BOOT_REVEAL_DELAY_MS = 200;

export function remainingBootRevealDelayMs(elapsedMs?: number): number {
  if (elapsedMs !== undefined) return Math.max(0, Math.round(BOOT_REVEAL_DELAY_MS - elapsedMs));
  if (typeof window !== "undefined" && typeof performance !== "undefined" && typeof performance.now === "function") {
    return Math.max(0, Math.round(BOOT_REVEAL_DELAY_MS - performance.now()));
  }
  return BOOT_REVEAL_DELAY_MS;
}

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

export function BootScreen({
  label = "正在读取知识库",
  revealDelayMs = remainingBootRevealDelayMs(),
}: { label?: string; revealDelayMs?: number }) {
  return (
    <DelayedFallback delayMs={revealDelayMs}>
      <div className="boot-screen" role="status" aria-busy="true" aria-label={label}>
        <Brand />
      </div>
    </DelayedFallback>
  );
}

type ModuleSkeletonProps = {
  preset?: "overview" | "cards" | "settings" | "onboarding";
  section?: "versions" | "backup" | "integrations";
  showAutostart?: boolean;
  label?: string;
  revealDelayMs?: number;
  mode?: "welcome" | "dialog";
};

export function ModuleSkeleton({
  preset = "cards",
  section = "versions",
  showAutostart = false,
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
        ) : preset === "settings" ? (
          <>
            <SkeletonCard layout="vaults" />
            {showAutostart && <SkeletonCard layout="autostart" />}
            <SkeletonCard layout="action" />
            <SkeletonCard layout="health" />
            <SkeletonCard layout="text" />
          </>
        ) : preset === "overview" ? (
          <>
            <section className="card accumulation-card">
              <div className="accumulation-skeleton">
                <div className="skeleton-bar narrow" />
                <div className="skeleton-bar wide" />
              </div>
            </section>
            <SkeletonCard layout="text" />
            <SkeletonCard layout="text" />
          </>
        ) : (
          <>
            <SkeletonCard layout={section} />
            <SkeletonCard layout={section === "versions" ? "details" : "text"} />
            {section !== "versions" && <SkeletonCard layout="text" />}
          </>
        )}
      </div>
    </DelayedFallback>
  );
}

const rowCounts = {
  vaults: 2, health: 3, versions: 6, integrations: 6, backup: 2,
  action: 1, autostart: 1, text: 2, details: 5,
};
type RowLayout = keyof typeof rowCounts;

export function SkeletonRows({ layout, label }: { layout: RowLayout; label?: string }) {
  return (
    <div className={`skeleton-stack skeleton-${layout}`}
      role={label ? "status" : undefined} aria-busy={label ? true : undefined} aria-label={label}>
      {layout === "integrations" && <span className="skeleton-bar narrow" />}
      {Array.from({ length: rowCounts[layout] }, (_, i) => (
        <div key={i} className="skeleton-row" aria-hidden="true">
          <span className={`skeleton-bar ${i % 2 ? "narrow" : "wide"}`} />
          {layout === "backup" && <span className="skeleton-bar" />}
          {(layout === "health" || layout === "backup") && <span className="skeleton-bar wide" />}
          {layout !== "text" && layout !== "details" && layout !== "health" && <span className="skeleton-pill" />}
        </div>
      ))}
    </div>
  );
}

function SkeletonCard({ layout }: { layout: RowLayout }) {
  return (
    <section className="card">
      <div className="card-head">
        <span className="skeleton-bar narrow" />
      </div>
      {(layout === "backup" || layout === "integrations") && <span className="skeleton-bar wide" />}
      <SkeletonRows layout={layout} />
    </section>
  );
}
