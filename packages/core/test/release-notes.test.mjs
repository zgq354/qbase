import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedGuiDownloadUrl, isAllowedReleaseNotesUrl, isValidReleaseNotes, parseReleaseNotes } from "../src/release-notes.ts";
import vectors from "./release-notes.json" with { type: "json" };

test("official links survive serialization and a second validation", () => {
  for (const [url, expected] of vectors.urls) {
    assert.equal(isAllowedReleaseNotesUrl(url), expected !== null, url);
    assert.equal(parseReleaseNotes({ url })?.url, expected ?? undefined, url);
    if (expected) assert.equal(parseReleaseNotes({ url: expected }).url, expected);
  }
  for (const [text, count, allowed] of vectors.lengths) {
    const url = "https://qbase.zgq.me/" + text.repeat(count);
    assert.equal(isAllowedReleaseNotesUrl(url), allowed, url);
    assert.equal(parseReleaseNotes({ url })?.url, allowed ? new URL(url).href : undefined);
  }
  assert.equal(isAllowedReleaseNotesUrl("https://qbase.zgq.me/" + "a".repeat(490) + "/.."), false);
});

test("lone surrogates are dropped while supplementary characters count once", () => {
  for (const raw of vectors.invalidStrings) {
    const value = JSON.parse(raw);
    for (const field of [{ summary: value }, { items: [value] }, { url: "https://qbase.zgq.me/" + value }]) {
      assert.equal(isValidReleaseNotes(field), false);
      assert.equal(parseReleaseNotes(field), undefined);
    }
    assert.deepEqual(parseReleaseNotes({ summary: "保留", items: [value] }), { summary: "保留" });
  }
  assert.ok(isValidReleaseNotes({ summary: "😀".repeat(280), items: ["𠮷".repeat(240)] }));
  assert.ok(!isValidReleaseNotes({ summary: "😀".repeat(281) }));
  assert.ok(!isValidReleaseNotes({ items: ["😀".repeat(241)] }));
});

test("GUI installer URLs accept only canonical official download paths", () => {
  for (const value of [
    "https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-1.2.3.exe",
    "https://github.com/zgq354/qbase/releases/download/v1/qbase-setup.exe",
  ]) assert.equal(isAllowedGuiDownloadUrl(value), true, value);
  for (const value of [
    "https://dl-qbase.zgq.me/installers/preview/win32-x64/setup.zip",
    "https://dl-qbase.zgq.me/installers/preview/win32-x64/../setup.exe",
    "https://dl-qbase.zgq.me:443/installers/preview/win32-x64/setup.exe",
    "https://user@github.com/zgq354/qbase/releases/download/v1/setup.exe",
    "https://github.com/zgq354/qbase/releases/download/v1/setup.exe?x=1",
    "https://github.com/zgq354/qbase/releases/download/v1/setup.exe#download",
    "https://github.com/zgq354/qbase/releases/download/%2e%2e/private.exe",
    "https://github.com/zgq354/qbase/releases/download%2f..%2fprivate.exe",
    "https://example.org/installers/preview/win32-x64/setup.exe",
  ]) assert.equal(isAllowedGuiDownloadUrl(value), false, value);
});
