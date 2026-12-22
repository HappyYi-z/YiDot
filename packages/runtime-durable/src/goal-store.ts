import crypto from 'node:crypto';
import { z } from 'zod';
import type { DatabaseContext } from '@yidot/core';
import {
  GoalIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  type GoalId,
  type SessionId,
  type Sha256Hex,
  type UserId,
  type WorkspaceId,
} from '@yidot/protocol';
import {
  GoalEvidenceSchema,
  GoalRowSchema,
  type GoalEvidence,
  type GoalRecord,
  type GoalRow,
  type GoalState,
} from './types.js';

const CriteriaArraySchema = z.array(z.string());
const EvidenceArraySchema = z.array(GoalEvidenceSchema);

const SessionOwnerWorkspaceRowSchema = z.object({
  owner_user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema,
});

export interface CreateGoalParams {
  readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId?: SessionId | null;
  readonly objective: string;
  readonly criteria: readonly string[];
  readonly frozenContextDigest: Sha256Hex;
  readonly budgetMaxRuns: number;
}

function rowToGoalRecord(row: GoalRow): GoalRecord {
  const criteria = CriteriaArraySchema.parse(JSON.parse(row.criteria_json));
  const evidence = EvidenceArraySchema.parse(JSON.parse(row.evidence_json));
  return {
    goalId: row.id,
    ownerUserId: row.owner_user_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    objective: row.objective,
    criteria,
    frozenContextDigest: row.frozen_context_digest,
    state: row.state,
    budgetMaxRuns: row.budget_max_runs,
    runsUsed: row.runs_used,
    evidence,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class GoalStore {
  private readonly mainDb: DatabaseContext;

  constructor(mainDb: DatabaseContext) {
    this.mainDb = mainDb;
  }

  create(params: CreateGoalParams): GoalRecord {
    if (!Number.isInteger(params.budgetMaxRuns) || params.budgetMaxRuns <= 0) {
      throw new YiDotError('VALIDATION_FAILED', 'budgetMaxRuns must be a positive integer', 400);
    }
    const goalId = GoalIdSchema.parse(`goal_${crypto.randomUUID()}`);
    const now = new Date().toISOString();

    return this.mainDb.transaction(() => {
      if (params.sessionId != null) {
        const sRaw: unknown = this.mainDb
          .prepareCached('SELECT owner_user_id, workspace_id FROM sessions WHERE id = ?')
          .get(params.sessionId);
        if (sRaw === undefined) {
          throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
        }
        const sRow = SessionOwnerWorkspaceRowSchema.parse(sRaw);
        if (sRow.owner_user_id !== params.ownerUserId) {
          throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
        }
        if (sRow.workspace_id !== params.workspaceId) {
          throw new YiDotError('VALIDATION_FAILED', 'Session does not belong to target workspace', 400);
        }
      }
      this.mainDb
        .prepareCached(
          `INSERT INTO goals(
             id, owner_user_id, workspace_id, session_id, objective, criteria_json,
             frozen_context_digest, state, budget_max_runs, runs_used, evidence_json,
             revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, '[]', 1, ?, ?)`,
        )
        .run(
          goalId,
          params.ownerUserId,
          params.workspaceId,
          params.sessionId ?? null,
          params.objective,
          JSON.stringify(params.criteria),
          params.frozenContextDigest,
          params.budgetMaxRuns,
          now,
          now,
        );
      const created = this.getById(goalId);
      if (created === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Created goal missing', 500);
      }
      return created;
    }, 'immediate');
  }

  getById(goalId: GoalId): GoalRecord | undefined {
    const raw: unknown = this.mainDb
      .prepareCached(
        `SELECT id, owner_user_id, workspace_id, session_id, objective, criteria_json,
                frozen_context_digest, state, budget_max_runs, runs_used, evidence_json,
                revision, created_at, updated_at
         FROM goals WHERE id = ?`,
      )
      .get(goalId);
    return raw === undefined ? undefined : rowToGoalRecord(GoalRowSchema.parse(raw));
  }

  listByOwner(ownerUserId: UserId): readonly GoalRecord[] {
    const rows = this.mainDb
      .prepareCached(
        `SELECT id, owner_user_id, workspace_id, session_id, objective, criteria_json,
                frozen_context_digest, state, budget_max_runs, runs_used, evidence_json,
                revision, created_at, updated_at
         FROM goals WHERE owner_user_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(ownerUserId);
    return rows.map((raw) => rowToGoalRecord(GoalRowSchema.parse(raw)));
  }

  compareAndSwapState(input: {
    readonly goalId: GoalId;
    readonly expectedRevision: number;
    readonly nextState: GoalState;
    readonly evidence?: readonly GoalEvidence[];
  }): GoalRecord {
    return this.mainDb.transaction(() => {
      const current = this.getById(input.goalId);
      if (current === undefined) {
        throw new YiDotError('NOT_FOUND', `Goal ${input.goalId} not found`, 404);
      }
      if (current.revision !== input.expectedRevision) {
        throw new YiDotError(
          'REVISION_CONFLICT',
          `Goal ${input.goalId} revision conflict (expected ${input.expectedRevision}, actual ${current.revision})`,
          409,
        );
      }
      const nextEvidence = input.evidence ?? current.evidence;
      const now = new Date().toISOString();
      const res = this.mainDb
        .prepareCached(
          `UPDATE goals
           SET state = ?, evidence_json = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(input.nextState, JSON.stringify(nextEvidence), now, input.goalId, input.expectedRevision);
      if (Number(res.changes) !== 1) {
        throw new YiDotError('REVISION_CONFLICT', `Goal ${input.goalId} concurrent update`, 409);
      }
      const updated = this.getById(input.goalId);
      if (updated === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Updated goal missing', 500);
      }
      return updated;
    }, 'immediate');
  }

  incrementRunsUsed(goalId: GoalId): GoalRecord {
    const outcome = this.mainDb.transaction(
      ():
        | { readonly kind: 'ok'; readonly record: GoalRecord }
        | { readonly kind: 'exhausted'; readonly budgetMaxRuns: number } => {
        const current = this.getById(goalId);
        if (current === undefined) {
          throw new YiDotError('NOT_FOUND', `Goal ${goalId} not found`, 404);
        }
        if (current.state !== 'active') {
          throw new YiDotError(
            'REVISION_CONFLICT',
            `Goal ${goalId} cannot run while in state '${current.state}'`,
            409,
          );
        }
        if (current.runsUsed >= current.budgetMaxRuns) {
          this.mainDb
            .prepareCached(
              `UPDATE goals SET state = 'failed', revision = revision + 1, updated_at = ? WHERE id = ?`,
            )
            .run(new Date().toISOString(), goalId);
          return { kind: 'exhausted', budgetMaxRuns: current.budgetMaxRuns };
        }
        const nextRuns = current.runsUsed + 1;
        const now = new Date().toISOString();
        this.mainDb
          .prepareCached(
            `UPDATE goals
             SET runs_used = ?, revision = revision + 1, updated_at = ?
             WHERE id = ? AND revision = ?`,
          )
          .run(nextRuns, now, goalId, current.revision);
        const updated = this.getById(goalId);
        if (updated === undefined) {
          throw new YiDotError('INTERNAL_ERROR', 'Updated goal missing', 500);
        }
        return { kind: 'ok', record: updated };
      },
      'immediate',
    );

    if (outcome.kind === 'exhausted') {
      throw new YiDotError(
        'GOAL_BUDGET_EXHAUSTED',
        `Goal ${goalId} exhausted budgetMaxRuns (${outcome.budgetMaxRuns})`,
        409,
      );
    }
    return outcome.record;
  }
}
