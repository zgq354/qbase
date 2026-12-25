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
  const common = parts("const PARTS");
  for (const win of [true, false]) {
    const platform = parts('#[cfg(' + (win ? "windows" : "unix") + ')]\nconst PLATFORM_PARTS');
    const payload = JSON.stringify([...common, ...platform], null, 2);
    const linux = win ? "" : '\nif (process.platform === "linux") payload.push(...' + JSON.stringify(parts("const LINUX_PARTS"), null, 2) + ');';
    const path = win ? "site/install.ps1" : "site/install.sh";
    let script = read(path);
    function embed(start, end, body) {
      const a = script.indexOf(start + "\n");
      const b = script.indexOf("\n" + end, a);
      if (a < 0 || b < 0) throw Error("Missing installer boundary: " + start);
      script = script.slice(0, a + start.length) + "\n" + body.trimEnd() + script.slice(b);
    }
    embed("// BEGIN generated uninstall", "// END generated uninstall",
      read("scripts/release/uninstall.cjs") + "\nconst payload = " + payload + ";" + linux + "\nuninstall();");
    if (win) embed("# BEGIN generated user PATH", "# END generated user PATH", read(bootstrap + "user-path.ps1"));
    writeFileSync(join(root, path), script);
  }
}
