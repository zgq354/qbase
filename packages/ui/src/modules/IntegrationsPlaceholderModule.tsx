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
        <h2>即将接入（D4b）</h2>
        <p className="muted-copy">
          将提供命令行工具状态检测、Agent Skill 一键安装与更新，以及 Codex、Claude Code、WorkBuddy、Obsidian 接入指引。
        </p>
      </section>
    </div>
  );
}
