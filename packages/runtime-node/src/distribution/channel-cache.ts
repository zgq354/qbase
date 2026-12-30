export const PASSIVE_UPDATE_CHECK_TTL_MS = 7_200_000;
export const PASSIVE_UPDATE_FAILURE_BACKOFF_MS = 900_000;

type Slot<T> = {
  report: T | null;
  checkedAt: number | null;
  failureAt?: number;
  partial?: boolean;
  pending?: Promise<T>;
};

export class ChannelCache<T> {
  private slots = new Map<string, Slot<T>>();

  constructor(
    private now: () => number = Date.now,
    private incomplete: (report: T) => boolean = () => false,
  ) {}

  async read(channel: string, load: () => Promise<T>, mode: "disabled" | "force" | "normal") {
    const slot: Slot<T> = this.slots.get(channel) ?? { report: null, checkedAt: null };
    this.slots.set(channel, slot);
    const cached = { report: slot.report, checkedAt: slot.checkedAt };
    if (mode === "disabled") return { ...cached, status: "disabled" as const, report: null };
    if (mode === "normal" && !slot.pending) {
      if (slot.failureAt !== undefined && this.now() - slot.failureAt < PASSIVE_UPDATE_FAILURE_BACKOFF_MS)
        return { ...cached, status: "backoff" as const };
      if (slot.checkedAt !== null && this.now() - slot.checkedAt <
          (slot.partial ? PASSIVE_UPDATE_FAILURE_BACKOFF_MS : PASSIVE_UPDATE_CHECK_TTL_MS))
        return { ...cached, status: "cached" as const };
    }
    const task = slot.pending ??= load();
    try {
      slot.report = await task;
      slot.partial = this.incomplete(slot.report);
      slot.checkedAt = this.now();
      delete slot.failureAt;
      return { status: "checked" as const, report: slot.report, checkedAt: slot.checkedAt };
    } catch {
      slot.failureAt = this.now();
      return { ...cached, status: "error" as const };
    } finally {
      if (slot.pending === task) delete slot.pending;
    }
  }
}
