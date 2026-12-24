import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { shellPage, type PreviewConfig } from "../config";
import {
  directions,
  type DesktopEntry,
  type DesktopStore,
  type Gesture,
  type Rect,
} from "./desktop-window-store";

export function Brand() {
  return (
    <svg width="17" height="14" viewBox="0 0 18 14" fill="currentColor" aria-hidden="true">
      <rect width="11" height="3.3" rx="1.65" />
      <rect x="13" width="5" height="3.3" rx="1.65" opacity=".55" />
      <rect x="3" y="5.3" width="15" height="3.3" rx="1.65" />
      <rect y="10.6" width="18" height="3.4" rx="1.7" />
    </svg>
  );
}

type Props = {
  config: PreviewConfig;
  entry: DesktopEntry;
  store: DesktopStore;
  active: boolean;
  shield: boolean;
  onGesture: (busy: boolean) => void;
  children: ReactNode;
};
export function DesktopWindow({ config, entry, store, active, shield, onGesture, children }: Props) {
  const { surface, rect, maximized } = entry;
  const mac = config.platform === "macos";
  const page = shellPage(surface);
  const browser = !page && config.host !== "desktop";
  const title = page?.title ?? (surface === "settings" ? "qbase · 设置" : "qbase");
  const frame = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (active) frame.current?.focus({ preventScroll: true });
  }, [active]);
  const drag = useRef<{ id: number; x: number; y: number; start: Rect; dir: Gesture } | null>(null);
  function begin(e: PointerEvent, dir: Gesture) {
    if (maximized || e.button !== 0 || !e.isPrimary || (e.target as Element).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: rect, dir };
    onGesture(true);
  }
  function move(e: PointerEvent) {
    const d = drag.current;
    if (d?.id === e.pointerId) store.transform(surface, d.start, d.dir, e.clientX - d.x, e.clientY - d.y);
  }
  function end(e: PointerEvent) {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    onGesture(false);
  }
  const toggle = () => store.toggleMaximize(surface);
  const close = (
    <button className="os-close" aria-label="关闭" onClick={() => store.close(surface)}>
      ×
    </button>
  );
  const minimize = (
    <button className="os-min" aria-label="最小化" onClick={() => store.minimize(surface)}>
      —
    </button>
  );
  const maximize = (
    <button className="os-max" aria-label={maximized ? "还原" : "最大化"} onClick={toggle}>
      {maximized ? "❐" : "□"}
    </button>
  );
  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label={title}
      className="os-window"
      data-surface={surface}
      data-active={active}
      hidden={entry.minimized}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, zIndex: entry.zIndex }}
      onPointerDownCapture={(event) => {
        if (!active) {
          event.preventDefault();
          store.open(surface);
        }
      }}
      onPointerMove={move}
      onLostPointerCapture={end}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <header
        className={mac ? "os-title preview-chrome-macos" : "os-title preview-chrome-windows"}
        onPointerDown={(e) => begin(e, "move")}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest("button")) toggle();
        }}
      >
        {mac ? (
          <div className="lights" inert={!active}>
            {close}
            {minimize}
            {maximize}
          </div>
        ) : (
          <Brand />
        )}
        <span>{title}</span>
        {!mac && (
          <div className="win-controls" inert={!active}>
            {minimize}
            {maximize}
            {close}
          </div>
        )}
      </header>
      {browser && (
        <div className="preview-chrome-browser" inert={!active}>
          <button
            aria-label="重新加载"
            onClick={(e) =>
              e.currentTarget.closest("section")?.querySelector("iframe")?.contentWindow?.location.reload()
            }
          >
            ↻
          </button>
          <code>http://127.0.0.1:54321/{surface === "settings" ? "#/settings" : ""}</code>
          {config.host === "browser-ro" ? "浏览器只读" : "浏览器可写"}
        </div>
      )}
      <div className="os-body">
        {children}
        {(!active || shield) && <div className="iframe-shield" />}
      </div>
      {!maximized &&
        directions.map((dir) => (
          <div
            key={dir}
            data-edge={dir}
            style={{ cursor: dir + "-resize" }}
            onPointerDown={(e) => begin(e, dir)}
          />
        ))}
    </section>
  );
}
