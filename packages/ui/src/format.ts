export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "统计超限";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "尚未备份";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)} 天前`;
  return new Date(ts).toLocaleString();
}

export function compactPath(path: string, maxLen = 44): string {
  if (path.length <= maxLen) return path;
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const parts = path.split(sep).filter((p, idx) => idx === 0 || p.length > 0);
  if (parts.length <= 3) {
    return `${path.slice(0, 16)}…${path.slice(-22)}`;
  }
  const head = parts[0] === "" ? `${sep}${parts[1]}` : parts[0];
  const tail = parts.slice(-2).join(sep);
  const candidate = `${head}${sep}…${sep}${tail}`;
  if (candidate.length <= maxLen) return candidate;
  const last = parts[parts.length - 1] ?? "";
  return `${head}${sep}…${sep}${last}`;
}

export function computeAccumulationDays(
  firstSnapshotAt: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!firstSnapshotAt) return null;
  const first = new Date(firstSnapshotAt);
  if (Number.isNaN(first.getTime())) return null;
  const firstDayUtc = Date.UTC(first.getFullYear(), first.getMonth(), first.getDate());
  const nowDayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((nowDayUtc - firstDayUtc) / 86_400_000);
  return Math.max(1, diffDays + 1);
}
