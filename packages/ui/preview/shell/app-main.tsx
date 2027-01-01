import { prepareUpgradeReload } from "../../src/platform/upgrade-reload";
import { createRoot } from "react-dom/client";
import { useAppStore } from "../../src/store/app-store";
import { parsePreviewConfig } from "../config";
import { PreviewApp } from "./PreviewApp";

const config = parsePreviewConfig(window.location.search);

// Sync theme to localStorage before useTheme() initializes
try {
  localStorage.setItem("qbase.theme", config.theme);
} catch {}

if (config.host !== "desktop") {
  if (config.surface === "settings") {
    window.location.hash = "#/settings";
  } else if (window.location.hash === "#/settings" || window.location.hash === "#surface=settings") {
    window.location.hash = "";
  }
}

// Reset per-session Zustand store so every scenario / reset starts cleanly
useAppStore.getState().resetForTest();

if (config.scenario === "upgrade-required") {
  const reload = prepareUpgradeReload(`preview-${config.host}-${config.nonce}`);
  useAppStore.setState({
    upgradeRequired: {
      target: config.upgradeTarget === "daemon" ? "service" : "ui",
      canReload: config.upgradeTarget === "ui",
      ...(reload && { reload }),
      message: "当前页面和本地服务的版本不兼容。",
    },
  });
}

const container = document.getElementById("app");
if (container) {
  createRoot(container).render(<PreviewApp config={config} />);
}
