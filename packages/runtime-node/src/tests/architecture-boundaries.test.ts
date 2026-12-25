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
    [resolve(source, "../../shell-tauri/src"), "bootstrap/legacy_preview.rs"],
  ] as const) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = path.split(sep).join("/");
      if (file === adapter || file.startsWith("tests/") || /(?:\.test\.ts|_tests\.rs)$/.test(file)) continue;
      if (!/\.(?:ts|rs)$/.test(file)) continue;
      const code = readFileSync(join(root, path), "utf8");
      assert.doesNotMatch(code, forbidden, file);
    }
  }
});
