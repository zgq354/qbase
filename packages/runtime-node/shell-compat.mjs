// shell-tauri/tests/smoke.mjs imports these two pre-layering paths directly.
import { writeFileSync } from "node:fs";

for (const name of ["install-lock", "managed-launcher"]) {
  writeFileSync(`dist/${name}.js`, `export * from "./distribution/${name}.js";\n`);
}
