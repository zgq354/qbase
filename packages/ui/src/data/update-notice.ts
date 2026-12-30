import { resolveGuiUpdateFromManifest, type GuiUpdate, type UpdateCheckReport } from "@qbase/core/daemon-protocol";

export function hasAnyUpdateNotice(
  report: UpdateCheckReport | null | undefined,
  guiUpdate: GuiUpdate,
  guiVersion: string | null | undefined,
  autoCheckUpdates: boolean,
  supportsPassiveCheck: boolean,
  desktop: boolean,
) {
  if (supportsPassiveCheck && !autoCheckUpdates) return false;
  if (report?.skillUpdate && ["update_available", "requires_cli_update", "installed_skill_incompatible"].includes(report.skillUpdate.status)) return true;
  if (report?.needsUpdate) return true;
  if (!desktop) return false;
  if (report?.gui) return resolveGuiUpdateFromManifest(report.gui, report.channel, guiVersion).state === "available";
  return guiUpdate.state === "available";
}
