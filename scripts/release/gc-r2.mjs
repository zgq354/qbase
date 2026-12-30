import { pathToFileURL } from "node:url";

import { validateSkillRef } from "./release.mjs";

export function parseGcArgs(argv) {
  let mode = "--dry-run", modeSpecified = false, keepCanaryHistory = 5, minAgeHours = 24, bucket = "dl-qbase";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run" || arg === "--apply") {
      if (modeSpecified) throw Error("Choose one GC mode");
      mode = arg; modeSpecified = true;
    } else if (arg === "--keep-canary-history" && /^[1-9][0-9]*$/.test(argv[i + 1] ?? "")) keepCanaryHistory = Number(argv[++i]);
    else if (arg === "--min-age-hours" && /^[1-9][0-9]*$/.test(argv[i + 1] ?? "")) minAgeHours = Number(argv[++i]);
    else if (arg === "--bucket" && argv[i + 1]) bucket = argv[++i];
    else throw Error(`Invalid GC argument: ${arg}`);
  }
  if (!Number.isInteger(keepCanaryHistory) || keepCanaryHistory < 1 || keepCanaryHistory > 100) throw Error("--keep-canary-history must be an integer from 1 to 100");
  if (!Number.isInteger(minAgeHours) || minAgeHours < 1 || minAgeHours > 720) throw Error("--min-age-hours must be an integer from 1 to 720");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(bucket)) throw Error("Invalid bucket name");
  return { mode, dryRun: mode === "--dry-run", keepCanaryHistory, minAgeHours, bucket };
}

export const encodeR2Key = key => key.split("/").map(encodeURIComponent).join("/");
const migrationBlobs = [
  ["node", "44d43319b8bf5160dff1ade321e20ad93edc3b7890faae954dcab3f873c4abf2", "tar.gz"],
  ["git", "4a5dab3388b8b7717f8dbaea9b43aebfdddcc54e24bf15c36195a8d07d844167", "tar.gz"],
  ["node", "bb56066f19c467169b0133d4c1957e5c7413a2054f5800db65d9bb516f8193b4", "tar.gz"],
  ["git", "a01eaf310241f83c94e2c1a634c75418a172cd12a469f9ec93725d4849176db3", "tar.gz"],
  ["node", "46347112f49c2c5ee143add9598a450ed6538f49702ec5bb9cf394aab39308df", "zip"],
  ["git", "2c449c577f820110fee614b37a0572d3038ce2cf10fdf16bb183b574c3bb3e44", "zip"],
].map(([kind, hash, ext]) => `blobs/${kind}/${hash.slice(0, 2)}/${hash}.${ext}`);

const entries = value => value instanceof Map ? [...value] : Object.entries(value ?? {});
function validManifest(value, channel) {
  return value && value.schema_version === 2 && value.channel === channel && typeof value.release_plan_id === "string" &&
    value.components?.ui && typeof value.components.ui.path === "string" && value.components.platforms && typeof value.components.platforms === "object";
}
function addManifestRefs(keep, manifest) {
  const { skill } = manifest.components;
  if (skill !== undefined) {
    validateSkillRef(skill, manifest.channel);
    keep.add(skill.path);
  }
  keep.add(manifest.components.ui.path);
  for (const parts of Object.values(manifest.components.platforms)) {
    for (const name of ["node", "git", "cli", "gui", "gui_installer"]) if (parts?.[name]?.path) keep.add(parts[name].path);
  }
}

export function planR2Gc({ objects, v2Channels, historyPlans, keepCanaryHistory = 5, minAgeHours = 24, now = Date.now() }) {
  if (!Array.isArray(objects) || !Number.isInteger(keepCanaryHistory) || keepCanaryHistory < 1 || keepCanaryHistory > 100 ||
      !Number.isInteger(minAgeHours) || minAgeHours < 1 || minAgeHours > 720 || !Number.isFinite(now)) throw Error("Invalid GC planner input");
  const channels = new Map(entries(v2Channels));
  let hasSafeActive = false;
  for (const [channel, manifest] of channels) {
    if (!["stable", "beta", "canary"].includes(channel) || !validManifest(manifest, channel)) throw Error(`Invalid active v2 manifest: ${channel}`);
    if (channel === "beta" || channel === "canary") hasSafeActive = true;
  }
  if (!hasSafeActive) throw Error("GC requires an active beta or canary v2 channel");
  const keep = new Set();
  for (const key of migrationBlobs) keep.add(key);
  for (const [channel] of channels) keep.add(`channels/v2/${channel}.json`);
  const histories = entries(historyPlans).filter(([key, plan]) => {
    const match = /^channels\/history\/(stable|beta|canary)\/([A-Za-z0-9_-]{1,128})\.json$/.exec(key);
    const valid = match && plan && plan.release_plan_id === match[2] && validManifest(plan.v2, match[1]);
    if (match && plan?.v2?.components?.skill !== undefined) {
      if (!valid || plan.v2.release_plan_id !== match[2]) throw Error("Invalid Skill history: " + key);
      validateSkillRef(plan.v2.components.skill, match[1]);
    }
    return valid;
  });
  const retained = [];
  for (const [key, plan] of histories) {
    const channel = key.split("/")[2];
    if (channel === "stable" || channel === "beta") retained.push([key, plan]);
  }
  const canary = histories.filter(([key]) => key.split("/")[2] === "canary").sort((a, b) => {
    const time = Date.parse(b[1].v2.published_at ?? "") - Date.parse(a[1].v2.published_at ?? "");
    return (Number.isNaN(time) ? 0 : time) || a[0].localeCompare(b[0]);
  });
  const activeCanary = channels.get("canary")?.release_plan_id;
  if (activeCanary) {
    const activeKey = `channels/history/canary/${activeCanary}.json`;
    const activePlan = histories.find(([key]) => key === activeKey);
    if (!activePlan) throw Error("Active canary plan is missing from history");
    if (!retained.some(([key]) => key === activeKey)) retained.push(activePlan);
  }
  for (const item of canary) {
    if (retained.some(([key]) => key === item[0])) continue;
    if (retained.filter(([key]) => key.split("/")[2] === "canary").length >= keepCanaryHistory) break;
    retained.push(item);
  }
  for (const [key, plan] of retained) { keep.add(key); addManifestRefs(keep, plan.v2); }
  for (const manifest of channels.values()) addManifestRefs(keep, manifest);
  const byPrefix = {};
  const prefixOf = key => ["objects/", "channels/", "blobs/", "installers/"].find(prefix => key.startsWith(prefix))?? "other/";
  let keepBytes = 0, deleteBytes = 0;
  const deletions = [];
  const cutoff = now - minAgeHours * 3600_000;
  for (const object of objects) {
    if (!object || typeof object.key !== "string" || !Number.isFinite(object.size) || object.size < 0) throw Error("Invalid R2 object listing");
    const prefix = prefixOf(object.key);
    const row = byPrefix[prefix] ??= { keepCount: 0, keepBytes: 0, deleteCount: 0, deleteBytes: 0 };
    const isoTimestamp = typeof object.last_modified === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(object.last_modified);
    const modifiedAt = isoTimestamp ? Date.parse(object.last_modified) : Number.NaN;
    const ageProtected = !Number.isFinite(modifiedAt) || modifiedAt > cutoff;
    if (keep.has(object.key) || ageProtected) { row.keepCount++; row.keepBytes += object.size; keepBytes += object.size; }
    else { row.deleteCount++; row.deleteBytes += object.size; deleteBytes += object.size; deletions.push(object); }
  }
  return { keepCount: objects.length - deletions.length, keepBytes, deleteCount: deletions.length, deleteBytes, byPrefix, deletions };
}

async function main() {
  const args = parseGcArgs(process.argv.slice(2));
  const account = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) throw Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${args.bucket}/objects`;
  const request = async (url, init = {}) => {
    const response = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    if (!response.ok) throw Error(`Cloudflare R2 API ${init.method ?? "GET"} failed: HTTP ${response.status}`);
    return response;
  };
  const objects = [];
  let cursor;
  do {
    const url = new URL(base); url.searchParams.set("per_page", "1000"); if (cursor) url.searchParams.set("cursor", cursor);
    const page = await (await request(url)).json();
    if (!page.success || !Array.isArray(page.result)) throw Error("Invalid R2 listing response");
    objects.push(...page.result.map(item => ({ key: item.key, size: item.size, last_modified: item.last_modified })));
    cursor = page.result_info?.cursor || undefined;
  } while (cursor);
  const readJsonOptional = async key => {
    const response = await fetch(`${base}/${encodeR2Key(key)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 404) return null;
    if (!response.ok) throw Error(`Cloudflare R2 API GET failed: HTTP ${response.status}`);
    return JSON.parse(await response.text());
  };
  const readJson = async key => {
    const value = await readJsonOptional(key);
    if (value === null) throw Error(`Missing R2 object: ${key}`);
    return value;
  };
  const v2Channels = {};
  const historyPlans = {};
  for (const object of objects) {
    const active = /^channels\/v2\/(stable|beta|canary)\.json$/.exec(object.key);
    if (active) v2Channels[active[1]] = await readJson(object.key);
    if (/^channels\/history\/(stable|beta|canary)\/[A-Za-z0-9_-]{1,128}\.json$/.test(object.key)) historyPlans[object.key] = await readJson(object.key);
  }
  const plan = planR2Gc({ objects, v2Channels, historyPlans, keepCanaryHistory: args.keepCanaryHistory, minAgeHours: args.minAgeHours });
  const mb = bytes => (bytes / 1024 ** 2).toFixed(2);
  console.log("prefix       keep objects   keep MB   delete objects   delete MB");
  for (const [prefix, row] of Object.entries(plan.byPrefix)) console.log(`${prefix.padEnd(12)} ${String(row.keepCount).padStart(5)} ${mb(row.keepBytes).padStart(9)} ${String(row.deleteCount).padStart(14)} ${mb(row.deleteBytes).padStart(11)}`);
  const byPrefix = Object.fromEntries(Object.entries(plan.byPrefix).map(([prefix, row]) => [prefix, {
    keepCount: row.keepCount, keepMB: Number(mb(row.keepBytes)),
    deleteCount: row.deleteCount, deleteMB: Number(mb(row.deleteBytes)),
  }]));
  console.log(JSON.stringify({ mode: args.mode, keepCount: plan.keepCount, keepMB: Number(mb(plan.keepBytes)), deleteCount: plan.deleteCount, deleteMB: Number(mb(plan.deleteBytes)), byPrefix, deletions: plan.deletions.map(item => item.key) }, null, 2));
  if (args.dryRun) return;
  for (const channel of ["stable", "beta", "canary"]) {
    const initial = v2Channels[channel] ?? null;
    const current = await readJsonOptional(`channels/v2/${channel}.json`);
    if ((initial === null) !== (current === null) || (initial && current?.release_plan_id !== initial.release_plan_id)) {
      throw Error(`Active ${channel} plan changed during GC planning; refusing deletion`);
    }
  }
  let deleted = 0;
  for (let offset = 0; offset < plan.deletions.length; offset += 8) await Promise.all(plan.deletions.slice(offset, offset + 8).map(async item => {
    await request(`${base}/${encodeR2Key(item.key)}`, { method: "DELETE" }); deleted++;
  }));
  console.log(`Deleted ${deleted} objects; freed ${mb(plan.deleteBytes)} MB.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
