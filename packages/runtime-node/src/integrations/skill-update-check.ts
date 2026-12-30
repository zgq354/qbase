import { fetchRemoteSkillReference, type RemoteSkillReference } from "../distribution/skill-files.js";

export type SkillUpdateReference = RemoteSkillReference & { checkedAt: string };

export type SkillUpdateCheckOptions = {
  now?: () => number;
  fetchReference?: () => Promise<RemoteSkillReference>;
};

// Single-slot memory of the last successful remote Skill reference. The reference is
// kept for the daemon's lifetime on purpose: falling back to the bundled copy that
// shipped with this binary would silently mark already-synced clients as `outdated`
// again. A failed refresh throws and leaves the retained reference untouched, so an
// offline daemon keeps comparing against the real published Skill.
export class SkillUpdateCheck {
  private reference: SkillUpdateReference | undefined;
  private readonly now: () => number;
  private readonly fetchReference: () => Promise<RemoteSkillReference>;

  constructor(options: SkillUpdateCheckOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.fetchReference = options.fetchReference ?? fetchRemoteSkillReference;
  }

  /** Last successful reference, or `undefined` when no check has ever succeeded. */
  current(): SkillUpdateReference | undefined {
    return this.reference;
  }

  /**
   * Adopt a reference that was just obtained elsewhere — installing the Skill fetches
   * the same manifest, and that copy is what actually landed on disk.
   */
  remember(reference: RemoteSkillReference): SkillUpdateReference {
    this.reference = {
      version: reference.version,
      ...(reference.bundle && { bundle: reference.bundle }),
      sha256: reference.sha256,
      checkedAt: new Date(this.now()).toISOString(),
    };
    return this.reference;
  }

  /** One remote round trip; callers decide how a rejection surfaces. */
  async refresh(): Promise<SkillUpdateReference> {
    return this.remember(await this.fetchReference());
  }
}
