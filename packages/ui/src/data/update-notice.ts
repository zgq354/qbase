import { resolveGuiUpdateFromManifest, type GuiUpdate, type UpdateCheckReport } from "@qbase/core/daemon-protocol";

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
