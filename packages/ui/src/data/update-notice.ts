import { resolveGuiUpdateFromManifest, type GuiUpdate, type UpdateCheckReport } from "@qbase/core/daemon-protocol";

export function hasAnyUpdateNotice(
  report: UpdateCheckReport | null | undefined,
  guiUpdate: GuiUpdate,
  guiVersion: string | null | undefined,
  autoCheckUpdates: boolean,
  supportsPassiveCheck: boolean,
) {
  if (supportsPassiveCheck && !autoCheckUpdates) return false;
  if (report?.needsUpdate) return true;
  if (report?.gui) return resolveGuiUpdateFromManifest(report.gui, report.channel, guiVersion).state === "available";
  return guiUpdate.state === "available";
}
