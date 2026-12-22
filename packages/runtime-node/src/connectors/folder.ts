import type { ExternalAppConnectorStatus } from "@qbase/core/daemon-protocol";
import { launchSystemDirectory, reverifyVaultDirectory } from "./primitives.js";
import type { AppConnector, ConnectorPlatform, ConnectorProbeContext, VerifiedVaultContext } from "./types.js";

function folderLabelForPlatform(platform: ConnectorPlatform): string {
  if (platform === "darwin") return "访达";
  if (platform === "win32") return "文件资源管理器";
  return "文件管理器";
}

export const folderConnector: AppConnector = {
  id: "folder",
  kind: "system",
  label: "系统文件管理器",
  supportedPlatforms: ["darwin", "win32", "linux"],

  async probe(ctx: ConnectorProbeContext): Promise<ExternalAppConnectorStatus> {
    return {
      id: "folder",
      kind: "system",
      label: folderLabelForPlatform(ctx.platform),
      detected: true,
      state: "ready",
      capabilities: ["open_vault"],
    };
  },

  async openVault(vaultCtx: VerifiedVaultContext, ctx: ConnectorProbeContext): Promise<void> {
    await reverifyVaultDirectory(vaultCtx);
    if (ctx.launchDirectory) {
      await ctx.launchDirectory(vaultCtx.vaultRoot);
      return;
    }
    await launchSystemDirectory(vaultCtx.vaultRoot, vaultCtx.platform, ctx.env, ctx.spawnDetached);
  },
};
