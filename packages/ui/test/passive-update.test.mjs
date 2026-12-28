import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hasAnyUpdateNotice } from "../src/data/update-notice.ts";

const currentGui = { state: "up_to_date", channel: "preview" };
const coreReport = { version: "1.0.0", available: "1.1.0", channel: "preview", needsUpdate: true, outdatedSkills: [] };
const guiReport = { ...coreReport, needsUpdate: false, gui: { published: true, version: "2.0.0-preview.4" } };

test("main notice covers Core-only and GUI-only updates", () => {
  assert.equal(hasAnyUpdateNotice(coreReport, currentGui, "2.0.0-preview.3", true, true, true), true);
  assert.equal(hasAnyUpdateNotice(guiReport, currentGui, "2.0.0-preview.3", true, true, true), true);
});

test("manual desktop updates keep the main notice active", () => {
  const manual = { ...coreReport, needsUpdate: false, gui: { published: true, version: "2.0.0", delivery: "manual", downloadUrl: "https://dl-qbase.zgq.me/installers/preview/win32-x64/qbase-setup-2.0.0.exe" } };
  assert.equal(hasAnyUpdateNotice(manual, currentGui, "1.9.0", true, true, true), true);
});

test("disabled automation hides the notice and old Daemon falls back to host GUI state", () => {
  assert.equal(hasAnyUpdateNotice(coreReport, { state: "available" }, "1.0.0", false, true, true), false);
  assert.equal(hasAnyUpdateNotice(undefined, { state: "available" }, "1.0.0", true, false, true), true);
  assert.equal(hasAnyUpdateNotice(undefined, currentGui, "1.0.0", true, false, true), false);
});

test("browser mode hides GUI-only notices", () => {
  assert.equal(hasAnyUpdateNotice(guiReport, currentGui, undefined, true, true, false), false);
});

test("browser mode preserves Core update notices", () => {
  assert.equal(hasAnyUpdateNotice(coreReport, currentGui, undefined, true, true, false), true);
});

test("settings offers the preference switch only behind both HTTP capabilities", () => {
  const source = readFileSync(new URL("../src/modules/settings/settings.tsx", import.meta.url), "utf8");
  assert.match(source, /supportsPreferences\(client\) && supportsPassiveUpdateCheck\(client\)/);
  assert.match(source, /role="switch" aria-checked=\{autoCheckUpdates\}/);
  assert.match(source, /自动检查更新/);
});

test("manual download links share mini button styling and keyboard focus", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  assert.match(css, /a\.mini-btn\s*\{[^}]*text-decoration:\s*none/);
  assert.match(css, /a\.mini-btn:focus-visible\s*\{[^}]*outline:/);
});
