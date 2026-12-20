import type { SessionId } from '@yidot/protocol';
import type {
  CapabilityPreview,
  CapabilityPreviewFreshness,
  CapabilityPreviewInput,
  RunContextSnapshot,
} from './types.js';

export const DEFAULT_MAX_SNAPSHOT_ENTRIES = 500;

/**
 * Bounded LRU store retaining sanitized RunContextSnapshot metadata only (zero prompt/secret text).
 */
export class RunContextSnapshotStore {
  private readonly maxEntries: number;
  private readonly entries = new Map<SessionId, RunContextSnapshot>();

  constructor(maxEntries = DEFAULT_MAX_SNAPSHOT_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  record(snapshot: RunContextSnapshot): void {
    const frozen = Object.freeze({ ...snapshot });
    if (this.entries.has(snapshot.sessionId)) {
      this.entries.delete(snapshot.sessionId);
    }
    this.entries.set(snapshot.sessionId, frozen);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  getLatest(sessionId: SessionId): RunContextSnapshot | undefined {
    const found = this.entries.get(sessionId);
    if (found === undefined) return undefined;
    // Refresh recency
    this.entries.delete(sessionId);
    this.entries.set(sessionId, found);
    return found;
  }

  listRecent(limit = 50): readonly RunContextSnapshot[] {
    const all = [...this.entries.values()].reverse();
    return all.slice(0, Math.max(0, limit));
  }
}

export function buildCapabilityPreview(input: CapabilityPreviewInput): CapabilityPreview {
  const latest = input.latestSnapshot;
  let freshness: CapabilityPreviewFreshness;
  if (latest === undefined) {
    freshness = 'none';
  } else if (latest.dotIdentityHash !== input.dotIdentityHash) {
    freshness = 'stale_profile';
  } else if (latest.configFingerprint !== input.configFingerprint) {
    freshness = 'stale_config';
  } else {
    freshness = 'current';
  }

  return Object.freeze({
    sessionId: input.sessionId,
    dotId: input.dotId,
    freshness,
    expectedDotIdentityHash: input.dotIdentityHash,
    expectedConfigFingerprint: input.configFingerprint,
    promptHash: input.promptHash,
    skillManifestHash: input.skillManifestHash,
    mcpManifestHash: input.mcpManifestHash,
    estimatedStartupTokens: input.estimatedStartupTokens,
    lastRunAt: latest?.recordedAt ?? null,
  });
}
