import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import type { PreviewPlatform } from "../config";
import { getMockDirectoryPresets } from "../mocks/mock-client";
import "./directory-picker.css";

type Props = {
  platform: PreviewPlatform;
  zIndex: number;
  onResult: (path: string | null) => void;
};

function FolderIcon({ mac }: { mac: boolean }) {
  return (
    <svg aria-hidden="true" width="32" height="28" viewBox="0 0 32 28">
      <path fill={mac ? "#2689cc" : "#d99624"} d="M1 5Q1 2 4 2H12L15 5H28Q31 5 31 8V23H1Z" />
      <rect x="3" y="7" width="26" height="13" rx="1" fill="#fff" opacity=".85" />
      <path fill={mac ? "#66c8fa" : "#ffcf59"} d="M1 10H31V23Q31 26 28 26H4Q1 26 1 23Z" />
      <path stroke="#fff" opacity=".45" d="M2 11H30" />
    </svg>
  );
}

export function OsDirectoryPicker({ platform, zIndex, onResult }: Props) {
  const mac = platform === "macos";
  const title = mac ? "选择知识库文件夹" : "选择文件夹";
  const presets = getMockDirectoryPresets(platform);
  const [path, setPath] = useState("");
  const [location, setLocation] = useState("");
  const places = [
    { label: mac ? "个人目录" : "主目录", id: "" },
    { label: "文档", id: "existing-qbase" },
    { label: mac ? "iCloud 云盘" : "OneDrive", id: "cloud-sync" },
    { label: mac ? "开发项目" : "项目", id: "code-repo" },
  ];
  const panel = useRef<HTMLFormElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  function position(x: number, y: number) {
    const node = panel.current!;
    const stage = node.parentElement!;
    node.style.left = Math.max(0, Math.min(x, stage.clientWidth - node.offsetWidth)) + "px";
    node.style.top = Math.max(0, Math.min(y, stage.clientHeight - node.offsetHeight)) + "px";
  }
  useLayoutEffect(() => {
    const node = panel.current!;
    const stage = node.parentElement!;
    position((stage.clientWidth - node.offsetWidth) / 2, (stage.clientHeight - node.offsetHeight) / 2);
    node.focus();
    const observer = new ResizeObserver(() => position(node.offsetLeft, node.offsetTop));
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    function cancelOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onResult(null);
    }
    window.addEventListener("keydown", cancelOnEscape, true);
    return () => window.removeEventListener("keydown", cancelOnEscape, true);
  }, [onResult]);

  function start(e: PointerEvent<HTMLElement>) {
    if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      id: e.pointerId,
      x: e.clientX - panel.current!.offsetLeft,
      y: e.clientY - panel.current!.offsetTop,
    };
  }
  const cancel = (
    <button type="button" onClick={() => onResult(null)}>
      取消
    </button>
  );
  const confirm = (
    <button className="picker-confirm" disabled={!path.trim()} type="submit">
      {mac ? "打开" : "选择文件夹"}
    </button>
  );
  return (
    <div
      className="picker-backdrop"
      style={{ zIndex }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <form
        ref={panel}
        className="directory-picker"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          if (path.trim()) onResult(path.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === "Tab") {
            const items = Array.from(
              e.currentTarget.querySelectorAll<HTMLElement>("button:enabled,input:enabled"),
            ).filter(
              (item) => item.getClientRects().length && getComputedStyle(item).visibility === "visible",
            );
            const index = items.indexOf(document.activeElement as HTMLElement);
            e.preventDefault();
            const next = index < 0 ? (e.shiftKey ? items.length - 1 : 0) : index + (e.shiftKey ? -1 : 1);
            items[(next + items.length) % items.length]?.focus();
          }
        }}
      >
        <header
          onPointerDown={start}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d?.id === e.pointerId) position(e.clientX - d.x, e.clientY - d.y);
          }}
        >
          {mac ? (
            <div className="picker-lights">
              <button type="button" aria-label="关闭" onClick={() => onResult(null)}>
                ×
              </button>
              <i />
              <i />
            </div>
          ) : (
            <FolderIcon mac={mac} />
          )}
          {title}
          {!mac && (
            <button type="button" className="picker-close" aria-label="关闭" onClick={() => onResult(null)}>
              ×
            </button>
          )}
        </header>
        {!mac && (
          <div className="picker-address">
            此电脑　›　Users　›　demo{location && "　›　" + places.find((p) => p.id === location)?.label}
          </div>
        )}
        <div className="picker-files">
          <aside>
            <small>{mac ? "个人收藏" : "快速访问"}</small>
            {places.map((place) => (
              <button
                key={place.label}
                type="button"
                aria-pressed={location === place.id}
                onClick={() => {
                  setLocation(place.id);
                  setPath("");
                }}
              >
                <FolderIcon mac={mac} />
                {place.label}
              </button>
            ))}
          </aside>
          <div className="picker-rows">
            {presets
              .filter((p) => !location || location === p.id)
              .map((p) => (
                <button
                  type="button"
                  key={p.id}
                  aria-pressed={path === p.path}
                  title={p.description + " · " + p.path}
                  onClick={() => setPath(p.path)}
                  onDoubleClick={() => onResult(p.path)}
                >
                  <FolderIcon mac={mac} />
                  <span>
                    {p.title}
                    <code>{p.path}</code>
                  </span>
                  <small>{p.badge}</small>
                </button>
              ))}
          </div>
        </div>
        <footer>
          <label>
            {mac ? "路径" : "文件夹:"}
            <input
              placeholder="选择文件夹或输入路径"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
          </label>
          {mac ? (
            <>
              {cancel}
              {confirm}
            </>
          ) : (
            <>
              {confirm}
              {cancel}
            </>
          )}
        </footer>
      </form>
    </div>
  );
}
