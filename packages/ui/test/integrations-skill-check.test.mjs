import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = buildSync({
  absWorkingDir: root,
  stdin: {
    resolveDir: root,
    contents: `
      export { AppRoot } from "./src/AppRoot";
      export { createAppRouter } from "./src/router";
      export { createRoot } from "react-dom/client";
      export { createElement } from "react";
      export { createMemoryHistory } from "@tanstack/react-router";
      export { createMockClient, createPreviewHost } from "./preview/mocks/mock-client";
      export { DEFAULT_PREVIEW_CONFIG } from "./preview/config";
      export { createDaemonQueryClient, qbaseKeys } from "./src/data/queries";
      export { toast } from "./src/components/Toaster";
    `,
  },
  bundle: true, write: false, format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const mod = {};
new Function("module", bundle.outputFiles[0].text)(mod);
const {
  AppRoot, createAppRouter, createRoot, createElement, createMemoryHistory,
  createMockClient, createPreviewHost, DEFAULT_PREVIEW_CONFIG, createDaemonQueryClient, qbaseKeys, toast,
} = mod.exports;

async function setup() {
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost/" });
  for (const name of [
    "window", "document", "self", "location", "history", "HTMLElement", "Element", "Node",
    "scrollTo", "NodeFilter", "MutationObserver", "ResizeObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame",
  ]) {
    globalThis[name] = dom[name];
  }
  return dom;
}

const dom = await setup();
test.after(() => dom.close());

async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail(String(check) + " timed out: " + document.body.textContent.slice(0, 400));
}

const label = el => (el.querySelector(".action-label > span:not([aria-hidden])") ?? el).textContent.trim();
const buttons = text => [...document.querySelectorAll("button")].filter(b => label(b) === text);
const one = text => buttons(text)[0];
const aiCardHead = () => [...document.querySelectorAll("h2")]
  .find(node => node.textContent === "AI 助手与 Skill 接入").closest(".card-head");
const skillBanner = () => document.querySelector('.integration-group > .status-banner[role="status"]');
const rowOf = target => [...document.querySelectorAll(".integration-row")]
  .find(row => row.querySelector(".integration-row-title strong")?.textContent === target);

async function openOverview(t, configure, host = "browser-rw", env = "full", openSurface) {
  toast.dismiss();
  const config = { ...DEFAULT_PREVIEW_CONFIG, env, host, surface: "main" };
  const client = createMockClient({ config });
  configure?.(client);
  const router = createAppRouter();
  router.update({ history: createMemoryHistory({ initialEntries: ["/"] }) });
  const queryClient = createDaemonQueryClient();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(AppRoot, {
    runtime: { client, host: { ...createPreviewHost({ config }).host, ...(openSurface && { openSurface }) } }, router, queryClient,
  }));
  t.after(() => {
    root.unmount();
    queryClient.clear();
    document.body.replaceChildren();
  });
  await until(() => queryClient.getQueryData(qbaseKeys.vaults)?.length);
  return { client, queryClient };
}

async function openIntegrations(...args) {
  const runtime = await openOverview(...args);
  (await until(() => one("应用接入"))).click();
  await until(() => document.querySelector(".integration-list"));
  return runtime;
}

test("检查更新 probes the remote Skill, then 更新 Skill closes the loop", async t => {
  const { queryClient } = await openIntegrations(t);
  const before = queryClient.getQueryData(qbaseKeys.integrationsStatus);
  assert.equal(before.skillUpdateCheck, undefined);
  assert.equal(rowOf("Codex").querySelector(".integration-row-meta").textContent, "当前版本 0.2.0 · 已是最新");

  const check = await until(() => one("检查更新"));
  check.click();

  await until(() => queryClient.getQueryData(qbaseKeys.integrationsStatus)?.skillUpdateCheck);
  await until(() => rowOf("Codex").querySelector(".status-pill")?.textContent === "待更新");
  // Same version string, different published bytes: the row must not repeat the version twice.
  assert.equal(rowOf("Codex").querySelector(".integration-row-meta").textContent, "当前版本 0.2.0 · 发现内容更新");
  assert.ok(one("更新 Skill"));
  await until(() => document.body.textContent.includes("发现 qbase-vault Skill 更新"));

  one("更新 Skill").click();
  await until(() => rowOf("Codex").querySelector(".status-pill")?.textContent === "已接入");
  assert.equal(rowOf("Codex").querySelector(".integration-row-meta").textContent, "当前版本 0.2.0 · 已是最新");
  await until(() => document.body.textContent.includes("已更新 Codex 的 qbase-vault Skill"));
});

test("a failed 检查更新 keeps the local client rows and reports the reason", async t => {
  const { client } = await openIntegrations(t, c => {
    const status = c.integrationsStatus.bind(c);
    c.integrationsStatus = async (signal, options) => {
      if (options?.checkSkillUpdates) throw new Error("无法从更新服务获取 Skill 版本信息，请检查网络后重试");
      return status(signal, options);
    };
  });
  const rows = () => document.querySelectorAll(".integration-row").length;
  const before = rows();
  assert.ok(before > 0);

  const check = await until(() => one("检查更新"));
  check.click();
  await until(() => document.body.textContent.includes("检查 qbase-vault Skill 更新失败"));
  assert.ok(document.body.textContent.includes("无法从更新服务获取 Skill 版本信息"));
  assert.equal(rows(), before);
  assert.ok(rowOf("Codex"));
  assert.equal(client.isActive(), true);
});

test("检查更新 落在「本机已检测到」分组标题行，不挤占卡片说明文案", async t => {
  await openIntegrations(t);
  const check = await until(() => one("检查更新"));
  const groupHead = check.closest(".integration-group-head");
  assert.ok(groupHead, "检查更新 must live in the group head");
  assert.equal(groupHead.querySelector(".integration-group-label")?.textContent, "本机已检测到");
  assert.equal(check.closest(".card-head"), null, "检查更新 must not squeeze the section copy");
  // A writable session adds no pill either, so the copy keeps the full card-head width.
  const cardHead = aiCardHead();
  assert.equal(cardHead.querySelector(".mini-btn"), null);
  assert.equal(cardHead.querySelector(".status-pill"), null);
  assert.equal(groupHead.querySelector("button"), check);
});

test("只读会话把 只读模式 pill 留在卡片头部，检查更新 不回到卡片头部", async t => {
  await openIntegrations(t, undefined, "browser-ro");
  const check = await until(() => one("检查更新"));
  assert.equal(check.closest(".integration-group-head")?.querySelector(".integration-group-label")?.textContent, "本机已检测到");
  const cardHead = aiCardHead();
  assert.equal(cardHead.querySelector(".status-pill")?.textContent, "只读模式");
  assert.equal(cardHead.querySelector(".mini-btn"), null);
});

test("Obsidian 协作说明本地 Markdown 直接双编，并交代后续插件规划", async t => {
  await openIntegrations(t);
  const heading = [...document.querySelectorAll("h2")].find(node => node.textContent === "Obsidian 协作");
  assert.ok(heading, "Obsidian 协作 section must render");
  const cardHead = heading.closest(".card-head");
  const copy = cardHead.querySelector(".muted-copy").textContent.replace(/\s+/g, "");
  assert.equal(
    copy,
    "qbase知识库本身就是标准的本地Markdown目录，目前无需安装任何插件即可直接在Obsidian中双向编辑；后续还将规划更深入的Obsidian插件集成。",
  );
  assert.equal(cardHead.querySelector("button"), null, "the check-update entry belongs to the AI section");
});

test("检查更新 hides itself when no client has the Skill installed", async t => {
  await openIntegrations(t, c => {
    const status = c.integrationsStatus.bind(c);
    c.integrationsStatus = async (signal, options) => {
      const data = await status(signal, options);
      for (const item of data.clients) {
        item.skillInstalled = false;
        item.outdated = false;
        delete item.installedVersion;
      }
      for (const connector of data.connectors ?? []) {
        if (connector.kind === "ai_agent") connector.state = "installed_unregistered";
      }
      return data;
    };
  });
  await until(() => document.querySelector(".integration-list"));
  assert.equal(one("检查更新"), undefined);
});

test("older services without the capability get the unsupported-version hint, not an error", async t => {
  const { client, queryClient } = await openIntegrations(t, c => {
    // The handshake result is what `connect()` hands to modules as `initialHealth`.
    c.initialHealth.capabilities = c.initialHealth.capabilities
      .filter(id => id !== "integrations.skill_update_check");
  });
  assert.ok(!client.initialHealth.capabilities.includes("integrations.skill_update_check"));

  const check = await until(() => one("检查更新"));
  check.click();
  await until(() => document.body.textContent.includes("当前本地服务版本暂不支持检查 qbase-vault Skill 更新"));
  assert.doesNotMatch(document.body.textContent, /检查 qbase-vault Skill 更新失败/);
  assert.equal(queryClient.getQueryData(qbaseKeys.integrationsStatus).skillUpdateCheck, undefined);
  assert.ok(rowOf("Codex"));
});

test("a 400 from an older service during the check still reads as unsupported", async t => {
  await openIntegrations(t, c => {
    const status = c.integrationsStatus.bind(c);
    c.integrationsStatus = async (signal, options) => {
      if (options?.checkSkillUpdates) throw Object.assign(new Error("BAD_REQUEST"), { code: "BAD_REQUEST" });
      return status(signal, options);
    };
  });
  const check = await until(() => one("检查更新"));
  check.click();
  await until(() => document.body.textContent.includes("当前本地服务版本暂不支持检查 qbase-vault Skill 更新"));
  assert.doesNotMatch(document.body.textContent, /检查 qbase-vault Skill 更新失败/);
  assert.ok(rowOf("Codex"));
});

test("批量更新后同步清除手动和被动报告的旧提示", async t => {
  const { client, queryClient } = await openIntegrations(t, null, "browser-rw", "skill-batch");
  const report = await client.checkUpdates(new AbortController().signal);
  queryClient.setQueryData(qbaseKeys.updateCheck, report);
  queryClient.setQueryData(qbaseKeys.passiveUpdateCheck, { status: "cached", checkedAt: 1, report });
  const banner = skillBanner();
  assert.equal(banner.querySelector(".banner-title").textContent, "发现新版 Skill（0.2.1）");
  assert.equal(banner.querySelector(".banner-detail").textContent, report.skillUpdate.summary);
  assert.ok(!banner.classList.contains("banner-warn"));
  assert.equal(one("检查更新").closest(".integration-group-head").querySelectorAll("button").length, 1);
  assert.equal(banner.querySelector(".banner-actions button"), one("一键更新"));
  one("一键更新").click();
  await until(() => document.body.textContent.includes("已更新 3 个助手的 qbase-vault Skill"));
  assert.equal(one("一键更新"), undefined);
  assert.equal(skillBanner(), null);
  assert.deepEqual(queryClient.getQueryData(qbaseKeys.updateCheck).outdatedSkills, []);
  assert.equal(queryClient.getQueryData(qbaseKeys.passiveUpdateCheck).report.skillUpdate.status, "current");
  assert.equal(queryClient.getQueryData(qbaseKeys.integrationsStatus).skillUpdate.status, "current");
});

test("服务需要升级时仅引导宿主打开设置更新区", async t => {
  const calls = [];
  await openIntegrations(t, null, "desktop", "skill-blocked", (...args) => calls.push(args));
  const banner = skillBanner();
  assert.ok(banner.classList.contains("banner-warn"));
  assert.equal(banner.querySelector(".banner-title").textContent, "有新版 Skill（0.2.1），需先更新本地服务");
  assert.match(banner.querySelector(".banner-detail").textContent, /新增整理笔记/);
  assert.equal(banner.querySelector(".banner-actions button"), one("更新本地服务"));
  assert.doesNotMatch(document.body.textContent, /已是最新/);
  assert.equal(one("一键更新"), undefined);
  assert.equal(one("更新 Skill"), undefined);
  one("更新本地服务").click();
  assert.deepEqual(calls, [["settings", { section: "about" }]]);
});

test("没有批量能力的服务仍可逐个更新", async t => {
  await openIntegrations(t, c => {
    c.initialHealth.capabilities = c.initialHealth.capabilities.filter(id => id !== "integrations.skill_bundle.v1");
  }, "browser-rw", "skill-batch");
  assert.ok(one("更新 Skill"));
  assert.equal(one("一键更新"), undefined);
});

test("默认预览手动检查后可一键同步三个助手，再次检查保持最新", async t => {
  const { client, queryClient } = await openIntegrations(t);
  const state = () => queryClient.getQueryData(qbaseKeys.integrationsStatus);
  assert.equal(state().skillUpdate, undefined);
  assert.equal(one("一键更新"), undefined);
  one("检查更新").click();
  await until(() => state().skillUpdateCheck);
  const report = state().skillUpdate;
  assert.equal(report?.status, "update_available");
  assert.equal(report.channel, "beta");
  assert.equal(report.latestVersion, state().skillUpdateCheck.latestVersion);
  assert.deepEqual(report.outdatedClients, ["codex", "workbuddy", "claude"]);
  assert.equal(report.clients.filter(c => c.status === "update_available").length, 3);
  await until(() => document.body.textContent.includes("可点击「一键更新」批量同步，或逐个更新。"));
  assert.equal(skillBanner().querySelector(".banner-detail").textContent, report.summary);
  assert.equal(skillBanner().querySelector(".banner-actions button"), one("一键更新"));
  one("一键更新").click();
  await until(() => state().skillUpdate.status === "current" && !one("一键更新"));
  assert.deepEqual(state().skillUpdate.outdatedClients, []);
  assert.equal(state().clients.filter(c => c.skillInstalled && !c.outdated).length, 3);
  const rechecked = await client.integrationsStatus(new AbortController().signal, { checkSkillUpdates: true });
  assert.equal(rechecked.skillUpdate.status, "current");
  assert.deepEqual((await client.checkUpdatesPassive(new AbortController().signal)).report.skillUpdate, rechecked.skillUpdate);
});

test("只有一个待更新助手时仍提示逐个更新", async t => {
  await openIntegrations(t, null, "browser-rw", "cli-only");
  one("检查更新").click();
  await until(() => document.body.textContent.includes("请点击对应助手的「更新 Skill」完成同步。"));
  assert.equal(one("一键更新"), undefined);
  assert.equal(buttons("更新 Skill").length, 1);
  assert.ok(skillBanner().querySelector(".banner-detail"));
  assert.equal(skillBanner().querySelector(".banner-actions"), null);
});

for (const [env, count] of [["cli-only", 1], ["full", 3]]) {
  test(`无更新摘要时按 ${count} 个待更新助手决定是否展示卡片`, async t => {
    await openIntegrations(t, client => {
      const read = client.integrationsStatus.bind(client);
      client.integrationsStatus = async (...args) => {
        const data = await read(...args);
        if (data.skillUpdate) {
          delete data.skillUpdate.summary;
          data.skillUpdate.latestVersion = null;
        }
        return data;
      };
    }, "browser-rw", env);
    one("检查更新").click();
    await until(() => document.body.textContent.includes("发现 qbase-vault Skill 更新"));
    assert.equal(buttons("更新 Skill").length, count);
    if (count === 1) return assert.equal(skillBanner(), null);
    assert.equal(skillBanner().querySelector(".banner-title").textContent, "发现新版 Skill");
    assert.equal(skillBanner().querySelector(".banner-detail").textContent, `当前有 ${count} 个助手待更新。`);
    assert.ok(one("一键更新"));
  });
}

test("已安装的 Skill 不兼容时说明本地服务版本过低，不误报有新版", async t => {
  await openIntegrations(t, client => {
    const read = client.integrationsStatus.bind(client);
    client.integrationsStatus = async (...args) => {
      const data = await read(...args);
      data.skillUpdate.status = "installed_skill_incompatible";
      data.skillUpdate.summary = "远端新版摘要";
      return data;
    };
  }, "browser-rw", "skill-blocked");
  await until(() => skillBanner()?.textContent.includes("本地服务版本过低"));
  assert.ok(skillBanner().classList.contains("banner-warn"));
  assert.doesNotMatch(skillBanner().textContent, /有新版/);
  assert.equal(skillBanner().querySelector(".banner-detail").textContent, "更新本地服务后即可恢复使用。");
  assert.equal(skillBanner().querySelector(".banner-actions button"), one("更新本地服务"));
});

test("仅 Skill 有更新时从概览直达应用接入，页内隐藏顶栏提示", async t => {
  const calls = [];
  const { queryClient } = await openOverview(t, null, "desktop", "skill-batch", (...args) => calls.push(args));
  await until(() => one("Skill 有新版本 · 前往更新"));
  const passive = queryClient.getQueryData(qbaseKeys.passiveUpdateCheck);
  queryClient.setQueryData(qbaseKeys.passiveUpdateCheck, { ...passive, report: { ...passive.report, needsUpdate: true } });
  (await until(() => one("有新版本可用 · 前往更新"))).click();
  assert.deepEqual(calls, [["settings", { section: "about" }]]);
  calls.length = 0;
  queryClient.setQueryData(qbaseKeys.passiveUpdateCheck, passive);
  const hint = await until(() => one("Skill 有新版本 · 前往更新"));
  assert.equal(document.querySelector(".page-heading h1").textContent, "概览");
  hint.click();
  await until(() => skillBanner() && document.querySelector(".page-heading h1").textContent === "应用接入");
  assert.deepEqual(calls, []);
  assert.equal(document.querySelector(".update-hint-btn"), null);
  assert.ok(one("一键更新"));
  one("概览").click();
  await until(() => one("Skill 有新版本 · 前往更新"));
});

for (const [name, overrides] of [
  ["本地服务", { needsUpdate: true }],
  ["桌面端", { gui: { published: true, version: "0.2.0-preview.6" } }],
  ["Skill 需要新版服务", { status: "requires_cli_update" }],
  ["已安装 Skill 不兼容", { status: "installed_skill_incompatible" }],
]) {
  test(`${name}更新优先从顶栏打开设置的关于页`, async t => {
    const calls = [];
    await openIntegrations(t, client => {
      const read = client.checkUpdatesPassive.bind(client);
      client.checkUpdatesPassive = async signal => {
        const result = await read(signal);
        if (overrides.status) result.report.skillUpdate.status = overrides.status;
        else Object.assign(result.report, overrides);
        return result;
      };
    }, "desktop", "skill-batch", (...args) => calls.push(args));
    (await until(() => one("有新版本可用 · 前往更新"))).click();
    assert.deepEqual(calls, [["settings", { section: "about" }]]);
  });
}

for (const outcome of ["成功", "冲突和失败", "全部跳过"]) {
  test("批量更新过滤良性跳过，" + outcome, async t => {
    await openIntegrations(t, client => {
      const update = client.updateAllSkills;
      client.updateAllSkills = async () => {
        const data = await update();
        if (outcome === "全部跳过") data.results = [];
        if (outcome === "冲突和失败") data.results = [
          { target: "codex", status: "skipped", reason: "本地文件已修改" },
          { target: "pi", status: "failed", reason: "写入失败" },
        ];
        data.results.push({ target: "claude", status: "skipped", reason: "未安装" },
          { target: "dsh", status: "skipped", reason: "无需更新" });
        return data;
      };
    }, "browser-rw", "skill-batch");
    (await until(() => one("一键更新"))).click();
    const message = await until(() => document.querySelector('[data-sonner-toast][data-type="' + (outcome === "成功" ? "success" : "info") + '"]'));
    assert.doesNotMatch(message.textContent, /未安装|无需更新/);
    if (outcome === "全部跳过") assert.equal(message.textContent, "未更新任何助手的 qbase-vault Skill");
    else if (outcome === "冲突和失败") assert.match(message.textContent, /未更新任何助手的 qbase-vault Skill.*本地文件已修改.*更新失败.*写入失败/);
    else assert.match(message.textContent, /已更新 3 个助手的 qbase-vault Skill/);
  });
}
