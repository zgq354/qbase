import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { stripSonnerRuntimeStyleInject, stripStyleSingletonRuntimeInject } from "./vite.config";

const uiDir = dirname(fileURLToPath(new URL(import.meta.url)));
const previewRoot = resolve(uiDir, "preview");

function previewShellPages(): Plugin {
  const pages = resolve(uiDir, "../shell-tauri/pages");
  const shim = "preview-shell-shim.js";
  const files = [
    "install.html", "wait.html", "retry.html", "upgrade.html",
    "local.css", "install.js", shim,
  ];

  function render(file: string) {
    const source = readFileSync(resolve(file === shim ? previewRoot : pages, file), "utf8");
    if (file === "install.js") {
      const guard = "window !== window.top || ";
      if (!source.includes(guard)) throw new Error("Unexpected shell install guard");
      return source.replace(guard, "");
    }
    if (!file.endsWith(".html")) return source;
    const html = source.includes("script-src 'self'") ? source :
      source.replace("default-src 'none';", "default-src 'none'; script-src 'self';");
    if (!html.includes("<title>")) throw new Error("Missing shell preview injection point: " + file);
    return html.replace("<title>", '<script src="./preview-shell-shim.js"></script>\n<title>');
  }

  return {
    name: "preview-shell-pages",
    configureServer(server) {
      server.watcher.add(pages);
      server.middlewares.use("/shell-pages", (req, res, next) => {
        const file = req.url?.split("?")[0]?.slice(1);
        if (!file || !files.includes(file)) return next();
        const type = file.endsWith(".js") ? "javascript" : file.endsWith(".css") ? "css" : "html";
        res.setHeader("Content-Type", `text/${type}; charset=utf-8`);
        res.end(render(file));
      });
    },
    handleHotUpdate({ file, server }) {
      if (dirname(file) === pages || file === resolve(previewRoot, shim)) {
        server.ws.send({ type: "full-reload" });
        return [];
      }
    },
    generateBundle() {
      for (const file of files) {
        this.emitFile({ type: "asset", fileName: `shell-pages/${file}`, source: render(file) });
      }
    },
  };
}

export default defineConfig({
  root: previewRoot,
  base: "./",
  plugins: [
    previewShellPages(),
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
