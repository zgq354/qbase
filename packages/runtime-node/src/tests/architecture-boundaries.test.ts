import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import test from "node:test";
import ts from "typescript";

const source = resolve(import.meta.dirname, "../../src");
const allowed: Record<string, readonly string[]> = {
  "cli.ts": ["runtime", "http", "integrations", "distribution", "vault"],
  runtime: ["http", "integrations", "distribution", "vault"],
  http: ["integrations", "distribution", "vault"],
  integrations: ["distribution", "vault"],
  distribution: ["vault"],
  vault: [],
};

type Graph = Map<string, Set<string>>;

function assertAcyclic(graph: Graph) {
  const done = new Set<string>();
  const active = new Set<string>();
  function visit(node: string) {
    if (done.has(node)) return;
    assert(!active.has(node), `Cycle: ${[...active, node].join(" -> ")}`);
    active.add(node);
    for (const target of graph.get(node) ?? []) visit(target);
    active.delete(node);
    done.add(node);
  }
  for (const node of graph.keys()) visit(node);
}

function imports(file: string) {
  const tree = ts.createSourceFile(file, readFileSync(join(source, file), "utf8"), ts.ScriptTarget.Latest);
  const targets = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) record(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      record(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      record(node.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  function record(specifier: ts.Node | undefined) {
    assert(specifier && ts.isStringLiteralLike(specifier), `${file}: imports must be statically resolvable`);
    const name = specifier.text;
    if (!name.startsWith(".") || name.endsWith(".json")) return;
    targets.add(posix.join(posix.dirname(file), name.replace(/\.js$/, ".ts")));
  }
  visit(tree);
  return targets;
}

test("runtime-node source layout and production module and layer DAGs", () => {
  const modules: Graph = new Map();
  const layers: Graph = new Map(Object.keys(allowed).map(layer => [layer, new Set<string>()]));
  const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts"));
  for (const path of files) {
    const file = path.split(sep).join("/");
    assert.notEqual(posix.basename(file), "index.ts", file);
    if (!file.includes("/")) assert(["cli.ts", "cli.test.ts"].includes(file), file);
    const layer = file.split("/")[0]!;
    if (layer === "tests" || file === "cli.test.ts") continue;
    assert(layers.has(layer), `Unknown layer: ${file}`);
    if (!file.endsWith(".test.ts")) modules.set(file, imports(file));
  }
  assert(modules.has("cli.ts"));
  for (const [file, targets] of modules) {
    const from = file.split("/")[0]!;
    for (const target of targets) {
      assert(modules.has(target), `Missing or non-production module: ${file} -> ${target}`);
      const to = target.split("/")[0]!;
      if (from !== to) {
        assert(allowed[from]!.includes(to), `Forbidden dependency: ${file} -> ${target}`);
        layers.get(from)!.add(to);
      }
    }
  }
  assertAcyclic(modules);
  assertAcyclic(layers);
});

const shellSource = resolve(source, "../../shell-tauri/src");
const shellAllowed: Record<string, readonly string[]> = {
  main: ["shell"],
  shell: ["bootstrap", "daemon", "platform", "capabilities"],
  bootstrap: ["daemon", "platform", "capabilities"],
  daemon: ["platform", "capabilities"],
  platform: [],
  capabilities: [],
};

// Tokenize before balancing braces. Rust permits nested block comments and raw
// strings with arbitrary hash delimiters. Keep lifetimes distinct from chars.
function rustTokens(code: string) {
  const tokens: string[] = [];
  const lex = /\/\/[^\n]*|\/\*|(?:br|r)(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\\])'|::|\w+|[^\s]/g;
  const comments = /\/\*|\*\//g;
  for (let match; (match = lex.exec(code));) {
    const token = match[0];
    if (token === "/*") {
      comments.lastIndex = lex.lastIndex;
      for (let depth = 1; depth;) {
        const next = comments.exec(code);
        assert(next, "Unclosed Rust comment");
        depth += next[0] === "/*" ? 1 : -1;
      }
      lex.lastIndex = comments.lastIndex;
    } else if (!token.startsWith("//") && !token.includes('"') && !token.endsWith("'")) {
      tokens.push(token);
    }
  }
  return tokens;
}

function rustReferences(code: string, file: string, tests = new Set<string>()) {
  const tokens = rustTokens(code);
  const refs = new Set<string>();
  const scope = file === "main" ? [] : file.split("/");
  const inline: number[] = [];
  const children = new Set<string>();
  let depth = 0;

  // Expand grouped imports, including nested use crate::{a::{b, c}, d}.
  function path(i: number, base: string[]): number {
    if (tokens[i] === "{") {
      i++;
      while (i < tokens.length && tokens[i] !== "}") {
        i = path(i, base);
        if (tokens[i] === "as") i += 2;
        if (tokens[i] === ",") i++;
      }
      return i + 1;
    }
    const name = tokens[i++]!;
    const parts = name === "super" ? base.slice(0, -1) : name === "self" ? base : [...base, name];
    if (tokens[i] === "::" && tokens[i + 1] !== "<") return path(i + 1, parts);
    refs.add(parts.join("/"));
    return i;
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "#" && tokens[i + 1] === "[") {
      const end = tokens.indexOf("]", i);
      const attr = tokens.slice(i + 2, end).join("");
      if (attr === "test" || /^cfg\((?:test\)|all\(test[,)])/.test(attr)) {
        if (tokens[end + 1] === "mod" && tokens[end + 3] === ";") {
          tests.add([...scope, tokens[end + 2]].join("/"));
        }
        // Skip the whole item, including any further attributes.
        let nesting = 0;
        for (i = end + 1; i < tokens.length; i++) {
          if (tokens[i] === "{") nesting++;
          if (tokens[i] === "}") nesting--;
          if (!nesting && (tokens[i] === "}" || tokens[i] === ";")) break;
        }
        continue;
      }
    }
    if (token === "mod" && tokens[i + 2] === ";") children.add(tokens[i + 1]!);
    if (token === "{") {
      depth++;
      if (tokens[i - 2] === "mod") {
        inline.push(depth);
        scope.push(tokens[i - 1]!);
      }
    } else if (token === "}") {
      if (inline.at(-1) === depth) {
        inline.pop();
        scope.pop();
      }
      depth--;
    } else if (token === "crate" && tokens[i + 1] === "::") {
      i = path(i + 2, []) - 1;
    } else if (tokens[i + 1] === "::" && (token === "super" || token === "self" || children.has(token!) || tokens[i - 1] === "use")) {
      i = path(i, scope) - 1;
    }
  }
  return refs;
}

test("Rust references expand imports and skip test items, comments and literals", () => {
  const refs = rustReferences(`
    /* crate::bad /* } */ */ // super::bad
    #[cfg(test)] mod tests { use crate::bad; }
    #[test] fn example() { crate::bad(); }
    let s = r##" " crate::bad } "##;
    let s = "super::bad";
    use crate::{daemon::client, platform::{paths, diagnostics as log}};
    super::sibling::run();
    mod nested { use super::super::other; }
  `, "shell/windows");
  assert.deepEqual([...refs], ["daemon/client", "platform/paths", "platform/diagnostics", "shell/sibling/run", "shell/other"]);
});

function assertRustDags(files: Map<string, string>) {
  const modules: Graph = new Map();
  const layers: Graph = new Map(Object.keys(shellAllowed).map(layer => [layer, new Set<string>()]));
  const tests = new Set<string>();
  const references = new Map([...files].map(([file, code]) => [file, rustReferences(code, file, tests)]));
  for (const [file, refs] of references) {
    if (tests.has(file)) continue;
    const from = file.split("/")[0]!;
    const targets = new Set<string>();
    modules.set(file, targets);
    for (const ref of refs) {
      // The longest matching file owns the remaining inline module or item.
      let target = ref;
      while (!files.has(target) && target.includes("/")) target = posix.dirname(target);
      if (target === file || !files.has(target)) continue;
      targets.add(target);
      const to = target.split("/")[0]!;
      if (from !== to) {
        assert(shellAllowed[from]!.includes(to),
          `Forbidden dependency: ${file} -> ${target}`);
        layers.get(from)!.add(to);
      }
    }
  }
  assertAcyclic(modules);
  assertAcyclic(layers);
}

test("Rust DAGs reject upward references and sibling cycles", () => {
  const files = new Map([
    ["platform/paths", "use super::legacy_preview;"],
    ["platform/legacy_preview", "use crate::{daemon::client, platform::nonce};"],
    ["daemon/client", ""],
  ]);
  assert.throws(() => assertRustDags(files), /Forbidden dependency/);
  files.set("platform/legacy_preview", "use super::paths::launcher_at;");
  assert.throws(() => assertRustDags(files), /Cycle/);
});

test("shell-tauri source layout and production module and layer DAGs", () => {
  const root = ["main.rs", "capabilities.rs", "platform", "daemon", "bootstrap", "shell"];
  assert.deepEqual(readdirSync(shellSource).sort(), root.sort());
  const files = new Map<string, string>();
  for (const entry of readdirSync(shellSource, { recursive: true, encoding: "utf8" })) {
    const file = entry.split(sep).join("/");
    if (!file.endsWith(".rs")) continue;
    const name = file.replace(/(?:\/mod)?\.rs$/, "");
    assert(!files.has(name), file);
    files.set(name, readFileSync(join(shellSource, entry), "utf8"));
  }
  for (const layer of Object.keys(shellAllowed)) assert(files.has(layer), layer);
  assertRustDags(files);
});

test("historical installation names stay in removable adapters", () => {
  const forbidden = /(?<!channels\/)(?<!channels\/v2\/)preview\.json|preview\.install\.lock|qbase-preview|qbase[\\/]+preview|\b(?:join|with_file_name)\s*\((?:[^;]*?,\s*)?["'`]preview["'`]\s*[,)]/;
  for (const example of ['join(home, "qbase", "preview")', 'root.with_file_name("preview")', "join(x, 'preview', 'bin')"]) {
    assert.match(example, forbidden);
  }
  for (const script of ["install.sh", "install.ps1"]) {
    const code = readFileSync(resolve(source, "../../../site", script), "utf8");
    const block = /^# --- legacy preview\/ compat \(removable\) ---\r?\n[\s\S]*?^# --- end compat ---$/m;
    assert.match(code, block);
    assert.doesNotMatch(code.replace(block, ""), forbidden, script);
  }
  for (const [root, adapter] of [
    [source, "distribution/legacy-preview-compat.ts"],
    [shellSource, "platform/legacy_preview.rs"],
  ] as const) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = path.split(sep).join("/");
      if (file === adapter || (root === source && (file.startsWith("tests/") || file.endsWith(".test.ts")))) continue;
      if (!/\.(?:ts|rs)$/.test(file)) continue;
      const code = readFileSync(join(root, path), "utf8");
      assert.doesNotMatch(code, forbidden, file);
      if (root === shellSource) assert.doesNotMatch(code, /\bpreview(?:\/|\\\\)/, file);
    }
  }
});
