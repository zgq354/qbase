import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
const shellRoot = resolve(shellSource, "..");
const shellAllowed: Record<string, readonly string[]> = {
  main: ["shell"],
  shell: ["bootstrap", "daemon", "platform", "capabilities"],
  bootstrap: ["daemon", "platform", "capabilities"],
  daemon: ["platform", "capabilities"],
  platform: [],
  capabilities: [],
};

test("shell-tauri root keeps assets and scripts in their owned directories", () => {
  const rootFiles = readdirSync(shellRoot, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name);
  assert.deepEqual(rootFiles.filter(file => /\.(?:png|icns|ico|c|mjs)$/.test(file)), []);
  assert.deepEqual(rootFiles.filter(file => file.endsWith(".nsi")), []);
  assert(existsSync(join(shellRoot, "assets/icons")));
  assert(existsSync(join(shellRoot, "native/macos/swap-helper.c")));
  const installer = join(shellRoot, "native/windows/installer.nsi");
  assert(existsSync(installer));
  assert.match(readFileSync(installer, "utf8"), /\$LOCALAPPDATA\\Programs\\\$\{PRODUCTNAME\}/);
  assert(existsSync(join(shellRoot, "tests/smoke.mjs")));
});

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

test("Windows private IPC stays in process", () => {
  for (const file of ["platform/transport.rs", "platform/win_ipc.rs", "daemon/control.rs"]) {
    const code = readFileSync(join(shellSource, file), "utf8");
    assert.doesNotMatch(code, /powershell|pipe\.ps1/i, file);
  }
  assert.equal(existsSync(join(shellSource, "platform/pipe.ps1")), false);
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

test("legacy embedded managed launcher templates stay in removable adapters", () => {
  const forbidden = /exec\s+["']?\$dir\/bin\/node|%~dp0\.\.(?:\\){1,2}\$\{name\}(?:\\){1,2}node\.exe|%~dp0\.\.(?:\\){1,2}\{name\}(?:\\){1,2}node\.exe/;
  for (const example of [
    'exec "$dir/bin/node" "$dir/cli.mjs"',
    '`@"%~dp0..\\${name}\\node.exe"`',
    'format!("%~dp0..\\\\{name}\\\\node.exe")',
  ]) assert.match(example, forbidden);

  const shellWithoutTests = (raw: string) => {
    let code = raw;
    const structural = rustCode(raw);
    for (let i = 0; (i = structural.indexOf("#[cfg(test)]", i)) !== -1;) {
      const open = structural.indexOf("{", i);
      if (open < 0) break;
      const end = closing(structural, open);
      code = code.slice(0, i) + code.slice(i, end + 1).replace(/[^\n]/g, " ") + code.slice(end + 1);
      i = end;
    }
    return code;
  };

  for (const [root, adapter] of [
    [source, "distribution/legacy-embedded-runtime-compat.ts"],
    [shellSource, "platform/legacy_embedded_runtime.rs"],
  ] as const) {
    for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = entry.split(sep).join("/");
      if (file === adapter || file.startsWith("tests/") || file.endsWith(".test.ts") || file.endsWith("_tests.rs")) continue;
      if (!/\.(?:ts|rs)$/.test(file)) continue;
      const raw = readFileSync(join(root, entry), "utf8");
      const code = root === shellSource ? shellWithoutTests(raw) : raw;
      assert.doesNotMatch(code, forbidden, file);
    }
  }
});

// Windows child processes without windowsHide / CREATE_NO_WINDOW open a console
// window. GUI platform drivers route through primitives.ts, where the raw spawn
// is exempted; CUI calls such as Obsidian's tasklist stay positively guarded.
const childProcessApis = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);
const hidden = /windowsHide\s*:\s*true/;
const windowsHideExemptFiles = new Set([
  "cli.ts",
  "distribution/gui.ts",
  "vault/backup.ts",
  "integrations/connectors/primitives.ts",
]);
// POSIX helpers never run on Windows. The Codex, WorkBuddy, and Obsidian
// Windows GUI drivers route launches through spawnDetachedFixed in primitives.ts;
// CUI tools keep the positive windowsHide guard below.
const posixExecutable = /^["'`](?:\/(?:usr|bin|sbin|opt|libexec)\/|(?:perl|pgrep|plutil|codesign|spctl|osascript)["'`])/;
const posixSystemKind = /^resolveSystemExecutable\(\s*["'`](?:open|plutil|codesign|xdg-open|spctl|osascript)["'`]/;
const exemptMarker = /windows-hide-exempt:\s*\S/;

function walk(sourceFile: ts.Node, visit: (node: ts.Node) => void) {
  function node(n: ts.Node) {
    visit(n);
    ts.forEachChild(n, node);
  }
  node(sourceFile);
}

// Local names bound to a child-process runner, including promisify(execFile)
// aliases and runners imported from a sibling production module.
function runnerNames(file: string, code: string, exportedRunners: Map<string, Set<string>>) {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const local = new Set<string>();
  const exported = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    walk(tree, node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const bindings = node.importClause?.namedBindings;
        if (!bindings) return;
        if (node.moduleSpecifier.text === "node:child_process" || node.moduleSpecifier.text === "child_process") {
          if (!ts.isNamedImports(bindings)) return;
          for (const element of bindings.elements) {
            const imported = element.propertyName?.text ?? element.name.text;
            if (childProcessApis.has(imported) && !local.has(element.name.text)) {
              local.add(element.name.text);
              changed = true;
            }
          }
        } else if (node.moduleSpecifier.text.startsWith(".") && ts.isNamedImports(bindings)) {
          const target = posix.join(posix.dirname(file), node.moduleSpecifier.text.replace(/\.js$/, ".ts"));
          const available = exportedRunners.get(target);
          if (!available) return;
          for (const element of bindings.elements) {
            const imported = element.propertyName?.text ?? element.name.text;
            if (available.has(imported) && !local.has(element.name.text)) {
              local.add(element.name.text);
              changed = true;
            }
          }
        }
        return;
      }
      if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isIdentifier(node.name)) return;
      const statement = node.parent && ts.isVariableDeclarationList(node.parent) ? node.parent.parent : undefined;
      const isExported = !!statement && ts.isVariableStatement(statement) &&
        !!statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      const init = node.initializer;
      // const run = promisify(execFile)
      if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "promisify" &&
        init.arguments[0] && ts.isIdentifier(init.arguments[0]) && local.has(init.arguments[0].text)) {
        if (!local.has(node.name.text)) changed = true;
        local.add(node.name.text);
        if (isExported) exported.add(node.name.text);
      }
    });
  }
  return { local, exported };
}

function runnerFiles() {
  const files = new Map<string, string>();
  for (const path of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    const file = path.split(sep).join("/");
    if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.startsWith("tests/")) continue;
    files.set(file, readFileSync(join(source, path), "utf8"));
  }
  const exportedRunners = new Map<string, Set<string>>();
  // gui.ts consumes run() through gui-native.ts, so resolve exported runners first.
  for (let changed = true; changed;) {
    changed = false;
    for (const [file, code] of files) {
      const { exported } = runnerNames(file, code, exportedRunners);
      const known = exportedRunners.get(file) ?? new Set<string>();
      for (const name of exported) if (!known.has(name)) { known.add(name); changed = true; }
      exportedRunners.set(file, known);
    }
  }
  return { files, exportedRunners };
}

function windowsGuiDriverFailures(file: string, code: string, minimumLaunchCalls: number): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const importedLauncherNames = new Set<string>();
  walk(tree, node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== "./primitives.js") return;
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return;
    for (const element of bindings.elements) {
      if ((element.propertyName?.text ?? element.name.text) === "spawnDetachedFixed") {
        importedLauncherNames.add(element.name.text);
      }
    }
  });
  if (!importedLauncherNames.size) failures.push(`${file}: must import spawnDetachedFixed from ./primitives.js`);

  const declarations = new Map<string, ts.Expression[]>();
  walk(tree, node => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    declarations.set(node.name.text, [...(declarations.get(node.name.text) ?? []), node.initializer]);
  });

  const unwrap = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    }
    return current;
  };
  const defaultsToFixedLauncher = (expression: ts.Expression, seen = new Set<string>()): boolean => {
    const unwrapped = unwrap(expression);
    if (ts.isIdentifier(unwrapped)) {
      if (importedLauncherNames.has(unwrapped.text)) return true;
      if (seen.has(unwrapped.text)) return false;
      seen.add(unwrapped.text);
      return (declarations.get(unwrapped.text) ?? []).some(initializer => defaultsToFixedLauncher(initializer, seen));
    }
    return ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      defaultsToFixedLauncher(unwrapped.right, seen);
  };
  const hasWindowsHideTrue = (expression: ts.Expression, seen = new Set<string>()): boolean => {
    const unwrapped = unwrap(expression);
    if (ts.isIdentifier(unwrapped)) {
      if (seen.has(unwrapped.text)) return false;
      seen.add(unwrapped.text);
      return (declarations.get(unwrapped.text) ?? []).some(initializer => hasWindowsHideTrue(initializer, seen));
    }
    let found = false;
    walk(unwrapped, node => {
      if (!ts.isPropertyAssignment(node)) return;
      const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (key === "windowsHide" && node.initializer.kind === ts.SyntaxKind.TrueKeyword) found = true;
    });
    return found;
  };
  const isLauncherCall = (expression: ts.Expression) => {
    const unwrapped = unwrap(expression);
    if (ts.isIdentifier(unwrapped)) return defaultsToFixedLauncher(unwrapped);
    return defaultsToFixedLauncher(unwrapped);
  };

  let launchFunctionCount = 0;
  let launcherCallCount = 0;
  walk(tree, node => {
    let name: string | undefined;
    let body: ts.ConciseBody | ts.Block | undefined;
    if (ts.isFunctionDeclaration(node) && node.name?.text.startsWith("launch")) {
      name = node.name.text;
      body = node.body;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.startsWith("launch") &&
      node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      name = node.name.text;
      body = node.initializer.body;
    }
    if (!name || !body) return;
    launchFunctionCount++;
    let functionCalls = 0;
    walk(body, nested => {
      if (!ts.isCallExpression(nested)) return;
      if (ts.isIdentifier(nested.expression) && childProcessApis.has(nested.expression.text)) {
        failures.push(`${file}: ${name} bypasses spawnDetachedFixed with direct ${nested.expression.text}`);
        return;
      }
      if (!isLauncherCall(nested.expression)) return;
      functionCalls++;
      launcherCallCount++;
      const options = nested.arguments[2];
      if (options && hasWindowsHideTrue(options)) failures.push(`${file}: ${name} passes windowsHide: true to a GUI launcher`);
    });
    if (functionCalls === 0) failures.push(`${file}: ${name} has no call routed through spawnDetachedFixed`);
  });

  if (launchFunctionCount === 0) failures.push(`${file}: no launch* function found`);
  if (launcherCallCount < minimumLaunchCalls) {
    failures.push(`${file}: expected at least ${minimumLaunchCalls} routed GUI launch calls, found ${launcherCallCount}`);
  }
  return failures;
}

test("Windows GUI platform drivers route launches through spawnDetachedFixed without windowsHide", () => {
  const expected = [
    ["integrations/connectors/codex-win32.ts", 2],
    ["integrations/connectors/workbuddy-win32.ts", 1],
    ["integrations/connectors/obsidian-win32.ts", 2],
  ] as const;
  for (const [file, minimumLaunchCalls] of expected) {
    const code = readFileSync(join(source, file), "utf8");
    assert.deepEqual(windowsGuiDriverFailures(file, code, minimumLaunchCalls), []);
  }
  for (const file of ["integrations/connectors/codex-win32.ts", "integrations/connectors/workbuddy-win32.ts", "integrations/connectors/obsidian-win32.ts"]) {
    assert.equal(windowsHideExemptFiles.has(file), false, `${file} must route GUI launches through primitives.ts`);
  }
});

test("Windows GUI platform driver guard rejects hidden and unrouted launch calls", () => {
  const hiddenLaunch = `
    import { spawnDetachedFixed } from "./primitives.js";
    const spawnFn = process.env.SPAWN ?? spawnDetachedFixed;
    async function launchProbe() { await spawnFn("C:\\\\Windows\\\\app.exe", [], { windowsHide: true }); }
  `;
  assert.match(windowsGuiDriverFailures("test-win32.ts", hiddenLaunch, 1).join("\n"), /windowsHide: true/);

  const unrouteLaunch = `
    import { spawnDetachedFixed } from "./primitives.js";
    async function launchProbe() { await spawn("C:\\\\Windows\\\\app.exe", [], { windowsHide: false }); }
  `;
  assert.match(windowsGuiDriverFailures("test-win32.ts", unrouteLaunch, 1).join("\n"), /no call routed through spawnDetachedFixed/);
});

test("runtime-node child processes hide their Windows console window", () => {
  const { files, exportedRunners } = runnerFiles();
  const failures: string[] = [];
  for (const [file, code] of files) {
    const hasExemption = exemptMarker.test(code);
    exemptMarker.lastIndex = 0;
    if (hasExemption && !windowsHideExemptFiles.has(file)) {
      failures.push(`${file}: windows-hide-exempt is only allowed in GUI launcher files`);
    }
    const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const { local } = runnerNames(file, code, exportedRunners);
    if (!local.size) continue;
    const declarations = new Map<string, string[]>();
    walk(tree, node => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        declarations.set(node.name.text, [...(declarations.get(node.name.text) ?? []), node.initializer.getText()]);
      }
    });
    const lines = code.split("\n");
    const line = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line;
    walk(tree, node => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      const named = ts.isIdentifier(callee) && local.has(callee.text);
      const promisified = ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) &&
        callee.expression.text === "promisify" && callee.arguments[0] &&
        ts.isIdentifier(callee.arguments[0]) && local.has(callee.arguments[0].text);
      if (!named && !promisified) return;
      const at = `${file}:${line(node) + 1}`;
      let ancestor: ts.Node | undefined = node.parent;
      let macOnly = false;
      while (ancestor) {
        if (ts.isIfStatement(ancestor) && ts.isIdentifier(ancestor.expression) && ancestor.expression.text === "mac") {
          macOnly = ancestor.thenStatement.getStart() <= node.getStart() &&
            ancestor.thenStatement.getEnd() >= node.getEnd();
          if (macOnly) break;
        }
        ancestor = ancestor.parent;
      }
      if (macOnly) return;
      const executable = node.arguments[0]?.getText() ?? "";
      if (posixExecutable.test(executable) || posixSystemKind.test(executable)) return;
      const context = [lines[line(node) - 1] ?? "", lines[line(node)] ?? "", lines[line(node) + 1] ?? ""].join("\n");
      if (exemptMarker.test(context)) {
        const options = node.arguments[2];
        const texts = options && ts.isIdentifier(options) ? declarations.get(options.text) : options ? [options.getText()] : [];
        if (texts?.some(text => hidden.test(text))) {
          failures.push(`${at}: GUI launcher exemption must not include windowsHide: true`);
        }
        exemptMarker.lastIndex = 0;
        return;
      }
      exemptMarker.lastIndex = 0;
      const options = node.arguments[2];
      if (!options) {
        failures.push(`${at}: ${executable} spawns without an options argument`);
        return;
      }
      const texts = ts.isIdentifier(options) ? declarations.get(options.text) : [options.getText()];
      if (!texts?.length) {
        failures.push(`${at}: cannot resolve ${options.getText()}`);
        return;
      }
      for (const text of texts) if (!hidden.test(text)) failures.push(`${at}: missing windowsHide: true`);
    });
  }
  assert.deepEqual(failures, []);
});

// Length-preserving blank of Rust comments and string / char literals so that
// brace matching and offsets stay aligned with the raw source.
function rustCode(raw: string) {
  const lex = /\/\/[^\n]*|\/\*|(?:br|r)(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\\])'/g;
  const comments = /\/\*|\*\//g;
  const code = raw.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (code[i] !== "\n") code[i] = " ";
  };
  for (let match; (match = lex.exec(raw));) {
    if (match[0] === "/*") {
      comments.lastIndex = lex.lastIndex;
      for (let depth = 1; depth;) {
        const next = comments.exec(raw);
        assert(next, "Unclosed Rust comment");
        depth += next[0] === "/*" ? 1 : -1;
      }
      blank(match.index, comments.lastIndex);
      lex.lastIndex = comments.lastIndex;
    } else {
      blank(match.index, lex.lastIndex);
    }
  }
  return code.join("");
}

function rustFunctions(code: string) {
  const bodies: { name: string; start: number; end: number }[] = [];
  const tests: [number, number][] = [];
  for (let i = 0; (i = code.indexOf("#[cfg(test)]", i)) !== -1;) {
    const open = code.indexOf("{", i);
    if (open === -1) break;
    tests.push([i, closing(code, open)]);
    i = open;
  }
  for (const match of code.matchAll(/\bfn\s+([A-Za-z_]\w*)/g)) {
    const open = code.indexOf("{", match.index);
    if (open === -1) continue;
    const end = closing(code, open);
    const inside = tests.some(([from, to]) => match.index > from && match.index < to);
    if (!inside) bodies.push({ name: match[1]!, start: open, end });
  }
  return bodies;
}

function closing(code: string, open: number) {
  for (let depth = 0, i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && !--depth) return i;
  }
  assert.fail("Unbalanced Rust block");
}

test("shell-tauri child processes hide their Windows console window", () => {
  const creationFlag = /creation_flags\(\s*0x08000000\s*\)|CREATE_NO_WINDOW/;
  const failures: string[] = [];
  let commands = 0;
  for (const path of readdirSync(shellSource, { recursive: true, encoding: "utf8" })) {
    const file = path.split(sep).join("/");
    if (!file.endsWith(".rs") || /_tests?\.rs$/.test(file)) continue;
    const code = rustCode(readFileSync(join(shellSource, path), "utf8"));
    for (const { name, start, end } of rustFunctions(code)) {
      if (!code.slice(start, end).includes("Command::new")) continue;
      commands++;
      // Comments and literals are blanked in `code`, so only a real call counts.
      if (!creationFlag.test(code.slice(start, end))) failures.push(`${file}#${name}: missing CREATE_NO_WINDOW`);
    }
  }
  assert(commands > 0, "No shell-tauri Command::new found; the guard scanned nothing");
  assert.deepEqual(failures, []);
});
