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

const container = document.getElementById("app");
if (container) {
  createRoot(container).render(<PreviewApp config={config} />);
}
