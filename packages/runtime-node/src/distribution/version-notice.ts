import { randomUUID } from "node:crypto";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareStrictSemver, type VersionNotice } from "@qbase/core/daemon-protocol";
import { resolveRegistryPaths } from "../vault/registry.js";
import { parseChannel } from "./install-identity.js";

interface Seen {
  schema_version: 1;
  service_version?: string;
  gui_version?: string;
  channel?: string;
  gui_channel?: string;
}

export function safeVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && !!value &&
    value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

const limit = 4096;
async function inspect(file: string) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat && (!stat.isFile() || stat.size > limit)) throw Error("Unsafe version history");
  return stat;
}

async function readSeen(file: string): Promise<Seen | undefined> {
  const stat = await inspect(file);
  if (!stat) return;
  const handle = await open(file, "r");
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size > limit)
      throw Error("Version history changed");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(limit + 1));
    if (bytesRead > limit) throw Error("Version history too large");
    try {
      const data = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer.subarray(0, bytesRead)));
      if (data?.schema_version !== 1 ||
        Object.keys(data).some(key => !["schema_version", "service_version", "gui_version", "channel", "gui_channel"].includes(key)) ||
        (data.service_version !== undefined && !safeVersion(data.service_version)) ||
        (data.gui_version !== undefined && !safeVersion(data.gui_version))) return;
      if (data.channel !== undefined) parseChannel(data.channel);
      if (data.gui_channel !== undefined) parseChannel(data.gui_channel);
      return data;
    } catch { return; }
  } finally { await handle.close(); }
}

async function consume(serviceVersion: string, guiVersion: string | null, channel: string): Promise<VersionNotice | null> {
  const { runtimeDir } = await resolveRegistryPaths();
  const file = join(runtimeDir, "seen-versions.json");
  const checkDirectory = async () => {
    if (!(await lstat(runtimeDir)).isDirectory()) throw Error("Unsafe version history directory");
  };
  await checkDirectory();
  const prev = await readSeen(file);
  const gui = guiVersion ?? prev?.gui_version;
  const previousGuiChannel = prev?.gui_channel ?? prev?.channel;
  const guiChannel = guiVersion ? channel : previousGuiChannel;
  const serviceChanged = !!prev?.service_version && prev.service_version !== serviceVersion;
  const guiChanged = !!guiVersion && !!prev?.gui_version && guiVersion !== prev.gui_version;
  if (prev?.service_version === serviceVersion && prev.gui_version === gui && prev.channel === channel &&
      (!gui || prev.gui_channel === guiChannel)) return null;

  const next: Seen = {
    schema_version: 1, service_version: serviceVersion, channel,
    ...(gui && { gui_version: gui }), ...(gui && guiChannel && { gui_channel: guiChannel }),
  };
  await checkDirectory();
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    await checkDirectory();
    await inspect(file);
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }

  if (!prev || (!serviceChanged && !guiChanged)) return null;
  const upgraded =
    (!serviceChanged || (prev.channel === channel && compareStrictSemver(serviceVersion, prev.service_version!) === 1)) &&
    (!guiChanged || (previousGuiChannel === channel && compareStrictSemver(guiVersion!, prev.gui_version!) === 1));
  return {
    kind: upgraded ? "upgraded" : "switched",
    scope: serviceChanged ? guiChanged ? "all" : "service" : "gui",
    serviceVersion, guiVersion, channel,
    previousServiceVersion: prev.service_version ?? null,
    previousGuiVersion: prev.gui_version ?? null,
  };
}

let pending = Promise.resolve();
export function consumeVersionNotice(service: unknown, gui: string | null, channel: unknown) {
  const result = pending.then(() => {
    if (!safeVersion(service)) throw Error("Invalid service version");
    return consume(service, gui, parseChannel(channel));
  });
  pending = result.then(() => {}, () => {});
  return result;
}
