import { dirname } from "node:path";

declare const QBASE_BUNDLED: boolean;

// A bundled release runs directly from cli.mjs. tsc emits this module in dist/distribution/.
export const cliDirectory = typeof QBASE_BUNDLED !== "undefined" && QBASE_BUNDLED
  ? import.meta.dirname
  : dirname(import.meta.dirname);
