import type { PreviewScenario, TrayVault, VaultChange } from "./config.ts";

export const seedVaults = [
  { vaultKey: "vk_1000000000000001", name: "my-qbase" },
  { vaultKey: "vk_2000000000000002", name: "work-notes" },
] as const;

export function initialTrayVaults(scenario: PreviewScenario): TrayVault[] {
  return scenario === "zero-vault" ? [] : [...seedVaults];
}

// Only the main fixture supplies snapshots. Other windows contribute mutations.
export function updateTrayVaults(vaults: TrayVault[], change: VaultChange): TrayVault[] {
  if (!change) return vaults;
  if (change.action === "snapshot") {
    if (!Array.isArray(change.vaults)) return vaults;
    const next: TrayVault[] = [];
    const keys = new Set<string>();
    for (const item of change.vaults) {
      if (
        !item ||
        typeof item.vaultKey !== "string" ||
        !item.vaultKey ||
        keys.has(item.vaultKey) ||
        typeof item.name !== "string" ||
        !item.name.trim()
      )
        return vaults;
      keys.add(item.vaultKey);
      next.push({ vaultKey: item.vaultKey, name: item.name });
    }
    return next;
  }
  if (typeof change.vaultKey !== "string" || !change.vaultKey) return vaults;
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
