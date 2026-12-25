import type { AutostartStatus, HostBridge } from "../../platform/runtime";

export function offerDisableAutostart(status: AutostartStatus | null) {
  return !!(status?.supported && (status.enabled || status.pending_approval));
}

export async function disableBeforeUninstall(autostart: HostBridge["autostart"]) {
  const status = await autostart.setEnabled(false);
  if (!status.supported || offerDisableAutostart(status)) throw Error("Autostart still active");
  return status;
}
