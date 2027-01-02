import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// 每个测试文件按需创建独立装配，确保路由、表面和预览夹具共用同一份 React 与 Query 上下文。
export function buildTestApp() {
  const bundle = buildSync({
    absWorkingDir: root,
    stdin: {
      resolveDir: root,
      contents: `
        export { AppRoot } from "./src/AppRoot";
        export { createAppRouter, setRouteErrorReporter } from "./src/router";
        export { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
        export { createRoot } from "react-dom/client";
        export { flushSync } from "react-dom";
        export { createElement, useEffect } from "react";
        export { useWindows } from "./src/platform/windows/WindowProvider";
        export { useAppStore } from "./src/store/app-store";
        export { toast } from "./src/components/Toaster";
        export { QueryObserver } from "@tanstack/react-query";
        export { decodeVaults } from "@qbase/core/daemon-protocol";
        export { createDaemonQueryClient, publishSkills, qbaseKeys } from "./src/data/queries";
        export { createMockClient, createMockRegistry } from "./preview/mocks/mock-client";
        export { createMockHost } from "./preview/mocks/mock-host";
        export { DEFAULT_PREVIEW_CONFIG } from "./preview/config";
      `,
    },
    bundle: true, write: false, format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const mod = {};
  new Function("module", bundle.outputFiles[0].text)(mod);
  return mod.exports;
}
