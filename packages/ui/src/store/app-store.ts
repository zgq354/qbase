import { create } from "zustand";
import type { DaemonEvent, Outcome } from "@qbase/core/daemon-protocol";

export type ConnectionState = "连接中" | "已连接" | "重新连接中";

export type WriteFeedback = {
  op: "snapshot" | "backup/sync";
  outcome: Outcome;
  message: string;
};

export type VaultEventSummary = {
  type: string;
  receivedAt: number;
};

export type AppStoreState = {
  // Session lifecycle
  sessionExpired: boolean;
  // SSE & multi-vault watch state
  connection: ConnectionState;
  degraded: boolean;
  sseLimited: boolean;
  watchedVaultKey: string;
  subscriptionNonce: number;
  lastEventByVault: Record<string, VaultEventSummary | undefined>;
  // Per-vault write & feedback state
  pendingVaultKey: string;
  feedbacksByVault: Record<string, WriteFeedback | undefined>;
  // Per-vault UI state & shell chrome
  checkVisibleByVault: Record<string, boolean | undefined>;
  skillGuideDismissed: boolean;
  drawerOpen: boolean;
  switcherOpen: boolean;

  markSessionExpired: () => void;
  setConnection: (connection: ConnectionState) => void;
  setDegraded: (degraded: boolean) => void;
  setSseLimited: (sseLimited: boolean) => void;
  setWatchedVault: (vaultKey: string) => void;
  recordDaemonEvent: (event: DaemonEvent, activeVaultKey: string) => void;
  requestResubscribe: () => void;
  setPendingVault: (vaultKey: string) => void;
  setVaultFeedback: (vaultKey: string, feedback: WriteFeedback | undefined) => void;
  dismissVaultFeedback: (vaultKey: string) => void;
  setCheckVisible: (vaultKey: string, visible: boolean) => void;
  dismissSkillGuide: () => void;
  setDrawerOpen: (open: boolean) => void;
  setSwitcherOpen: (open: boolean) => void;
  toggleSwitcher: () => void;
  resetForTest: () => void;
};

const SKILL_GUIDE_DISMISSED_KEY = "qbase:skill-guide-dismissed:v1";

function readSkillGuideDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SKILL_GUIDE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSkillGuideDismissed(dismissed: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (dismissed) localStorage.setItem(SKILL_GUIDE_DISMISSED_KEY, "1");
    else localStorage.removeItem(SKILL_GUIDE_DISMISSED_KEY);
  } catch {}
}

const initialState = {
  sessionExpired: false,
  connection: "连接中" as ConnectionState,
  degraded: false,
  sseLimited: false,
  watchedVaultKey: "",
  subscriptionNonce: 0,
  lastEventByVault: {} as Record<string, VaultEventSummary | undefined>,
  pendingVaultKey: "",
  feedbacksByVault: {} as Record<string, WriteFeedback | undefined>,
  checkVisibleByVault: {} as Record<string, boolean | undefined>,
  skillGuideDismissed: readSkillGuideDismissed(),
  drawerOpen: false,
  switcherOpen: false,
};

export const useAppStore = create<AppStoreState>((set) => ({
  ...initialState,
  markSessionExpired: () => set({ sessionExpired: true }),
  setConnection: (connection) => set({ connection }),
  setDegraded: (degraded) => set({ degraded }),
  setSseLimited: (sseLimited) => set({ sseLimited }),
  setWatchedVault: (watchedVaultKey) => set({ watchedVaultKey, sseLimited: false }),
  recordDaemonEvent: (event, activeVaultKey) =>
    set((state) => {
      const targetKey = event.vaultKey || activeVaultKey;
      const next: Partial<AppStoreState> = {};
      if (event.type === "ready") {
        next.connection = "已连接";
        next.degraded = ["disabled", "os_limit", "preempted"].includes(String(event.payload.watch));
        next.sseLimited = false;
      } else if (event.type === "watch.degraded") {
        next.degraded = true;
      }
      if (targetKey) {
        next.lastEventByVault = {
          ...state.lastEventByVault,
          [targetKey]: { type: event.type, receivedAt: Date.now() },
        };
      }
      return next;
    }),
  requestResubscribe: () => set((state) => ({ subscriptionNonce: state.subscriptionNonce + 1, sseLimited: false })),
  setPendingVault: (pendingVaultKey) => set({ pendingVaultKey }),
  setVaultFeedback: (vaultKey, feedback) =>
    set((state) => ({
      feedbacksByVault: { ...state.feedbacksByVault, [vaultKey]: feedback },
    })),
  dismissVaultFeedback: (vaultKey) =>
    set((state) => ({
      feedbacksByVault: { ...state.feedbacksByVault, [vaultKey]: undefined },
    })),
  setCheckVisible: (vaultKey, visible) =>
    set((state) => ({
      checkVisibleByVault: { ...state.checkVisibleByVault, [vaultKey]: visible },
    })),
  dismissSkillGuide: () => {
    writeSkillGuideDismissed(true);
    set({ skillGuideDismissed: true });
  },
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setSwitcherOpen: (switcherOpen) => set({ switcherOpen }),
  toggleSwitcher: () => set((state) => ({ switcherOpen: !state.switcherOpen })),
  resetForTest: () => {
    writeSkillGuideDismissed(false);
    set({ ...initialState, skillGuideDismissed: false });
  },
}));
