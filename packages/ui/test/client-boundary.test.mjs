import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { members } from "./client-members.mjs";

const root = fileURLToPath(new URL("../", import.meta.url)).replaceAll("\\", "/");
const client = root + "src/client.ts";
const config = ts.getParsedCommandLineOfConfigFile(root + "tsconfig.json", {}, ts.sys);
const host = ts.createCompilerHost(config.options);
const transport = new Set([
  "fetch", "AbortSignal", "AbortController", "URL", "URLSearchParams", "Event", "Error",
  "TextDecoder", "TextEncoder", "Request", "Response", "Headers", "ReadableStream",
  "DOMException", "crypto", "setTimeout", "clearTimeout",
]);

// 夹具与真实入口共用 UI 的模块解析、DOM 声明、全局增强与严格类型选项。
const files = new Map();
function fixture(name, code) {
  const path = root + "src/api/__fixture_" + name + ".ts";
  assert.ok(!ts.sys.fileExists(path));
  files.set(path, code + "\nexport {};");
  return path;
}
const good = fixture("valid", `
  import { type UpgradeRequired } from "../store/app-store";
  import type { ClientErrorReport } from "../platform/error-reporting.ts";
  type Value = typeof window.document;
  const item = { history: 1 };
  function f(location: string) { return location; }
  void item.history;
  void [${[...transport].join(",")}];
`);
const badGlobals = [
  "window", "document", "location", "history", "localStorage", "sessionStorage", "globalThis",
  "self", "top?.qbaseSession", 'parent["localStorage"]', "frames", "opener", "navigator.userAgent",
  'matchMedia("print")', "({ history })",
].map((expression, i) => fixture("global" + i, `function nested() { return () => ${expression}; }`));
const badImports = [
  'import { createProductionHost } from "../platform/host/production-host";',
  'export * from "../AppRoot";',
  'import("react-dom/client");',
  'require("../surfaces/MainWindowSurface");',
  'type Host = import("../platform/host/production-host").Host;',
  'import { type UpgradeRequired, useAppStore } from "../store/app-store";',
].map((code, i) => fixture("dependency" + i, code));

function apiFixture(name, body, alias = "Awaited<ReturnType<typeof connect>>") {
  return fixture(name, `
    import type { DaemonHealth } from "@qbase/core/daemon-protocol";
    export async function connect() { ${body} }
    export type Client = ${alias};
  `);
}
const base = "return { read() {} };";
const valid = apiFixture("plain", base);
const invalid = apiFixture("invalid", "return { read: missing };");
const drift = [
  apiFixture("spread", `return { read() {}, ...({ instance_id: "id" } as
    Pick<DaemonHealth, Extract<keyof DaemonHealth, "instance_id">>) };`),
  apiFixture("index", base, 'Awaited<ReturnType<typeof connect>> & Record<string, unknown>'),
  apiFixture("masked", "return { read() {}, extra() {} };", 'Omit<Awaited<ReturnType<typeof connect>>, "extra">'),
  apiFixture("alias", base, "{ read(): void; extra(): void }"),
  apiFixture("union", base, "{ read(): void } | { read(): void; extra(): void }"),
];

const commandFixture = fixture("commands", `
  import { invokeDesktopCommand } from "../platform/host/desktop-shell";
  const directory: Promise<string | null> = invokeDesktopCommand("pick_vault_directory", {});
  invokeDesktopCommand("run_service_action", { request: { action: "restart" } });
  // @ts-expect-error unknown command
  invokeDesktopCommand("open_vault", {});
  // @ts-expect-error parameterless command
  invokeDesktopCommand("yield_foreground", { enabled: true });
  // @ts-expect-error service actions are nested
  invokeDesktopCommand("run_service_action", { action: "restart" });
  // @ts-expect-error enabled must be a boolean
  invokeDesktopCommand("set_autostart_enabled", { enabled: 1 });
`);

const load = host.getSourceFile.bind(host);
host.getSourceFile = (file, ...args) => files.has(file)
  ? ts.createSourceFile(file, files.get(file), config.options.target, true)
  : load(file, ...args);
const program = ts.createProgram([...config.fileNames, ...files.keys()], config.options, host);
const checker = program.getTypeChecker();
function checkedFile(path) {
  const file = program.getSourceFile(path);
  assert.ok(file, path);
  const errors = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)];
  assert.equal(errors.length, 0, "type diagnostics: " + ts.formatDiagnostics(errors, host));
  return file;
}

function target(path, from) {
  const resolved = ts.resolveModuleName(path, from, config.options, host).resolvedModule;
  assert.ok(resolved, "unresolved import " + path);
  return resolved.resolvedFileName;
}
const protocol = new Set(["@qbase/core/daemon-protocol", "@qbase/core/capabilities"].map(id => target(id, client)));
const types = new Set(["./store/app-store", "./platform/error-reporting"].map(id => target(id, client)));

function typeOnly(node) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (clause?.isTypeOnly) return true;
  if (clause?.name) return false;
  const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause;
  return bindings?.elements?.length && bindings.elements.every(member => member.isTypeOnly);
}

function checkDependencies(file) {
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        const path = target(node.moduleSpecifier.text, file.fileName);
        assert.ok(protocol.has(path) || (types.has(path) && typeOnly(node)),
          "forbidden dependency " + node.getText());
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) ||
        (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")))) {
      assert.fail("forbidden dependency " + node.getText());
    }
    if (ts.isTypeQueryNode(node)) return;
    if (ts.isIdentifier(node) && !transport.has(node.text) && !ts.isPartOfTypeNode(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration;
      if ((node.text === "globalThis" && symbol && !symbol.declarations?.length) ||
          (declaration && program.isSourceFileDefaultLibrary(declaration.getSourceFile()) &&
            declaration.getSourceFile().fileName.endsWith("lib.dom.d.ts") &&
            (ts.isVariableDeclaration(declaration) || ts.isFunctionDeclaration(declaration)))) {
        assert.fail("host global " + node.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

function checkMembers(path, expected) {
  const file = checkedFile(path);
  const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(file));
  const connect = exports.find(symbol => symbol.name === "connect");
  const alias = exports.find(symbol => symbol.name === "Client");
  assert.ok(connect && (alias?.flags & ts.SymbolFlags.TypeAlias));
  function check(type) {
    assert.ok(type && !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)));
    if (type.isUnion()) return type.types.forEach(check);
    assert.equal(checker.getIndexInfosOfType(type).length, 0, "Client index signature");
    assert.deepEqual(type.getProperties().map(p => p.name).sort(), [...expected].sort(), "Client member drift");
  }
  const signatures = checker.getTypeOfSymbolAtLocation(connect, file).getCallSignatures();
  assert.ok(signatures.length);
  for (const signature of signatures) check(checker.getAwaitedType(signature.getReturnType()));
  check(checker.getDeclaredTypeOfSymbol(alias));
}

test("client and API domains use only protocol runtime imports and injected host callbacks", () => {
  checkDependencies(checkedFile(client));
  for (const path of config.fileNames) {
    if (path.startsWith(root + "src/api/")) checkDependencies(checkedFile(path));
  }
});
test("Client alias and awaited connect result are frozen", () => checkMembers(client, members));
test("local bindings, properties, type positions and transport are allowed, host globals are rejected", () => {
  checkDependencies(checkedFile(good));
  for (const path of badGlobals) assert.throws(() => checkDependencies(checkedFile(path)), /host global/, path);
  for (const path of badImports) {
    assert.throws(() => checkDependencies(program.getSourceFile(path)), /forbidden dependency/, path);
  }
});
test("resolved spreads, index signatures, masked returns, union drift and diagnostics fail", () => {
  checkMembers(valid, ["read"]);
  assert.throws(() => checkMembers(invalid, ["read"]), /type diagnostics/);
  for (const path of drift) assert.throws(() => checkMembers(path, ["read"]), /Client (index signature|member drift)/, path);
});

const shellFile = root + "src/platform/host/desktop-shell.ts";
const shellMarkers = [
  "__TAURI_INTERNALS__", "qbaseSession", "__qbasePendingSettingsSection", "qbase:settings-section",
  "set_window_theme", "yield_foreground", "get_cli_launcher_status", "ensure_cli_launcher",
  "run_service_action", "get_autostart_status", "set_autostart_enabled", "pick_vault_directory",
];

function checkShellBoundary(path, source) {
  assert.ok(!source.includes("qbase:settings-surface-ready"), path + ": preview handshake");
  if (path === shellFile) return;
  for (const marker of shellMarkers) {
    assert.ok(!source.includes(marker), path + ": shell access " + marker);
  }
  assert.doesNotMatch(source, /\binterface\s+Window\b/, path + ": Window extension");
}

test("desktop-shell owns all native globals and commands, preview handshake stays outside src", () => {
  checkedFile(commandFixture);
  const files = ts.sys.readDirectory(root + "src", [".ts", ".tsx"]);
  assert.ok(files.includes(shellFile));
  assert.ok(files.includes(root + "src/surfaces/SettingsWindowSurface.tsx"));
  for (const file of files) checkShellBoundary(file, ts.sys.readFile(file));
  const surface = root + "src/example.tsx";
  checkShellBoundary(surface, "host.subscribeSettingsSection?.(receive)");
  checkShellBoundary(shellFile, "interface Window { qbaseSession?: string }");
  for (const name of shellMarkers) {
    assert.throws(() => checkShellBoundary(surface, `window["${name}"]`), /shell access/);
  }
  assert.throws(() => checkShellBoundary(surface, "interface Window {}"), /Window extension/);
  for (const file of [surface, shellFile]) {
    assert.throws(() => checkShellBoundary(file, "qbase:settings-surface-ready"), /preview handshake/);
  }
});
