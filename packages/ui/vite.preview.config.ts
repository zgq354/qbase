import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { stripSonnerRuntimeStyleInject, stripStyleSingletonRuntimeInject } from "./vite.config";

const uiDir = dirname(fileURLToPath(new URL(import.meta.url)));
const previewRoot = resolve(uiDir, "preview");

export default defineConfig({
  root: previewRoot,
  base: "./",
  plugins: [
    {
      name: "preview-module-loader",
      enforce: "pre",
      resolveId(source, importer) {
        if (importer && resolve(dirname(importer), source.replace(/\.ts$/, "")) === resolve(uiDir, "src/platform/module-loader")) {
          return resolve(previewRoot, "mocks/preview-module-loader.ts");
        }
      },
    },
    stripSonnerRuntimeStyleInject(),
    stripStyleSingletonRuntimeInject(),
  ],
  server: {
    host: "127.0.0.1",
    port: 4179,
    fs: {
      allow: [resolve(uiDir, "../..")],
    },
  },
  build: {
    outDir: resolve(uiDir, "dist-preview"),
    emptyOutDir: true,
    modulePreload: false,
    sourcemap: false,
    rollupOptions: {
      input: {
        index: resolve(previewRoot, "index.html"),
        app: resolve(previewRoot, "app.html"),
      },
      onwarn(warning, defaultHandler) {
        if (
          warning.code === "MODULE_LEVEL_DIRECTIVE" &&
          (warning.id?.includes("node_modules/@tanstack/") ||
            warning.id?.includes("node_modules/@radix-ui/") ||
            warning.id?.includes("node_modules/sonner/"))
        ) {
          return;
        }
        defaultHandler(warning);
      },
    },
  },
});
