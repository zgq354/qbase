export type StableCopyLabelProps = {
  copied: boolean;
  idleLabel: string;
  copiedLabel?: string;
};

export function StableCopyLabel({ copied, idleLabel, copiedLabel = "已复制" }: StableCopyLabelProps) {
  return (
    <span className="copy-label-stack">
      <span className={copied ? "copy-label is-hidden" : "copy-label"} aria-hidden={copied || undefined}>
        {idleLabel}
      </span>
      <span
        className={copied ? "copy-label is-copied" : "copy-label is-hidden"}
        aria-hidden={!copied || undefined}
      >
        {copiedLabel}
      </span>
    </span>
  );
}
