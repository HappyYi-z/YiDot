import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { CORE_MIGRATIONS, DatabaseContext } from '@yidot/core';
import {
  parseDotId,
  parseDurableTaskToken,
  parseFenceEpoch,
  parseInputId,
  parseQueueDigest,
  parseRequestId,
  parseSchedulerLeaseToken,
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  YiDotError,
} from '@yidot/protocol';
import {
  DurableReconciler,
  GoalEngine,
  GoalStore,
  InputLedgerStore,
  QueueControlEngine,
  sha256Hex,
  type GoalState,
} from '../src/index.js';

type StepOp =
  | { readonly kind: 'submit'; readonly reqIdx: number; readonly payloadIdx: number }
  | { readonly kind: 'stale_queue_control'; readonly reqIdx: number }
  | { readonly kind: 'abort_stale_task'; readonly taskNum: number }
  | { readonly kind: 'reconcile' }
  | { readonly kind: 'goal_run' }
  | { readonly kind: 'goal_pause' }
  | { readonly kind: 'goal_resume' }
  | { readonly kind: 'goal_complete'; readonly withEvidence: boolean };

const StepOpArb: fc.Arbitrary<StepOp> = fc.oneof(
  fc.record({
    kind: fc.constant('submit' as const),
    reqIdx: fc.integer({ min: 0, max: 4 }),
    payloadIdx: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant('stale_queue_control' as const),
    reqIdx: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant('abort_stale_task' as const),
    taskNum: fc.integer({ min: 500_000, max: 500_005 }),
  }),
  fc.record({ kind: fc.constant('reconcile' as const) }),
  fc.record({ kind: fc.constant('goal_run' as const) }),
  fc.record({ kind: fc.constant('goal_pause' as const) }),
  fc.record({ kind: fc.constant('goal_resume' as const) }),
  fc.record({ kind: fc.constant('goal_complete' as const), withEvidence: fc.boolean() }),
);

describe('Suite 4: Fixed-seed fast-check property tests (N = 500 traces)', () => {
  it('matches Reference Oracle with 0 invariant violations across 500 randomized interleavings', async () => {
    const ledger = new InputLedgerStore();
    const queueControl = new QueueControlEngine(ledger);
    const reconciler = new DurableReconciler(ledger);
    const now = '2026-12-20T00:00:00.000Z';
    const fp = sha256Hex('prop-fp');

    await fc.assert(
      fc.asyncProperty(fc.array(StepOpArb, { minLength: 4, maxLength: 16 }), async (ops) => {
        const db = DatabaseContext.open({ path: ':memory:' });
        db.migrate(CORE_MIGRATIONS);

        const userId = parseUserId('u_prop');
        const dotId = parseDotId('d_prop');
        const wsId = parseWorkspaceId('w_prop');
        const sid = parseSessionId('s_prop');
        const epoch = parseFenceEpoch(1);

        db.prepareCached(
          `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
           VALUES (?, 'u', 'U', 'h', 'admin', 'active', '[]', ?, ?)`,
        ).run(userId, now, now);
        db.prepareCached(
          `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
           VALUES (?, ?, 'D', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
        ).run(dotId, userId, fp, now, now);
        db.prepareCached(
          `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
           VALUES (?, ?, ?, 'H', 'home-u', 'container', 1, 'completed', 0, ?, ?)`,
        ).run(wsId, userId, dotId, now, now);
        db.prepareCached(
          `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
           VALUES (?, ?, ?, 'S', 'durable', 'ready', ?, 1, ?, ?, ?)`,
        ).run(sid, wsId, userId, fp, epoch, now, now);

        const storage = new MemoryStorage();
        const harness = await Harness.open(
          storage,
          { models: createModels(), registry: createRegistry() },
          BACKGROUND_CONTEXT,
        );
        const conv = await harness.root(BACKGROUND_CONTEXT);

        const goalStore = new GoalStore(db);
        const goalEngine = new GoalEngine(goalStore);
        let goal = goalEngine.createGoal({
          ownerUserId: userId,
          workspaceId: wsId,
          sessionId: sid,
          objective: 'Prop Goal',
          criteria: ['ok'],
          frozenContextDigest: fp,
          budgetMaxRuns: 3,
        });

        // Reference Oracle state
        const oraclePayloads = new Map<string, { readonly content: string; readonly inputId: string }>();
        let oracleGoalState: GoalState = 'active';
        let oracleRunsUsed = 0;

        try {
          for (const op of ops) {
            switch (op.kind) {
              case 'submit': {
                const reqId = parseRequestId(`req_${op.reqIdx}`);
                const content = `payload_${op.payloadIdx}`;
                const prior = oraclePayloads.get(reqId);
                if (prior === undefined) {
                  const res = await ledger.admitAndSubmit({
                    mainDb: db,
                    conversation: conv,
                    sessionId: sid,
                    fenceEpoch: epoch,
                    submission: { requestId: reqId, content },
                  });
                  expect(res.deduplicated).toBe(false);
                  oraclePayloads.set(reqId, { content, inputId: res.receipt.inputId });
                } else if (prior.content === content) {
                  const res = await ledger.admitAndSubmit({
                    mainDb: db,
                    conversation: conv,
                    sessionId: sid,
                    fenceEpoch: epoch,
                    submission: { requestId: reqId, content },
                  });
                  expect(res.deduplicated).toBe(true);
                  expect(res.receipt.inputId).toBe(prior.inputId);
                } else {
                  let threwConflict = false;
                  try {
                    await ledger.admitAndSubmit({
                      mainDb: db,
                      conversation: conv,
                      sessionId: sid,
                      fenceEpoch: epoch,
                      submission: { requestId: reqId, content },
                    });
                  } catch (err) {
                    threwConflict = err instanceof YiDotError && err.code === 'INPUT_CONFLICT';
                  }
                  expect(threwConflict).toBe(true);
                }
                break;
              }
              case 'stale_queue_control': {
                const firstEntry = oraclePayloads.values().next().value;
                if (firstEntry === undefined) break;
                const qc = await queueControl.applyControl({
                  mainDb: db,
                  harness,
                  conversation: conv,
                  sessionId: sid,
                  fenceEpoch: epoch,
                  request: {
                    requestId: parseRequestId(`qc_stale_${op.reqIdx}`),
                    expectedQueueDigest: parseQueueDigest('f'.repeat(64)),
                    command: {
                      kind: 'cancel',
                      targetInputId: parseInputId(firstEntry.inputId),
                    },
                  },
                });
                expect(qc.state).toBe('rejected');
                break;
              }
              case 'abort_stale_task': {
                const qc = await queueControl.applyControl({
                  mainDb: db,
                  harness,
                  conversation: conv,
                  sessionId: sid,
                  fenceEpoch: epoch,
                  request: {
                    requestId: parseRequestId(`qc_abort_${op.taskNum}`),
                    expectedQueueDigest: parseQueueDigest('0'.repeat(64)),
                    command: {
                      kind: 'abort_task',
                      taskId: parseDurableTaskToken(op.taskNum),
                    },
                  },
                });
                expect(qc.state).toBe('rejected');
                break;
              }
              case 'reconcile': {
                const rec = await reconciler.reconcileBeforeActivate({
                  mainDb: db,
                  harness,
                  storage,
                  sessionId: sid,
                  fenceEpoch: epoch,
                });
                expect(rec.ok).toBe(true);
                break;
              }
              case 'goal_run': {
                if (oracleGoalState === 'active' && oracleRunsUsed < 3) {
                  goal = goalEngine.recordScheduledRun({
                    goalId: goal.goalId,
                    leaseToken: parseSchedulerLeaseToken('l_ok'),
                    verifyLease: () => true,
                  });
                  oracleRunsUsed += 1;
                  expect(goal.runsUsed).toBe(oracleRunsUsed);
                } else {
                  expect(() =>
                    goalEngine.recordScheduledRun({
                      goalId: goal.goalId,
                      leaseToken: parseSchedulerLeaseToken('l_ok'),
                      verifyLease: () => true,
                    }),
                  ).toThrow();
                  if (oracleGoalState === 'active' && oracleRunsUsed >= 3) {
                    oracleGoalState = 'failed';
                    goal = goalStore.getById(goal.goalId) ?? goal;
                  }
                }
                break;
              }
              case 'goal_pause': {
                if (oracleGoalState === 'active' || oracleGoalState === 'paused') {
                  goal = await goalEngine.pauseGoal({
                    goalId: goal.goalId,
                    expectedRevision: goal.revision,
                  });
                  oracleGoalState = 'paused';
                } else {
                  await expect(
                    goalEngine.pauseGoal({
                      goalId: goal.goalId,
                      expectedRevision: goal.revision,
                    }),
                  ).rejects.toThrow();
                }
                break;
              }
              case 'goal_resume': {
                if (oracleGoalState === 'paused') {
                  goal = goalEngine.resumeGoal({
                    goalId: goal.goalId,
                    expectedRevision: goal.revision,
                  });
                  oracleGoalState = 'active';
                } else {
                  expect(() =>
                    goalEngine.resumeGoal({
                      goalId: goal.goalId,
                      expectedRevision: goal.revision,
                    }),
                  ).toThrow();
                }
                break;
              }
              case 'goal_complete': {
                const isOpen = oracleGoalState === 'active' || oracleGoalState === 'paused';
                if (isOpen && op.withEvidence) {
                  goal = goalEngine.completeGoal({
                    goalId: goal.goalId,
                    expectedRevision: goal.revision,
                    evidence: [
                      {
                        kind: 'artifact_hash',
                        refId: 'out.bin',
                        digest: fp,
                        verifiedAt: now,
                      },
                    ],
                  });
                  oracleGoalState = 'completed';
                } else {
                  expect(() =>
                    goalEngine.completeGoal({
                      goalId: goal.goalId,
                      expectedRevision: goal.revision,
                      evidence: op.withEvidence
                        ? [{ kind: 'artifact_hash', refId: 'out.bin', digest: fp, verifiedAt: now }]
                        : [],
                    }),
                  ).toThrow();
                }
                break;
              }
            }
          }

          // Final Oracle consistency check
          expect(ledger.listBySession(db, sid)).toHaveLength(oraclePayloads.size);
          expect(goalStore.getById(goal.goalId)?.state).toBe(oracleGoalState);
        } finally {
          await harness.close(BACKGROUND_CONTEXT);
          db.close();
        }
      }),
      { numRuns: 500, seed: 20261220 },
    );
  }, 30_000);
});
