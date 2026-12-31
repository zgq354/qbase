import { QueryClient, queryOptions, useQueryClient, useIsMutating, useMutation, useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  CAPABILITIES,
  hasDaemonCapability,
  decodeBackups,
  decodeCheck,
  decodeHistory,
  decodeOnboardingContext,
  decodeStatus,
  decodeVaultSummary,
  decodeVaults,
  type BackupTarget,
  type DaemonEvent,
  type IntegrationsStatus, type PassiveUpdateCheckResponse,
  type OnboardingContext,
  type Outcome,
  type SkillClientTarget,
  type Status,
  type UpdateCheckReport,
  type Vault,
  type VaultAttachResult,
  type VaultCreateLayout,
  type VaultCreateResult,
  type VaultOpenMode,
  type VaultOpenTarget,
  type VaultProbeResult,
  type VaultSummary,
} from "@qbase/core/daemon-protocol";
import type { Client, DaemonHealth } from "../client";

export type CheckData = ReturnType<typeof decodeCheck>;
export type HistoryEntry = ReturnType<typeof decodeHistory>[number];

export const qbaseKeys = {
  preferences: ["preferences"] as const,
  vaults: ["vaults"] as const,
  vaultRoot: (vaultKey: string) => ["vault", vaultKey] as const,
  status: (vaultKey: string) => ["vault", vaultKey, "status"] as const,
  summary: (vaultKey: string) => ["vault", vaultKey, "summary"] as const,
  snapshots: (vaultKey: string) => ["vault", vaultKey, "snapshots"] as const,
  backups: (vaultKey: string) => ["vault", vaultKey, "backups"] as const,
  check: (vaultKey: string) => ["vault", vaultKey, "check"] as const,
  health: ["health"] as const,
  updateCheck: ["update-check"] as const,
  passiveUpdateCheck: ["passive-update-check"] as const,
  onboardingContext: ["onboarding-context"] as const,
  integrationsStatus: ["integrations-status"] as const,
};

export function createDaemonQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Daemon runs on local loopback (127.0.0.1) and must keep working when the device is offline.
        networkMode: "always",
        staleTime: 10_000,
        gcTime: 10 * 60_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        networkMode: "always",
        retry: false,
      },
    },
  });
}

function invalidateOperationalQuery(client: QueryClient, queryKey: readonly string[]): void {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (query?.state.fetchStatus === "fetching" && query.state.data === undefined) {
    // v5 reuses an initial fetch on invalidation, even with cancelRefetch. Replace it
    // immediately so an unmounted fallback prefetch also waits for post-event data.
    void client.cancelQueries({ queryKey, exact: true }, { silent: true });
    void client.prefetchQuery({ ...query.options, queryKey });
    return;
  }
  void client.invalidateQueries({ queryKey, exact: true });
}

export function invalidateVaultOperational(queryClient: QueryClient, vaultKey: string): void {
  if (!vaultKey) return;
  invalidateOperationalQuery(queryClient, qbaseKeys.status(vaultKey));
  invalidateOperationalQuery(queryClient, qbaseKeys.summary(vaultKey));
  invalidateOperationalQuery(queryClient, qbaseKeys.snapshots(vaultKey));
  invalidateOperationalQuery(queryClient, qbaseKeys.backups(vaultKey));
}

export function invalidateAllOperational(queryClient: QueryClient, activeVaultKey: string): void {
  invalidateOperationalQuery(queryClient, qbaseKeys.vaults);
  invalidateOperationalQuery(queryClient, qbaseKeys.integrationsStatus);
  if (activeVaultKey) invalidateVaultOperational(queryClient, activeVaultKey);
}

export function refreshPreferences(queryClient: QueryClient) {
  invalidateOperationalQuery(queryClient, qbaseKeys.preferences);
}

export function invalidateForDaemonEvent(
  queryClient: QueryClient,
  event: DaemonEvent,
  activeVaultKey: string,
): void {
  if (event.type === "preferences.changed") return refreshPreferences(queryClient);
  if (!event.vaultKey) {
    invalidateAllOperational(queryClient, activeVaultKey);
    return;
  }
  invalidateVaultOperational(queryClient, event.vaultKey);
}

export function useVaultsQuery(client: Client, active: boolean): UseQueryResult<Vault[], Error> {
  return useQuery({
    queryKey: qbaseKeys.vaults,
    queryFn: ({ signal }) => client.read("vaults", decodeVaults, signal),
    enabled: active && client.isActive(),
  });
}

function statusOptions(client: Client, vaultKey: string) {
  return queryOptions({
    queryKey: qbaseKeys.status(vaultKey),
    queryFn: ({ signal }) => client.read(`vaults/${vaultKey}/status`, decodeStatus, signal),
  });
}

function summaryOptions(client: Client, vaultKey: string) {
  return queryOptions({
    queryKey: qbaseKeys.summary(vaultKey),
    queryFn: ({ signal }) => client.read(`vaults/${vaultKey}/summary`, decodeVaultSummary, signal),
  });
}

function snapshotsOptions(client: Client, vaultKey: string) {
  return queryOptions({
    queryKey: qbaseKeys.snapshots(vaultKey),
    queryFn: ({ signal }) => client.read(`vaults/${vaultKey}/snapshots?limit=50`, decodeHistory, signal),
  });
}

function backupsOptions(client: Client, vaultKey: string) {
  return queryOptions({
    queryKey: qbaseKeys.backups(vaultKey),
    queryFn: ({ signal }) => client.read(`vaults/${vaultKey}/backups`, decodeBackups, signal),
  });
}

function healthOptions(client: Client) {
  return queryOptions({
    queryKey: qbaseKeys.health,
    queryFn: ({ signal }) => client.readHealth(signal),
    staleTime: 30_000,
  });
}

function onboardingContextOptions(client: Client) {
  return queryOptions({
    queryKey: qbaseKeys.onboardingContext,
    queryFn: ({ signal }) => client.read("onboarding/context", decodeOnboardingContext, signal),
    staleTime: 15_000,
  });
}

function integrationsStatusOptions(client: Client) {
  return queryOptions({
    queryKey: qbaseKeys.integrationsStatus,
    queryFn: ({ signal }) => client.integrationsStatus(signal),
    staleTime: 15_000,
  });
}

export async function prefetchSectionQueries(
  queryClient: QueryClient,
  client: Client,
  vaultKey: string,
  section: "overview" | "assets" | "versions" | "backup" | "integrations" | "settings" | "onboarding",
): Promise<void> {
  const pending: Promise<void>[] = [];
  if (section === "overview" || section === "integrations") {
    pending.push(queryClient.prefetchQuery(integrationsStatusOptions(client)));
    if (vaultKey) pending.push(queryClient.prefetchQuery(summaryOptions(client, vaultKey)));
  }
  if (section === "settings") pending.push(queryClient.prefetchQuery(healthOptions(client)));
  if (section === "onboarding") pending.push(queryClient.prefetchQuery(onboardingContextOptions(client)));
  if (vaultKey && (section === "overview" || section === "backup")) {
    pending.push(queryClient.prefetchQuery(statusOptions(client, vaultKey)));
    pending.push(queryClient.prefetchQuery(backupsOptions(client, vaultKey)));
  }
  if (vaultKey && (section === "overview" || section === "versions")) {
    pending.push(queryClient.prefetchQuery(snapshotsOptions(client, vaultKey)));
  }
  await Promise.allSettled(pending);
}

export function useVaultStatusQuery(client: Client, vaultKey: string, active: boolean): UseQueryResult<Status, Error> {
  return useQuery({
    ...statusOptions(client, vaultKey),
    enabled: Boolean(vaultKey) && active && client.isActive(),
  });
}

export function useVaultSummaryQuery(
  client: Client,
  vaultKey: string,
  active: boolean,
): UseQueryResult<VaultSummary, Error> {
  return useQuery({
    ...summaryOptions(client, vaultKey),
    enabled: Boolean(vaultKey) && active && client.isActive(),
  });
}

export function useVaultSnapshotsQuery(
  client: Client,
  vaultKey: string,
  active: boolean,
  fullHistory = false,
): UseQueryResult<HistoryEntry[], Error> {
  return useQuery({
    ...snapshotsOptions(client, vaultKey),
    // 预注最多包含十条。版本页首次展示时补齐原接口的五十条。
    refetchOnMount: (query) => fullHistory && query.state.data?.length === 10 ? "always" : true,
    enabled: Boolean(vaultKey) && active && client.isActive(),
  });
}

export function useVaultBackupsQuery(
  client: Client,
  vaultKey: string,
  active: boolean,
): UseQueryResult<BackupTarget[], Error> {
  return useQuery({
    ...backupsOptions(client, vaultKey),
    enabled: Boolean(vaultKey) && active && client.isActive(),
  });
}

export function useVaultCheckQuery(client: Client, vaultKey: string): UseQueryResult<CheckData, Error> {
  return useQuery({
    queryKey: qbaseKeys.check(vaultKey),
    // Explicit user-triggered health check should complete across <Activity mode="hidden"> tab switches
    // instead of aborting when the observer unsubscribes.
    queryFn: () => client.read(`vaults/${vaultKey}/check`, decodeCheck, AbortSignal.timeout(30_000)),
    enabled: false,
    staleTime: 0,
  });
}

export function useDaemonHealthQuery(client: Client, active: boolean): UseQueryResult<DaemonHealth, Error> {
  return useQuery({
    ...healthOptions(client),
    enabled: active && client.isActive(),
  });
}

export function useUpdateCheckQuery(client: Client, onStart: (signal: AbortSignal) => void): UseQueryResult<UpdateCheckReport, Error> {
  const qc = useQueryClient();
  return useQuery({
    queryKey: qbaseKeys.updateCheck,
    queryFn: async ({ signal }) => {
      onStart(signal);
      const report = await client.checkUpdates(signal);
      if (!signal.aborted && report.skillUpdate) void qc.invalidateQueries({ queryKey: qbaseKeys.integrationsStatus });
      return report;
    },
    enabled: false,
    staleTime: 60_000,
  });
}

export function useOpenBackupDirMutation(client: Client, vaultKey: string) {
  return useMutation({
    mutationFn: (targetName: string) => client.openBackupDir(vaultKey, targetName),
  });
}

export type OpenVaultInput = VaultOpenTarget | { target: VaultOpenTarget; mode?: VaultOpenMode };

export function useOpenVaultMutation(client: Client, vaultKey: string) {
  return useMutation({
    mutationFn: (input: OpenVaultInput) =>
      typeof input === "string"
        ? client.openVault(vaultKey, input)
        : client.openVault(vaultKey, input.target, input.mode ? { mode: input.mode } : undefined),
  });
}

export function useRegisterObsidianMutation(client: Client, vaultKey: string) {
  const qc = useQueryClient();
  const health = useDaemonHealthQuery(client, client.isActive());
  const supported = client.scope === "read_write" &&
    hasDaemonCapability(health.data, CAPABILITIES.OBSIDIAN_REGISTER);
  const mutationKey = ["obsidian.register", vaultKey] as const;
  const busy = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey,
    mutationFn: async () => {
      if (!supported || !client.isActive()) throw Error("Obsidian registration unavailable");
      return client.registerObsidianVault(vaultKey);
    },
    onSuccess: async ({ status }) => {
      if (status === "obsidian_running") return;
      await Promise.all([
        qc.invalidateQueries({ queryKey: qbaseKeys.summary(vaultKey) }),
        qc.invalidateQueries({ queryKey: qbaseKeys.integrationsStatus }),
        qc.invalidateQueries({ queryKey: qbaseKeys.onboardingContext }),
      ]);
    },
  });
  return { supported, mutation, busy: busy || mutation.isPending };
}

export function useOnboardingContextQuery(
  client: Client,
  active: boolean,
): UseQueryResult<OnboardingContext, Error> {
  return useQuery({
    ...onboardingContextOptions(client),
    enabled: active && client.isActive(),
  });
}

export function useIntegrationsStatusQuery(
  client: Client,
  active: boolean,
): UseQueryResult<IntegrationsStatus, Error> & { readLatest?: () => IntegrationsStatus | undefined } {
  const queryClient = useQueryClient();
  const enabled = active && client.isActive();
  const query = useQuery({
    ...integrationsStatusOptions(client),
    enabled,
  });
  return Object.assign(query, {
    readLatest: enabled
      ? () => queryClient.getQueryData<IntegrationsStatus>(qbaseKeys.integrationsStatus) ?? query.data
      : () => undefined,
  });
}

export function useProbeVaultMutation(client: Client) {
  return useMutation<VaultProbeResult, Error, string>({
    mutationFn: (path) => client.probeVault(path),
  });
}

export function useCreateVaultMutation(client: Client) {
  return useMutation<VaultCreateResult, Error, { name: string; parentDir?: string; layout: VaultCreateLayout }>({
    mutationFn: (payload) => client.createVault(payload),
  });
}

export function forgetVault(qc: QueryClient, key: string, clearStore: (key: string) => void) {
  qc.removeQueries({ queryKey: qbaseKeys.vaultRoot(key) });
  clearStore(key);
  void qc.invalidateQueries({ queryKey: qbaseKeys.onboardingContext });
}

export function useUnregisterVaultMutation(client: Client, clearStore: (key: string) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ vaultKey }: Vault) => {
      const result = await client.unregisterVault(vaultKey);
      if (!result.removed || result.vaultKey !== vaultKey) throw new Error("取消跟踪失败");
    },
    onSuccess: async (_, { vaultKey }) => {
      await qc.cancelQueries({ queryKey: qbaseKeys.vaults });
      qc.setQueryData<Vault[]>(qbaseKeys.vaults, (list) => list?.filter(v => v.vaultKey !== vaultKey));
      forgetVault(qc, vaultKey, clearStore);
      await qc.invalidateQueries({ queryKey: qbaseKeys.vaults });
    },
  });
}

export function useAttachVaultMutation(client: Client) {
  return useMutation<VaultAttachResult, Error, { path: string; confirmCodeRepo?: boolean }>({
    mutationFn: (payload) => client.attachVault(payload),
  });
}

export function publishSkills(qc: QueryClient, updated: IntegrationsStatus) {
  for (const queryKey of [qbaseKeys.integrationsStatus, qbaseKeys.updateCheck, qbaseKeys.passiveUpdateCheck])
    void qc.cancelQueries({ queryKey });
  qc.setQueryData(qbaseKeys.integrationsStatus, updated);
  const patch = (report: UpdateCheckReport) => ({
    ...report,
    ...(updated.skillUpdate && { skillUpdate: updated.skillUpdate }),
    outdatedSkills: updated.clients.filter(c => c.skillInstalled && c.outdated && !c.linkedExternal).map(c => c.target),
  });
  qc.setQueryData<UpdateCheckReport>(qbaseKeys.updateCheck, old => old && patch(old));
  qc.setQueryData<PassiveUpdateCheckResponse>(qbaseKeys.passiveUpdateCheck,
    old => old?.report ? { ...old, report: patch(old.report) } : old);
}

export function useBatchSkillMutation(client: Client, vaultKey: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => client.updateAllSkills(),
    onSuccess({ integrations }) {
      publishSkills(qc, integrations);
      void qc.invalidateQueries({ queryKey: qbaseKeys.summary(vaultKey) });
    },
  });
}
export function useCheckSkillUpdatesMutation(client: Client) {
  const qc = useQueryClient();
  return useMutation<IntegrationsStatus, Error, void>({
    mutationFn: () => client.integrationsStatus(AbortSignal.timeout(15000), { checkSkillUpdates: true }),
    onSuccess(updated) {
      // Failure keeps the previous cached rows, so the list never blanks out.
      publishSkills(qc, updated);
    },
  });
}

function useSkillMutation(vaultKey: string, mutationFn: (target: SkillClientTarget) => Promise<IntegrationsStatus>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess(updated) {
      publishSkills(qc, updated);
      void qc.invalidateQueries({ queryKey: qbaseKeys.summary(vaultKey) });
      void qc.invalidateQueries({ queryKey: qbaseKeys.updateCheck });
    },
  });
}

export function useInstallSkillMutation(client: Client, vaultKey: string) {
  return useSkillMutation(vaultKey, target => client.installIntegrationSkill(target));
}

export function useUninstallSkillMutation(client: Client, vaultKey: string) {
  return useSkillMutation(vaultKey, target => client.uninstallIntegrationSkill(target));
}

export type VaultWriteVariables = {
  vaultKey: string;
  op: "snapshot" | "backup/sync";
  fingerprint: string;
  options: object;
};

export function useVaultWriteMutation(client: Client) {
  return useMutation<Outcome, Error, VaultWriteVariables>({
    mutationFn: ({ vaultKey, op, fingerprint, options }) => client.write(vaultKey, op, fingerprint, options),
  });
}
