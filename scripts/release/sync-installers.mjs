import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Keep each downloadable installer self-contained, including offline removal.
export function syncInstallers(root) {
  const read = path => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
  const bootstrap = "packages/shell-tauri/src/bootstrap/";
  const rust = read(bootstrap + "uninstall.rs");
  function parts(header) {
    const block = rust.split(header + ": &[&str] = &[\n")[1]?.split("];")[0];
    if (!block || !/^    "[^"]+",$/m.test(block)) throw Error("Missing uninstall list: " + header);
    return [...block.matchAll(/^    "([^"]+)",$/gm)].map(match => match[1]);
  }
  const common = parts("const RELEASE_COMMON_PARTS");
  for (const win of [true, false]) {
    const cfg = '#[cfg(' + (win ? "windows" : "unix") + ')]\n';
    const nodeParts = parts(cfg + "const NODE_PARTS");
    const gitParts = parts(cfg + "const GIT_PARTS");
    const nodePayload = "const nodeParts = " + JSON.stringify(nodeParts, null, 2) + ";";
    const gitPayload = "const gitParts = " + JSON.stringify(gitParts, null, 2) + ";";
    const payload = "const payload = " + JSON.stringify(common, null, 2) + ".concat(nodeParts, gitParts);";
    const linux = win ? "" : '\nif (process.platform === "linux") gitParts.push(...' + JSON.stringify(parts("const LINUX_PARTS"), null, 2) + ');';
    const path = win ? "site/install.ps1" : "site/install.sh";
    let script = read(path);
    function embed(start, end, body) {
      const a = script.indexOf(start + "\n");
      const b = script.indexOf("\n" + end, a);
      if (a < 0 || b < 0) throw Error("Missing installer boundary: " + start);
      script = script.slice(0, a + start.length) + "\n" + body.trimEnd() + script.slice(b);
    }
    embed("// BEGIN generated uninstall", "// END generated uninstall",
      read("scripts/release/uninstall.cjs") + "\n" + nodePayload + "\n" + gitPayload + linux + "\n" + payload + "\nuninstall();");
    if (win) embed("# BEGIN generated user PATH", "# END generated user PATH", read(bootstrap + "user-path.ps1"));
    writeFileSync(join(root, path), script);
  }
}
