import { afterEach, describe, expect, it } from 'vitest';
import {
  parseGrantId,
  parseRunId,
  parseSchedulerLeaseToken,
  RuntimeEventSchema,
} from '@yidot/protocol';
import {
  GoalEngine,
  GoalStore,
  HandoffService,
  MeteredModelTransport,
  projectAgentEventToRuntimeEvents,
  type ModelTelemetryRecord,
} from '../src/index.js';
import { createSeededDurableEnv, sha256Hex, type SeededDurableEnv } from './helpers/fixtures.js';

describe('L5 MeteredModelTransport, EventProjector, GoalEngine & HandoffService', () => {
  const envs: SeededDurableEnv[] = [];

  function makeEnv(): SeededDurableEnv {
    const env = createSeededDurableEnv();
    envs.push(env);
    return env;
  }

  afterEach(() => {
    while (envs.length > 0) {
      envs.pop()?.cleanup();
    }
  });

  it('enforces pre-dispatch auth, maxRetries=0, transport timeout, queue-vs-provider latency split, and honest unpriced usage', async () => {
    const telemetry: ModelTelemetryRecord[] = [];
    let providerCalls = 0;
    let observedMaxRetries: number | undefined;

    const transport = new MeteredModelTransport({
      defaultTimeoutMs: 60,
      onTelemetry: (rec) => telemetry.push(rec),
    });

    // 1. Pre-dispatch auth failure consumes 0 provider calls (INV-L4-04)
    await expect(
      transport.dispatch({
        sessionId: makeEnv().createSession(),
        runId: parseRunId('run_1'),
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        enqueuedAtMs: Date.now() - 15,
        authorizeDispatch: () => Promise.reject(new Error('host revoked')),
        invoke: () => {
          providerCalls += 1;
          return Promise.resolve({
            text: 'should not run',
            inputTokens: 10,
            outputTokens: 5,
            reportedCostUsd: null,
          });
        },
      }),
    ).rejects.toThrow(/host revoked/i);
    expect(providerCalls).toBe(0);

    // 2. Successful dispatch separates queueWaitMs vs providerLatencyMs and marks null cost as 'unpriced'
    const env2 = makeEnv();
    const sid = env2.createSession();
    const res = await transport.dispatch({
      sessionId: sid,
      runId: parseRunId('run_2'),
      providerId: 'openai',
      modelId: 'gpt-5',
      enqueuedAtMs: Date.now() - 25,
      authorizeDispatch: () => Promise.resolve(),
      invoke: async (opts) => {
        providerCalls += 1;
        observedMaxRetries = opts.maxRetries;
        await new Promise((r) => setTimeout(r, 12));
        return {
          text: 'hello',
          inputTokens: 100,
          outputTokens: 40,
          reportedCostUsd: null,
        };
      },
    });
    expect(providerCalls).toBe(1);
    expect(observedMaxRetries).toBe(0);
    expect(res.pricingStatus).toBe('unpriced');
    expect(res.costUsd).toBeNull();
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]?.queueWaitMs).toBeGreaterThanOrEqual(15);
    expect(telemetry[0]?.providerLatencyMs).toBeGreaterThanOrEqual(8);
    expect(telemetry[0]?.pricingStatus).toBe('unpriced');

    // 3. Transport timeout aborts hanging stream via AbortSignal
    let signalAborted = false;
    await expect(
      transport.dispatch({
        sessionId: sid,
        runId: parseRunId('run_3'),
        providerId: 'openai',
        modelId: 'gpt-5',
        enqueuedAtMs: Date.now(),
        timeoutMs: 40,
        authorizeDispatch: () => Promise.resolve(),
        invoke: (opts) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              signalAborted = true;
              reject(new Error('stream aborted on timeout'));
            });
          }),
      }),
    ).rejects.toThrow(/timeout|aborted/i);
    expect(signalAborted).toBe(true);
  });

  it('projects Pi Durable agent events into schema-valid @yidot/protocol RuntimeEvents', () => {
    const sid = makeEnv().createSession();

    const textEvts = projectAgentEventToRuntimeEvents(sid, {
      type: 'text_delta',
      delta: 'chunk-1',
    });
    expect(textEvts).toHaveLength(1);
    expect(RuntimeEventSchema.parse(textEvts[0])).toEqual({
      type: 'text_delta',
      sessionId: sid,
      delta: 'chunk-1',
    });

    const toolEvts = projectAgentEventToRuntimeEvents(sid, {
      type: 'tool_end',
      toolName: 'search',
      toolCallId: 'call_1',
      isError: false,
      resultSummary: '3 hits',
    });
    expect(RuntimeEventSchema.parse(toolEvts[0])).toMatchObject({
      type: 'tool_end',
      sessionId: sid,
      toolName: 'search',
      isError: false,
    });
  });

  it('enforces Goal budget caps, fence-before-stop 409 GOAL_STOP_PENDING, hard evidence check, and terminal immutability (INV-L5-07)', async () => {
    const env = makeEnv();
    const sid = env.createSession();
    const store = new GoalStore(env.mainDb);
    const engine = new GoalEngine(store, { defaultStopTimeoutMs: 50 });

    const goal = engine.createGoal({
      ownerUserId: env.userId,
      workspaceId: env.workspaceId,
      sessionId: sid,
      objective: 'Deliver verified release',
      criteria: ['all tests green'],
      frozenContextDigest: sha256Hex('frozen-ctx'),
      budgetMaxRuns: 2,
    });
    expect(goal.state).toBe('active');
    expect(goal.runsUsed).toBe(0);

    // Budget accounting (only counts real scheduler-leased runs)
    const afterRun1 = engine.recordScheduledRun({
      goalId: goal.goalId,
      leaseToken: parseSchedulerLeaseToken('lease_1'),
      verifyLease: () => true,
    });
    expect(afterRun1.runsUsed).toBe(1);

    // Pause persists fence BEFORE stopping active run; slow stop returns 409 GOAL_STOP_PENDING while staying paused
    await expect(
      engine.pauseGoal({
        goalId: goal.goalId,
        expectedRevision: afterRun1.revision,
        stopActiveRun: () => new Promise((r) => setTimeout(r, 200)),
      }),
    ).rejects.toMatchObject({ code: 'GOAL_STOP_PENDING', httpStatus: 409 });

    const persistedPaused = store.getById(goal.goalId);
    expect(persistedPaused?.state).toBe('paused');

    // Cannot run while paused
    expect(() =>
      engine.recordScheduledRun({
        goalId: goal.goalId,
        leaseToken: parseSchedulerLeaseToken('lease_2'),
        verifyLease: () => true,
      }),
    ).toThrow(/paused/i);

    // Cannot complete without real artifact/receipt evidence (INV-L5-07)
    expect(() =>
      engine.completeGoal({
        goalId: goal.goalId,
        expectedRevision: persistedPaused!.revision,
        evidence: [],
      }),
    ).toThrow(/evidence/i);

    // Complete with verified artifact evidence succeeds and freezes terminal state
    const completed = engine.completeGoal({
      goalId: goal.goalId,
      expectedRevision: persistedPaused!.revision,
      evidence: [
        {
          kind: 'artifact_hash',
          refId: 'dist/bundle.js',
          digest: sha256Hex('artifact-bytes'),
          verifiedAt: '2026-12-20T01:00:00.000Z',
        },
      ],
    });
    expect(completed.state).toBe('completed');

    // Reopening terminal goal rejected
    expect(() =>
      engine.resumeGoal({
        goalId: goal.goalId,
        expectedRevision: completed.revision,
      }),
    ).toThrow(/terminal/i);
  });

  it('creates Handoff with active Grant check, rejects revoked Grant, and preserves immutable origin after Room deletion', () => {
    const env = makeEnv();
    const sid = env.createSession({ originKind: 'room_handoff', originId: 'room_1' });
    const now = '2026-12-20T00:00:00.000Z';

    // Seed Room + active Grant + revoked Grant
    env.mainDb
      .prepareCached(
        `INSERT INTO rooms(id, owner_user_id, workspace_id, name, description, revision, created_at, updated_at)
         VALUES ('room_1', ?, ?, 'Design Room', '', 1, ?, ?)`,
      )
      .run(env.userId, env.workspaceId, now, now);

    const activeGrant = parseGrantId('grant_active');
    const revokedGrant = parseGrantId('grant_revoked');
    env.mainDb
      .prepareCached(
        `INSERT INTO grants(id, owner_user_id, scope_kind, scope_id, allowed_tools_json, max_calls, calls_used, revision, expires_at, revoked_at, created_at)
         VALUES (?, ?, 'handoff', 'room_1', '["read"]', 5, 0, 1, '2099-01-01T00:00:00.000Z', NULL, ?),
                (?, ?, 'handoff', 'room_1', '["read"]', 5, 0, 1, '2099-01-01T00:00:00.000Z', ?, ?)`,
      )
      .run(activeGrant, env.userId, now, revokedGrant, env.userId, now, now);

    const service = new HandoffService(env.mainDb);

    // Revoked grant rejected
    expect(() =>
      service.createHandoff({
        ownerUserId: env.userId,
        originKind: 'room',
        originId: 'room_1',
        targetDotId: env.dotId,
        sessionId: sid,
        grantId: revokedGrant,
      }),
    ).toThrow(/grant/i);

    const handoff = service.createHandoff({
      ownerUserId: env.userId,
      originKind: 'room',
      originId: 'room_1',
      targetDotId: env.dotId,
      sessionId: sid,
      grantId: activeGrant,
    });
    expect(handoff.state).toBe('pending');
    expect(handoff.originKind).toBe('room');
    expect(handoff.originId).toBe('room_1');

    // Delete originating Room -> Handoff retains immutable originKind/originId (never becomes unrestricted private chat)
    env.mainDb.prepareCached(`DELETE FROM rooms WHERE id = 'room_1'`).run();
    const afterDelete = service.getById(handoff.handoffId);
    expect(afterDelete?.originKind).toBe('room');
    expect(afterDelete?.originId).toBe('room_1');

    const running = service.transitionState({
      handoffId: handoff.handoffId,
      expectedRevision: handoff.revision,
      nextState: 'running',
    });
    expect(running.state).toBe('running');
  });
});
