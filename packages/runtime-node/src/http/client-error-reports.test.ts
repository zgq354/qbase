import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIENT_ERROR_MESSAGE_LIMIT,
  ClientErrorRateLimit,
  readClientErrorReport,
  scrubClientErrorText,
} from "./client-error-reports.js";

const privatePath = "[path]";
const privateFile = "[file]";

test("bare Unicode note filenames are redacted, not only ASCII ones", () => {
  const cases: Array<[string, string]> = [
    ["无法读取 私人日记.md", `无法读取 ${privateFile}`],
    ["无法读取私人日记.md失败", `${privateFile}失败`],
    ["读取 年度总结.markdown 失败", `读取 ${privateFile} 失败`],
    ["附件 白板.canvas 丢失", `附件 ${privateFile} 丢失`],
    ["扫描件 合同.PDF 打不开", `扫描件 ${privateFile} 打不开`],
    ["图片 旅行照片.JPEG 缺失", `图片 ${privateFile} 缺失`],
    ["表格 预算.XLSX 损坏", `表格 ${privateFile} 损坏`],
    ["see 日記.txt here", `see ${privateFile} here`],
  ];
  for (const [raw, expected] of cases) assert.equal(scrubClientErrorText(raw), expected, raw);
  // ASCII names keep working, while script assets and unknown extensions stay readable.
  assert.equal(scrubClientErrorText("读取 note.md 失败"), `读取 ${privateFile} 失败`);
  assert.equal(scrubClientErrorText("render /assets/overview-abc.js failed"), "render /assets/overview-abc.js failed");
  assert.equal(scrubClientErrorText("读取 note.yaml 失败"), "读取 note.yaml 失败");
});

test("client error reports reject unknown fields and keep only sanitized summary values", () => {
  assert.deepEqual(
    readClientErrorReport({ kind: "window_error", surface: "browser", message: "无法读取 私人日记.md" }),
    { kind: "window_error", surface: "browser", message: `无法读取 ${privateFile}` },
  );
  assert.equal(readClientErrorReport({ kind: "window_error", surface: "browser", extra: 1 }), undefined);
  assert.equal(readClientErrorReport({ kind: "window_error", surface: "desktop" }), undefined);
  assert.equal(
    readClientErrorReport({ kind: "window_error", surface: "main", message: "字".repeat(CLIENT_ERROR_MESSAGE_LIMIT + 1) }),
    undefined,
  );
  assert.equal(readClientErrorReport({ kind: "window_error", surface: "main", location: "/Users/a/b.md:1:2" }), undefined);
});

test("the report budget is a sliding sixty second window", () => {
  const budget = new ClientErrorRateLimit({ limit: 2, windowMs: 1000 });
  assert.equal(budget.take(0), true);
  assert.equal(budget.take(10), true);
  assert.equal(budget.take(20), false);
  assert.equal(budget.take(1010), true);
  assert.equal(budget.take(1020), true);
  assert.equal(budget.take(1030), false);
});
