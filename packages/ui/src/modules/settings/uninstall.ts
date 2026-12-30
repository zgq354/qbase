import type { IntegrationClientStatus, IntegrationsStatus } from "@qbase/core/daemon-protocol";
import type { AutostartStatus, HostBridge } from "../../platform/runtime";

export function offerDisableAutostart(status: AutostartStatus | null) {
  return !!(status?.supported && (status.enabled || status.pending_approval));
}

export async function disableBeforeUninstall(autostart: HostBridge["autostart"]) {
  const status = await autostart.setEnabled(false);
  if (!status.supported || offerDisableAutostart(status)) throw Error("Autostart still active");
  return status;
}

/**
 * Clients whose Skill qbase installed and may still remove. Requires the modern
 * daemon to advertise `connectors`; without that negotiation we cannot prove the
 * Skill is ours, so the uninstall dialog offers nothing.
 */
export function removableSkills(status: IntegrationsStatus | undefined): IntegrationClientStatus[] {
  const connectors = status?.connectors;
  if (!status || !connectors) return [];
  return status.clients.filter(item => {
    if (!item.skillInstalled || item.linkedExternal || (item.skillOwnership && item.skillOwnership !== "managed")) return false;
    const connector = connectors.find(candidate => candidate.id === item.target);
    return connector?.state !== "linked_external" && Boolean(connector?.supportsUninstallSkill);
  });
}
