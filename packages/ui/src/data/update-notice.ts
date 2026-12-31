import { CAPABILITIES, hasDaemonCapability, type VersionNotice, resolveGuiUpdateFromManifest, type GuiUpdate, type UpdateCheckReport } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import type { toast } from "../components/Toaster";

export function updateNoticeTarget(
  report: UpdateCheckReport | null | undefined,
  guiUpdate: GuiUpdate,
  guiVersion: string | null | undefined,
  autoCheckUpdates: boolean,
  supportsPassiveCheck: boolean,
  desktop: boolean,
): "about" | "integrations" | null {
  if (supportsPassiveCheck && !autoCheckUpdates) return null;
  const skill = report?.skillUpdate?.status;
  if (report?.needsUpdate || skill === "requires_cli_update" || skill === "installed_skill_incompatible") return "about";
  if (desktop) {
    const gui = report?.gui ? resolveGuiUpdateFromManifest(report.gui, report.channel, guiVersion) : guiUpdate;
    if (gui.state === "available") return "about";
  }
  return skill === "update_available" ? "integrations" : null;
}

export function formatManualCheckToast(report: UpdateCheckReport, desktop: boolean, gui: GuiUpdate) {
  if (report.needsUpdate || (desktop && gui.state !== "up_to_date" && gui.state !== "not_published_on_channel")) return null;
  return {
    title: "当前已是最新版本",
    ...(report.skillUpdate?.status === "update_available" && { description: "另有新版 Skill，可在「应用接入」中更新。" }),
  };
}

export function formatVersionNoticeToast({ kind, scope, serviceVersion, guiVersion }: VersionNotice) {
  const upgraded = kind === "upgraded";
  const level = upgraded ? "success" as const : "info" as const;
  const prefix = upgraded ? "已更新至" : "已切换至";
  if (scope === "gui") return { level, title: `桌面端${prefix} ${guiVersion}` };
  if (scope === "service") return { level, title: `本地服务${prefix} ${serviceVersion}` };
  if (serviceVersion === guiVersion) return { level, title: `${prefix} ${serviceVersion}` };
  return {
    level, title: upgraded ? "本地服务和桌面端已更新" : "已切换版本",
    description: `桌面端 ${guiVersion} · 本地服务 ${serviceVersion}`,
  };
}

const handled = new WeakSet<Client>();
export async function showVersionNotice(client: Client, guiVersion: string | null | undefined,
  notify: typeof toast, updateCore = false) {
  if (client.scope !== "read_write" || handled.has(client)) return;
  handled.add(client);
  if (hasDaemonCapability(client.initialHealth, CAPABILITIES.UPDATE_VERSION_NOTICE)) {
    const input = guiVersion === undefined ? {} : { guiVersion };
    const response = await client.versionNotice(input).catch(() => undefined);
    if (!response) return false;
    if (response.serviceNoticeDelivered) return true;
    if (response.notice) {
      const { level, title, description } = formatVersionNoticeToast(response.notice);
      notify[level](title, description ? { description } : undefined);
      return response.notice.scope !== "gui";
    }
  }
  if (updateCore) notify.success("本地服务已更新");
}
