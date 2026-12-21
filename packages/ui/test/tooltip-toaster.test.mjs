import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("AppTooltipProvider and AppToaster are mounted once at app root with expected defaults", () => {
  const mainSrc = readFileSync(resolve(uiRoot, "src/main.tsx"), "utf8");
  const tooltipSrc = readFileSync(resolve(uiRoot, "src/components/Tooltip.tsx"), "utf8");
  const toasterSrc = readFileSync(resolve(uiRoot, "src/components/Toaster.tsx"), "utf8");

  assert.equal((mainSrc.match(/<AppTooltipProvider\b/g) ?? []).length, 1);
  assert.equal((mainSrc.match(/<AppToaster\b/g) ?? []).length, 1);
  assert.match(mainSrc, /<AppToaster\s+theme=\{theme\}\s*\/>/);
  assert.match(mainSrc, /import\s+["']sonner\/dist\/styles\.css["'];/);

  assert.match(tooltipSrc, /delayDuration\s*=\s*200/);
  assert.match(tooltipSrc, /skipDelayDuration\s*=\s*300/);
  assert.match(tooltipSrc, /TooltipPrimitive\.Portal/);
  assert.match(tooltipSrc, /className="tooltip-trigger-wrap"\s+tabIndex=\{0\}/);

  assert.match(toasterSrc, /TOAST_TOP_OFFSET_PX\s*=\s*64/);
  assert.match(toasterSrc, /TOAST_DURATION_MS\s*=\s*4000/);
  assert.match(toasterSrc, /position="top-center"/);
  assert.match(toasterSrc, /offset=\{\{\s*top:\s*TOAST_TOP_OFFSET_PX\s*\}\}/);
  assert.match(toasterSrc, /duration=\{TOAST_DURATION_MS\}/);
  assert.match(toasterSrc, /richColors/);
});

test("all user-facing native title attributes in UI modules are replaced by Tooltip", () => {
  const modulesDir = resolve(uiRoot, "src/modules");
  for (const file of readdirSync(modulesDir)) {
    if (!file.endsWith(".tsx")) continue;
    const src = readFileSync(join(modulesDir, file), "utf8");
    assert.doesNotMatch(src, /\btitle=/, `${file} must use <Tooltip> instead of native title="..."`);
  }
});

test("toast vs persistent banner layering boundary is preserved", () => {
  const mainSurface = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");
  const overview = readFileSync(resolve(uiRoot, "src/modules/OverviewHealthModule.tsx"), "utf8");
  const backup = readFileSync(resolve(uiRoot, "src/modules/BackupSyncModule.tsx"), "utf8");

  // Succeeded write operations trigger transient toast; non-succeeded outcomes remain persistent banners.
  assert.match(mainSurface, /if\s*\(outcome\.outcome\s*===\s*"succeeded"\)/);
  assert.match(mainSurface, /toast\.success\(/);
  assert.match(mainSurface, /setVaultFeedback\(key,\s*\{\s*op,\s*outcome,\s*message\s*\}\)/);

  // OUTCOME_UNKNOWN refresh action and persistent banners stay in-page.
  assert.match(overview, /feedback\.outcome\.outcome\s*===\s*"unknown"/);
  assert.match(overview, /刷新核对/);
  assert.match(backup, /partial_success/);
  assert.match(mainSurface, /className="session-notice"/);
});

test("CSS enforces C2 tooltip/toaster tokens and z-index hierarchy (toaster >= 120 > tooltip)", () => {
  const css = readFileSync(resolve(uiRoot, "src/style.css"), "utf8");
  assert.match(css, /--tooltip-bg:\s*#121821;/);
  assert.match(css, /--tooltip-bg:\s*#242c38;/);

  const tooltipZ = css.match(/\.qbase-tooltip\s*\{[^}]*z-index:\s*(\d+);/s);
  const toasterZ = css.match(/\[data-sonner-toaster\]\.qbase-toaster\s*\{[^}]*z-index:\s*(\d+);/s);
  assert.ok(tooltipZ, "Expected z-index on .qbase-tooltip");
  assert.ok(toasterZ, "Expected z-index on [data-sonner-toaster].qbase-toaster");
  assert.ok(Number(toasterZ[1]) >= 120, `Toaster z-index (${toasterZ[1]}) must be >= 120`);
  assert.ok(Number(toasterZ[1]) > Number(tooltipZ[1]), "Toaster z-index must sit above Tooltip z-index");
});

test("emitted dist assets contain zero runtime <style> injection and bundle sonner CSS statically", () => {
  const assetsDir = resolve(uiRoot, "dist/assets");
  const assetFiles = readdirSync(assetsDir);
  const jsFiles = assetFiles.filter((f) => f.endsWith(".js"));
  const cssFiles = assetFiles.filter((f) => f.endsWith(".css"));

  assert.ok(jsFiles.length > 0, "Expected built JS assets in dist/assets");
  assert.ok(cssFiles.length > 0, "Expected built CSS assets in dist/assets");

  let foundSonnerChunk = false;
  for (const file of jsFiles) {
    const code = readFileSync(join(assetsDir, file), "utf8");
    assert.doesNotMatch(
      code,
      /__insertCSS\s*\(\s*["']/,
      `Strict CSP violation: sonner __insertCSS call leaked into dist/assets/${file}`,
    );
    assert.doesNotMatch(
      code,
      /\[data-sonner-toaster\]\[dir=ltr\]/,
      `Strict CSP violation: inline sonner stylesheet string leaked into dist/assets/${file}`,
    );
    if (code.includes("data-sonner-toaster")) {
      foundSonnerChunk = true;
      assert.doesNotMatch(
        code,
        /createElement\(\s*["']style["']\s*\)/,
        `Strict CSP violation: runtime <style> injection detected in UI vendor chunk dist/assets/${file}`,
      );
    }
  }
  assert.ok(foundSonnerChunk, "Expected a built JS chunk containing Sonner toaster runtime");

  const allCss = cssFiles.map((f) => readFileSync(join(assetsDir, f), "utf8")).join("\n");
  assert.match(allCss, /\[data-sonner-toaster\]/, "Expected statically bundled sonner CSS in dist/assets/*.css");
  assert.match(allCss, /\.qbase-tooltip/, "Expected Tooltip CSS in dist/assets/*.css");
});
