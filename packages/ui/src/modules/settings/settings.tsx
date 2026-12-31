import { formatManualCheckToast, showVersionNotice } from "../../data/update-notice";
import { offerDisableAutostart, disableBeforeUninstall, removableSkills } from "./uninstall";
import { ActionLabel } from "../../components/ActionLabel";
import { CopyTextButton } from "../../components/CopyTextButton";
import { useConfirmDialog } from "../../components/windows/ConfirmDialog";
import type { CliLauncherStatus, ServiceAction, SettingsSection } from "../../platform/runtime";
import { DelayedFallback, SkeletonRows } from "../../components/ModuleSkeleton";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CAPABILITIES, hasDaemonCapability, resolveGuiUpdateFromManifest, type GuiUpdate } from "@qbase/core/daemon-protocol";
import { ReleaseNotesDialog } from "./ReleaseNotesDialog";
import { useHostBridge, type AutostartStatus, type Client } from "../../platform/runtime";
import { StableCopyLabel } from "../../components/StableCopyLabel";
import { toast } from "../../components/Toaster";
import { Tooltip } from "../../components/Tooltip";
import { useUnregisterVault } from "../../data/useUnregisterVault";
import { supportsPassiveUpdateCheck, supportsPreferences } from "../../data/preferences";
import { useAppStore } from "../../store/app-store";
import {
  useVaultsQuery,
  useDaemonHealthQuery,
  useUpdateCheckQuery,
  useIntegrationsStatusQuery,
  qbaseKeys,
} from "../../data/queries";
import type { ThemeMode } from "../../hooks";

export type SettingsProps = {
  client: Client;
  active: boolean;
  showHeader?: boolean;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  guiUpdate: GuiUpdate;
  desktop: boolean;
  sectionRequest?: { section: SettingsSection; nonce: number } | undefined;
  onClearSection?: (() => void) | undefined;
};

const themeOptions: Array<{ value: ThemeMode; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const pathCommand = 'export PATH="$HOME/.local/bin:$PATH"';

function formatChannelLabel(channel: string): string {
  switch (channel) {
    case "stable": return "稳定版";
    case "beta": return "内测版";
    case "canary": return "开发版";
    default: return channel;
  }
}

function truncateId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

export default function SettingsModule({ client, active, showHeader = true, theme, onThemeChange, guiUpdate, desktop, sectionRequest, onClearSection }: SettingsProps) {
  const host = useHostBridge();
  const queryClient = useQueryClient();
  type Mutation = ServiceAction | "cli" | "autostart";
  const [busy, setBusy] = useState<Mutation | null>(null);
  const pending = useRef(false);
  const [executing, setExecuting] = useState<ServiceAction>();
  const vaults = useVaultsQuery(client, active);
  const health = useDaemonHealthQuery(client, active);
  const unregister = useUnregisterVault(client, active, vaults.data, health.data);
  const checkSignal = useRef<AbortSignal | undefined>(undefined);
  const updateCheck = useUpdateCheckQuery(client, signal => { checkSignal.current = signal; });
  const showAutoCheckRow = supportsPreferences(client) && supportsPassiveUpdateCheck(client);
  const autoCheckUpdates = useAppStore(s => s.autoCheckUpdates);
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);
  const [releaseExpanded, setReleaseExpanded] = useState(false);
  const [highlightedSection, setHighlightedSection] = useState<SettingsSection>();
  const handledSectionNonce = useRef(0);
  const mounted = useRef(true);
  const highlightTimer = useRef<number | undefined>(undefined);
  const [copiedKey, setCopiedKey] = useState("");
  const scrollSectionIntoView = (selected: SettingsSection) => {
    const target = document.getElementById(selected === "about" ? "settings-about" : "settings-cli");
    if (!target) return;
    target.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: selected === "about" ? "end" : "center",
    });
  };
  const revealSection = (selected: SettingsSection) => {
    requestAnimationFrame(() => {
      scrollSectionIntoView(selected);
      if (highlightTimer.current !== undefined) window.clearTimeout(highlightTimer.current);
      setHighlightedSection(selected);
      highlightTimer.current = window.setTimeout(() => {
        highlightTimer.current = undefined;
        setHighlightedSection(current => current === selected ? undefined : current);
      }, 1500);
      if (!desktop) onClearSection?.();
    });
  };
  const focusSettingsSection = (selected: SettingsSection) => {
    const activeNonce = handledSectionNonce.current;
    if (selected === "about" && active && !pending.current && !busy && !executing && !updateCheck.isFetching && client.isActive()) {
      const req = updateCheck.refetch() as Promise<unknown> | undefined;
      if (req && typeof req.finally === "function") {
        void req.finally(() => {
          if (!mounted.current || handledSectionNonce.current !== activeNonce) return;
          requestAnimationFrame(() => {
            if (mounted.current && handledSectionNonce.current === activeNonce) revealSection("about");
          });
        });
        return;
      }
    }
    revealSection(selected);
  };
  useEffect(() => {
    if (!sectionRequest || (sectionRequest.section !== "about" && sectionRequest.section !== "cli") ||
        sectionRequest.nonce === handledSectionNonce.current) return;
    handledSectionNonce.current = sectionRequest.nonce;
    focusSettingsSection(sectionRequest.section);
  }, [sectionRequest?.nonce]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (highlightTimer.current !== undefined) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const confirm = useConfirmDialog();
  const [cli, setCli] = useState<CliLauncherStatus>({ supported: false });
  const uninstallButton = useRef<HTMLButtonElement>(null);
  const restoreUninstallFocus = useRef(false);
  useEffect(() => {
    if (busy || !restoreUninstallFocus.current) return;
    restoreUninstallFocus.current = false;
    if (uninstallButton.current?.isConnected) uninstallButton.current.focus();
  }, [busy]);
  const trigger = useRef<HTMLButtonElement>(null);
  const checkButtonRef = useRef<HTMLButtonElement>(null);
  const [notesFor, setNotesFor] = useState<"core" | "gui" | null>(null);
  function begin(action: Mutation) {
    if (!active || pending.current) return false;
    pending.current = true;
    setBusy(action);
    return true;
  }
  function finish() {
    pending.current = false;
    setBusy(null);
  }
  const lifecycle = desktop && host.serviceLifecycle.supported;
  // Read-only, zero-network lookup of installed Skills. Only meaningful while the
  // modern daemon is reachable and this session may write.
  const integrationsStatus = useIntegrationsStatusQuery(
    client,
    Boolean(desktop && lifecycle && active && client.scope === "read_write"),
  );

  // A new service gets a new origin and a fresh settings window.
  const result = host.serviceLifecycle.result;
  const handledResult = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!result || handledResult.current === result) return;
    handledResult.current = result;
    if (result === "failed") toast.error("操作未完成，已重新连接本地服务。");
    if (result === "restart") toast.success("本地服务已重启");
    if (result === "update_core") {
      void showVersionNotice(client, host.guiVersion ?? null, toast, true);
      void updateCheck.refetch();
    }
    if (result?.startsWith("update_all_gui_")) {
      const notices = {
        update_all_gui_alternate_or_mounted_running: "当前运行的是磁盘映像或其他目录中的副本。请先退出 qbase 并推出 DMG 映像，再从「应用程序」重新打开后重试更新。",
        update_all_gui_target_missing: "未在「应用程序」目录找到 qbase。请先将 qbase 拖入「应用程序」，退出当前窗口并从「应用程序」打开后再试。",
        update_all_gui_version_mismatch: "当前运行的桌面端版本与「应用程序」目录中的版本不一致。请先完全退出 qbase，再从「应用程序」重新打开后重试更新。",
        update_all_gui_duplicate_app: "检测到多个 qbase 桌面端副本。请仅保留「应用程序」目录中的一份，退出其他副本后重试更新。",
      } as const;
      const reason = result in notices ? notices[result as keyof typeof notices] : "桌面端更新失败，请稍后重试。";
      void showVersionNotice(client, host.guiVersion ?? null, toast).then(delivered => {
        toast.error(delivered ? reason : `本地服务已更新。${reason}`);
      });
      void updateCheck.refetch();
    }
  }, [result, updateCheck.refetch, client, host.guiVersion]);

  useEffect(() => {
    if (!desktop || !host.cliLauncher.supported || busy) return;
    let live = true;
    const refresh = () => {
      void host.cliLauncher.getStatus().then(status => {
        if (live) setCli(status);
      }).catch(() => { if (live) setCli({ supported: false }); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { live = false; window.removeEventListener("focus", refresh); };
  }, [desktop, host, busy]);

  async function ensureCli() {
    if (!cli.supported || cli.state !== "disabled" || !begin("cli")) return;
    try {
      const next = await host.cliLauncher.ensure();
      setCli(next);
      if (next.supported && next.state === "enabled") toast.success("命令行入口已就绪");
    } catch {
      toast.error("无法补齐命令行入口，请确认本地服务更新已结束。");
    } finally {
      finish();
    }
  }

  async function run(action: ServiceAction) {
    if (!lifecycle || !begin(action)) return;
    restoreUninstallFocus.current = action === "uninstall";
    try {
      const prompts = {
        restart: ["重启本地服务", "将短暂关闭所有已打开的窗口并重新启动本地服务，你的知识库、笔记与备份均不受影响。"],
        repair: ["修复本地服务", "将关闭当前窗口并校验运行环境与界面，仅在需要时下载组件，之后自动重新打开。知识库、笔记、备份与 Skill 都会完整保留。"],
        uninstall: ["卸载本地服务", "将停止并移除本地服务及其命令行入口。你的知识库、笔记、历史版本、备份、已跟踪的知识库列表、界面偏好与 AI 助手 Skill 都会完整保留，重装本地服务后会自动恢复。"],
        update_gui: ["更新桌面端", "应用将短暂退出并自动重启，本地文件不受影响。"],
        update_all: ["全部更新", "将依次更新本地服务与桌面端，应用将短暂退出并自动重启，你的知识库、笔记与备份均不受影响。"],
      } as const;
      const uninstall = action === "uninstall";
      const offerDisable = uninstall && offerDisableAutostart(autostart);
      const latestIntegrations = integrationsStatus.readLatest
        ? integrationsStatus.readLatest()
        : integrationsStatus.data;
      const skills = uninstall ? removableSkills(latestIntegrations) : [];
      let disable = false;
      let dropSkills = false;
      if (action !== "update_core") {
        const [label, preset] = prompts[action];
        // Keep the promise honest: once a Skill removal is offered, say that the
        // default keeps them.
        const description = uninstall && skills.length > 0
          ? "将停止并移除本地服务及其命令行入口。你的知识库、笔记、历史版本、备份、已跟踪的知识库列表与界面偏好都会完整保留。AI 助手 Skill 默认保留，勾选下方选项可一并清理。"
          : preset;
        if (!await confirm({
          size: "sm",
          content: offerDisable || skills.length > 0 ? (
            <div className="confirm-options">
              {offerDisable && <label className="confirm-option-card">
                <input type="checkbox" defaultChecked={false}
                  onChange={event => { disable = event.currentTarget.checked; }} />
                <span className="confirm-option-text">
                  <span className="confirm-option-title">同时关闭桌面端开机自动启动</span>
                  <span className="confirm-option-hint">卸载本地服务不会删除桌面应用；若计划彻底移除 qbase，可顺手关闭开机自启。</span>
                </span>
              </label>}
              {skills.length > 0 && <label className="confirm-option-card">
                <input type="checkbox" defaultChecked={false}
                  onChange={event => { dropSkills = event.currentTarget.checked; }} />
                <span className="confirm-option-text">
                  <span className="confirm-option-title">同时卸载已安装的 qbase-vault Skill</span>
                  <span className="confirm-option-hint">
                    将移除 {skills.map(item => item.label).join("、")} 中的 qbase-vault Skill，不会影响你的知识库或笔记；若有本地改动将安全中止。
                  </span>
                </span>
              </label>}
            </div>
          ) : null,
          title: label + "？", description, confirmLabel: label,
          destructive: uninstall,
        }).result.catch(() => false)) return;
        if (!client.isActive()) return;
      }
      // Enter the executing state before any pre-stop side effect so a second
      // click cannot re-enter while Skills are being removed.
      setExecuting(action);
      if (dropSkills) {
        try {
          for (const item of skills) {
            if (!client.isActive()) return;
            try {
              await client.uninstallIntegrationSkill(item.target);
            } catch (error) {
              // Stop before touching the service: it must stay up while a Skill
              // is still installed.
              toast.error(`未能卸载 ${item.label} 的 qbase-vault Skill，已取消卸载。`, {
                description: error instanceof Error ? error.message : String(error),
              });
              return;
            }
          }
        } finally {
          // Refresh on every exit, so an aborted autostart or service step cannot
          // leave a stale "still installed" list behind the next dialog.
          void integrationsStatus.refetch();
        }
      }
      if (disable && client.isActive()) {
        try {
          setAutostart(await disableBeforeUninstall(host.autostart));
        } catch {
          toast.error("未能关闭开机自动启动，已取消卸载。");
          return;
        }
      }
      if (!client.isActive()) return;
      restoreUninstallFocus.current = false;
      const result = await host.serviceLifecycle.run(action);
      if (!result.supported) return;
      if (action === "repair" || action === "uninstall") return;
      // Native restart retires this session. The replacement window loads
      // fresh health and reports completion via the one-shot result.
      if ((action === "restart" || action === "update_core") && result.started) return;
      toast.success(action === "restart" ? "本地服务已重启" :
        action === "update_core" ? "本地服务已更新" :
        action === "update_all" ? result.started ? "已启动全部更新" : "已全部更新" :
        result.started ? "已启动桌面端更新" : "桌面端已更新");
      void health.refetch();
      if (action === "update_core" || action === "update_all") void updateCheck.refetch();
    } catch (error) {
      toast.error(typeof error === "string" ? error : error instanceof Error && error.message !== "未收到操作结果"
        ? error.message : "操作未完成，请稍后重试。");
    } finally {
      setExecuting(undefined);
      finish();
    }
  }

  function actionButton(action: ServiceAction, label: string, progress: string) {
    const loading = executing === action;
    return <button aria-label={loading ? progress : label} ref={action === "uninstall" ? uninstallButton : undefined}
      type="button" disabled={!active || !!busy} onClick={() => void run(action)}
      className={action === "uninstall" ? "mini-btn remove-service" : action.startsWith("update") ? "mini-btn primary" : "mini-btn"}>
      <ActionLabel idle={label} pending={progress} loading={loading} />
    </button>;
  }

  function componentRow(key: "gui" | "core", title: string, note: string, available: boolean, status: string, suppressUpdate = false) {
    const report = key === "gui" ? effectiveGuiUpdate : updateReport;
    const notes = report?.releaseNotes;
    const command = key === "gui" ? "qbase gui update" : "qbase update";
    const copy = <div className="action-row">
      <code>{command}</code>
      <button type="button" className="mini-btn" onClick={() => copyText(key, command)}>
        <StableCopyLabel copied={copiedKey === key} idleLabel="复制命令" />
      </button>
    </div>;
    if (key === "gui" && isManualGuiUpdate && effectiveGuiUpdate.downloadUrl) return <div className="service-update" role="group" aria-label={title}>
      <div className="update-action-row">
        <div><div className="list-title">{title}</div><p className="muted-copy">{note}</p></div>
        <div className="action-row">
          {notes && <button type="button" className="mini-btn" onClick={event => { trigger.current = event.currentTarget; setNotesFor("gui"); }}>更新说明</button>}
          <a className="mini-btn" href={effectiveGuiUpdate.downloadUrl} target="_blank" rel="noopener noreferrer">下载新版安装包</a>
        </div>
      </div>
      <p className="muted-copy">下载后双击安装包即可覆盖更新，不影响本地知识库。若遇 Windows SmartScreen 拦截，下载时在浏览器选「保留 → 仍然保留」，运行时点「更多信息 → 仍要运行」。</p>
      <details>
        <summary>无法直接打开下载？</summary>
        <div className="action-row">
          <code>{effectiveGuiUpdate.downloadUrl}</code>
          <CopyTextButton text={effectiveGuiUpdate.downloadUrl} label="复制下载链接" />
        </div>
      </details>
    </div>;
    return <div className="service-update" role="group" aria-label={title}>
      <div className="update-action-row">
        <div>
          <div className="list-title">{title}</div>
          <p className="muted-copy">{note}</p>
        </div>
        {available ? <div className="action-row">
          {notes && <button type="button" className="mini-btn" onClick={event => {
            trigger.current = event.currentTarget;
            setNotesFor(key);
          }}>更新说明</button>}
          {!suppressUpdate && (lifecycle ? actionButton(key === "gui" ? "update_gui" : "update_core", "立即更新", "更新中…") : copy)}
        </div> : status && <span className="muted-copy">{status}</span>}
      </div>
      {available && lifecycle && <details><summary>或使用命令行更新</summary>{copy}</details>}
    </div>;
  }

  useEffect(() => {
    if (!desktop || !host.autostart.supported) {
      setAutostart(null);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void host.autostart.getStatus().then((status) => {
        if (!cancelled) setAutostart(status);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [desktop, host]);

  async function handleToggleAutostart() {
    if (!autostart?.supported || !begin("autostart")) return;
    const next = !(autostart.enabled || autostart.pending_approval);
    try {
      const updated = await host.autostart.setEnabled(next);
      setAutostart(updated);
      if (updated.pending_approval) {
        toast.info(updated.reason || "请在「系统设置 → 登录项与扩展」中允许 qbase 开机启动");
      } else {
        toast.success(updated.enabled ? "已开启开机自动启动" : "已关闭开机自动启动");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(message || "切换开机自动启动失败");
    } finally {
      finish();
    }
  }

  function copyText(key: "release" | "core" | "gui", text: string) {
    if (!navigator.clipboard?.writeText) {
      toast.error("复制失败");
      return;
    }
    const successMessages = {
      release: "已复制 Release ID",
      core: "已复制命令",
      gui: "已复制命令",
    } as const;
    navigator.clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        toast.success(successMessages[key]);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
      },
      () => {
        toast.error("复制失败");
      },
    );
  }

  async function handleCheckUpdates() {
    if (!active || pending.current || !client.isActive() || updateCheck.isFetching) return;
    // A cancelled refetch can resolve successfully with the previous cached report.
    const previous = checkSignal.current;
    const request = updateCheck.refetch();
    const signal = checkSignal.current;
    const result = await request;
    if (!signal || signal === previous || signal.aborted || signal !== checkSignal.current) return;
    if (!result.isSuccess || !mounted.current || !client.isActive()) return;
    const feedback = formatManualCheckToast(result.data, desktop, resolveGuiUpdate(result.data));
    if (feedback) toast.success(feedback.title, feedback.description ? { description: feedback.description } : undefined);
  }

  const info = health.data;
  const canOpenLogs = client.scope === "read_write" && hasDaemonCapability(info, CAPABILITIES.DIAGNOSTICS_OPEN_LOGS);
  const [openingLogs, setOpeningLogs] = useState(false);
  async function openLogs() {
    setOpeningLogs(true);
    try {
      await client.openLogs();
    } catch {
      if (client.isActive()) toast.error("无法打开日志目录，请检查目录权限。");
    } finally {
      setOpeningLogs(false);
    }
  }
  const releaseId = info?.release_id ?? "";
  const isLongRelease = releaseId.length > 18;
  const updateReport = updateCheck.data;
  const hasCoreUpdate = !updateCheck.isError && Boolean(updateReport?.needsUpdate);
  // Ignore cached shell GUI hint if its channel disagrees with authenticated daemon health.
  function resolveGuiUpdate(report: typeof updateReport): GuiUpdate {
    const live = report?.gui !== undefined
      ? resolveGuiUpdateFromManifest(report.gui, report.channel, host.guiVersion)
      : guiUpdate;
    return live.channel && info?.channel && live.channel !== info.channel ? { state: "unavailable" } : live;
  }
  const effectiveGuiUpdate = resolveGuiUpdate(updateReport);
  // The shell hint is available at startup. Reveal it only with the manual check.
  const checked = Boolean(updateReport) || updateCheck.isError;
  const hasGuiUpdate = checked && effectiveGuiUpdate.state === "available";
  const isManualGuiUpdate = hasGuiUpdate && effectiveGuiUpdate.delivery === "manual" && Boolean(effectiveGuiUpdate.downloadUrl);
  const canAutoUpdateGui = hasGuiUpdate && !isManualGuiUpdate;
  const canUpdateAll = Boolean(desktop && lifecycle && host.serviceLifecycle.supportsUpdateAll && hasCoreUpdate && canAutoUpdateGui);
  const guiStatus = {
    not_published_on_channel: "当前版本暂未提供",
    unavailable: "暂无法检查",
    up_to_date: "已是最新",
    available: "",
  }[effectiveGuiUpdate.state];
  const progress = executing && ({
    restart: "正在重启…", repair: "正在修复…", uninstall: "正在卸载…",
    update_core: "正在更新…", update_gui: "", update_all: "正在更新…",
  })[executing];
  const channel = info?.channel ?? updateReport?.channel ?? effectiveGuiUpdate.channel;
  const version = info?.daemon_version ?? updateReport?.version ?? "—";
  const report = notesFor === "core" && hasCoreUpdate ? updateReport
    : notesFor === "gui" && desktop && hasGuiUpdate ? effectiveGuiUpdate : undefined;
  const notes = report?.releaseNotes;
  useEffect(() => {
    if (notesFor && !notes) setNotesFor(null);
  }, [notesFor, notes]);

  const current = notesFor === "gui" ? host.guiVersion : info?.daemon_version ?? updateReport?.version;
  const target = report?.available;
  const versions = current && target ? `${current} → ${target}` : target ? `新版 ${target}` : "新版";
  // 弹窗卸载后才恢复焦点，此时更新行可能已被移除。
  const returnFocusTo = {
    get current() {
      return trigger.current?.isConnected ? trigger.current : checkButtonRef.current;
    },
  };
  const showAutostartRow = desktop && Boolean(autostart?.supported);
  async function toggleAutoCheckUpdates() {
    if (!active || client.scope !== "read_write" || !client.isActive() || savingAutoCheck) return;
    const previous = autoCheckUpdates;
    const next = !previous;
    setSavingAutoCheck(true);
    try {
      const saved = await client.preferences(AbortSignal.timeout(10000), { autoCheckUpdates: next });
      queryClient.setQueryData(qbaseKeys.preferences, saved);
      useAppStore.getState().setAutoCheckUpdates(saved.autoCheckUpdates);
      toast.success(next ? "已开启自动检查更新" : "已关闭自动检查更新");
    } catch {
      useAppStore.getState().setAutoCheckUpdates(previous);
      toast.error("自动检查更新设置保存失败，已恢复之前的设置。");
    } finally { setSavingAutoCheck(false); }
  }

  return (
    <div className="module-stack">
      {showHeader && <div className="module-head"><h1>设置</h1></div>}

      <section className="card">
        <div className="card-head"><h2>正在跟踪的知识库</h2></div>
        {vaults.isPending && !vaults.data && (
          <DelayedFallback><SkeletonRows layout="vaults" label="正在加载知识库列表" /></DelayedFallback>
        )}
        {vaults.error && (
          <div className="setting-row">
            <span className="muted-copy">无法读取知识库列表</span>
            <button type="button" className="mini-btn" disabled={!active || vaults.isFetching}
              onClick={() => void vaults.refetch()}>重试</button>
          </div>
        )}
        {vaults.data?.length === 0 && <p className="muted-copy">暂无正在跟踪的知识库</p>}
        {vaults.data?.map(vault => (
          <div key={vault.vaultKey} className="setting-row">
            <div className="list-title vault-label">
              {vault.name}{" "}
              {vault.status !== "ready" && (
                <span className="pill">
                  {{ missing: "目录不可达", conflict: "配置冲突", unavailable: "暂不可用" }[vault.status]}
                </span>
              )}
              {vault.path && <Tooltip content={vault.path}>
                <code tabIndex={0} className="vault-path">{vault.path}</code>
              </Tooltip>}
            </div>
            {unregister.allowed && (
              <button type="button" className="mini-btn" disabled={unregister.busy}
                onClick={() => void unregister.request(vault)}>
                {unregister.pendingKey === vault.vaultKey
                  ? <><span className="btn-spinner" aria-hidden="true" />取消中…</>
                  : "取消跟踪"}
              </button>
            )}
          </div>
        ))}
      </section>

      {(showAutostartRow || cli.supported || showAutoCheckRow || sectionRequest?.section === "cli") && (
        <section className="card">
          <div className="card-head">
            <h2>通用</h2>
          </div>
          {showAutostartRow && autostart && <div className="setting-row">
            <div>
              <div className="list-title">开机自动启动</div>
              <p className="muted-copy">开机后在系统托盘静默运行，随时一键打开知识库。</p>
              {autostart.reason && <p className="muted-copy">{autostart.reason}</p>}
            </div>
            <Tooltip
              content={
                autostart.pending_approval
                  ? "等待系统批准，点击可取消开机自动启动"
                  : autostart.reason && !autostart.enabled
                    ? autostart.reason
                    : autostart.enabled
                      ? "点击关闭开机自动启动"
                      : "点击开启开机自动启动"
              }
            >
              <button
                type="button"
                role="switch"
                aria-checked={autostart.enabled}
                aria-label="开机自动启动"
                className={autostart.enabled ? "switch-btn checked" : "switch-btn"}
                disabled={
                  !active ||
                  !!busy ||
                  (Boolean(autostart.reason) && !autostart.enabled && !autostart.pending_approval)
                }
                onClick={() => void handleToggleAutostart()}
              >
                <span className="switch-thumb" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>}
          {showAutoCheckRow && <div className="setting-row">
            <div className="list-title">自动检查更新</div>
            <button type="button" role="switch" aria-checked={autoCheckUpdates}
              aria-label="自动检查更新" className={autoCheckUpdates ? "switch-btn checked" : "switch-btn"}
              disabled={!active || client.scope !== "read_write" || !client.isActive() || savingAutoCheck}
              onClick={() => void toggleAutoCheckUpdates()}>
              <span className="switch-thumb" aria-hidden="true" />
            </button>
          </div>}
          {(cli.supported || sectionRequest?.section === "cli" || highlightedSection === "cli") && <div id="settings-cli" className={`cli-setting${highlightedSection === "cli" ? " settings-anchor-highlight" : ""}`}>
            <div className="setting-row">
              <div>
                <div className="list-title">qbase 命令行</div>
                <p className="muted-copy">
                  {cli.supported && cli.state === "enabled" ? "随本地服务自动配置，供终端与 AI 助手使用。"
                    : cli.supported && cli.state === "disabled" ? "补齐后即可在终端使用 qbase。"
                    : cli.supported ? `${cli.path} 已被占用，已保留原文件。` : "命令行入口由桌面端管理。"}
                </p>
              </div>
              <div className="cli-status muted-copy">
                {cli.supported ? { enabled: "已就绪", disabled: "未配置", conflict: "路径冲突" }[cli.state] : "桌面端管理"}
                {cli.supported && cli.state === "disabled" && <button type="button" className="mini-btn"
                  disabled={!active || !!busy} onClick={() => void ensureCli()}>补齐命令行入口</button>}
              </div>
            </div>
            {!cli.supported && <p className="muted-copy">命令行入口状态仅可在桌面端设置窗中查看。</p>}
            {cli.supported && cli.state === "enabled" && cli.in_path === false && host.platform !== "windows" &&
              <details>
                <summary>在终端找不到 qbase？</summary>
                <div className="action-row">
                  <code>{pathCommand}</code>
                  <CopyTextButton text={pathCommand} label="复制命令" />
                </div>
              </details>}
          </div>}
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <h2>外观</h2>
        </div>
        <div className="setting-row">
          <div className="list-title">界面主题</div>
          <div className="segmented" role="radiogroup" aria-label="界面主题">
            {themeOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={theme === opt.value}
                className={theme === opt.value ? "seg-btn active" : "seg-btn"}
                onClick={() => onThemeChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>本地服务</h2>
          {client.scope === "read" && <span className="pill">只读</span>}
          <span className={`status-pill status-pill-${progress || !info ? "muted" : health.error ? "warn" : "ok"}`} role="status">
            {progress || (health.error ? "连接异常" : info ? "运行中" : "连接中…")}
          </span>
        </div>
        {health.error && (
          <div className="inline-alert">
            <span className="muted-copy">
              {info
                ? `无法刷新服务信息：${String(health.error)}（以下为上次读取结果）`
                : `无法读取服务信息：${String(health.error)}`}
            </span>
            <button type="button" className="mini-btn" onClick={() => void health.refetch()}>
              重试
            </button>
          </div>
        )}
        {!info ? (
          !health.error ? (
            <DelayedFallback><SkeletonRows layout="health" label="正在加载本地服务状态" /></DelayedFallback>
          ) : null
        ) : (
          <dl className="kv-grid">
            <dt>运行状态</dt>
            <dd>{health.error ? "上次连接" : "运行中"}{info.pid ? ` · PID ${info.pid}` : ""}</dd>
            {!desktop && <><dt>打开方式</dt><dd>浏览器</dd></>}
            <dt>Release ID</dt>
            <dd>
              {releaseId ? (
                <div className="release-id-row">
                  <Tooltip content={isLongRelease && !releaseExpanded ? releaseId : undefined}>
                    <code>{releaseExpanded ? releaseId : truncateId(releaseId)}</code>
                  </Tooltip>
                  {isLongRelease && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => setReleaseExpanded((v) => !v)}
                    >
                      {releaseExpanded ? "收起" : "展开"}
                    </button>
                  )}
                  <button type="button" className="mini-btn" onClick={() => copyText("release", releaseId)}>
                    <StableCopyLabel copied={copiedKey === "release"} idleLabel="复制" />
                  </button>
                </div>
              ) : (
                "—"
              )}
            </dd>
          </dl>
        )}
        {(lifecycle || canOpenLogs) && <div className="action-row service-actions">
          {lifecycle && <>
            {actionButton("restart", "重启服务", "重启中…")}
            {actionButton("repair", "修复服务", "修复中…")}
            {actionButton("uninstall", "卸载服务…", "卸载中…")}
          </>}
          {canOpenLogs && <button type="button" className="mini-btn" disabled={!active || openingLogs || !!busy}
            onClick={() => void openLogs()}>打开日志目录</button>}
        </div>}
      </section>

      <section id="settings-about" className={`card about-card${highlightedSection === "about" ? " settings-anchor-highlight" : ""}`}>
        <div className="card-head">
          <div className="action-row">
            <h2>关于</h2>
            {channel && <span className="pill">{formatChannelLabel(channel)}</span>}
          </div>
          <div className="action-row">
            {canUpdateAll && actionButton("update_all", "全部更新", "更新中…")}
            <button ref={checkButtonRef} type="button" className="mini-btn" disabled={!active || !!busy || updateCheck.isFetching} onClick={handleCheckUpdates}>
              <ActionLabel idle="检查更新" pending="检查中…" loading={updateCheck.isFetching} />
            </button>
          </div>
        </div>

        {host.runtimeLocation && <div className="status-banner banner-warn" role="status">
          <div className="banner-body">
            <strong className="banner-title">当前运行位置提示</strong>
            <div className="banner-detail">{host.runtimeLocation === "mounted_volume"
              ? "当前正从磁盘映像或外置卷运行。建议先将 qbase 拖入「应用程序」、推出磁盘映像后再从「应用程序」打开，以正常使用开机自启与应用内更新。"
              : "当前运行在系统临时隔离目录。建议将 qbase 复制到「应用程序」后重新打开。"}</div>
          </div>
        </div>}

        {updateCheck.isError && (
          <div className="status-banner banner-error">
            <div className="banner-body">
              <strong className="banner-title">检查更新失败</strong>
              <div className="banner-detail">无法获取远端版本清单，请确认网络连接后重试。</div>
            </div>
          </div>
        )}

        {componentRow("core", "本地服务",
          hasCoreUpdate ? `${version} → ${updateReport?.available}` : `版本 ${version}`,
          hasCoreUpdate, updateCheck.isError ? "暂无法检查" : updateReport ? "已是最新" : "", canUpdateAll)}
        {desktop && componentRow("gui", "桌面端",
          hasGuiUpdate && host.guiVersion && effectiveGuiUpdate.available
            ? `${host.guiVersion} → ${effectiveGuiUpdate.available}`
            : host.guiVersion ? `版本 ${host.guiVersion}` : "桌面应用", hasGuiUpdate, checked ? guiStatus : "", canUpdateAll)}

        <p className="muted-copy about-footnote">
          即使关闭或卸载桌面端，所有笔记与版本历史仍完整留在本地文件夹中，随时可用其他工具打开。
        </p>
      </section>
      {notes && <ReleaseNotesDialog
        title={notesFor === "gui" ? "桌面端更新说明" : "本地服务更新说明"}
        description={report.channel ? `${versions} · ${formatChannelLabel(report.channel)}` : versions}
        notes={notes}
        trigger={returnFocusTo}
        onClose={() => setNotesFor(null)}
      />}
    </div>
  );
}
