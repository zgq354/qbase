export default {
  base: "./",
  build: {
    modulePreload: false,
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
            return "vendor-react";
          }
          if (
            id.includes("/packages/core/") ||
            id.includes("/src/client.ts") ||
            id.includes("/src/hooks.ts") ||
            id.includes("/src/format.ts")
          ) {
            return "shared-runtime";
          }
        },
      },
    },
  },
};
