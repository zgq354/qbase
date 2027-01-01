import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const src = new URL("../src/", import.meta.url);
const globals = new Set(["window", "document", "location", "history", "localStorage", "sessionStorage", "globalThis", "self"]);
const protocol = new Set(["@qbase/core/daemon-protocol", "@qbase/core/capabilities"]);
const types = new Set(["./store/app-store", "./platform/error-reporting"]);

function checkDependencies(source, file = "client.ts") {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isIdentifier(node) && globals.has(node.text)) {
      assert.fail(`${file}: host global ${node.text}`);
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const path = node.moduleSpecifier?.text;
      const typeOnly = node.importClause?.isTypeOnly || node.isTypeOnly;
      if (path !== undefined && !protocol.has(path) && !(typeOnly && types.has(path))) {
        assert.fail(`${file}: forbidden dependency ${path}`);
      }
    }
    if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) ||
        (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")))) {
      assert.fail(`${file}: forbidden dependency ${node.getText(tree)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

// 素材库、工作区等独立业务域进入 api/<domain>.ts，不向 connect 追加扁平成员。
const members = [
  "initialHealth", "preferences", "shellHint", "readBootstrap", "scope", "isActive",
  "disconnect", "read", "integrationsStatus", "readHealth", "checkUpdates", "checkUpdatesPassive",
  "openBackupDir", "registerObsidianVault", "openVault", "probeVault", "createVault", "versionNotice",
  "openLogs", "reportClientError", "unregisterVault", "attachVault", "updateAllSkills",
  "installIntegrationSkill", "uninstallIntegrationSkill", "write", "events",
];

function checkMembers(source, expected) {
  // Inspect the inferred type, including spreads and members introduced through aliases.
  const options = { noResolve: true, types: [], lib: ["lib.es5.d.ts"] };
  const host = ts.createCompilerHost(options);
  const load = host.getSourceFile.bind(host);
  host.getSourceFile = (file, ...args) => file === "client.ts"
    ? ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    : load(file, ...args);
  const program = ts.createProgram(["client.ts"], options, host);
  const checker = program.getTypeChecker();
  const tree = program.getSourceFile("client.ts");
  const alias = tree.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === "Client");
  assert.ok(alias, "missing Client");
  const names = checker.getTypeAtLocation(alias).getProperties().map(property => property.name);
  assert.deepEqual(names.sort(), [...expected].sort(), "Client member drift");
}

test("client and API domains use only protocol runtime imports and injected host callbacks", () => {
  checkDependencies(readFileSync(new URL("client.ts", src), "utf8"));
  const api = new URL("api/", src);
  if (existsSync(api)) {
    for (const file of readdirSync(api, { recursive: true }).filter(name => /\.tsx?$/.test(name))) {
      checkDependencies(readFileSync(new URL(file, api), "utf8"), file);
    }
  }
});

test("Client flat API is frozen", () => {
  checkMembers(readFileSync(new URL("client.ts", src), "utf8"), members);
});

test("boundary fixtures reject host access, reverse dependencies and extra methods", () => {
  checkDependencies('import type { UpgradeRequired } from "./store/app-store"; // window\nconst label = "history";');
  for (const name of globals) {
    assert.throws(() => checkDependencies(`const value = ${name};`), /host global/);
  }
  for (const code of [
    'import { createProductionHost } from "./platform/production-host";',
    'export * from "./AppRoot";',
    'import("react-dom/client");',
    'require("./surfaces/MainWindowSurface");',
    'type Host = import("./platform/production-host").Host;',
  ]) assert.throws(() => checkDependencies(code), /forbidden dependency/);
  const fixture = "type Client = { read(): void }";
  checkMembers(fixture, ["read"]);
  assert.throws(() => checkMembers(fixture + " & { extra(): void }", ["read"]), /Client member drift/);
});
