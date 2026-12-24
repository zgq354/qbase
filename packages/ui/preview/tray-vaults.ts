import type { PreviewScenario, VaultChange } from "./config.ts";

export type TrayVault = { vaultKey: string; name: string };
export const seedVaults = [
  { vaultKey: "vk_1000000000000001", name: "my-qbase" },
  { vaultKey: "vk_2000000000000002", name: "work-notes" },
] as const;

export function initialTrayVaults(scenario: PreviewScenario): TrayVault[] {
  return scenario === "zero-vault" ? [] : [...seedVaults];
}

// Each surface owns an isolated mock client. Apply just the mutation so opening
// settings cannot replace vaults registered in the main window with its seed list.
export function updateTrayVaults(vaults: TrayVault[], change: VaultChange): TrayVault[] {
  if (!change || typeof change.vaultKey !== "string" || !change.vaultKey) return vaults;
  const { vaultKey } = change;
  const rest = vaults.filter((vault) => vault.vaultKey !== vaultKey);
  if (change.action === "remove") return rest;
  if (change.action === "register" && typeof change.name === "string" && change.name.trim()) {
    return [{ vaultKey, name: change.name }, ...rest];
  }
  if (change.action === "activate") {
    const active = vaults.find((vault) => vault.vaultKey === vaultKey);
    if (active) return [active, ...rest];
  }
  return vaults;
}
