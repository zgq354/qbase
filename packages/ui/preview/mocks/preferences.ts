import { decodePreferencesPatch, type UserPreferences, type UserPreferencesPatch } from "@qbase/core/daemon-protocol";

// 同一工作台的同源 iframe 共享父页面中的数据。广播只通知失效，不传递状态。
export function createPreviewPreferences(theme: UserPreferences["theme"]) {
  const channel = "qbase-preview-preferences-" + crypto.getRandomValues(new Uint32Array(4)).join("-");
  let value: UserPreferences = { theme, preferredAiLauncher: null, autoCheckUpdates: true };
  return {
    channel,
    read: () => value,
    update(patch: UserPreferencesPatch) {
      const next = { ...value, ...decodePreferencesPatch(patch) };
      if (next.theme === value.theme && next.preferredAiLauncher === value.preferredAiLauncher && next.autoCheckUpdates === value.autoCheckUpdates) return;
      value = next;
      const sender = new BroadcastChannel(channel);
      sender.postMessage("preferences.changed");
      sender.close();
    },
  };
}

export type PreviewPreferences = ReturnType<typeof createPreviewPreferences>;
export type PreviewFrameElement = HTMLIFrameElement & { previewPreferences?: PreviewPreferences };
