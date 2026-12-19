export type AssetsPlaceholderProps = {
  vaultName: string;
  showHeader?: boolean;
};

export default function AssetsPlaceholderModule({ showHeader = true }: AssetsPlaceholderProps) {
  return (
    <div className="module-stack">
      {showHeader && (
        <div className="module-head">
          <h1>素材库</h1>
        </div>
      )}

      <section className="card empty-card">
        <h2>即将接入（D4c）</h2>
        <p className="muted-copy">
          将支持拖入入库、素材检索与引用反查、一键复制引用链接，以及内置图片 / PDF / 音视频通用预览器。
        </p>
      </section>
    </div>
  );
}
