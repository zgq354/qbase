import type { TrayVault } from "../tray-vaults";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SHELL_PAGES, type PreviewConfig, type PreviewSurface } from "../config";
import { Brand } from "./DesktopWindow";
import type { DesktopEntry, DesktopStore } from "./desktop-window-store";

type Props = {
  config: PreviewConfig;
  vaults: TrayVault[];
  store: DesktopStore;
  windows: DesktopEntry[];
  open: (surface: PreviewSurface) => void;
};
function Clock({ mac }: { mac: boolean }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(timer);
  }, []);
  return (
    <time>
      {now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}
      {!mac && (
        <>
          <br />
          {now.toLocaleDateString("zh-CN")}
        </>
      )}
    </time>
  );
}

export function OsDesktopChrome({ config, store, windows, open, vaults }: Props) {
  const [activeVault, ...others] = vaults;
  const mac = config.platform === "macos";
  const [menu, setMenu] = useState(false);
  const [sub, setSub] = useState("");
  const flyout = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = flyout.current;
    const row = node?.parentElement;
    const menu = node?.offsetParent;
    const list = row?.closest(".tray-scroll");
    if (!node || !row || !menu || !list) return;
    const align = () => {
      const y = row.getBoundingClientRect().top - menu.getBoundingClientRect().top;
      const preferred = mac ? y - 5 : y + row.clientHeight + 5 - node.offsetHeight;
      node.style.top = Math.max(0, Math.min(preferred, menu.clientHeight - node.offsetHeight)) + "px";
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(menu);
    observer.observe(node);
    list.addEventListener("scroll", align);
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", align);
    };
  }, [sub, mac, vaults]);
  const [toast, setToast] = useState("");
  const chrome = { zIndex: store.z("chrome") };
  function dismiss() {
    setMenu(false);
    setSub("");
  }
  useEffect(() => {
    if (!menu) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const outside = (e: PointerEvent) => {
      if (!(e.target as Element).closest(".tray-menu,.tray-icon")) dismiss();
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [menu]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 2400);
    return () => clearTimeout(timer);
  }, [toast]);
  function launch(surface: PreviewSurface) {
    dismiss();
    open(surface);
  }
  function simulate(message: string) {
    dismiss();
    setToast(message);
  }
  const tray = (
    <>
      <button
        className="tray-icon"
        aria-label="qbase 托盘"
        aria-expanded={menu}
        onClick={(e) => {
          e.currentTarget.focus();
          if (menu) dismiss();
          else setMenu(true);
        }}
      >
        <Brand />
      </button>
      <Clock mac={mac} />
    </>
  );
  const apps = (
    <>
      <button
        className="pinned"
        aria-label="打开 qbase"
        data-running={windows.length > 0}
        onClick={() => launch("main")}
      >
        <Brand />
      </button>
      {windows
        .filter((w) => w.minimized && w.surface !== "main")
        .map(({ surface }) => (
          <button className="minimized" key={surface} onClick={() => launch(surface)}>
            {surface === "settings" ? "设置" : SHELL_PAGES[surface as keyof typeof SHELL_PAGES].label}
          </button>
        ))}
    </>
  );
  function actions(vault: string) {
    return ["Obsidian", "Codex", "WorkBuddy"].map((app) => (
      <button key={app} onClick={() => simulate("模拟用 " + app + " 打开 " + vault)}>
        {app} 打开
      </button>
    ));
  }
  function submenu(label: string, items: React.ReactNode) {
    return (
      <div className="submenu" onPointerEnter={() => setSub(label)} onPointerLeave={() => setSub("")}>
        <button aria-expanded={sub === label} onClick={() => setSub(label)}>
          {label}
          <span>▸</span>
        </button>
        {sub === label && (
          <div ref={flyout} className="flyout glass">
            {items}
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      {mac && (
        <div className="menu-bar glass" style={chrome}>
          <svg width="15" height="18" viewBox="0 0 16 19" fill="currentColor" aria-label="Apple">
            <path d="M8 4Q8 1 12 0Q12 3 8 4M8 5C3 2 -2 7 2 14S6 17 8 17S12 21 15 13Q10 10 14 6Q12 3 8 5" />
          </svg>
          <b>qbase</b>
          <span>文件　 编辑　 窗口</span>
          {tray}
        </div>
      )}
      <div className={mac ? "dock glass" : "taskbar glass"} style={chrome}>
        {!mac && <i className="start-mark" />}
        {apps}
        {!mac && tray}
      </div>
      {menu && (
        <>
          <div className="tray-backdrop" style={chrome} />
          <div className="tray-menu glass" style={{ zIndex: store.z("menu") }}>
            <div className="tray-scroll">
              {activeVault && (
                <>
                  <small>{activeVault.name}</small>
                  {actions(activeVault.name)}
                  {others.length > 0 &&
                    submenu(
                      "其他知识库",
                      others.map((vault) => (
                        <div key={vault.vaultKey}>
                          <small>{vault.name}</small>
                          {actions(vault.name)}
                        </div>
                      )),
                    )}
                  <hr />
                </>
              )}
              <button onClick={() => launch("main")}>打开 qbase</button>
              <button onClick={() => launch("settings")}>设置...</button>
              {submenu(
                "桌面壳窗口",
                Object.entries(SHELL_PAGES).map(([key, page]) => (
                  <button key={key} onClick={() => launch(key as PreviewSurface)}>
                    {page.label}
                  </button>
                )),
              )}
              <hr />
              <button onClick={() => simulate("已模拟退出桌面端")}>退出桌面端</button>
            </div>
          </div>
        </>
      )}
      {toast && (
        <div role="status" className="os-toast glass" style={{ zIndex: store.z("toast") }}>
          {toast}
        </div>
      )}
    </>
  );
}
