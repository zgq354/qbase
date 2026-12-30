import type { IntegrationClientStatus, SkillUpdate } from "@qbase/core/daemon-protocol";
import { installedSkillCompatible, fetchRemoteSkillReference, type RemoteSkillReference } from "../distribution/skill-files.js";

export type SkillUpdateReference = RemoteSkillReference & { checkedAt: string };

export type SkillUpdateCheckOptions = {
  channel?: string;
  now?: () => number;
  fetchReference?: () => Promise<RemoteSkillReference>;
};

// Single-slot memory of the last successful remote Skill reference. The reference is
// kept for the daemon's lifetime on purpose: falling back to the bundled copy that
// shipped with this binary would silently mark already-synced clients as `outdated`
// again. A failed refresh throws and leaves the retained reference untouched, so an
// offline daemon keeps comparing against the real published Skill.
export class SkillUpdateCheck {
  readonly channel: string;
  offline = false;
  private generation = 0;
  private localRevision = 0;

  get revision() { return this.localRevision; }
  changed() { this.localRevision++; }

  private reference: SkillUpdateReference | undefined;
  private readonly now: () => number;
  private readonly fetchReference: () => Promise<RemoteSkillReference>;

  constructor(options: SkillUpdateCheckOptions = {}) {
    this.channel = options.channel ?? "beta";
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
    this.offline = false;
    this.generation++;
    this.reference = {
      ...reference,
      checkedAt: new Date(this.now()).toISOString(),
    };
    return this.reference;
  }

  capture() {
    const generation = this.generation;
    return (reference: RemoteSkillReference) =>
      generation === this.generation ? this.remember(reference) : this.reference!;
  }

  /** One remote round trip; callers decide how a rejection surfaces. */
  async refresh(): Promise<SkillUpdateReference> {
    return this.capture()(await this.fetchReference());
  }
}

export async function describeSkillUpdate(items: IntegrationClientStatus[], ref: RemoteSkillReference | undefined, offline: boolean, channel: string): Promise<SkillUpdate> {
  const clients = await Promise.all(items.map(async (item): Promise<SkillUpdate["clients"][number]> => {
    const ownership = item.skillOwnership;
    const status = item.linkedExternal ? "linked"
      : ownership === "unavailable" ? "unavailable"
      : !item.skillInstalled ? "not_installed"
      : !await installedSkillCompatible(item.skillRequirements ?? []) ? "installed_skill_incompatible"
      : ownership === "local_changes" || ownership === "unmanaged" ? ownership
      : ref?.blocked ? "requires_cli_update"
      : offline || !ref ? "unavailable"
      : item.outdated ? "update_available" : "current";
    return { target: item.target, status, ...(item.installedVersion && { installedVersion: item.installedVersion }) };
  }));
  const outdatedClients = clients.filter(c => c.status === "update_available").map(c => c.target);
  const status = clients.some(c => c.status === "installed_skill_incompatible") ? "installed_skill_incompatible"
    : ref?.blocked ? "requires_cli_update"
    : offline || !ref ? "unavailable"
    : outdatedClients.length ? "update_available"
    : clients.some(c => ["local_changes", "unavailable", "unmanaged"].includes(c.status)) ? "unavailable" : "current";
  return {
    channel: ref?.channel ?? channel, latestVersion: ref?.version ?? null, status, outdatedClients, clients,
    ...(ref?.bundle && { minCliVersion: ref.bundle.min_cli_version }),
    ...(ref?.bundle?.summary && { summary: ref.bundle.summary }),
  };
}
