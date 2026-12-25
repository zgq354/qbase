import { CAPABILITIES } from "@qbase/core/capabilities";
import { BOOTSTRAP_VERSION, hasDaemonCapability, vaultKeyPattern, type DaemonHealth } from "@qbase/core/daemon-protocol";
import type { QueryClient } from "@tanstack/react-query";
import type { BootstrapReader } from "../client";
import { qbaseKeys } from "./queries.ts";

export async function hydrateBootstrap(
  cache: QueryClient,
  client: BootstrapReader,
  health: DaemonHealth,
  routeVaultKey: string,
  signal: AbortSignal,
): Promise<void> {
  if (!hasDaemonCapability(health, CAPABILITIES.HTTP_BOOTSTRAP_V1)) return;
  let data;
  try {
    data = await client.readBootstrap(vaultKeyPattern.test(routeVaultKey) ? routeVaultKey : undefined, signal);
    client.requireSession?.();
  } catch (error) {
    if (error instanceof Error && (error.name === "UpgradeRefusal" || error.message === "UPGRADE_REQUIRED")) throw error;
    return;
  }
  if (signal.aborted || data.bootstrap_version !== BOOTSTRAP_VERSION) return;
  const { activeVaultKey: key, activeVault, integrations, onboardingContext } = data;
  cache.setQueryData(qbaseKeys.vaults, data.vaults);
  if (data.preferences && hasDaemonCapability(health, CAPABILITIES.HTTP_PREFERENCES_V1))
    cache.setQueryData(qbaseKeys.preferences, data.preferences);
  if (integrations) cache.setQueryData(qbaseKeys.integrationsStatus, integrations);
  if (onboardingContext) cache.setQueryData(qbaseKeys.onboardingContext, onboardingContext);
  if (!key || !activeVault) return;
  if (activeVault.summary) cache.setQueryData(qbaseKeys.summary(key), activeVault.summary);
  if (activeVault.status) cache.setQueryData(qbaseKeys.status(key), activeVault.status);
  if (activeVault.snapshots) cache.setQueryData(qbaseKeys.snapshots(key), activeVault.snapshots);
  if (activeVault.backups) cache.setQueryData(qbaseKeys.backups(key), activeVault.backups);
}
