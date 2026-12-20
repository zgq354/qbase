import { Activity, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type KeepAliveTab<K extends string> = {
  key: K;
  render: () => ReactNode;
};

export type KeepAliveTabsProps<K extends string> = {
  activeKey: K;
  tabs: ReadonlyArray<KeepAliveTab<K>>;
  fallback?: ReactNode;
};

function KeepAlivePane({
  isActive,
  fallback,
  children,
}: {
  isActive: boolean;
  fallback: ReactNode;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef(0);

  // React 19 <Activity mode="hidden"> hides host nodes with display:none, which resets
  // scrollTop on scroll containers in WebKit/Blink. Persist and restore synchronously on show.
  useLayoutEffect(() => {
    if (isActive && scrollRef.current) {
      scrollRef.current.scrollTop = savedScrollTop.current;
    }
  }, [isActive]);

  return (
    <div
      ref={scrollRef}
      className="tab-pane-scroll"
      aria-hidden={!isActive || undefined}
      onScroll={(event) => {
        if (isActive) savedScrollTop.current = event.currentTarget.scrollTop;
      }}
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </div>
  );
}

// L3 Keep-Alive via React 19 <Activity>:
// - Unvisited tabs remain unmounted until first visit (preserving React.lazy code splitting).
// - Once visited, each tab's <Activity> boundary stays mounted and only toggles mode ("visible" | "hidden"),
//   preserving DOM, scroll position, and local UI state while suspending hidden effects.
export function KeepAliveTabs<K extends string>({ activeKey, tabs, fallback }: KeepAliveTabsProps<K>) {
  const [visited, setVisited] = useState<K[]>(() => [activeKey]);

  useEffect(() => {
    setVisited((prev) => (prev.includes(activeKey) ? prev : [...prev, activeKey]));
  }, [activeKey]);

  const tabMap = new Map(tabs.map((tab) => [tab.key, tab]));
  const renderedKeys = visited.includes(activeKey) ? visited : [...visited, activeKey];
  const resolvedFallback = fallback ?? <div className="module-loading">正在加载模块…</div>;

  return (
    <div className="keep-alive-host">
      {renderedKeys.map((key) => {
        const tab = tabMap.get(key);
        if (!tab) return null;
        const isActive = key === activeKey;
        return (
          <Activity key={key} mode={isActive ? "visible" : "hidden"}>
            <KeepAlivePane isActive={isActive} fallback={resolvedFallback}>
              {tab.render()}
            </KeepAlivePane>
          </Activity>
        );
      })}
    </div>
  );
}
