import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { updateNoticeTarget } from "../src/data/update-notice.ts";

const currentGui = { state: "up_to_date", channel: "beta" };
const coreReport = { version: "1.0.0", available: "1.1.0", channel: "beta", needsUpdate: true, outdatedSkills: [] };
const guiReport = { ...coreReport, needsUpdate: false, gui: { published: true, version: "2.0.0-preview.4" } };

test("main notice covers Core-only and GUI-only updates", () => {
  assert.equal(updateNoticeTarget(coreReport, currentGui, "2.0.0-preview.3", true, true, true), "about");
  assert.equal(updateNoticeTarget(guiReport, currentGui, "2.0.0-preview.3", true, true, true), "about");
});

test("manual desktop updates keep the main notice active", () => {
  const manual = { ...coreReport, needsUpdate: false, gui: { published: true, version: "2.0.0", delivery: "manual", downloadUrl: "https://dl-qbase.zgq.me/installers/beta/win32-x64/qbase-setup-2.0.0.exe" } };
  assert.equal(updateNoticeTarget(manual, currentGui, "1.9.0", true, true, true), "about");
});

test("disabled automation hides the notice and old Daemon falls back to host GUI state", () => {
  assert.equal(updateNoticeTarget(coreReport, { state: "available" }, "1.0.0", false, true, true), null);
  assert.equal(updateNoticeTarget(undefined, { state: "available" }, "1.0.0", true, false, true), "about");
  assert.equal(updateNoticeTarget(undefined, currentGui, "1.0.0", true, false, true), null);
});

test("browser mode hides GUI-only notices", () => {
  assert.equal(updateNoticeTarget(guiReport, currentGui, undefined, true, true, false), null);
});

test("browser mode preserves Core update notices", () => {
  assert.equal(updateNoticeTarget(coreReport, currentGui, undefined, true, true, false), "about");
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

test("Skill-only updates lead to integrations unless service or desktop updates take priority", () => {
  const skill = { ...coreReport, needsUpdate: false, skillUpdate: { status: "update_available" } };
  const target = (report, desktop = true) => updateNoticeTarget(report, currentGui, "2.0.0-preview.3", true, true, desktop);
  assert.equal(target(skill), "integrations");
  assert.equal(target({ ...skill, gui: guiReport.gui }, false), "integrations");
  assert.equal(target({ ...skill, gui: guiReport.gui }), "about");
  assert.equal(target({ ...skill, needsUpdate: true }), "about");
  assert.equal(updateNoticeTarget(skill, currentGui, undefined, false, true, true), null);
  for (const status of ["requires_cli_update", "installed_skill_incompatible"])
    assert.equal(target({ ...skill, skillUpdate: { status } }), "about");
  for (const status of ["current", "unavailable"])
    assert.equal(target({ ...skill, skillUpdate: { status } }), null);
});
