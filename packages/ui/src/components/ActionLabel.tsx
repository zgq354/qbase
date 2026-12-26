export type ActionLabelProps = {
  idle: string;
  pending: string;
  loading: boolean;
};

// Zero-width shift: both labels share one grid cell, so swapping 检查更新 → 检查中… never
// moves the surrounding buttons or the card edge.
export function ActionLabel({ idle, pending, loading }: ActionLabelProps) {
  return <span className="action-label">
    <span aria-hidden={loading || undefined}>{idle}</span>
    <span aria-hidden={!loading || undefined}>
      <span className={loading ? "btn-spinner" : "spinner-placeholder"} aria-hidden="true" />
      {pending}
    </span>
  </span>;
}
