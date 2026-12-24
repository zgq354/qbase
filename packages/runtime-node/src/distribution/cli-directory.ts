import { dirname } from "node:path";

// Both preview and the shell smoke test bundle into cli.mjs. tsc emits dist/distribution/*.js.
export const bundled = import.meta.filename.endsWith(".mjs");
export const cliDirectory = bundled ? import.meta.dirname : dirname(import.meta.dirname);
