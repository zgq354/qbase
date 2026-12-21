import type { Plugin } from "vite";

/**
 * Sonner v2 calls `__insertCSS(...)` at module evaluation time, which appends a
 * runtime `<style>` tag to `document.head`. Under `@qbase/runtime-node`'s strict
 * loopback CSP (`style-src 'self' 'sha256-...'` without `'unsafe-inline'`), that
 * runtime injection is blocked and triggers CSP violations.
 *
 * We strip the runtime injector from Sonner's JS bundle and statically import
 * `sonner/dist/styles.css` so Vite emits all Toast styles into the hashed
 * `assets/<sha256>.css` stylesheet served under `style-src 'self'`.
 */
function stripSonnerRuntimeStyleInject(): Plugin {
  return {
    name: "qbase-strip-sonner-runtime-style-inject",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]sonner[\\/]dist[\\/]index\.m?js(?:\?.*)?$/.test(id)) return null;
      if (!code.includes("__insertCSS")) return null;

      let next = code.replace(
        /function __insertCSS\([^)]*\)\s*\{[\s\S]*?\n\}/,
        "function __insertCSS() {}",
      );
      next = next.replace(/__insertCSS\("(?:\\.|[^"\\])*"\);?/, "/* stripped runtime style injection for strict CSP */");

      if (next.includes("document.createElement('style')") || next.includes('document.createElement("style")')) {
        throw new Error(`Failed to strip runtime <style> injection from ${id}`);
      }
      return { code: next, map: null };
    },
  };
}

export default {
  base: "./",
  plugins: [stripSonnerRuntimeStyleInject()],
  build: {
    modulePreload: false,
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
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
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
            return "vendor-react";
          }
          if (
            id.includes("node_modules/@tanstack/") ||
            id.includes("node_modules/tiny-invariant") ||
            id.includes("node_modules/zustand")
          ) {
            return "vendor-fwa";
          }
          if (
            id.includes("node_modules/@radix-ui/") ||
            id.includes("node_modules/@floating-ui/") ||
            id.includes("node_modules/sonner/") ||
            id.includes("/src/components/Tooltip.tsx") ||
            id.includes("/src/components/Toaster.tsx")
          ) {
            return "vendor-ui";
          }
          if (
            id.includes("/packages/core/") ||
            id.includes("/src/client.ts") ||
            id.includes("/src/data/") ||
            id.includes("/src/store/") ||
            id.includes("/src/hooks.ts") ||
            id.includes("/src/format.ts") ||
            id.includes("/src/result.ts")
          ) {
            return "shared-runtime";
          }
        },
      },
    },
  },
};
