import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const header = "// AUTO-GENERATED from docs/spec/capabilities.json by pnpm spec:sync";
const groups = { daemon: "DaemonFeature", http: "Http", host: "Host", connector: "Connector" };
const symbol = id => id.toUpperCase().replace(/[.:-]/g, "_").replace(/^(?=\d)/, "CAP_");

function validate({ schema_version, capabilities, ...extra }) {
  if (schema_version !== 1 || Object.keys(extra).length || !Array.isArray(capabilities)) {
    throw Error("Invalid capability registry");
  }
  const names = new Set();
  for (const { id, scope, consumers, surface, ...other } of capabilities) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(id) ||
        names.has(symbol(id)) || typeof scope !== "string" || !Object.hasOwn(groups, scope) || Object.keys(other).length ||
        !Array.isArray(consumers) || !consumers.length || new Set(consumers).size !== consumers.length ||
        !consumers.every(c => c === "shell" || c === "ui") ||
        (scope === "http" && consumers.includes("shell")) ||
        (scope === "host" ? !["main", "settings"].includes(surface) : surface !== undefined)) {
      throw Error("Invalid or duplicate capability: " + id);
    }
    names.add(symbol(id));
  }
  return capabilities;
}

function typescript(entries) {
  const lines = [header, "export const CAPABILITIES = {"];
  for (const { id } of entries) lines.push(`  ${symbol(id)}: "${id}",`);
  lines.push("} as const;", "");
  for (const [scope, type] of Object.entries(groups)) {
    const name = type.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase() + "_CAPABILITIES";
    lines.push(`export const ${name} = [`);
    for (const entry of entries.filter(e => e.scope === scope)) {
      lines.push(`  CAPABILITIES.${symbol(entry.id)},`);
    }
    lines.push("] as const;", `export type ${type}Capability = (typeof ${name})[number];`, "");
  }
  lines.push("export type CapabilityId = DaemonFeatureCapability | HttpCapability | HostCapability | ConnectorCapability;",
    "", "export const CAPABILITY_CATALOG = [");
  for (const entry of entries) lines.push("  " + JSON.stringify(entry) + ",");
  return lines.concat("] as const;", "").join("\n");
}

function rust(entries) {
  const constants = entries.filter(e => e.scope === "host" || e.consumers.includes("shell"))
    .map(({ id }) => `pub const ${symbol(id)}: &str = "${id}";`);
  return `${header}
use serde_json::Value;

${constants.join("\n")}

pub fn is_valid_capability_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub fn parse_capabilities(health: &Value) -> Option<Vec<String>> {
    let object = health.as_object()?;
    let Some(value) = object.get("capabilities") else {
        return Some(Vec::new());
    };
    let entries = value.as_array()?;
    if entries.len() > 256 {
        return None;
    }
    entries
        .iter()
        .map(|item| {
            let id = item.as_str()?;
            is_valid_capability_id(id).then(|| id.to_owned())
        })
        .collect()
}
`;
}

function markdown(entries, source) {
  const start = "<!-- AUTO-GENERATED:CAPABILITIES:START -->";
  const end = "<!-- AUTO-GENERATED:CAPABILITIES:END -->";
  const [before, rest, duplicate] = source.split(start);
  if (duplicate !== undefined || rest?.split(end).length !== 2 || before.includes(end)) {
    throw Error("Missing or duplicate capability markers");
  }
  const rows = entries.map(({ id, scope, consumers, surface }) =>
    `| \`${id}\` | ${scope} | ${consumers.join(", ")} | ${surface ?? "—"} |`);
  return [before + start, "", "| 能力 | 作用域 | 消费端 | 窗口 |", "|---|---|---|---|",
    ...rows, "", end + rest.split(end)[1]].join("\n");
}

const mode = process.argv[2];
if (!["--check", "--write"].includes(mode) || process.argv.length !== 3) {
  throw Error("Expected --check or --write");
}
const path = name => fileURLToPath(new URL("../" + name, import.meta.url));
const entries = validate(JSON.parse(readFileSync(path("docs/spec/capabilities.json"), "utf8")));
const spec = "docs/spec/capability-and-compatibility.md";
for (const [name, expected] of [
  ["packages/core/src/capabilities.ts", typescript(entries)],
  ["packages/shell-tauri/src/capabilities.rs", rust(entries)],
  [spec, markdown(entries, readFileSync(path(spec), "utf8"))],
]) {
  if (mode === "--write") writeFileSync(path(name), expected);
  else if (!readFileSync(path(name)).equals(Buffer.from(expected))) {
    console.error(name + " is stale. Run pnpm spec:sync");
    process.exitCode = 1;
  }
}
