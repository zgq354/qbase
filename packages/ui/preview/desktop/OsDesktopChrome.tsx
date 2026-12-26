import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SHELL_PAGES, type TrayVault, type PreviewConfig, type PreviewSurface } from "../config";
import { PlaceholderApps, SystemStatus } from "./OsIcons";
import { Brand } from "./DesktopWindow";
import type { DesktopEntry, DesktopStore } from "./desktop-window-store";

type Props = {
  config: PreviewConfig;
  vaults: TrayVault[];
  onActivate: (vaultKey: string) => void;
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
    <time className="tray-clock">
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

export function OsDesktopChrome({ config, store, windows, open, vaults, onActivate }: Props) {
  const [activeVault, ...others] = vaults;
  const mac = config.platform === "macos";
  const [menu, setMenu] = useState<"qbase" | "notifications" | null>(null);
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
  function showMenu(next: typeof menu) {
    setMenu(next);
    setSub("");
  }
  const menuPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu) return;
    const panel = menuPanel.current!;
    panel.querySelector("button")?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        showMenu(null);
        panel.closest(".os-desktop")?.querySelector<HTMLButtonElement>(".tray-icon")?.focus();
      } else if (e.key === "Tab") {
        e.preventDefault();
        const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = index < 0 ? (e.shiftKey ? -1 : 0) : index + (e.shiftKey ? -1 : 1);
        buttons[(next + buttons.length) % buttons.length]?.focus();
      }
    };
    const outside = (e: PointerEvent) => {
      if (!(e.target as Element).closest(".os-menu,.tray-icon")) showMenu(null);
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [menu]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 2400);
    return () => clearTimeout(timer);
  }, [toast]);
  function launch(surface: PreviewSurface) {
    showMenu(null);
    open(surface);
  }
  function simulate(message: string) {
    showMenu(null);
    setToast(message);
  }
  const tray = (
    <div
      className="notification-area"
      tabIndex={-1}
      onContextMenu={(event) => {
        event.preventDefault();
        event.currentTarget.focus();
        showMenu("notifications");
      }}
    >
      <button
        className="tray-icon"
        aria-label="qbase 托盘"
        aria-expanded={menu === "qbase"}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.focus();
          showMenu("qbase");
        }}
        onClick={(e) => {
          e.currentTarget.focus();
          if (!mac) {
            showMenu(null);
            launch(config.scenario === "upgrade-required" ? "shell-upgrade" : "main");
          } else {
            showMenu(menu === "qbase" ? null : "qbase");
          }
        }}
      >
        <Brand />
      </button>
      <SystemStatus mac={mac} />
      <Clock mac={mac} />
    </div>
  );
  const minimized = windows.filter((w) => w.minimized && w.surface !== "main");
  const apps = (
    <>
      <PlaceholderApps mac={mac} notify={simulate} />
      <button
        className="pinned"
        aria-label="打开 qbase"
        data-running={windows.length > 0}
        onClick={() => launch("main")}
      >
        <Brand />
      </button>
      {minimized.length > 0 && (
        <div className="minimized-windows">
          {minimized.map(({ surface }) => (
            <button className="minimized" key={surface} onClick={() => launch(surface)}>
              {surface === "settings" ? "设置" : SHELL_PAGES[surface as keyof typeof SHELL_PAGES].label}
            </button>
          ))}
        </div>
      )}
    </>
  );
  function actions(vault: TrayVault) {
    return ["Obsidian", "Codex", "WorkBuddy"].map((app) => (
      <button key={app} onClick={() => {
        onActivate(vault.vaultKey);
        simulate("模拟用 " + app + " 打开 " + vault.name);
      }}>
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
      {menu && <div className="tray-backdrop" style={{ zIndex: store.z("backdrop") }} />}
      {mac && (
        <div className="menu-bar glass" style={{ zIndex: store.z("bar") }}>
          <svg width="15" height="18" viewBox="0 0 16 19" fill="currentColor" aria-label="Apple">
            <path d="M8 4Q8 1 12 0Q12 3 8 4M8 5C3 2 -2 7 2 14S6 17 8 17S12 21 15 13Q10 10 14 6Q12 3 8 5" />
          </svg>
          <b>qbase</b>
          <span>文件　 编辑　 窗口</span>
          {tray}
        </div>
      )}
      <div className={mac ? "dock glass" : "taskbar glass"} style={{ zIndex: store.z(mac ? "dock" : "bar") }}>
        {!mac && <i className="start-mark" />}
        {apps}
        {!mac && tray}
      </div>
      {menu && (
        <div
          ref={menuPanel}
          className={menu === "qbase" ? "os-menu tray-menu glass" : "os-menu notification-menu glass"}
          style={{ zIndex: store.z("menu") }}
        >
          <div key={menu} className="tray-scroll">
            {menu === "notifications" ? (
              <>
                <button onClick={() => launch("main")}>打开 qbase 主窗口</button>
                <button onClick={() => launch("settings")}>打开设置...</button>
                <button onClick={() => showMenu("qbase")}>显示 qbase 托盘菜单</button>
                <hr />
                {(mac ? ["通知中心", "控制中心"] : ["通知设置", "任务栏设置"]).map((label) => (
                  <button key={label} onClick={() => simulate("模拟打开" + label)}>
                    {label}（模拟）
                  </button>
                ))}
              </>
            ) : (
              <>
                <button onClick={() => launch("main")}>打开 qbase</button>
                {config.scenario === "upgrade-required" && (
                  <button onClick={() => launch("shell-upgrade")}>查看升级指引</button>
                )}
                {activeVault && (
                  <>
                    <hr />
                    <small>{activeVault.name}</small>
                    {actions(activeVault)}
                    {others.length > 0 &&
                      submenu(
                        "其他知识库",
                        others.map((vault) => (
                          <div key={vault.vaultKey}>
                            <small>{vault.name}</small>
                            {actions(vault)}
                          </div>
                        )),
                      )}
                    <hr />
                  </>
                )}
                <button onClick={() => launch("settings")}>设置...</button>
                <button onClick={() => simulate("已模拟退出桌面端")}>退出桌面端</button>
              </>
            )}
          </div>
        </div>
      )}
      {toast && (
        <div role="status" className="os-toast glass" style={{ zIndex: store.z("toast") }}>
          {toast}
        </div>
      )}
    </>
  );
}
