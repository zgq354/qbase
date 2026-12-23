import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifySucceededToast } from "../src/result.ts";
import { stripSonnerRuntimeStyleInject } from "../vite.config.ts";

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("AppTooltipProvider and AppToaster are mounted once at app root with expected defaults", () => {
  const appRootSrc = readFileSync(resolve(uiRoot, "src/AppRoot.tsx"), "utf8");
  const mainSrc = readFileSync(resolve(uiRoot, "src/main.tsx"), "utf8");
  const hooksSrc = readFileSync(resolve(uiRoot, "src/hooks.ts"), "utf8");
  const tooltipSrc = readFileSync(resolve(uiRoot, "src/components/Tooltip.tsx"), "utf8");
  const toasterSrc = readFileSync(resolve(uiRoot, "src/components/Toaster.tsx"), "utf8");

  assert.match(mainSrc, /<AppRoot\b/);
  assert.equal((appRootSrc.match(/<AppTooltipProvider\b/g) ?? []).length, 1);
  assert.equal((appRootSrc.match(/<AppToaster\b/g) ?? []).length, 1);
  assert.match(appRootSrc, /const resolvedTheme = useResolvedTheme\(theme\);/);
  assert.match(appRootSrc, /<AppToaster\s+theme=\{resolvedTheme\}\s*\/>/);
  assert.match(appRootSrc, /import\s+["']sonner\/dist\/styles\.css["'];/);

  assert.match(hooksSrc, /mq\.addEventListener\("change",\s*onChange\)/);
  assert.match(hooksSrc, /mq\.removeEventListener\("change",\s*onChange\)/);

  assert.match(tooltipSrc, /delayDuration\s*=\s*200/);
  assert.match(tooltipSrc, /skipDelayDuration\s*=\s*300/);
  assert.match(tooltipSrc, /TooltipPrimitive\.Portal/);
  assert.match(tooltipSrc, /className="tooltip-trigger-wrap"\s+tabIndex=\{0\}/);

  assert.match(toasterSrc, /TOAST_TOP_OFFSET_PX\s*=\s*64/);
  assert.match(toasterSrc, /TOAST_DURATION_MS\s*=\s*4000/);
  assert.match(toasterSrc, /position="top-center"/);
  assert.match(toasterSrc, /offset=\{\{\s*top:\s*TOAST_TOP_OFFSET_PX\s*\}\}/);
  assert.match(toasterSrc, /mobileOffset=\{\{\s*top:\s*TOAST_TOP_OFFSET_PX\s*\}\}/);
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

test("toast vs persistent banner layering boundary and same-op dismissal are preserved", () => {
  const mainSurface = readFileSync(resolve(uiRoot, "src/surfaces/MainWindowSurface.tsx"), "utf8");
  const overview = readFileSync(resolve(uiRoot, "src/modules/overview/OverviewHealthModule.tsx"), "utf8");
  const backup = readFileSync(resolve(uiRoot, "src/modules/backup-sync/BackupSyncModule.tsx"), "utf8");

  // Succeeded write operations only clear prior persistent banner for the same op.
  assert.match(mainSurface, /if\s*\(outcome\.outcome\s*===\s*"succeeded"\)/);
  assert.match(mainSurface, /if\s*\(existing\?\.op\s*===\s*op\)\s*\{\s*useAppStore\.getState\(\)\.dismissVaultFeedback\(key\);/s);
  assert.match(mainSurface, /classifySucceededToast\(op,\s*outcome\)/);
  assert.match(mainSurface, /setVaultFeedback\(key,\s*\{\s*op,\s*outcome,\s*message\s*\}\)/);

  // OUTCOME_UNKNOWN refresh action and persistent banners stay in-page.
  assert.match(overview, /feedback\.outcome\.outcome\s*===\s*"unknown"/);
  assert.match(overview, /刷新核对/);
  assert.match(backup, /partial_success/);
  assert.match(mainSurface, /className="session-notice"/);
});

test("classifySucceededToast maps snapshot and backup/sync outcomes accurately", () => {
  const createdSnap = classifySucceededToast("snapshot", {
    outcome: "succeeded",
    data: {
      created: true,
      commit: "abcdef1234567890",
      changedFiles: 3,
      backups: [],
      warnings: [],
    },
  });
  assert.equal(createdSnap.level, "success");
  assert.equal(createdSnap.title, "版本已保存");
  assert.match(createdSnap.description ?? "", /abcdef1234/);

  const noopSnap = classifySucceededToast("snapshot", {
    outcome: "succeeded",
    data: {
      created: false,
      commit: null,
      changedFiles: 0,
      backups: [],
      warnings: [],
    },
  });
  assert.equal(noopSnap.level, "info");
  assert.equal(noopSnap.title, "当前没有需要保存的变动");
  assert.equal(noopSnap.description, undefined);

  const noopSnapWithSyncedBackup = classifySucceededToast("snapshot", {
    outcome: "succeeded",
    data: {
      created: false,
      commit: null,
      changedFiles: 0,
      backups: [{ name: "local", status: "synced", detail: "已同步" }],
      warnings: [],
    },
  });
  assert.equal(noopSnapWithSyncedBackup.level, "info");
  assert.equal(noopSnapWithSyncedBackup.title, "当前没有需要保存的变动");
  assert.match(noopSnapWithSyncedBackup.description ?? "", /local · 已同步/);

  const noopSnapWithOfflineBackup = classifySucceededToast("snapshot", {
    outcome: "succeeded",
    data: {
      created: false,
      commit: null,
      changedFiles: 0,
      backups: [
        { name: "local", status: "synced", detail: "已同步" },
        { name: "usb", status: "offline", detail: "目标离线" },
      ],
      warnings: [],
    },
  });
  assert.equal(noopSnapWithOfflineBackup.level, "warning");
  assert.equal(noopSnapWithOfflineBackup.title, "当前没有需要保存的变动");
  assert.match(noopSnapWithOfflineBackup.description ?? "", /usb · 目标离线/);

  const offlineBackup = classifySucceededToast("backup/sync", {
    outcome: "succeeded",
    data: {
      targets: [{ name: "usb", status: "offline", detail: "目标离线" }],
    },
  });
  assert.equal(offlineBackup.level, "warning");
  assert.equal(offlineBackup.title, "备份目标离线，未执行同步");
  assert.match(offlineBackup.description ?? "", /usb · 目标离线/);

  const noCommitsBackup = classifySucceededToast("backup/sync", {
    outcome: "succeeded",
    data: {
      targets: [{ name: "local", status: "no-commits", detail: "尚无版本可同步" }],
    },
  });
  assert.equal(noCommitsBackup.level, "info");
  assert.equal(noCommitsBackup.title, "暂无需要同步的备份");
  assert.match(noCommitsBackup.description ?? "", /local · 尚无版本可同步/);

  const syncedBackup = classifySucceededToast("backup/sync", {
    outcome: "succeeded",
    data: {
      targets: [
        { name: "local", status: "synced", detail: "已同步" },
        { name: "usb", status: "offline", detail: "目标离线" },
      ],
    },
  });
  assert.equal(syncedBackup.level, "success");
  assert.equal(syncedBackup.title, "备份已完成");
  assert.match(syncedBackup.description ?? "", /local · 已同步/);
});

test("stripSonnerRuntimeStyleInject enforces fail-closed CSP stripping", () => {
  const plugin = stripSonnerRuntimeStyleInject();
  const buildStart = plugin.buildStart;
  const transform = plugin.transform;
  const buildEnd = plugin.buildEnd;
  const sonnerId = "/repo/node_modules/sonner/dist/index.mjs";

  // 1. Fails if buildEnd runs without ever matching sonner entry
  buildStart.call({});
  assert.throws(() => buildEnd.call({}), /did not match any sonner entry module/);

  // 2. Succeeds when both declaration and invocation are present and no style injection remains
  buildStart.call({});
  const validCode = [
    "function __insertCSS(code) {",
    "  let style = document.createElement('style');",
    "  document.head.appendChild(style);",
    "}",
    '__insertCSS("[data-sonner-toaster]{z-index:99}");',
    "export const Toaster = () => null;",
  ].join("\n");
  const result = transform.call({}, validCode, sonnerId);
  assert.ok(result && typeof result === "object" && "code" in result);
  assert.doesNotMatch(result.code, /createElement\s*\(\s*['"]style['"]\s*\)/);
  assert.doesNotThrow(() => buildEnd.call({}));

  // 3. Resets state across builds
  buildStart.call({});
  assert.throws(() => buildEnd.call({}), /did not match any sonner entry module/);

  // 4. Fails if __insertCSS declaration is missing
  buildStart.call({});
  assert.throws(
    () => transform.call({}, '__insertCSS("body{}");', sonnerId),
    /expected __insertCSS declaration/,
  );

  // 5. Fails if __insertCSS invocation is missing
  buildStart.call({});
  assert.throws(
    () => transform.call({}, "function __insertCSS(code) {\n  return code;\n}\n", sonnerId),
    /expected __insertCSS\(\.\.\.\) invocation/,
  );

  // 6. Fails if residual createElement("style") remains outside __insertCSS
  buildStart.call({});
  const residualCode = [
    "function __insertCSS(code) {",
    "  return code;",
    "}",
    '__insertCSS("body{}");',
    'const s = document.createElement("style");',
  ].join("\n");
  assert.throws(
    () => transform.call({}, residualCode, sonnerId),
    /residual runtime <style> injection/,
  );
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

  assert.match(
    css,
    /\[data-sonner-toast\]\.qbase-toast\[data-styled="true"\]\s*\{[^}]*padding:\s*11px\s+34px\s+11px\s+14px;/s,
  );
  assert.match(
    css,
    /\[data-sonner-toast\]\.qbase-toast\[data-styled="true"\]\s+\[data-close-button\]\s*\{[^}]*left:\s*auto;[^}]*right:\s*8px;[^}]*top:\s*8px;[^}]*transform:\s*none;/s,
  );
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
        /createElement\s*\(\s*['"]style['"]\s*\)/,
        `Strict CSP violation: runtime <style> injection detected in UI vendor chunk dist/assets/${file}`,
      );
    }
  }
  assert.ok(foundSonnerChunk, "Expected a built JS chunk containing Sonner toaster runtime");

  const allCss = cssFiles.map((f) => readFileSync(join(assetsDir, f), "utf8")).join("\n");
  assert.match(allCss, /\[data-sonner-toaster\]/, "Expected statically bundled sonner CSS in dist/assets/*.css");
  assert.match(allCss, /\.qbase-tooltip/, "Expected Tooltip CSS in dist/assets/*.css");
});
