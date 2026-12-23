import type { Plugin } from "vite";

const SONNER_ENTRY_RE = /[\\/]sonner[\\/]dist[\\/]index\.m?js(?:\?.*)?$/;
const STYLE_SINGLETON_RE = /[\\/]react-style-singleton[\\/]/;
const CREATE_STYLE_RE = /createElement\s*\(\s*['"]style['"]\s*\)/;

/**
 * Radix Dialog depends on `react-remove-scroll` -> `react-style-singleton`, which
 * contains `document.createElement('style')`. Even though Dialog runs with `modal={false}`
 * and uses static CSS scroll locking, neutralizing `react-style-singleton` at build time
 * ensures zero `createElement("style")` code exists anywhere in the emitted CSP bundle.
 */
export function stripStyleSingletonRuntimeInject(): Plugin {
  return {
    name: "qbase-strip-style-singleton-runtime-inject",
    enforce: "pre",
    transform(code, id) {
      if (!STYLE_SINGLETON_RE.test(id)) return null;
      if (!CREATE_STYLE_RE.test(code)) return null;
      const next = code.replace(
        /document\.createElement\s*\(\s*['"]style['"]\s*\)/g,
        "({ setAttribute() {}, appendChild() {}, remove() {}, styleSheet: null })",
      );
      return { code: next, map: null };
    },
  };
}

/**
 * Sonner v2 calls `__insertCSS(...)` at module evaluation time, which appends a
 * runtime `<style>` tag to `document.head`. Under `@qbase/runtime-node`'s strict
 * loopback CSP (`style-src 'self' 'sha256-...'` without `'unsafe-inline'`), that
 * runtime injection is blocked and triggers CSP violations.
 *
 * Fail-closed build plugin: strips the runtime injector from Sonner's JS entry,
 * asserts both declaration and invocation replacements occurred, verifies zero
 * residual `createElement("style")` calls remain, and fails the build if the
 * Sonner entry module was never matched (e.g., upstream path rename).
 */
export function stripSonnerRuntimeStyleInject(): Plugin {
  let transformed = false;
  return {
    name: "qbase-strip-sonner-runtime-style-inject",
    enforce: "pre",
    buildStart() {
      transformed = false;
    },
    transform(code, id) {
      if (!SONNER_ENTRY_RE.test(id)) return null;

      const afterFn = code.replace(
        /function __insertCSS\([^)]*\)\s*\{[\s\S]*?\n\}/,
        "function __insertCSS() {}",
      );
      if (afterFn === code) {
        throw new Error(`Strict CSP guard: expected __insertCSS declaration in ${id}`);
      }

      const next = afterFn.replace(
        /__insertCSS\("(?:\\.|[^"\\])*"\);?/,
        "/* stripped runtime style injection for strict CSP */",
      );
      if (next === afterFn) {
        throw new Error(`Strict CSP guard: expected __insertCSS(...) invocation in ${id}`);
      }

      if (CREATE_STYLE_RE.test(next)) {
        throw new Error(`Strict CSP guard: residual runtime <style> injection detected in ${id}`);
      }

      transformed = true;
      return { code: next, map: null };
    },
    buildEnd(error) {
      if (!error && !transformed) {
        throw new Error(
          "Strict CSP guard: stripSonnerRuntimeStyleInject did not match any sonner entry module",
        );
      }
    },
  };
}

export default {
  base: "./",
  plugins: [stripSonnerRuntimeStyleInject(), stripStyleSingletonRuntimeInject()],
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
            id.includes("/src/components/Dialog.tsx") ||
            id.includes("/src/components/windows/ConfirmDialog.tsx") ||
            id.includes("/src/hooks/useUnregisterVault.ts") ||
            id.includes("/src/components/ModuleSkeleton.tsx") ||
            id.includes("/src/components/Tooltip.tsx") ||
            id.includes("/src/components/Toaster.tsx") ||
            id.includes("/src/components/StableCopyLabel.tsx") ||
            id.includes("/src/components/CopyCommandButton.tsx")
          ) {
            return "vendor-ui";
          }
          if (
            id.includes("/packages/core/") ||
            id.includes("/src/client.ts") ||
            id.includes("/src/platform/") ||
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
