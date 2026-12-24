import { Activity, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ModuleSkeleton } from "./ModuleSkeleton";

export type KeepAliveTab<K extends string> = {
  key: K;
  layout?: "scroll" | "viewport";
  fallback?: ReactNode;
  render: () => ReactNode;
};

export type KeepAliveTabsProps<K extends string> = {
  activeKey: K;
  header?: ReactNode;
  tabs: ReadonlyArray<KeepAliveTab<K>>;
  fallback?: ReactNode;
};

function KeepAlivePane({
  isActive,
  layout = "scroll",
  header,
  fallback,
  children,
}: {
  isActive: boolean;
  layout: KeepAliveTab<string>["layout"];
  header: ReactNode;
  fallback: ReactNode;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef(0);

  // React 19 <Activity mode="hidden"> hides host nodes with display:none, which resets
  // scrollTop on scroll containers in WebKit/Blink. Persist and restore synchronously on show.
  useLayoutEffect(() => {
    if (layout === "scroll" && isActive && scrollRef.current) {
      scrollRef.current.scrollTop = savedScrollTop.current;
    }
  }, [isActive, layout]);

  return (
    <div
      ref={scrollRef}
      className={layout === "viewport" ? "tab-pane-viewport" : "tab-pane-scroll"}
      aria-hidden={!isActive || undefined}
      onScroll={layout === "viewport" ? undefined : (event) => {
        if (isActive) savedScrollTop.current = event.currentTarget.scrollTop;
      }}
    >
      {isActive && header}
      <Suspense fallback={fallback}>{children}</Suspense>
    </div>
  );
}

// L3 Keep-Alive via React 19 <Activity>:
// - Unvisited tabs remain unmounted until first visit (preserving React.lazy code splitting).
// - Once visited, each tab's <Activity> boundary stays mounted and only toggles mode ("visible" | "hidden"),
//   preserving DOM, scroll position, and local UI state while suspending hidden effects.
export function KeepAliveTabs<K extends string>({ activeKey, tabs, fallback, header }: KeepAliveTabsProps<K>) {
  const [visited, setVisited] = useState<K[]>(() => [activeKey]);

  useEffect(() => {
    setVisited((prev) => (prev.includes(activeKey) ? prev : [...prev, activeKey]));
  }, [activeKey]);

  const tabMap = new Map(tabs.map((tab) => [tab.key, tab]));
  const renderedKeys = visited.includes(activeKey) ? visited : [...visited, activeKey];
  const resolvedFallback = fallback ?? <ModuleSkeleton preset="cards" />;

  return (
    <div className="keep-alive-host">
      {renderedKeys.map((key) => {
        const tab = tabMap.get(key);
        if (!tab) return null;
        const isActive = key === activeKey;
        return (
          <Activity key={key} mode={isActive ? "visible" : "hidden"}>
            <KeepAlivePane
              isActive={isActive}
              layout={tab.layout}
              header={header}
              fallback={tab.fallback ?? resolvedFallback}
            >
              {tab.render()}
            </KeepAlivePane>
          </Activity>
        );
      })}
    </div>
  );
}
