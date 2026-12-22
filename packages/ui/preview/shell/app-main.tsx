import { createRoot } from "react-dom/client";
import {
  parsePreviewConfig,
  resolveGuiUpdateForConfig,
  type IframeToParentMessage,
  type PreviewAutostartMode,
} from "../config";
import { createMockAutostartController } from "../mocks/mock-client";
import type { PreviewHostBridge } from "./PreviewApp";

async function bootstrap() {
  const originalUrl = window.location.pathname + window.location.search;
  const config = parsePreviewConfig(window.location.search);

  // Sync theme to localStorage before useTheme() initializes
  try {
    localStorage.setItem("qbase.theme", config.theme);
  } catch {}

  const autostartController = createMockAutostartController(
    config.platform,
    config.autostart,
    (nextMode) => {
      if (window.parent && window.parent !== window) {
        const msg: IframeToParentMessage = {
          type: "qbase-preview:autostart-changed",
          autostart: nextMode,
        };
        window.parent.postMessage(msg, "*");
      }
    },
  );

  let pickerHandler: ((resolve: (picked: string | null) => void) => void) | null = null;
  const bridge: PreviewHostBridge = {
    setAutostartMode(mode: PreviewAutostartMode) {
      autostartController.setMode(mode);
    },
    subscribePickerRequest(handler) {
      pickerHandler = handler;
      return () => {
        if (pickerHandler === handler) pickerHandler = null;
      };
    },
  };

  // Configure simulated host globals BEFORE client.ts evaluates top-level host detection.
  if (config.host === "desktop") {
    window.qbaseSession = {
      token: "a".repeat(64),
      scope: "read_write",
      gui_update: resolveGuiUpdateForConfig(config),
      surface: config.surface,
      host_capabilities: {
        autostart: true,
        directory_picker: true,
      },
    };
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd: string, args?: Record<string, unknown>) {
        if (cmd === "get_autostart_status") {
          return autostartController.getStatus();
        }
        if (cmd === "set_autostart_enabled") {
          return autostartController.setEnabled(Boolean(args?.enabled));
        }
        if (cmd === "pick_vault_directory") {
          return await new Promise<string | null>((resolve) => {
            if (!pickerHandler) {
              resolve(null);
              return;
            }
            pickerHandler(resolve);
          });
        }
        throw new Error(`Unsupported mock command: ${cmd}`);
      },
    };
  } else {
    delete window.qbaseSession;
    delete window.__TAURI_INTERNALS__;
    if (config.surface === "settings") {
      window.location.hash = "#/settings";
    } else if (window.location.hash === "#/settings" || window.location.hash === "#surface=settings") {
      window.location.hash = "";
    }
  }

  const [{ PreviewApp }, { useAppStore }] = await Promise.all([
    import("./PreviewApp"),
    import("../../src/store/app-store"),
  ]);

  // Restore app.html pathname + query string after client.ts's initial replaceState("/")
  // so window.location.reload() reloads the exact fixture scenario inside the iframe.
  window.history.replaceState(null, "", originalUrl + window.location.hash);

  // Reset per-session Zustand store so every scenario / reset starts cleanly
  useAppStore.getState().resetForTest();

  const container = document.getElementById("app");
  if (!container) return;
  createRoot(container).render(<PreviewApp config={config} bridge={bridge} />);
}

void bootstrap();
