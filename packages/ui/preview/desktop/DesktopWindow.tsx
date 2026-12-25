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

type CaptionAction = "close" | "minimize" | "maximize" | "restore";

function CaptionIcon({ action, mac }: { action: CaptionAction; mac: boolean }) {
  const size = mac ? 7 : 10;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth={mac ? 1.5 : 1.15}
    >
      {action === "close" && <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />}
      {action === "minimize" && <path d="M1 5.5h8" />}
      {action === "maximize" &&
        (mac ? <path d="M1 5h8M5 1v8" /> : <rect x="1" y="1" width="8" height="8" rx="1" />)}
      {action === "restore" && (
        <>
          <path d="M3 3V1.5h5.5V7H7" />
          <rect x="1.5" y="3" width="5.5" height="5.5" rx="0.6" />
        </>
      )}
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
      <CaptionIcon mac={mac} action="close" />
    </button>
  );
  const minimize = (
    <button className="os-min" aria-label="最小化" onClick={() => store.minimize(surface)}>
      <CaptionIcon mac={mac} action="minimize" />
    </button>
  );
  const maximize = (
    <button className="os-max" aria-label={maximized ? "还原" : "最大化"} onClick={toggle}>
      <CaptionIcon mac={mac} action={maximized ? "restore" : "maximize"} />
    </button>
  );
  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label={title}
      className={browser ? "os-window browser-window" : "os-window"}
      data-surface={surface}
      data-active={active}
      data-left-clipped={(rect.x < 0 && rect.x + rect.width < 170) || undefined}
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
        className={
          browser
            ? "os-title chrome-tab-strip"
            : mac
              ? "os-title preview-chrome-macos"
              : "os-title preview-chrome-windows"
        }
        onPointerDown={(e) => begin(e, "move")}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest("button")) toggle();
        }}
      >
        {mac && (
          <div className="lights" inert={!active}>
            {close}
            {minimize}
            {maximize}
          </div>
        )}
        {browser ? (
          <>
            <div className="chrome-tab">
              <Brand />
              <span>{title}</span>
              <button aria-label="关闭标签页" inert={!active} onClick={() => store.close(surface)}>
                ×
              </button>
            </div>
            <span className="chrome-new-tab" aria-hidden="true">
              +
            </span>
          </>
        ) : (
          <>
            {!mac && <Brand />}
            <span>{title}</span>
          </>
        )}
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
          <button disabled aria-label="后退">
            ←
          </button>
          <button disabled aria-label="前进">
            →
          </button>
          <button
            aria-label="重新加载"
            onClick={() => frame.current?.querySelector("iframe")?.contentWindow?.location.reload()}
          >
            ↻
          </button>
          <div className="chrome-omnibox">
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              stroke="currentColor"
              fill="none"
              aria-hidden="true"
            >
              <path d="M2 5h12M2 11h12" />
              <g fill="var(--chrome-surface)">
                <circle cx="6" cy="5" r="2" />
                <circle cx="10" cy="11" r="2" />
              </g>
            </svg>
            <span className="chrome-address">
              http://127.0.0.1:54321/{surface === "settings" ? "#/settings" : ""}
            </span>
            <span className="chrome-mode">{config.host === "browser-ro" ? "只读" : "可写"}</span>
            <span className="chrome-star" aria-hidden="true">
              ☆
            </span>
          </div>
          <span className="chrome-more" aria-hidden="true">
            ⋮
          </span>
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
