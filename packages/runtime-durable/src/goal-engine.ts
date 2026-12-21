import {
  YiDotError,
  type GoalId,
  type SchedulerLeaseToken,
  type UserId,
} from '@yidot/protocol';
import { GoalStore, type CreateGoalParams } from './goal-store.js';
import {
  GoalEvidenceSchema,
  type GoalEvidence,
  type GoalRecord,
  type GoalState,
} from './types.js';

export const DEFAULT_GOAL_STOP_TIMEOUT_MS = 5_000;

const TERMINAL_GOAL_STATES: ReadonlySet<GoalState> = new Set([
  'completed',
  'cancelled',
  'failed',
]);

export interface GoalEngineOptions {
  /** Synchronous wait budget for stopping an active Run before returning 409 GOAL_STOP_PENDING (P3-A: 5,000 ms). */
  readonly defaultStopTimeoutMs?: number;
}

/**
 * Long-horizon Goal state machine (INV-L5-04, INV-L5-07):
 * - Counts only runs crossing a verified Scheduler Lease boundary.
 * - Persists `paused` / `cancelled` fence BEFORE aborting active Runs; timeout returns `409 GOAL_STOP_PENDING` while retaining the persisted fence.
 * - Requires verified artifact/receipt evidence before transitioning to `completed`.
 * - Terminal states (`completed`, `cancelled`, `failed`) cannot be reopened.
 */
export class GoalEngine {
  private readonly store: GoalStore;
  private readonly defaultStopTimeoutMs: number;

  constructor(store: GoalStore, options: GoalEngineOptions = {}) {
    this.store = store;
    this.defaultStopTimeoutMs = Math.max(
      10,
      options.defaultStopTimeoutMs ?? DEFAULT_GOAL_STOP_TIMEOUT_MS,
    );
  }

  createGoal(params: CreateGoalParams): GoalRecord {
    return this.store.create(params);
  }

  listGoals(ownerUserId: UserId): readonly GoalRecord[] {
    return this.store.listByOwner(ownerUserId);
  }

  recordScheduledRun(input: {
    readonly goalId: GoalId;
    readonly leaseToken: SchedulerLeaseToken;
    readonly verifyLease: (goalId: GoalId, token: SchedulerLeaseToken) => boolean;
  }): GoalRecord {
    if (!input.verifyLease(input.goalId, input.leaseToken)) {
      throw new YiDotError(
        'GOAL_LEASE_REQUIRED',
        `Goal ${input.goalId} requires an active Scheduler Lease to execute`,
        409,
        { goalId: input.goalId },
      );
    }
    return this.store.incrementRunsUsed(input.goalId);
  }

  async pauseGoal(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
    readonly stopActiveRun?: () => Promise<void>;
    readonly stopTimeoutMs?: number;
  }): Promise<GoalRecord> {
    const current = this.requireGoal(input.goalId);
    this.assertNotTerminal(current);

    // INV-L5-07: Persist execution fence BEFORE attempting to stop active Run.
    const fenced = this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: input.expectedRevision,
      nextState: 'paused',
    });

    if (input.stopActiveRun !== undefined) {
      await this.awaitStopWithinBudget(
        input.goalId,
        input.stopActiveRun,
        input.stopTimeoutMs ?? this.defaultStopTimeoutMs,
      );
    }
    return fenced;
  }

  async cancelGoal(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
    readonly stopActiveRun?: () => Promise<void>;
    readonly stopTimeoutMs?: number;
  }): Promise<GoalRecord> {
    const current = this.requireGoal(input.goalId);
    this.assertNotTerminal(current);

    // INV-L5-07: First persist `paused` execution fence so no new Run starts while stopping.
    const paused = this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: input.expectedRevision,
      nextState: 'paused',
    });

    if (input.stopActiveRun !== undefined) {
      await this.awaitStopWithinBudget(
        input.goalId,
        input.stopActiveRun,
        input.stopTimeoutMs ?? this.defaultStopTimeoutMs,
      );
    }

    return this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: paused.revision,
      nextState: 'cancelled',
    });
  }

  resumeGoal(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
  }): GoalRecord {
    const current = this.requireGoal(input.goalId);
    this.assertNotTerminal(current);
    if (current.state !== 'paused') {
      throw new YiDotError(
        'REVISION_CONFLICT',
        `Goal ${input.goalId} can only resume from 'paused', got '${current.state}'`,
        409,
      );
    }
    return this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: input.expectedRevision,
      nextState: 'active',
    });
  }

  completeGoal(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
    readonly evidence: readonly GoalEvidence[];
  }): GoalRecord {
    const current = this.requireGoal(input.goalId);
    this.assertNotTerminal(current);

    if (input.evidence.length === 0) {
      throw new YiDotError(
        'GOAL_EVIDENCE_REQUIRED',
        `Goal ${input.goalId} cannot complete without verified artifact hash or approval receipt evidence`,
        400,
        { goalId: input.goalId },
      );
    }
    const validatedEvidence = input.evidence.map((e) => GoalEvidenceSchema.parse(e));

    return this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: input.expectedRevision,
      nextState: 'completed',
      evidence: validatedEvidence,
    });
  }

  failGoal(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
  }): GoalRecord {
    const current = this.requireGoal(input.goalId);
    this.assertNotTerminal(current);
    return this.store.compareAndSwapState({
      goalId: input.goalId,
      expectedRevision: input.expectedRevision,
      nextState: 'failed',
    });
  }

  private requireGoal(goalId: GoalId): GoalRecord {
    const goal = this.store.getById(goalId);
    if (goal === undefined) {
      throw new YiDotError('NOT_FOUND', `Goal ${goalId} not found`, 404);
    }
    return goal;
  }

  private assertNotTerminal(goal: GoalRecord): void {
    if (TERMINAL_GOAL_STATES.has(goal.state)) {
      throw new YiDotError(
        'REVISION_CONFLICT',
        `Goal ${goal.goalId} is already in terminal state '${goal.state}' and cannot transition`,
        409,
        { goalId: goal.goalId, state: goal.state },
      );
    }
  }

  private async awaitStopWithinBudget(
    goalId: GoalId,
    stopActiveRun: () => Promise<void>,
    timeoutMs: number,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const stopPromise = stopActiveRun()
      .then((): 'stopped' => 'stopped')
      .catch((): 'failed' => 'failed');

    const winner = await Promise.race([stopPromise, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);

    if (winner !== 'stopped') {
      throw new YiDotError(
        'GOAL_STOP_PENDING',
        `Goal ${goalId} persisted pause fence, but active run did not stop within ${timeoutMs}ms`,
        409,
        { goalId, timeoutMs },
      );
    }
  }
}
