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

export type UpgradeRequired = {
  target?: "ui" | "service" | "shell";
  canReload?: boolean;
  message: string;
  minUiRev?: number;
  instanceId?: string;
};

export type AppStoreState = {
  // Session lifecycle
  sessionExpired: boolean;
  upgradeRequired: UpgradeRequired | null;
  // SSE & multi-vault watch state
  connection: ConnectionState;
  degraded: boolean;
  sseLimited: boolean;
  watchedVaultKey: string;
  subscriptionNonce: number;
  lastEventByVault: Record<string, VaultEventSummary | undefined>;
  // Per-vault write & feedback state
  pendingWrites: Record<string, symbol | undefined>;
  feedbacksByVault: Record<string, WriteFeedback | undefined>;
  // Per-vault UI state & shell chrome
  checkVisibleByVault: Record<string, boolean | undefined>;
  aiStartedByVault: Record<string, boolean | undefined>;
  markVaultAiStarted: (key: string) => void;
  handoffByVault: Record<string, boolean | undefined>;
  skillGuideDismissed: boolean;
  preferredAiLauncher: string | null;
  onboardingDialogOpen: boolean;
  drawerOpen: boolean;
  switcherOpen: boolean;

  clearVault: (key: string) => void;
  markSessionExpired: () => void;
  setConnection: (connection: ConnectionState) => void;
  setDegraded: (degraded: boolean) => void;
  setSseLimited: (sseLimited: boolean) => void;
  setWatchedVault: (vaultKey: string) => void;
  recordDaemonEvent: (event: DaemonEvent, activeVaultKey: string) => void;
  requestResubscribe: () => void;
  beginWrite: (key: string) => symbol | undefined;
  finishWrite: (key: string, token: symbol) => void;
  setVaultFeedback: (vaultKey: string, feedback: WriteFeedback | undefined) => void;
  dismissVaultFeedback: (vaultKey: string) => void;
  setCheckVisible: (vaultKey: string, visible: boolean) => void;
  markVaultHandoffPending: (vaultKey: string) => void;
  dismissVaultHandoff: (vaultKey: string) => void;
  dismissSkillGuide: () => void;
  setPreferredAiLauncher: (id: string | null) => void;
  setOnboardingDialogOpen: (open: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setSwitcherOpen: (open: boolean) => void;
  toggleSwitcher: () => void;
  resetForTest: () => void;
};

const SKILL_GUIDE_DISMISSED_KEY = "qbase:skill-guide-dismissed:v1";
const HANDOFF_PENDING_PREFIX = "qbase:vault-handoff:v1:";
const PREFERRED_AI_LAUNCHER_KEY = "qbase:preferred-ai-launcher:v1";

function readPreferredAiLauncher(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(PREFERRED_AI_LAUNCHER_KEY);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writePreferredAiLauncher(id: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (id && id.trim()) localStorage.setItem(PREFERRED_AI_LAUNCHER_KEY, id.trim());
    else localStorage.removeItem(PREFERRED_AI_LAUNCHER_KEY);
  } catch {}
}

function readVaultHandoffPending(vaultKey: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(HANDOFF_PENDING_PREFIX + vaultKey) === "1";
  } catch {
    return false;
  }
}

function writeVaultHandoffPending(vaultKey: string, pending: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (pending) localStorage.setItem(HANDOFF_PENDING_PREFIX + vaultKey, "1");
    else localStorage.removeItem(HANDOFF_PENDING_PREFIX + vaultKey);
  } catch {}
}

export function isVaultHandoffPending(
  vaultKey: string,
  storeMap: Record<string, boolean | undefined>,
): boolean {
  const inStore = storeMap[vaultKey];
  if (inStore !== undefined) return inStore;
  return readVaultHandoffPending(vaultKey);
}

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
  upgradeRequired: null,
  connection: "连接中" as ConnectionState,
  degraded: false,
  sseLimited: false,
  watchedVaultKey: "",
  subscriptionNonce: 0,
  lastEventByVault: {} as Record<string, VaultEventSummary | undefined>,
  pendingWrites: {} as Record<string, symbol | undefined>,
  feedbacksByVault: {} as Record<string, WriteFeedback | undefined>,
  checkVisibleByVault: {} as Record<string, boolean | undefined>,
  aiStartedByVault: {} as Record<string, boolean | undefined>,
  handoffByVault: {} as Record<string, boolean | undefined>,
  skillGuideDismissed: readSkillGuideDismissed(),
  preferredAiLauncher: readPreferredAiLauncher(),
  onboardingDialogOpen: false,
  drawerOpen: false,
  switcherOpen: false,
};

export const useAppStore = create<AppStoreState>((set, get) => ({
  ...initialState,
  clearVault: (key) => {
    writeVaultHandoffPending(key, false);
    function without<T>(entries: Record<string, T>) {
      const copy = { ...entries };
      delete copy[key];
      return copy;
    }
    set((state) => ({
      lastEventByVault: without(state.lastEventByVault),
      feedbacksByVault: without(state.feedbacksByVault),
      checkVisibleByVault: without(state.checkVisibleByVault),
      aiStartedByVault: without(state.aiStartedByVault),
      handoffByVault: without(state.handoffByVault),
      pendingWrites: without(state.pendingWrites),
      watchedVaultKey: state.watchedVaultKey === key ? "" : state.watchedVaultKey,
    }));
  },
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
  beginWrite: (key) => {
    if (get().pendingWrites[key]) return undefined;
    const token = Symbol();
    set((state) => ({ pendingWrites: { ...state.pendingWrites, [key]: token } }));
    return token;
  },
  finishWrite: (key, token) => {
    if (get().pendingWrites[key] !== token) return;
    const pendingWrites = { ...get().pendingWrites };
    delete pendingWrites[key];
    set({ pendingWrites });
  },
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
  markVaultAiStarted: (key) => {
    if (!isVaultHandoffPending(key, get().handoffByVault)) return;
    set((state) => ({ aiStartedByVault: { ...state.aiStartedByVault, [key]: true } }));
  },
  markVaultHandoffPending: (vaultKey) => {
    writeVaultHandoffPending(vaultKey, true);
    set((state) => ({
      aiStartedByVault: { ...state.aiStartedByVault, [vaultKey]: false },
      handoffByVault: { ...state.handoffByVault, [vaultKey]: true },
    }));
  },
  dismissVaultHandoff: (vaultKey) => {
    writeVaultHandoffPending(vaultKey, false);
    set((state) => ({
      handoffByVault: { ...state.handoffByVault, [vaultKey]: false },
    }));
  },
  dismissSkillGuide: () => {
    writeSkillGuideDismissed(true);
    set({ skillGuideDismissed: true });
  },
  setPreferredAiLauncher: (id) => {
    writePreferredAiLauncher(id);
    set({ preferredAiLauncher: id });
  },
  setOnboardingDialogOpen: (onboardingDialogOpen) => set({ onboardingDialogOpen }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setSwitcherOpen: (switcherOpen) => set({ switcherOpen }),
  toggleSwitcher: () => set((state) => ({ switcherOpen: !state.switcherOpen })),
  resetForTest: () => {
    writeSkillGuideDismissed(false);
    writePreferredAiLauncher(null);
    set({ ...initialState, skillGuideDismissed: false, preferredAiLauncher: null });
  },
}));
