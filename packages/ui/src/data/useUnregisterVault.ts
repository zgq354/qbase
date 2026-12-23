import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CAPABILITIES } from "@qbase/core/capabilities";
import { hasDaemonCapability, type DaemonHealth, type Vault } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { toast } from "../components/Toaster";
import { useConfirmDialog } from "../components/windows/ConfirmDialog";
import { forgetVault, qbaseKeys, useUnregisterVaultMutation } from "./queries";
import { useAppStore } from "../store/app-store";

function showRemoved(vaultName: string) {
  toast.success(`已取消跟踪「${vaultName}」`, {
    description: "本地目录、笔记与历史记录均保持不变，随时可重新接入。",
  });
}

export function useUnregisterVault(
  client: Client,
  active: boolean,
  vaults: Vault[] | undefined,
  health: DaemonHealth | undefined,
  routeKey?: string,
) {
  const confirm = useConfirmDialog();
  const qc = useQueryClient();
  const clear = useAppStore.getState().clearVault;
  const mutation = useUnregisterVaultMutation(client, clear);
  const allowed = active && client.isActive() && client.scope === "read_write" &&
    hasDaemonCapability(health, CAPABILITIES.VAULTS_UNREGISTER);

  // Other windows and CLI changes arrive through a registry refresh.
  const previous = useRef(vaults);
  const localKey = useRef("");
  useEffect(() => {
    if (!vaults) return;
    const keys = new Set(vaults.map(v => v.vaultKey));
    for (const v of previous.current ?? []) {
      if (keys.has(v.vaultKey)) continue;
      forgetVault(qc, v.vaultKey, clear);
      if (localKey.current === v.vaultKey) {
        localKey.current = "";
        continue;
      }
      if (v.vaultKey === routeKey) showRemoved(v.name);
    }
    previous.current = vaults;
  }, [vaults, qc, clear, routeKey]);

  async function request(vault: Vault) {
    if (!allowed || mutation.isPending) return;
    const confirmed = await confirm({
      title: `取消跟踪「${vault.name}」？`,
      description: "仅从本机的知识库列表移除，不会删除本地目录、笔记、版本历史或备份。随时可以重新接入。",
      tone: "destructive",
      confirmLabel: "确认取消跟踪",
      cancelLabel: "保留跟踪",
    }).result.catch(() => false);
    if (!confirmed || !client.isActive() || useAppStore.getState().sessionExpired) return;
    try {
      localKey.current = vault.vaultKey;
      await mutation.mutateAsync(vault);
      showRemoved(vault.name);
    } catch (error) {
      localKey.current = "";
      if (error && typeof error === "object" && "code" in error && error.code === "NOT_FOUND") {
        await qc.invalidateQueries({ queryKey: qbaseKeys.vaults });
        return;
      }
      toast.error("取消跟踪失败，请刷新知识库列表后重试。");
    }
  }

  return { allowed, request, busy: mutation.isPending, pendingKey: mutation.isPending ? mutation.variables?.vaultKey : undefined };
}
