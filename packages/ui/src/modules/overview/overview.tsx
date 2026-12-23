import { DEFAULT_SKELETON_REVEAL_DELAY_MS, ModuleSkeleton } from "../../components/ModuleSkeleton";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Outcome, Vault, VaultOpenMode, VaultSummary } from "@qbase/core/daemon-protocol";
import type { Client } from "../../client";
import { StableCopyLabel } from "../../components/StableCopyLabel";
import { toast } from "../../components/Toaster";
import { Tooltip } from "../../components/Tooltip";
import {
  useIntegrationsStatusQuery,
  useOpenVaultMutation,
  useVaultBackupsQuery,
  useVaultCheckQuery,
  useVaultSnapshotsQuery,
  useVaultStatusQuery,
  useVaultSummaryQuery,
} from "../../data/queries";
import { computeAccumulationDays, formatBytes, formatRelativeTime } from "../../format";
import { isVaultHandoffPending, useAppStore, type WriteFeedback } from "../../store/app-store";
import {
  AI_STARTER_PROMPT,
  buildCodexTerminalCommand,
  hasCopyLaunchCommandCapability,
  hasDetectedAiAgent,
  resolveOverviewAiLaunchers,
} from "../integrations/integration-clients";

export type { WriteFeedback };

export type OverviewHealthProps = {
  initialSkeletonDelayMs?: number;
  client: Client;
  vault: Vault;
  showHeader?: boolean;
  onRefresh: () => void;
  onSubmit: (op: "snapshot" | "backup/sync", fingerprint: string, options: object) => Promise<Outcome | undefined>;
  onNavigateVersions?: (() => void) | undefined;
  onNavigateBackupSync?: (() => void) | undefined;
  onNavigateIntegrations?: (() => void) | undefined;
};

type ChangeKind = "added" | "modified" | "deleted" | "renamed";

const INITIAL_FILE_LIMIT = 8;

function classifyStatus(code: string): { kind: ChangeKind; label: string } {
  const c = code.trim();
  if (c === "??" || c.includes("A")) return { kind: "added", label: "新增" };
  if (c.includes("D")) return { kind: "deleted", label: "删除" };
  if (c.includes("R")) return { kind: "renamed", label: "重命名" };
  return { kind: "modified", label: "修改" };
}

function summarizeChanges(entries: Array<{ status: string; path: string }>): string {
  const counts: Record<ChangeKind, number> = { added: 0, modified: 0, deleted: 0, renamed: 0 };
  for (const e of entries) counts[classifyStatus(e.status).kind]++;
  const parts: string[] = [];
  if (counts.added) parts.push(`${counts.added} 项新增`);
  if (counts.modified) parts.push(`${counts.modified} 项修改`);
  if (counts.deleted) parts.push(`${counts.deleted} 项删除`);
  if (counts.renamed) parts.push(`${counts.renamed} 项重命名`);
  return parts.join(" · ");
}

function feedbackClass(outcome: Outcome["outcome"]): string {
  if (outcome === "succeeded") return "status-banner banner-ok";
  if (outcome === "failed") return "status-banner banner-error";
  return "status-banner banner-warn";
}

function feedbackTitle(fb: WriteFeedback): string {
  const isSnap = fb.op === "snapshot";
  if (fb.outcome.outcome === "succeeded") return isSnap ? "版本已保存" : "备份已完成";
  if (fb.outcome.outcome === "partial_success") return isSnap ? "版本已保存，但部分备份失败" : "部分备份目标失败";
  if (fb.outcome.outcome === "failed") return isSnap ? "未能保存版本" : "备份失败";
  return "操作结果未确认";
}

function formatAssetBaseline(summary: VaultSummary): string {
  const hasIndependentFlags = summary.notesTruncated !== undefined || summary.blobsTruncated !== undefined;
  const notesSuffix = (hasIndependentFlags ? summary.notesTruncated : summary.truncated) ? "+" : "";
  const blobsSuffix = (hasIndependentFlags ? summary.blobsTruncated : summary.truncated) ? "+" : "";
  const notes = summary.noteCount !== null ? `${summary.noteCount}${notesSuffix} 篇笔记` : "— 篇笔记";
  const blobs = summary.blobCount !== null ? `${summary.blobCount}${blobsSuffix} 份素材` : "— 份素材";
  const versions = `${summary.snapshotCount} 个版本`;
  return `${notes} · ${blobs} · ${versions}`;
}

function fallbackCopyText(text: string): boolean {
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export default function OverviewHealthModule({
  client,
  vault,
  showHeader = true,
  initialSkeletonDelayMs = DEFAULT_SKELETON_REVEAL_DELAY_MS,
  onRefresh,
  onSubmit,
  onNavigateVersions,
  onNavigateBackupSync,
  onNavigateIntegrations,
}: OverviewHealthProps) {
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const connection = useAppStore((s) => (s.sessionExpired ? "已断开" : s.connection));
  const saving = useAppStore((s) => Boolean(s.pendingWrites[vault.vaultKey]));
  const feedback = useAppStore((s) => s.feedbacksByVault[vault.vaultKey]);
  const checkVisible = useAppStore((s) => Boolean(s.checkVisibleByVault[vault.vaultKey]));
  const handoffByVault = useAppStore((s) => s.handoffByVault);
  const handoffPending = isVaultHandoffPending(vault.vaultKey, handoffByVault);
  const skillGuideDismissed = useAppStore((s) => s.skillGuideDismissed);
  const preferredAiId = useAppStore((s) => s.preferredAiLauncher);
  const setPreferredAiLauncher = useAppStore((s) => s.setPreferredAiLauncher);

  const active = !sessionExpired && client.isActive();
  const summary = useVaultSummaryQuery(client, vault.vaultKey, active);
  const status = useVaultStatusQuery(client, vault.vaultKey, active);
  const latest = useVaultSnapshotsQuery(client, vault.vaultKey, active);
  const backups = useVaultBackupsQuery(client, vault.vaultKey, active);
  const integrations = useIntegrationsStatusQuery(client, active);
  const report = useVaultCheckQuery(client, vault.vaultKey);
  const openVaultMutation = useOpenVaultMutation(client, vault.vaultKey);

  const [message, setMessage] = useState("");
  const [expandedFiles, setExpandedFiles] = useState(false);
  const [showRawReport, setShowRawReport] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [showObsidianGuide, setShowObsidianGuide] = useState(false);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const copyTimerRef = useRef<number | undefined>(undefined);
  const aiMenuRef = useRef<HTMLDivElement | null>(null);
  const aiMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const aiMenuListRef = useRef<HTMLDivElement | null>(null);
  const aiMenuId = useId();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    const scheduleMidnight = () => {
      const cur = new Date();
      const nextMidnight = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1, 0, 0, 1);
      const delayMs = Math.max(1000, nextMidnight.getTime() - cur.getTime());
      timer = window.setTimeout(() => {
        setNow(new Date());
        scheduleMidnight();
      }, delayMs);
    };
    scheduleMidnight();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNow(new Date());
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!showObsidianGuide) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowObsidianGuide(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [showObsidianGuide]);

  useEffect(() => {
    if (!aiMenuOpen) return;
    const focusFirstItem = () => {
      const items = aiMenuListRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      items?.[0]?.focus();
    };
    const rafId = window.requestAnimationFrame(focusFirstItem);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setAiMenuOpen(false);
        aiMenuTriggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (aiMenuRef.current && !aiMenuRef.current.contains(e.target as Node)) {
        setAiMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [aiMenuOpen]);

  const summaryError = summary.error ? String(summary.error) : "";
  const statusError = status.error ? String(status.error) : "";
  const backupsError = backups.error ? String(backups.error) : "";
  const integrationsError = integrations.error ? String(integrations.error) : "";
  const reportError = report.error ? String(report.error) : "";

  function handleRunCheck() {
    if (!active || !client.isActive()) return;
    useAppStore.getState().setCheckVisible(vault.vaultKey, true);
    void report.refetch();
  }

  function onDismissFeedback() {
    useAppStore.getState().dismissVaultFeedback(vault.vaultKey);
  }

  const s = status.data;
  const sum = summary.data;
  const fp = s?.vaultFingerprint;
  const latestVersion = latest.data?.[0];
  const isReadOnlyScope = client.scope !== "read_write";
  const isDisconnected = connection !== "已连接";
  const isWritable =
    !isReadOnlyScope && vault.writable && !isDisconnected && !statusError && !!fp && fp === vault.vaultFingerprint;
  const canOpenVault = !isReadOnlyScope && vault.writable && !isDisconnected && active;
  const openDisabledTitle = isDisconnected
    ? "服务连接中断，暂时无法打开"
    : isReadOnlyScope
      ? "当前为只读模式，请在桌面端直接打开本地目录或外部应用"
      : !vault.writable
        ? "当前知识库不可用，请检查目录权限"
        : undefined;

  const backupItems = backups.data ?? [];
  const onlineBackups = backupItems.filter((b) => b.online);

  async function handleSaveVersion() {
    if (!fp || !isWritable || saving) return;
    const outcome = await onSubmit("snapshot", fp, message.trim() ? { message: message.trim() } : {});
    if (outcome && (outcome.outcome === "succeeded" || outcome.outcome === "partial_success")) {
      setMessage("");
    }
  }

  async function handleOpenVault(target: "folder" | "obsidian") {
    if (!canOpenVault || openVaultMutation.isPending) return;
    try {
      await openVaultMutation.mutateAsync(target);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (target === "obsidian" && code === "CONFLICT") {
        setShowObsidianGuide(true);
        toast.warning("该知识库尚未在 Obsidian 中登记，请按引导打开");
      } else {
        toast.error(
          target === "obsidian"
            ? "无法在 Obsidian 中打开该知识库，请确认应用已就绪。"
            : "无法打开文件夹，请检查目录权限。",
        );
      }
    }
  }

  async function handleOpenAi(target: "codex" | "workbuddy", label: string, mode?: VaultOpenMode) {
    setAiMenuOpen(false);
    if (!canOpenVault || openVaultMutation.isPending) return;
    try {
      await openVaultMutation.mutateAsync(mode ? { target, mode } : target);
      setPreferredAiLauncher(target);
    } catch {
      toast.error(`无法在 ${label} 中打开此知识库，请确认应用已安装并就绪。`);
    }
  }

  function handleAiMenuKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      aiMenuListRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (e.key === "Tab") {
      setAiMenuOpen(false);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setAiMenuOpen(false);
      aiMenuTriggerRef.current?.focus();
      return;
    }
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(currentIndex + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  function handleCopyText(text: string, successMessage: string) {
    const onFail = () => {
      toast.error("复制失败，请手动复制");
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast.success(successMessage),
        () => {
          if (fallbackCopyText(text)) toast.success(successMessage);
          else onFail();
        },
      );
      return;
    }
    if (fallbackCopyText(text)) toast.success(successMessage);
    else onFail();
  }

  function markCopied() {
    setCopyFailed(false);
    setCopiedPath(true);
    toast.success("已复制路径");
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = undefined;
      setCopiedPath(false);
    }, 1800);
  }

  function handleCopyPath(displayPath: string) {
    setCopyFailed(false);
    const onFail = () => {
      setCopyFailed(true);
      toast.error("复制失败，请手动复制路径");
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(displayPath).then(
        () => markCopied(),
        () => {
          if (fallbackCopyText(displayPath)) markCopied();
          else onFail();
        },
      );
      return;
    }
    if (fallbackCopyText(displayPath)) markCopied();
    else onFail();
  }

  let readonlyReason = "";
  if (isDisconnected) readonlyReason = "服务连接中断，正在重新连接…";
  else if (statusError) readonlyReason = "状态刷新失败，请先重试刷新后再保存。";
  else if (isReadOnlyScope) readonlyReason = "当前为只读模式，请在桌面端保存版本。";
  else if (!vault.writable) readonlyReason = "当前知识库不可写，请检查目录权限。";

  const entries = s?.entries ?? [];
  const visibleEntries = expandedFiles ? entries : entries.slice(0, INITIAL_FILE_LIMIT);
  const hiddenCount = Math.max(0, entries.length - visibleEntries.length);

  const accumulationDays = sum ? computeAccumulationDays(sum.firstSnapshotAt, now) : null;
  const folderActionLabel = sum?.platform === "darwin" ? "访达打开" : "打开文件夹";
  const folderOpenTooltip = sum
    ? sum.platform === "darwin"
      ? `在访达中打开：${sum.displayPath}`
      : sum.platform === "win32"
        ? `在资源管理器中打开：${sum.displayPath}`
        : `打开文件夹：${sum.displayPath}`
    : undefined;
  const obsidianState = sum?.obsidian.state ?? "not_installed";
  const showSkillGuide = Boolean(sum && sum.skills.installedCount === 0 && !skillGuideDismissed);
  const { primary: primaryAi, launchers: aiLaunchers } = useMemo(
    () => resolveOverviewAiLaunchers(integrations.data, preferredAiId),
    [integrations.data, preferredAiId],
  );
  const integrationsLoading = !integrations.data && !integrationsError;
  const hasAnyAiAgent = useMemo(() => hasDetectedAiAgent(integrations.data), [integrations.data]);
  const aiMenuAvailable = Boolean(primaryAi || hasAnyAiAgent || integrationsError);
  const canCopyLaunchCommand = useMemo(
    () => hasCopyLaunchCommandCapability(integrations.data),
    [integrations.data],
  );
  const codexTerminalCmd = useMemo(
    () => (sum?.canonicalPath ? buildCodexTerminalCommand(sum.canonicalPath, sum.platform) : ""),
    [sum?.canonicalPath, sum?.platform],
  );

  useEffect(() => {
    if (!aiMenuAvailable && aiMenuOpen) {
      setAiMenuOpen(false);
    }
  }, [aiMenuAvailable, aiMenuOpen]);

  const renderAiActionMenu = () => (
    <div
      id={aiMenuId}
      ref={aiMenuListRef}
      className="action-menu"
      role="menu"
      aria-label="AI 助手操作"
      onKeyDown={handleAiMenuKeyDown}
    >
      {aiLaunchers.map((launcher) => (
        <button
          key={`open:${launcher.id}`}
          type="button"
          className="action-menu-item"
          role="menuitem"
          disabled={!canOpenVault || openVaultMutation.isPending}
          onClick={() => void handleOpenAi(launcher.id, launcher.label)}
        >
          在 {launcher.label} 中打开
        </button>
      ))}
      {aiLaunchers
        .filter((launcher) => launcher.supportsNewChat)
        .map((launcher) => (
          <button
            key={`new:${launcher.id}`}
            type="button"
            className="action-menu-item"
            role="menuitem"
            disabled={!canOpenVault || openVaultMutation.isPending}
            onClick={() => void handleOpenAi(launcher.id, launcher.label, "new")}
          >
            在 {launcher.label} 中新建对话
          </button>
        ))}
      {aiLaunchers.length > 0 && <div className="action-menu-sep" role="separator" />}
      {canCopyLaunchCommand && codexTerminalCmd && (
        <button
          type="button"
          className="action-menu-item"
          role="menuitem"
          onClick={() => {
            setAiMenuOpen(false);
            handleCopyText(codexTerminalCmd, "已复制 Codex 终端命令");
          }}
        >
          复制 Codex 终端命令
        </button>
      )}
      <button
        type="button"
        className="action-menu-item"
        role="menuitem"
        onClick={() => {
          setAiMenuOpen(false);
          handleCopyText(AI_STARTER_PROMPT, "已复制首次对话引导提示词");
        }}
      >
        复制首次对话提示词
      </button>
      {onNavigateIntegrations && (
        <button
          type="button"
          className="action-menu-item"
          role="menuitem"
          onClick={() => {
            setAiMenuOpen(false);
            onNavigateIntegrations();
          }}
        >
          管理应用接入…
        </button>
      )}
    </div>
  );

  if (active && !feedback && !sum && !summaryError && !s && !statusError) {
    return <ModuleSkeleton preset="overview" label="正在加载概览" revealDelayMs={initialSkeletonDelayMs} />;
  }

  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>概览</h1>
        </div>
      )}

      {feedback && (
        <output className={feedbackClass(feedback.outcome.outcome)} aria-live="polite">
          <div className="banner-body">
            <strong className="banner-title">{feedbackTitle(feedback)}</strong>
            <div className="banner-detail">{feedback.message}</div>
          </div>
          <div className="banner-actions">
            {feedback.outcome.outcome === "unknown" && (
              <button type="button" onClick={onRefresh}>
                刷新核对
              </button>
            )}
            <button type="button" className="icon-btn" aria-label="关闭提示" onClick={onDismissFeedback}>
              ×
            </button>
          </div>
        </output>
      )}

      <section className="card accumulation-card" aria-label="知识沉淀摘要">
        <div className="accumulation-row">
          <div className="accumulation-lead">
            <div className="accumulation-badge" aria-hidden="true">
              <svg width="20" height="16" viewBox="3 5.5 18 14" fill="none">
                <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
                <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
                <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
                <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
              </svg>
            </div>

            <div className="accumulation-copy">
              {!sum && !summaryError ? (
                <div className="accumulation-skeleton" aria-busy="true">
                  <div className="skeleton-bar narrow" />
                  <div className="skeleton-bar wide" />
                </div>
              ) : sum ? (
                <>
                  <h2 className="accumulation-title">
                    {accumulationDays !== null ? `已持续沉淀 ${accumulationDays} 天` : "尚未保存首个版本"}
                  </h2>
                  <div className="accumulation-meta">
                    <span className="accumulation-loc">
                      {canOpenVault ? (
                        <Tooltip content={folderOpenTooltip}>
                          <button
                            type="button"
                            className="vault-loc-link"
                            disabled={openVaultMutation.isPending}
                            onClick={() => void handleOpenVault("folder")}
                          >
                            <span>{sum.folderName}</span>
                            <span aria-hidden="true">↗</span>
                          </button>
                        </Tooltip>
                      ) : (
                        <Tooltip content={sum.displayPath}>
                          <span className="vault-loc-text">{sum.folderName}</span>
                        </Tooltip>
                      )}
                      <Tooltip content={sum.displayPath}>
                        <button
                          type="button"
                          className="copy-path-btn"
                          onClick={() => handleCopyPath(sum.displayPath)}
                        >
                          <StableCopyLabel copied={copiedPath} idleLabel="复制路径" />
                        </button>
                      </Tooltip>
                    </span>
                    <span className="meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <Tooltip content={sum.truncated ? "目录条目较多，笔记或素材计数已按上限截断" : undefined}>
                      <span className="accumulation-stats">{formatAssetBaseline(sum)}</span>
                    </Tooltip>
                  </div>
                </>
              ) : (
                <>
                  <h2 className="accumulation-title">{vault.name}</h2>
                  <div className="inline-alert">
                    <span className="muted-copy">无法读取知识库摘要：{summaryError}</span>
                    <button type="button" className="mini-btn" onClick={() => void summary.refetch()}>
                      重试
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>

          {sum && (
            <div className="accumulation-actions">
              {obsidianState === "registered" && (
                <Tooltip
                  content={openDisabledTitle ?? "在 Obsidian 中打开此知识库"}
                  disabledTrigger={!canOpenVault || openVaultMutation.isPending}
                >
                  <button
                    type="button"
                    className="compact-btn"
                    disabled={!canOpenVault || openVaultMutation.isPending}
                    onClick={() => void handleOpenVault("obsidian")}
                  >
                    Obsidian 打开
                  </button>
                </Tooltip>
              )}

              {obsidianState === "installed_unregistered" && (
                <button
                  type="button"
                  className="compact-btn"
                  aria-expanded={showObsidianGuide}
                  onClick={() => setShowObsidianGuide((v) => !v)}
                >
                  Obsidian 打开
                </button>
              )}

              <div className="split-btn-wrap" ref={aiMenuRef}>
                {primaryAi ? (
                  <div className="split-btn" role="group" aria-label="在 AI 助手中打开">
                    <Tooltip
                      content={openDisabledTitle ?? `在 ${primaryAi.label} 中打开此知识库`}
                      disabledTrigger={!canOpenVault || openVaultMutation.isPending}
                    >
                      <button
                        type="button"
                        className="split-btn-main"
                        disabled={!canOpenVault || openVaultMutation.isPending}
                        onClick={() => void handleOpenAi(primaryAi.id, primaryAi.label)}
                      >
                        {primaryAi.label} 打开
                      </button>
                    </Tooltip>
                    <button
                      ref={aiMenuTriggerRef}
                      type="button"
                      className="split-btn-caret"
                      aria-label="更多 AI 助手操作"
                      aria-haspopup="menu"
                      aria-controls={aiMenuOpen ? aiMenuId : undefined}
                      aria-expanded={aiMenuOpen}
                      onClick={() => setAiMenuOpen((v) => !v)}
                    >
                      <span aria-hidden="true">▾</span>
                    </button>
                  </div>
                ) : integrationsLoading ? (
                  <Tooltip content="正在检测本机 AI 助手…" disabledTrigger>
                    <button type="button" className="compact-btn" disabled>
                      AI 助手打开
                    </button>
                  </Tooltip>
                ) : !hasAnyAiAgent && !integrationsError ? (
                  <Tooltip
                    content="未检测到已安装的 AI 助手，请先安装 Codex、WorkBuddy 或其他受支持工具"
                    disabledTrigger
                  >
                    <button type="button" className="compact-btn" disabled>
                      AI 助手打开
                    </button>
                  </Tooltip>
                ) : (
                  <button
                    ref={aiMenuTriggerRef}
                    type="button"
                    className="compact-btn"
                    aria-haspopup="menu"
                    aria-controls={aiMenuOpen ? aiMenuId : undefined}
                    aria-expanded={aiMenuOpen}
                    onClick={() => setAiMenuOpen((v) => !v)}
                  >
                    <span>AI 协作</span>
                    <span className="btn-caret" aria-hidden="true">
                      ▾
                    </span>
                  </button>
                )}
                {aiMenuAvailable && aiMenuOpen && renderAiActionMenu()}
              </div>
            </div>
          )}
        </div>

        {summaryError && sum && (
          <div className="inline-alert">
            <span className="muted-copy">无法刷新知识库摘要：{summaryError}（当前显示上次读取结果）</span>
            <button type="button" className="mini-btn" onClick={() => void summary.refetch()}>
              重试
            </button>
          </div>
        )}

        {integrationsError && sum && (
          <div className="inline-alert">
            <span className="muted-copy">
              无法读取 AI 助手接入状态：{integrationsError}
              {integrations.data ? "（当前显示上次读取结果）" : ""}
            </span>
            <button type="button" className="mini-btn" onClick={() => void integrations.refetch()}>
              重试
            </button>
          </div>
        )}

        {copyFailed && sum && (
          <div className="inline-alert accumulation-feedback" role="status">
            <span className="muted-copy">
              当前环境无法自动写入剪贴板，请手动选中复制：<code>{sum.displayPath}</code>
            </span>
            <button type="button" className="icon-btn" aria-label="关闭提示" onClick={() => setCopyFailed(false)}>
              ×
            </button>
          </div>
        )}

        {showObsidianGuide && sum && (
          <div className="obsidian-guide" role="region" aria-label="Obsidian 接入引导">
            <div className="obsidian-guide-head">
              <strong>在 Obsidian 中打开此知识库</strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭引导"
                onClick={() => setShowObsidianGuide(false)}
              >
                ×
              </button>
            </div>
            <ol className="plain-list">
              <li>打开 Obsidian，点击左下角仓库切换器，选择「打开本地文件夹作为仓库」。</li>
              <li>
                选择目录 <code>{sum.displayPath}</code>，完成后此处即可一键直达。
              </li>
            </ol>
            <div className="action-row">
              <button type="button" className="mini-btn" onClick={() => handleCopyPath(sum.displayPath)}>
                <StableCopyLabel copied={copiedPath} idleLabel="复制路径" copiedLabel="已复制路径" />
              </button>
              {canOpenVault && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={openVaultMutation.isPending}
                  onClick={() => void handleOpenVault("folder")}
                >
                  {folderActionLabel}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {handoffPending && (
        <section className="card handoff-bar" role="region" aria-label="下一步引导">
          <div className="handoff-head">
            <div>
              <strong>知识库已就绪，接下来可以</strong>
              <p className="muted-copy">随时在本地查看文件、用 Obsidian 编辑或连接你的 AI 助手。</p>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label="关闭下一步引导"
              onClick={() => useAppStore.getState().dismissVaultHandoff(vault.vaultKey)}
            >
              ×
            </button>
          </div>
          <div className="action-row">
            {canOpenVault && (
              <button
                type="button"
                className="mini-btn"
                disabled={openVaultMutation.isPending}
                onClick={() => void handleOpenVault("folder")}
              >
                {folderActionLabel}
              </button>
            )}
            {sum && sum.obsidian.state !== "not_installed" && (
              <button
                type="button"
                className="mini-btn"
                disabled={openVaultMutation.isPending}
                onClick={() => {
                  if (sum.obsidian.state === "registered" && canOpenVault) {
                    void handleOpenVault("obsidian");
                  } else {
                    setShowObsidianGuide(true);
                  }
                }}
              >
                用 Obsidian 打开
              </button>
            )}
            {onNavigateIntegrations && (
              <button type="button" className="mini-btn" onClick={onNavigateIntegrations}>
                连接外部 AI 助手
              </button>
            )}
          </div>
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <h2>未保存变动</h2>
          {statusError ? (
            <span className="pill pill-warn">{s ? "刷新失败" : "读取失败"}</span>
          ) : s ? (
            <span className={s.clean ? "pill pill-ok" : "pill pill-warn"}>
              {s.clean ? "均已保存" : `${s.entries.length} 项未保存`}
            </span>
          ) : (
            <span className="skeleton-pill" aria-hidden="true" />
          )}
        </div>

        <div className="changes-body">
          {/* S0: Loading */}
          {!s && !statusError && (
            <div className="clean-summary" aria-busy="true">
              <div className="skeleton-bar narrow" />
              <div className="latest-version-bar">
                <div className="skeleton-bar wide" />
              </div>
            </div>
          )}

          {/* S1: Load or Refresh Error (shown independently of retained cached data) */}
          {statusError && (
            <div className="inline-alert">
              <span className="muted-copy">
                {s
                  ? `无法刷新工作区变动：${statusError}（以下为上次读取结果，可能已过期）`
                  : `无法读取工作区变动：${statusError}`}
              </span>
              <button type="button" className="mini-btn" onClick={onRefresh}>
                重试
              </button>
            </div>
          )}

          {/* S2: Clean */}
          {s && s.clean && (
            <div className="clean-summary">
              <p className="muted-copy">
                {statusError ? "上次读取时无未保存的变动（当前状态待重新刷新）。" : "当前没有未保存的变动。"}
              </p>
              <div className="latest-version-bar">
                {latestVersion ? (
                  <>
                    <span className="scope-label">最近版本</span>
                    <code>{latestVersion.commit.slice(0, 8)}</code>
                    <Tooltip content={latestVersion.message || "（无备注）"}>
                      <span className="latest-version-msg">{latestVersion.message || "（无备注）"}</span>
                    </Tooltip>
                    <Tooltip content={new Date(latestVersion.date).toLocaleString()}>
                      <time className="muted-copy">{formatRelativeTime(latestVersion.date)}</time>
                    </Tooltip>
                    {onNavigateVersions && (
                      <button type="button" className="link-btn" onClick={onNavigateVersions}>
                        查看全部 →
                      </button>
                    )}
                  </>
                ) : latest.data ? (
                  <span className="muted-copy">尚无历史版本记录</span>
                ) : latest.error ? (
                  <span className="muted-copy">无法读取最近版本：{String(latest.error)}</span>
                ) : (
                  <div className="skeleton-bar wide" aria-hidden="true" />
                )}
              </div>
            </div>
          )}

          {/* S3 / S4 / S5: Dirty */}
          {s && !s.clean && (
            <div className="dirty-body">
              <p className="muted-copy">{summarizeChanges(entries)}</p>
              <div className="file-list">
                {visibleEntries.map((entry, idx) => {
                  const info = classifyStatus(entry.status);
                  return (
                    <div className="file-row" key={idx}>
                      <span className={`change-badge change-${info.kind}`}>{info.label}</span>
                      <span>{entry.path}</span>
                    </div>
                  );
                })}
                {hiddenCount > 0 && (
                  <button type="button" className="link-btn" onClick={() => setExpandedFiles(true)}>
                    展开其余 {hiddenCount} 项变动
                  </button>
                )}
                {expandedFiles && entries.length > INITIAL_FILE_LIMIT && (
                  <button type="button" className="link-btn" onClick={() => setExpandedFiles(false)}>
                    收起列表
                  </button>
                )}
              </div>

              {isWritable || saving ? (
                <div className="action-row">
                  <input
                    aria-label="版本备注"
                    placeholder="给这个版本写句备注（可选）"
                    value={message}
                    disabled={saving}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                  <button type="button" className="primary" disabled={saving} onClick={handleSaveVersion}>
                    {saving ? "保存中…" : "保存版本"}
                  </button>
                </div>
              ) : (
                <div className="readonly-note">{readonlyReason}</div>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>备份与同步状态</h2>
          <div className="action-row">
            {isWritable && backupItems.length > 0 && (
              <button
                type="button"
                className="mini-btn"
                disabled={saving || onlineBackups.length === 0}
                onClick={() => fp && onSubmit("backup/sync", fp, {})}
              >
                {saving ? "处理中…" : "立即备份"}
              </button>
            )}
            {onNavigateBackupSync && (
              <button type="button" className="mini-btn" onClick={onNavigateBackupSync}>
                管理 →
              </button>
            )}
          </div>
        </div>
        <div className="backup-summary-box">
          {backupsError && (
            <div className="inline-alert">
              <span className="muted-copy">
                {backups.data
                  ? `无法刷新备份状态：${backupsError}（以下为上次读取结果，可能已过期）`
                  : `无法读取备份状态：${backupsError}`}
              </span>
              <button type="button" className="mini-btn" onClick={() => void backups.refetch()}>
                重试
              </button>
            </div>
          )}
          {!backups.data ? (
            !backupsError ? (
              <div className="skeleton-stack" aria-busy="true">
                <div className="skeleton-bar wide" />
                <div className="skeleton-bar narrow" />
              </div>
            ) : null
          ) : backupItems.length > 0 ? (
            <div className="backup-mini-list">
              {backupItems.map((b) => {
                const st = b.stats;
                return (
                  <div className="backup-mini-row" key={b.name}>
                    <div className="backup-mini-main">
                      <span className={b.online ? "dot dot-ok" : "dot dot-warn"} />
                      <span className="list-title">{b.name}</span>
                      {b.isDefault && <span className="pill pill-subtle">默认</span>}
                      {b.autoOnSnapshot && <span className="muted-copy">自动</span>}
                    </div>
                    <div className="backup-mini-meta muted-copy">
                      {!b.online ? (
                        <span>目标离线</span>
                      ) : !st || !st.initialized ? (
                        <span>尚未首次备份</span>
                      ) : st.truncated ? (
                        <span>
                          目录项过多，容量统计已跳过 · {st.snapshotCount ?? "—"} 版本 · {st.noteFileCount ?? "—"} 文档
                        </span>
                      ) : (
                        <span>
                          {formatRelativeTime(st.lastBackupAt)} · {formatBytes(st.totalBytes)} ·{" "}
                          {st.snapshotCount ?? "—"} 版本 · {st.noteFileCount ?? "—"} 文档 · {st.blobCount ?? "—"} 素材
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="muted-copy">尚未配置本地备份目标。可在「备份与同步」页查看详情。</p>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>健康体检</h2>
          <button type="button" className="mini-btn" disabled={!active || report.isFetching} onClick={handleRunCheck}>
            {report.isFetching ? "检查中…" : checkVisible ? "重新体检" : "立即体检"}
          </button>
        </div>
        {!checkVisible ? (
          <p className="muted-copy">扫描断链、未纳管附件与素材索引一致性。</p>
        ) : report.data ? (
          <div className="check-result">
            {reportError && (
              <div className="inline-alert">
                <span className="muted-copy">重新体检失败：{reportError}（以下为上次体检结果）</span>
              </div>
            )}
            <div className="check-summary-row">
              <span className={report.data.report.ok ? "pill pill-ok" : "pill pill-warn"}>
                {report.data.report.ok ? "检查通过" : "发现需要处理的问题"}
              </span>
              <span className="muted-copy">
                缺失素材 {report.data.report.missingBlobs.length} · 孤立素材 {report.data.report.orphanBlobs.length} ·
                断链 {report.data.report.brokenBlobLinks.length} · 未纳管附件{" "}
                {report.data.report.unmanagedAttachments.length}
              </span>
              <button type="button" className="mini-btn" onClick={() => setShowRawReport((v) => !v)}>
                {showRawReport ? "收起详情" : "查看原始报告"}
              </button>
            </div>
            {showRawReport && <pre className="code-block">{JSON.stringify(report.data, null, 2)}</pre>}
          </div>
        ) : (
          <p className="muted-copy">
            {report.isFetching ? "正在检查…" : reportError || "体检未完成，请点击重新体检。"}
          </p>
        )}
      </section>

      {showSkillGuide && (
        <div className="skill-guide-bar" role="note" aria-label="AI 助手技能配置引导">
          <span className="muted-copy">
            还未配置 AI 助手技能？配置后即可让 Codex / Claude Code 等按规范协作整理本库
          </span>
          <div className="skill-guide-actions">
            {onNavigateIntegrations && (
              <button type="button" className="link-btn" onClick={onNavigateIntegrations}>
                前往应用接入 →
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label="暂不提示"
              onClick={() => useAppStore.getState().dismissSkillGuide()}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
