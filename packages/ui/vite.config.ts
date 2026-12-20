export default {
  base: "./",
  build: {
    modulePreload: false,
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      onwarn(warning, defaultHandler) {
        if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.id?.includes("node_modules/@tanstack/")) {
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
