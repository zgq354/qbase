import { fetchRemoteSkillReference, type RemoteSkillReference } from "../distribution/skill-files.js";

export const SKILL_UPDATE_CHECK_TTL_MS = 10 * 60 * 1000;

export type SkillUpdateReference = RemoteSkillReference & { checkedAt: string };

export type SkillUpdateCheckOptions = {
  now?: () => number;
  ttlMs?: number;
  fetchReference?: () => Promise<RemoteSkillReference>;
};

// Bounded single-entry cache of the last successful remote Skill reference.
// A failed refresh throws and leaves the previous entry untouched, so an offline
// daemon keeps serving plain status requests from local state.
export class SkillUpdateCheck {
  private cache: (RemoteSkillReference & { checkedAt: string; expiresAt: number }) | undefined;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly fetchReference: () => Promise<RemoteSkillReference>;

  constructor(options: SkillUpdateCheckOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? SKILL_UPDATE_CHECK_TTL_MS;
    this.fetchReference = options.fetchReference ?? fetchRemoteSkillReference;
  }

  /** Non-expired cached reference, or `undefined` when probes must use the bundled Skill. */
  cached(): SkillUpdateReference | undefined {
    const entry = this.cache;
    if (!entry || entry.expiresAt <= this.now()) return undefined;
    return { version: entry.version, sha256: entry.sha256, checkedAt: entry.checkedAt };
  }

  /** One remote round trip; callers decide how a rejection surfaces. */
  async refresh(): Promise<SkillUpdateReference> {
    const reference = await this.fetchReference();
    const now = this.now();
    const checkedAt = new Date(now).toISOString();
    this.cache = { version: reference.version, sha256: reference.sha256, checkedAt, expiresAt: now + this.ttlMs };
    return { version: reference.version, sha256: reference.sha256, checkedAt };
  }
}
