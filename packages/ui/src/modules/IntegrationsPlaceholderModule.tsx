export type IntegrationsPlaceholderProps = {
  vaultName: string;
  showHeader?: boolean;
};

export default function IntegrationsPlaceholderModule({ showHeader = true }: IntegrationsPlaceholderProps) {
  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>应用接入</h1>
        </div>
      )}

      <section className="card empty-card">
        <h2>AI 助手与外部工具接入</h2>
        <p className="muted-copy">
          图形化状态检测与一键配置即将上线，将覆盖命令行工具、Agent Skill 安装更新以及 Codex、Claude Code、WorkBuddy 与 Obsidian 接入指引。
        </p>
        <p className="muted-copy">
          当前可先在终端运行 <code>qbase skill install</code> 为已安装的 AI 助手客户端配置本库技能。
        </p>
      </section>
    </div>
  );
}
