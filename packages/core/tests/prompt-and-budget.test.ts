import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDotId, parseSessionId, YiDotError } from '@yidot/protocol';
import {
  RunContextSnapshotStore,
  assessContextBudget,
  buildCapabilityPreview,
  buildPromptPlan,
  computeConfigFingerprint,
} from '../src/prompt/index.js';

describe('L3 PromptPlanner, ContextBudget & RunContextSnapshotStore (INV-L3-01, INV-L3-02)', () => {
  it('builds deterministic PromptPlan, rejects duplicates & empty required blocks, and narrows subtask scope', () => {
    const blocks = [
      {
        id: 'platform.core',
        version: 1,
        scope: 'both' as const,
        owner: 'platform' as const,
        required: true,
        condition: 'always',
        text: 'Follow system invariants.',
      },
      {
        id: 'main.identity',
        version: 1,
        scope: 'main' as const,
        owner: 'dot' as const,
        required: true,
        condition: 'main_only',
        text: 'You are the main personal assistant.',
      },
      {
        id: 'subtask.narrow',
        version: 1,
        scope: 'subtask' as const,
        owner: 'platform' as const,
        required: false,
        condition: 'subtask_only',
        text: 'Complete the assigned subtask and return concise output.',
      },
    ];

    const mainPlan = buildPromptPlan({ targetScope: 'main', blocks });
    expect(mainPlan.blocks.map((b) => b.id)).toEqual(['platform.core', 'main.identity']);
    expect(mainPlan.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mainPlan.errors).toEqual([]);

    const subtaskPlan = buildPromptPlan({ targetScope: 'subtask', blocks });
    expect(subtaskPlan.blocks.map((b) => b.id)).toEqual(['platform.core', 'subtask.narrow']);
    expect(subtaskPlan.text).not.toContain('main personal assistant');

    // Duplicate block ID fails closed
    expect(() =>
      buildPromptPlan({
        targetScope: 'main',
        blocks: [blocks[0]!, blocks[0]!],
      }),
    ).toThrow(YiDotError);

    // Empty required block fails closed
    expect(() =>
      buildPromptPlan({
        targetScope: 'main',
        blocks: [{ ...blocks[0]!, text: '   ' }],
      }),
    ).toThrow(YiDotError);
  });

  it('assesses 4-state ContextBudget monotonically across random windows (property test)', () => {
    expect(assessContextBudget({ startupTokens: 100 }).status).toBe('unavailable');
    expect(assessContextBudget({ maxTokens: 200_000 }).status).toBe('unavailable');

    const ok = assessContextBudget({ startupTokens: 10_000, maxTokens: 200_000 });
    expect(ok.status).toBe('ok');
    expect(ok.warningThreshold).toBe(50_000);
    expect(ok.hardThreshold).toBe(80_000);

    const warn = assessContextBudget({ startupTokens: 50_000, maxTokens: 200_000 });
    expect(warn.status).toBe('warning');

    const hard = assessContextBudget({ startupTokens: 100_000, maxTokens: 200_000 });
    expect(hard.status).toBe('hard_exceeded');

    const rank = { unavailable: -1, ok: 0, warning: 1, hard_exceeded: 2 } as const;
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        (maxTokens, a, b) => {
          const low = Math.min(a, b);
          const high = Math.max(a, b);
          const rLow = assessContextBudget({ startupTokens: low, maxTokens });
          const rHigh = assessContextBudget({ startupTokens: high, maxTokens });
          return rank[rHigh.status] >= rank[rLow.status];
        },
      ),
      { seed: 42, numRuns: 300 },
    );
  });

  it('computes deterministic configFingerprint, keeps 500-entry bounded LRU snapshots, and classifies preview staleness', () => {
    const baseInput = {
      dotIdentityHash: 'a'.repeat(64),
      providerId: 'p-1',
      modelId: 'claude-test',
      skillManifestHash: 'b'.repeat(64),
      mcpManifestHash: 'c'.repeat(64),
      executionMode: 'container' as const,
      autoCompactEnabled: true,
    };
    const fp1 = computeConfigFingerprint(baseInput);
    const fp2 = computeConfigFingerprint({ ...baseInput, modelId: 'claude-other' });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).not.toBe(fp2);

    const store = new RunContextSnapshotStore(3);
    const s1 = parseSessionId('s-1');
    const s2 = parseSessionId('s-2');
    const s3 = parseSessionId('s-3');
    const s4 = parseSessionId('s-4');
    const dotId = parseDotId('d-1');

    // Empty snapshot -> 'none'
    expect(
      buildCapabilityPreview({
        sessionId: s1,
        dotId,
        dotIdentityHash: baseInput.dotIdentityHash,
        configFingerprint: fp1,
        promptHash: 'd'.repeat(64),
        skillManifestHash: baseInput.skillManifestHash,
        mcpManifestHash: baseInput.mcpManifestHash,
        estimatedStartupTokens: 500,
        latestSnapshot: store.getLatest(s1),
      }).freshness,
    ).toBe('none');

    store.record({
      sessionId: s1,
      dotId,
      dotIdentityHash: baseInput.dotIdentityHash,
      configFingerprint: fp1,
      promptHash: 'd'.repeat(64),
      skillManifestHash: baseInput.skillManifestHash,
      mcpManifestHash: baseInput.mcpManifestHash,
      estimatedStartupTokens: 500,
      recordedAt: '2026-12-20T00:00:00.000Z',
    });

    expect(
      buildCapabilityPreview({
        sessionId: s1,
        dotId,
        dotIdentityHash: baseInput.dotIdentityHash,
        configFingerprint: fp1,
        promptHash: 'd'.repeat(64),
        skillManifestHash: baseInput.skillManifestHash,
        mcpManifestHash: baseInput.mcpManifestHash,
        estimatedStartupTokens: 500,
        latestSnapshot: store.getLatest(s1),
      }).freshness,
    ).toBe('current');

    expect(
      buildCapabilityPreview({
        sessionId: s1,
        dotId,
        dotIdentityHash: 'e'.repeat(64),
        configFingerprint: fp2,
        promptHash: 'd'.repeat(64),
        skillManifestHash: baseInput.skillManifestHash,
        mcpManifestHash: baseInput.mcpManifestHash,
        estimatedStartupTokens: 500,
        latestSnapshot: store.getLatest(s1),
      }).freshness,
    ).toBe('stale_profile');

    expect(
      buildCapabilityPreview({
        sessionId: s1,
        dotId,
        dotIdentityHash: baseInput.dotIdentityHash,
        configFingerprint: fp2,
        promptHash: 'd'.repeat(64),
        skillManifestHash: baseInput.skillManifestHash,
        mcpManifestHash: baseInput.mcpManifestHash,
        estimatedStartupTokens: 500,
        latestSnapshot: store.getLatest(s1),
      }).freshness,
    ).toBe('stale_config');

    // LRU eviction at maxEntries = 3
    for (const sid of [s2, s3, s4]) {
      store.record({
        sessionId: sid,
        dotId,
        dotIdentityHash: baseInput.dotIdentityHash,
        configFingerprint: fp1,
        promptHash: 'd'.repeat(64),
        skillManifestHash: baseInput.skillManifestHash,
        mcpManifestHash: baseInput.mcpManifestHash,
        estimatedStartupTokens: 500,
        recordedAt: '2026-12-20T00:01:00.000Z',
      });
    }
    expect(store.size).toBe(3);
    expect(store.getLatest(s1)).toBeUndefined();
    expect(store.getLatest(s4)).toBeDefined();
  });
});
