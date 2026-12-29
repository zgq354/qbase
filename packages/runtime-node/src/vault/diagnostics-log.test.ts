import assert from "node:assert/strict";
import { chmodSync, existsSync, truncateSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnostic, diagnosticDirectory, failureCode, logsPath, readDiagnosticLogs } from "./diagnostics-log.js";

let home: string;
test.beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "qbase-logs-"));
  process.env.QBASE_DATA_HOME = home;
});
test.afterEach(() => rmSync(home, { recursive: true, force: true }));

test("diagnostics are single-line, credential-free and byte bounded", () => {
  const file = join(logsPath(), "daemon.log");
  const secrets = ["token=private", "session_token=private", "ticket=private", "Authorization: private",
    "Bearer private", "Bearer\tprivate", "Be\x1b[31marer\x1b[0m private",
    "Be\x9b31marer\x9b0m private", "Be\x1b]0;title\x07arer private", "Bearer \x1b]0;title\x07private",
    "Be\x1b]0;title\x1b\\arer private", "Be\x9d0;title\x9carer private",
    "Be\x9d0;title\x07arer private", "Be\x9d0;title\x1b\\arer private", "a".repeat(64)];
  for (const secret of secrets) {
    diagnostic("daemon.http", "failed", "ERROR", { code: "bad\r\n\x1b" + " " + secret });
  }
  const records = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(records.length, secrets.length);
  for (const line of records) {
    assert.match(line, /^\d{4}-.*Z ERROR \[daemon.http\] failed code=bad /);
    assert.doesNotMatch(line, /private|title|31m|a{64}|[\x00-\x1f]/);
    assert.match(line, /redacted/);
  }
  diagnostic("daemon.http", "incomplete", "WARN", { code: "ok\x1b]unterminated next=kept" });
  assert.match(readFileSync(file, "utf8"), /ok \]unterminated next=kept/);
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
  writeFileSync(join(logsPath(), "shell.log"), "item\n".repeat(1200), { mode: 0o600 });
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
    if (target.endsWith(".1")) writeFileSync(join(dir, "daemon.log"), Buffer.alloc(2097152), { mode: 0o600 });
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

test("linked data home prevents creation, reading and directory opening", () => {
  const link = join(home, "link");
  const target = join(home, "target");
  mkdirSync(target);
  symlinkSync(target, link, "junction");
  process.env.QBASE_DATA_HOME = link;
  diagnostic("cli.main", "failed");
  assert.throws(() => diagnosticDirectory());
  assert.deepEqual(readdirSync(target), []);
  mkdirSync(join(target, "runtime", "logs"), { recursive: true, mode: 0o700 });
  const file = join(target, "runtime", "logs", "cli.log");
  writeFileSync(file, "private\n", { mode: 0o600 });
  diagnostic("cli.main", "failed");
  assert.deepEqual(readDiagnosticLogs(), []);
  assert.throws(() => diagnosticDirectory());
  assert.equal(readFileSync(file, "utf8"), "private\n");
});

for (const [part, mode] of [["runtime", 0o777], ["logs", 0o755], ["file", 0o644]] as const) {
  test("deny unsafe permissions without repairing " + part, { skip: !process.getuid }, () => {
    diagnostic("cli.main", "failed");
    const file = join(logsPath(), "cli.log");
    const path = part === "runtime" ? join(home, "runtime") : part === "logs" ? logsPath() : file;
    const original = readFileSync(file, "utf8");
    chmodSync(path, mode);
    assert.deepEqual(readDiagnosticLogs(), []);
    assert.equal(statSync(path).mode & 0o777, mode);
    diagnostic("cli.main", "again");
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal(statSync(path).mode & 0o777, mode);
  });
}

test("oversized sparse files never become oversized history", () => {
  diagnostic("daemon.http", "start");
  const file = join(logsPath(), "daemon.log");
  const limit = 2 * 1024 * 1024;
  writeFileSync(file + ".1", "", { mode: 0o600 });
  truncateSync(file, limit + 1);
  truncateSync(file + ".1", limit + 1);
  diagnostic("daemon.http", "next");
  assert.match(readFileSync(file, "utf8"), /next/);
  assert.ok(!existsSync(file + ".1") || statSync(file + ".1").size <= limit);
});

test("ui channel writes, rotates and reads like the other sources", () => {
  const file = join(logsPath(), "ui.log");
  diagnostic("ui.react_boundary", "error", "ERROR", { surface: "browser", module: "overview" });
  diagnostic("ui.window_error", "error", "ERROR", { surface: "main" });
  const records = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(records.length, 2);
  assert.deepEqual(readDiagnosticLogs({ source: "ui" }), records);
  assert.match(records[0]!, /ERROR \[ui\.react_boundary\] error surface=browser module=overview$/);
  assert.deepEqual(readDiagnosticLogs({ source: "daemon" }), []);
  const data = "u".repeat(2 * 1024 * 1024 - 6) + "\nlast\n";
  writeFileSync(file, data, { mode: 0o600 });
  diagnostic("ui.window_error", "error", "ERROR", { surface: "settings" });
  assert.equal(readFileSync(file + ".1", "utf8"), data);
  assert.equal(readDiagnosticLogs({ source: "ui", lines: 2 })[0], "last");
  const merged = readDiagnosticLogs({ source: "all" });
  assert.ok(merged.some((line) => line.includes("[ui.window_error]")));
  if (process.getuid) assert.equal(statSync(file).mode & 0o777, 0o600);
});

function networkFailure(cause: Error) {
  return new TypeError("fetch failed", { cause });
}

test("failureCode classifies network, HTTP, redirect and size failures without raw text", () => {
  const timed = new Error("headers timeout");
  timed.name = "TimeoutError";
  const connectTimeout = networkFailure(Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }));
  assert.equal(failureCode(timed), "TIMEOUT");
  assert.equal(failureCode(Object.assign(new Error("request aborted"), { name: "AbortError" })), "TIMEOUT");
  assert.equal(failureCode(connectTimeout), "TIMEOUT");
  assert.equal(failureCode(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" })), "ETIMEDOUT");
  assert.equal(failureCode(networkFailure(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))),
    "NETWORK_ERROR");
  assert.equal(failureCode(networkFailure(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }))),
    "NETWORK_ERROR");
  assert.equal(failureCode(new TypeError("fetch failed")), "NETWORK_ERROR");
  assert.equal(failureCode(Object.assign(new Error("https://dl-qbase.zgq.me/x.json: HTTP 404"), { status: 404 })),
    "HTTP_404");
  assert.equal(failureCode(Object.assign(new Error("https://dl-qbase.zgq.me/x.json: HTTP 429"), { status: 429 })),
    "HTTP_429");
  assert.equal(failureCode(Object.assign(new Error("https://dl-qbase.zgq.me/x.json: HTTP 403"), { status: 403 })),
    "HTTP_4XX");
  assert.equal(failureCode(Object.assign(new Error("https://dl-qbase.zgq.me/x.json: HTTP 503"), { status: 503 })),
    "HTTP_5XX");
  assert.equal(failureCode(networkFailure(new Error("unexpected redirect"))), "REDIRECT_BLOCKED");
  assert.equal(failureCode(new Error("Unexpected download size")), "SIZE_LIMIT");
  const registered = new Error("vault is not registered");
  registered.name = "ObsidianVaultNotRegisteredError";
  assert.equal(failureCode(registered), "NOT_REGISTERED");
  const installed = new Error("codex app missing");
  installed.name = "WorkBuddyAppNotInstalledError";
  assert.equal(failureCode(installed), "NOT_INSTALLED");
  assert.equal(failureCode(Object.assign(new Error("lock busy"), { code: "LOCK_BUSY" })), "LOCK_TIMEOUT");
  assert.equal(failureCode(Object.assign(new Error("vault write rejected"), { code: "LOCK_BUSY" })), "LOCK_BUSY");
  assert.equal(failureCode(Object.assign(new Error("outcome unknown"), { code: "OUTCOME_UNKNOWN" })), "OUTCOME_UNKNOWN");
  assert.equal(failureCode(new Error("SHA-256 mismatch")), "CHECKSUM_FAILED");
  assert.equal(failureCode(new Error("launcher entry missing")), "LAUNCHER_FAILED");
  assert.equal(failureCode(new Error("Invalid UI bundle")), "VERIFY_FAILED");
  assert.equal(failureCode(Object.assign(new Error("open failed"), { code: "ENOENT" })), "ENOENT");
  assert.equal(failureCode(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), "ECONNREFUSED");
  assert.equal(failureCode(new Error("nothing to classify")), "EXEC_FAILED");
  assert.equal(failureCode("not an error"), "EXEC_FAILED");
});

test("download retry diagnostics keep only the fixed failure code", () => {
  const secret = "https://user:token@dl-qbase.zgq.me/blobs/aa/private-note.tar.gz";
  const error = Object.assign(new Error(secret + ": HTTP 503"), { status: 503 });
  diagnostic("daemon.update", "download_retry", "WARN", { attempt: 1, code: failureCode(error) });
  const [record] = readFileSync(join(logsPath(), "daemon.log"), "utf8").trimEnd().split("\n");
  assert.match(record!, /WARN \[daemon\.update\] download_retry attempt=1 code=HTTP_5XX$/);
  assert.doesNotMatch(record!.replace(/^\S+\s+/, ""), /dl-qbase|blobs|private-note|token|503/);
});
