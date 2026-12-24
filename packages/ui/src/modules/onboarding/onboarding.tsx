import { useEffect, useMemo, useRef, useState } from "react";
import type { VaultCreateLayout, VaultProbeResult } from "@qbase/core/daemon-protocol";
import { useHostBridge, type Client } from "../../platform/runtime";
import { CopyCommandButton } from "../../components/CopyCommandButton";
import { toast } from "../../components/Toaster";
import {
  useAttachVaultMutation,
  useCreateVaultMutation,
  useOnboardingContextQuery,
  useProbeVaultMutation,
  useVaultsQuery,
} from "../../data/queries";
import { useAppStore } from "../../store/app-store";

export type OnboardingPath = "create" | "attach";

export type OnboardingPanelProps = {
  client: Client;
  mode: "welcome" | "dialog";
  onCompleted: (result: { vaultKey: string; name: string; path: string; alreadyRegistered?: boolean }) => void;
  onCancel?: () => void;
};

function joinDisplayPath(parentDir: string, name: string): string {
  const cleanParent = parentDir.replace(/[\\/]+$/, "");
  const sep = cleanParent.includes("\\") ? "\\" : "/";
  const trimmedName = name.trim();
  return `${cleanParent}${sep}${trimmedName}`;
}

export default function OnboardingPanel({ client, mode, onCompleted, onCancel }: OnboardingPanelProps) {
  const host = useHostBridge();
  const sessionExpired = useAppStore((s) => s.sessionExpired);
  const active = !sessionExpired && client.isActive();
  const writable = client.scope === "read_write" && active;
  const canPickDirectory = host.directoryPicker.supported;

  const context = useOnboardingContextQuery(client, active);
  const probeMutation = useProbeVaultMutation(client);
  const createMutation = useCreateVaultMutation(client);
  const attachMutation = useAttachVaultMutation(client);

  const [tab, setTab] = useState<OnboardingPath>("create");

  // Create form state
  const vaults = useVaultsQuery(client, active);
  const suggestedName = useMemo(() => {
    const taken = new Set(vaults.data?.map(v => v.name.toLowerCase()));
    let name = "my-qbase";
    for (let n = 2; taken.has(name); n++) name = `my-qbase-${n}`;
    return name;
  }, [vaults.data]);
  const [editedName, setVaultName] = useState<string>();
  const vaultName = editedName ?? suggestedName;
  const [customParentDir, setCustomParentDir] = useState<string | null>(null);
  const [layout, setLayout] = useState<VaultCreateLayout>("standard");
  const [createProbeState, setCreateProbe] = useState<{ path: string; result: VaultProbeResult } | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  // Attach form state
  const [selectedAttachPath, setSelectedAttachPath] = useState("");
  const [attachProbeState, setAttachProbeState] = useState<{ path: string; result: VaultProbeResult } | null>(null);
  const [confirmCodeRepo, setConfirmCodeRepo] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const probeSeqRef = useRef(0);

  const attachProbe =
    attachProbeState && attachProbeState.path === selectedAttachPath ? attachProbeState.result : null;

  const defaultRoot = context.data?.defaultRoot ?? "~/qbase";
  const effectiveParentDir = customParentDir ?? defaultRoot;
  const createPreviewPath = useMemo(
    () => joinDisplayPath(effectiveParentDir, vaultName),
    [effectiveParentDir, vaultName],
  );

  const unregisteredObsidian = useMemo(
    () => (context.data?.obsidianVaults ?? []).filter((v) => !v.registered),
    [context.data?.obsidianVaults],
  );

  const probePath = vaultName.trim() ? createPreviewPath : effectiveParentDir;
  const createProbe = createProbeState?.path === probePath ? createProbeState.result : null;
  const conflict = !vaultName.trim() ? null : createProbe?.alreadyRegistered
    ? "该目录已在知识库列表中，无需重复创建；请更换名称或直接从侧栏切换"
    : createProbe?.exists && createProbe.kind !== "empty_new"
      ? "目标目录已存在且不为空，请更换名称或切换至「接入已有文件夹」"
      : null;

  useEffect(() => {
    if (tab !== "create" || !context.data || !active) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void client.probeVault(probePath, controller.signal).then(result => {
        if (!controller.signal.aborted) setCreateProbe({ path: probePath, result });
      }).catch(() => {
        if (!controller.signal.aborted) setCreateProbe(null);
      });
    }, 150);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [tab, probePath, context.data, active, client]);

  const handlePickParentDir = async () => {
    try {
      const picked = await host.directoryPicker.pick();
      if (picked) {
        setCustomParentDir(picked);
        setCreateError(null);
      }
    } catch (err) {
      toast.error("打开目录选择器失败", { description: err instanceof Error ? err.message : String(err) });
    }
  };

  const runAttachProbe = async (targetPath: string) => {
    const seq = ++probeSeqRef.current;
    setSelectedAttachPath(targetPath);
    setConfirmCodeRepo(false);
    setAttachError(null);
    setAttachProbeState(null);
    try {
      const res = await probeMutation.mutateAsync(targetPath);
      if (probeSeqRef.current !== seq) return;
      setAttachProbeState({ path: targetPath, result: res });
    } catch (err) {
      if (probeSeqRef.current !== seq) return;
      setAttachError(err instanceof Error ? err.message : "无法探测所选目录");
    }
  };

  const handlePickAttachDir = async () => {
    try {
      const picked = await host.directoryPicker.pick();
      if (picked) {
        await runAttachProbe(picked);
      }
    } catch (err) {
      toast.error("打开目录选择器失败", { description: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCreateSubmit = async () => {
    setCreateError(null);
    if (conflict) return;
    const trimmed = vaultName.trim();
    if (!trimmed) {
      setCreateError("请输入知识库名称");
      return;
    }
    try {
      const result = await createMutation.mutateAsync({
        name: trimmed,
        ...(customParentDir ? { parentDir: customParentDir } : {}),
        layout,
      });
      toast.success("知识库已创建", { description: `已自动保存首个版本：${result.name}` });
      onCompleted(result);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "创建知识库失败");
    }
  };

  const handleAttachSubmit = async () => {
    setAttachError(null);
    if (!selectedAttachPath) {
      setAttachError("请先选择要接入的文件夹或 Obsidian 仓库");
      return;
    }
    if (attachProbe?.kind === "code_repo_warning" && !confirmCodeRepo) {
      setAttachError("请先勾选确认框，再继续初始化该代码仓库目录");
      return;
    }
    try {
      const result = await attachMutation.mutateAsync({
        path: selectedAttachPath,
        ...(confirmCodeRepo ? { confirmCodeRepo: true } : {}),
      });
      if (attachProbe?.alreadyRegistered) {
        onCompleted({ ...result, alreadyRegistered: true });
        return;
      }
      toast.success(result.mode === "attached" ? "已接入已有知识库" : "已完成无损接入", {
        description: result.name,
      });
      onCompleted(result);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "CODE_REPO_CONFIRM_REQUIRED") {
        await runAttachProbe(selectedAttachPath);
        setAttachError("检测到代码仓库特征文件，请先勾选下方二次确认框后再继续。");
      } else {
        setAttachError(err instanceof Error ? err.message : "接入知识库失败");
      }
    }
  };

  const isBusy = createMutation.isPending || attachMutation.isPending;

  return (
    <div className={mode === "welcome" ? "onboarding-welcome-inner" : "onboarding-dialog-inner"}>
      {mode === "welcome" && (
        <div className="onboarding-hero">
          <div className="vault-hero-mark" aria-hidden="true">
            <svg width="24" height="19" viewBox="3 5.5 18 14" fill="none">
              <rect x="3" y="5.5" width="11" height="3.3" rx="1.65" fill="currentColor" />
              <rect x="16" y="5.5" width="5" height="3.3" rx="1.65" fill="currentColor" opacity="0.52" />
              <rect x="6" y="10.8" width="15" height="3.3" rx="1.65" fill="currentColor" />
              <rect x="3" y="16.1" width="18" height="3.4" rx="1.7" fill="currentColor" />
            </svg>
          </div>
          <div>
            <h2 className="onboarding-title">开始使用 qbase 本地知识库</h2>
            <p className="muted-copy">
              新建一个独立本机知识库，或无损接入已有的 Markdown 文件夹与 Obsidian 仓库。
            </p>
          </div>
        </div>
      )}

      {!writable && (
        <div className="status-banner banner-warn" role="status">
          当前会话为只读模式，无法直接新建或接入知识库；请在终端运行 <code>qbase init</code> 或重启桌面端。
        </div>
      )}

      <div className="onboarding-mode-grid" role="group" aria-label="选择知识库方式">
        <button
          type="button"
          aria-pressed={tab === "create"}
          className={tab === "create" ? "onboarding-mode-card active" : "onboarding-mode-card"}
          onClick={() => setTab("create")}
        >
          <strong>新建知识库</strong>
          <span className="muted-copy">默认落盘在非云盘目录，一键建库并存好首个版本</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === "attach"}
          className={tab === "attach" ? "onboarding-mode-card active" : "onboarding-mode-card"}
          onClick={() => setTab("attach")}
        >
          <strong>接入已有文件夹 / Obsidian 库</strong>
          <span className="muted-copy">
            自动识别已有 qbase 或笔记目录，不改动既有内容
            {unregisteredObsidian.length > 0 ? ` · 发现 ${unregisteredObsidian.length} 个 Obsidian 库` : ""}
          </span>
        </button>
      </div>

      {tab === "create" ? (
        <div className="onboarding-form">
          <label className="field-group">
            <span className="field-label">知识库名称</span>
            <input
              type="text"
              className="text-input"
              value={vaultName}
              onBlur={() => setVaultName(vaultName.trim())}
              onChange={(e) => {
                setVaultName(e.target.value);
                setCreateError(null);
              }}
              placeholder="例如：my-qbase"
              disabled={!writable || isBusy}
            />
          </label>

          {/\s/.test(vaultName.trim()) && (
            <div className="action-row muted-copy">
              不建议目录名包含空格，推荐用短横线连接，便于命令行与外部工具引用
              <button type="button" className="mini-btn" disabled={!writable || isBusy}
                onClick={() => {
                  setVaultName(vaultName.trim().replace(/\s+/g, "-"));
                  setCreateError(null);
                }}>改为短横线</button>
            </div>
          )}

          <div className="field-group">
            <div className="field-label-row">
              <span className="field-label">保存位置</span>
              {canPickDirectory && (
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => void handlePickParentDir()}
                  disabled={!writable || isBusy}
                >
                  更改目录
                </button>
              )}
              {customParentDir && (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setCustomParentDir(null)}
                  disabled={isBusy}
                >
                  恢复默认目录
                </button>
              )}
            </div>
            <div className="path-preview-box">
              {context.isPending && !context.data && !customParentDir ? (
                <span className="muted-copy">正在读取默认目录…</span>
              ) : (
                <code>{createPreviewPath}</code>
              )}
            </div>
            {!canPickDirectory && (
              <p className="field-hint">
                浏览器模式默认创建在 <code>{defaultRoot}</code>（避开云盘同步区）；如需自定义任意路径，请使用桌面端或终端运行{" "}
                <code>qbase init</code>。
              </p>
            )}
          </div>

          {conflict && <div className="status-banner banner-warn" role="status">{conflict}</div>}
          {createProbe?.cloudSyncWarning && (
            <div className="status-banner banner-warn" role="status">
              {createProbe.cloudSyncWarning.message}
            </div>
          )}

          <div className="field-group">
            <span className="field-label">起步结构</span>
            <div className="layout-choice-grid">
              <label className={layout === "standard" ? "layout-choice active" : "layout-choice"}>
                <input
                  type="radio"
                  name="vault-layout"
                  checked={layout === "standard"}
                  onChange={() => setLayout("standard")}
                  disabled={!writable || isBusy}
                />
                <span>
                  <strong>标准推荐结构</strong>
                  <small className="muted-copy">
                    含 <code>daily/</code>、<code>projects/</code>、<code>wiki/</code> 与欢迎说明，开箱即用
                  </small>
                </span>
              </label>
              <label className={layout === "minimal" ? "layout-choice active" : "layout-choice"}>
                <input
                  type="radio"
                  name="vault-layout"
                  checked={layout === "minimal"}
                  onChange={() => setLayout("minimal")}
                  disabled={!writable || isBusy}
                />
                <span>
                  <strong>极简内核</strong>
                  <small className="muted-copy">
                    仅创建 <code>.qbase/</code>、<code>AGENTS.md</code> 与 <code>assets/blobs/</code>
                  </small>
                </span>
              </label>
            </div>
          </div>

          {createError && (
            <div className="status-banner banner-error" role="alert">
              {createError}
            </div>
          )}

          <div className="onboarding-actions">
            {onCancel && (
              <button type="button" className="mini-btn" onClick={onCancel} disabled={isBusy}>
                取消
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={!writable || isBusy || !vaultName.trim() || Boolean(conflict)}
              onClick={() => void handleCreateSubmit()}
            >
              {createMutation.isPending ? "正在创建…" : "创建知识库"}
            </button>
          </div>
        </div>
      ) : (
        <div className="onboarding-form">
          {unregisteredObsidian.length > 0 && (
            <div className="field-group">
              <span className="field-label">本机已发现的 Obsidian 仓库</span>
              <div className="obsidian-discover-list">
                {unregisteredObsidian.map((item) => {
                  const selected = selectedAttachPath === item.path;
                  return (
                    <button
                      key={item.path}
                      type="button"
                      className={selected ? "obsidian-discover-item active" : "obsidian-discover-item"}
                      disabled={!writable || isBusy}
                      onClick={() => void runAttachProbe(item.path)}
                    >
                      <span className="obsidian-discover-main">
                        <strong>{item.name}</strong>
                        <span className="pill-badge">{item.isQbase ? "已有 qbase" : "Obsidian 仓库"}</span>
                      </span>
                      <span className="obsidian-discover-path">{item.path}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="field-group">
            <div className="field-label-row">
              <span className="field-label">选择本地文件夹</span>
              {canPickDirectory && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={!writable || isBusy}
                  onClick={() => void handlePickAttachDir()}
                >
                  {selectedAttachPath ? "重新选择文件夹" : "选择其他文件夹"}
                </button>
              )}
            </div>

            {selectedAttachPath ? (
              <div className="path-preview-box">
                <code>{selectedAttachPath}</code>
              </div>
            ) : canPickDirectory ? (
              <p className="field-hint">点击上方「选择其他文件夹」打开系统原生目录选择窗。</p>
            ) : (
              <div className="browser-attach-hint">
                <p className="muted-copy">
                  浏览器模式支持一键接入上方已发现的 Obsidian 仓库；如需接入任意本地目录，请使用桌面端，或在目标文件夹内运行终端命令：
                </p>
                <div className="action-row">
                  <CopyCommandButton command="qbase init" idleLabel="复制 qbase init" />
                  <CopyCommandButton command="qbase vault register ." idleLabel="复制登记命令" />
                </div>
              </div>
            )}
          </div>

          {probeMutation.isPending && <p className="muted-copy">正在检查所选目录…</p>}

          {attachProbe && (
            <div
              className={
                attachProbe.kind === "code_repo_warning"
                  ? "probe-result-card probe-warn"
                  : attachProbe.kind === "existing_qbase"
                    ? "probe-result-card probe-ok"
                    : "probe-result-card"
              }
            >
              {attachProbe.alreadyRegistered ? (
                <strong>该知识库已在本地列表中，无需重复添加</strong>
              ) : attachProbe.kind === "existing_qbase" ? (
                <>
                  <strong>已是 qbase 知识库 · 零改动直接接入</strong>
                  <p className="muted-copy">检测到完整的 .qbase/config.yaml，将直接登记到本机列表，不会修改任何文件。</p>
                </>
              ) : attachProbe.kind === "code_repo_warning" ? (
                <>
                  <strong>检测到代码仓库特征</strong>
                  <p className="muted-copy">
                    该目录包含 <code>{(attachProbe.codeSignals ?? []).join(", ")}</code>，通常属于代码工程而非个人笔记库。若确需接入，将仅写入极简内核文件，不改动现有源码。
                  </p>
                  <label className="confirm-checkbox">
                    <input
                      type="checkbox"
                      checked={confirmCodeRepo}
                      onChange={(e) => {
                        setConfirmCodeRepo(e.target.checked);
                        setAttachError(null);
                      }}
                      disabled={isBusy}
                    />
                    <span>我已了解风险，确认将此目录接入为知识库</span>
                  </label>
                </>
              ) : (
                <>
                  <strong>{attachProbe.hasObsidian ? "已识别 Obsidian 仓库 · 无损接入" : "普通文件夹 · 无损接入"}</strong>
                  <p className="muted-copy">
                    将写入极简内核文件（<code>.qbase/</code>、<code>AGENTS.md</code>、<code>CLAUDE.md</code>、<code>.gitignore</code> 与{" "}
                    <code>assets/blobs/</code>），初始化本地版本管理（仅提交新增元数据，不强行提交既有笔记与附件）并绑定本机默认备份；不会删改现有笔记，也不会额外新建多余文件夹。
                  </p>
                </>
              )}
            </div>
          )}

          {attachProbe?.cloudSyncWarning && (
            <div className="status-banner banner-warn" role="status">
              {attachProbe.cloudSyncWarning.message}
            </div>
          )}

          {attachError && (
            <div className="status-banner banner-error" role="alert">
              {attachError}
            </div>
          )}

          <div className="onboarding-actions">
            {onCancel && (
              <button type="button" className="mini-btn" onClick={onCancel} disabled={isBusy}>
                取消
              </button>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={
                !writable ||
                isBusy ||
                !selectedAttachPath ||
                probeMutation.isPending ||
                !attachProbe ||
                (attachProbe.kind === "code_repo_warning" && !confirmCodeRepo)
              }
              onClick={() => void handleAttachSubmit()}
            >
              {attachMutation.isPending
                ? "正在接入…"
                : attachProbe?.alreadyRegistered
                  ? "切换到该知识库"
                  : attachProbe?.kind === "existing_qbase"
                    ? "直接接入"
                    : "初始化并接入"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
