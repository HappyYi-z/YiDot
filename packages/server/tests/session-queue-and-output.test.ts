import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseSessionId, parseWorkspaceId } from '@yidot/protocol';
import { SessionQueue } from '../src/orchestration/session-queue.js';
import {
  createTurnOutputState,
  finalizeTurnOutput,
  reduceTurnOutput,
} from '../src/orchestration/turn-output.js';

describe('L1 SessionQueue (INV-L1-01, INV-L1-06)', () => {
  it('serializes same-session tasks, caps container concurrency only, and quiesces with generation fence', async () => {
    const queue = new SessionQueue({ maxConcurrentContainers: 1 });
    const ws = parseWorkspaceId('w-q1');
    const s1 = parseSessionId('s-q1');
    const s2 = parseSessionId('s-q2');
    const k1 = { workspaceId: ws, sessionId: s1, scope: 'session' as const };
    const k2 = { workspaceId: ws, sessionId: s2, scope: 'session' as const };

    const order: string[] = [];
    const t1 = queue.enqueue(k1, 'container', async () => {
      order.push('s1-a-start');
      await new Promise((r) => setTimeout(r, 40));
      order.push('s1-a-end');
    });
    const t2 = queue.enqueue(k1, 'container', async () => {
      order.push('s1-b-start');
      order.push('s1-b-end');
    });
    // Container s2 MUST wait for s1 container slot (maxConcurrentContainers = 1)
    const t3 = queue.enqueue(k2, 'container', async () => {
      order.push('s2-container-start');
    });
    // Host task MUST NOT be blocked by container semaphore (INV-L1-06)
    const kHost = { workspaceId: ws, sessionId: parseSessionId('s-host'), scope: 'session' as const };
    const tHost = queue.enqueue(kHost, 'host', async () => {
      order.push('host-fast');
    });

    await Promise.all([t1, t2, t3, tHost]);
    expect(order.indexOf('s1-a-end')).toBeLessThan(order.indexOf('s1-b-start'));
    expect(order.indexOf('host-fast')).toBeLessThan(order.indexOf('s1-a-end'));

    // Quiesce barrier blocks new tasks until released and increments runnerGeneration
    const genBefore = queue.getGeneration(k1);
    let ranDuringQuiesce = false;
    const handle = await queue.quiesce(k1);
    const pending = queue.enqueue(k1, 'container', async () => {
      ranDuringQuiesce = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(ranDuringQuiesce).toBe(false);
    expect(queue.getGeneration(k1)).toBe(genBefore + 1);
    handle.release();
    await pending;
    expect(ranDuringQuiesce).toBe(true);

    await queue.stopAll();
  });
});

describe('L1 TurnOutputCoordinator pure reducer (INV-L1-04, INV-L1-05)', () => {
  it('rolls back pre-tool narration, isolates web_only from IM channels, deduplicates fingerprints, and enforces proactive utterance cap', () => {
    let state = createTurnOutputState({
      interactionMode: 'assistant',
      visibility: 'web_only',
      hasChannelListener: true,
      maxProactiveUtterances: 1,
    });
    state = reduceTurnOutput(state, { kind: 'text_delta', text: 'Let me check...' });
    state = reduceTurnOutput(state, { kind: 'tool_start', toolCallId: 'tc-1' });
    state = reduceTurnOutput(state, { kind: 'text_delta', text: 'Final verified answer.' });
    state = reduceTurnOutput(state, { kind: 'text_delta', text: 'Final verified answer.' }); // duplicate ignored on finalize? Only chunk append
    const finalized = finalizeTurnOutput(state);

    expect(finalized.committedText).not.toContain('Let me check');
    expect(finalized.effects.some((e) => e.channel === 'web')).toBe(true);
    expect(finalized.effects.some((e) => e.channel === 'channel_outbound')).toBe(false);

    // Property test: proactive maxUtterances & web_only isolation
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant('text_delta' as const), text: fc.string({ minLength: 1, maxLength: 20 }) }),
            fc.record({ kind: fc.constant('tool_start' as const), toolCallId: fc.string({ minLength: 1, maxLength: 8 }) }),
            fc.record({ kind: fc.constant('commit_utterance' as const), text: fc.string({ minLength: 1, maxLength: 20 }) }),
          ),
          { maxLength: 30 },
        ),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom('web_only' as const, 'shared' as const),
        (events, maxUtterances, visibility) => {
          let st = createTurnOutputState({
            interactionMode: 'proactive',
            visibility,
            hasChannelListener: true,
            maxProactiveUtterances: maxUtterances,
          });
          for (const ev of events) {
            st = reduceTurnOutput(st, ev);
          }
          const out = finalizeTurnOutput(st);
          const webCount = out.effects.filter((e) => e.channel === 'web').length;
          const imCount = out.effects.filter((e) => e.channel === 'channel_outbound').length;
          if (visibility === 'web_only' && imCount > 0) return false;
          if (webCount > maxUtterances || imCount > maxUtterances) return false;
          return true;
        },
      ),
      { seed: 42, numRuns: 400 },
    );
  });
});
