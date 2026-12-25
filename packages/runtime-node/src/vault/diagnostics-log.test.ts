import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnostic, logsPath, readDiagnosticLogs } from "./diagnostics-log.js";

let home: string;
test.beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "qbase-logs-"));
  process.env.QBASE_DATA_HOME = home;
});
test.afterEach(() => rmSync(home, { recursive: true, force: true }));

test("diagnostics are single-line, credential-free and byte bounded", () => {
  const file = join(logsPath(), "daemon.log");
  for (const secret of ["token=private", "session_token=private", "ticket=private", "Authorization: private",
    "Bearer private", "a".repeat(64)]) {
    diagnostic("daemon.http", "failed", "ERROR", { code: "bad\r\n\x1b" + " " + secret });
  }
  const records = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(records.length, 6);
  for (const line of records) {
    assert.match(line, /^\d{4}-.*Z ERROR \[daemon.http\] failed code=bad /);
    assert.doesNotMatch(line, /private|a{64}|[\x00-\x1f]/);
    assert.match(line, /redacted/);
  }
  diagnostic("cli.main", "failed", "WARN", { code: "字".repeat(3000) });
  const row = readFileSync(join(logsPath(), "cli.log"), "utf8");
  assert.ok(row.endsWith("...\n") && !row.includes("�") && Buffer.byteLength(row) <= 2048);
  if (process.getuid) {
    assert.equal(statSync(logsPath()).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test("rotate twice, keep one previous file, read bounded tails across rotation", () => {
  assert.deepEqual(readDiagnosticLogs(), []);
  const file = join(logsPath(), "daemon.log");
  diagnostic("daemon.http", "start");
  for (const fill of ["a", "b"]) {
    const data = fill.repeat(2 * 1024 * 1024 - 6) + "\nlast\n";
    writeFileSync(file, data);
    diagnostic("daemon.http", "next");
    assert.equal(readFileSync(file + ".1", "utf8"), data);
    assert.equal(readdirSync(logsPath()).length, 2);
    assert.equal(readDiagnosticLogs({ source: "daemon", lines: 2 })[0], "last");
  }
  writeFileSync(join(logsPath(), "shell.log"), "item\n".repeat(1200));
  assert.equal(readDiagnosticLogs({ source: "shell" }).length, 100);
  assert.equal(readDiagnosticLogs({ source: "shell", lines: 2000 }).length, 1000);
  assert.deepEqual(readDiagnosticLogs({ source: "cli" }), []);
});

for (const target of ["", "daemon.log", "daemon.log.1"]) {
  test("refuse linked " + (target || "directory"), { skip: process.platform === "win32" }, () => {
    const dir = logsPath();
    const outside = join(dir, "..", "outside");
    mkdirSync(target ? dir : join(dir, ".."), { recursive: true, mode: 0o700 });
    if (target) writeFileSync(outside, "secret");
    else mkdirSync(outside);
    symlinkSync(outside, join(dir, target));
    if (target.endsWith(".1")) writeFileSync(join(dir, "daemon.log"), Buffer.alloc(2097152));
    diagnostic("daemon.http", "error");
    if (target) assert.equal(readFileSync(outside, "utf8"), "secret");
    else assert.deepEqual(readdirSync(outside), []);
    if (target.endsWith(".1")) assert.ok(statSync(join(dir, "daemon.log")).size === 2097152);
    else assert.deepEqual(readDiagnosticLogs(), []);
  });
}

test("a busy writer or unavailable directory never interrupts a command", () => {
  const dir = logsPath();
  const guard = join(dir, "cli.log.lock");
  mkdirSync(guard, { recursive: true, mode: 0o700 });
  diagnostic("cli.main", "failed", "ERROR");
  assert.deepEqual(readdirSync(dir), ["cli.log.lock"]);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "unchanged");
  diagnostic("cli.main", "failed", "ERROR");
  assert.equal(readFileSync(dir, "utf8"), "unchanged");
});
