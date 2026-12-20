import crypto from 'node:crypto';
import { z } from 'zod';
import type { DatabaseContext } from '@yidot/core';
import {
  GrantIdSchema,
  HandoffIdSchema,
  UserIdSchema,
  YiDotError,
  type DotId,
  type GrantId,
  type HandoffId,
  type SessionId,
  type UserId,
} from '@yidot/protocol';
import {
  HandoffRowSchema,
  type HandoffOriginKind,
  type HandoffRecord,
  type HandoffRow,
  type HandoffState,
} from './types.js';

const GrantRowSchema = z.object({
  id: GrantIdSchema,
  owner_user_id: UserIdSchema,
  scope_kind: z.enum(['session', 'handoff', 'workspace']),
  scope_id: z.string().min(1),
  max_calls: z.number().int().nonnegative(),
  calls_used: z.number().int().nonnegative(),
  expires_at: z.string(),
  revoked_at: z.string().nullable(),
});

const LEGAL_HANDOFF_TRANSITIONS: Record<HandoffState, readonly HandoffState[]> = {
  pending: ['running', 'paused', 'cancelled', 'failed', 'uncertain'],
  running: ['paused', 'completed', 'cancelled', 'failed', 'uncertain'],
  paused: ['running', 'cancelled', 'failed', 'uncertain'],
  completed: [],
  cancelled: [],
  failed: [],
  uncertain: [],
};

export interface CreateHandoffParams {
  readonly ownerUserId: UserId;
  readonly originKind: HandoffOriginKind;
  readonly originId: string;
  readonly sourceMessageId?: string | null;
  readonly targetDotId: DotId;
  readonly sessionId: SessionId;
  readonly grantId: GrantId;
}

function rowToHandoffRecord(row: HandoffRow): HandoffRecord {
  return {
    handoffId: row.id,
    ownerUserId: row.owner_user_id,
    originKind: row.origin_kind,
    originId: row.origin_id,
    sourceMessageId: row.source_message_id,
    targetDotId: row.target_dot_id,
    sessionId: row.session_id,
    grantId: row.grant_id,
    state: row.state,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Controlled Room/Goal Handoff service:
 * - Requires an active, non-revoked, non-expired `Grant` owned by the same user.
 * - Stores immutable `(originKind, originId)` independently of `rooms` FK cascade so
 *   deleting the originating Room never downgrades a Handoff into an unrestricted private session.
 */
export class HandoffService {
  private readonly mainDb: DatabaseContext;
  private readonly now: () => Date;

  constructor(mainDb: DatabaseContext, now: () => Date = () => new Date()) {
    this.mainDb = mainDb;
    this.now = now;
  }

  createHandoff(params: CreateHandoffParams): HandoffRecord {
    const handoffId = HandoffIdSchema.parse(`hoff_${crypto.randomUUID()}`);
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    return this.mainDb.transaction(() => {
      this.assertGrantActiveForHandoff(params.grantId, params.ownerUserId, nowDate);

      this.mainDb
        .prepareCached(
          `INSERT INTO handoffs(
             id, owner_user_id, origin_kind, origin_id, source_message_id,
             target_dot_id, session_id, grant_id, state, revision, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
        )
        .run(
          handoffId,
          params.ownerUserId,
          params.originKind,
          params.originId,
          params.sourceMessageId ?? null,
          params.targetDotId,
          params.sessionId,
          params.grantId,
          nowIso,
          nowIso,
        );

      const created = this.getById(handoffId);
      if (created === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Created handoff missing', 500);
      }
      return created;
    }, 'immediate');
  }

  getById(handoffId: HandoffId): HandoffRecord | undefined {
    const raw: unknown = this.mainDb
      .prepareCached(
        `SELECT id, owner_user_id, origin_kind, origin_id, source_message_id,
                target_dot_id, session_id, grant_id, state, revision, created_at, updated_at
         FROM handoffs WHERE id = ?`,
      )
      .get(handoffId);
    return raw === undefined ? undefined : rowToHandoffRecord(HandoffRowSchema.parse(raw));
  }

  transitionState(input: {
    readonly handoffId: HandoffId;
    readonly expectedRevision: number;
    readonly nextState: HandoffState;
  }): HandoffRecord {
    return this.mainDb.transaction(() => {
      const current = this.getById(input.handoffId);
      if (current === undefined) {
        throw new YiDotError('NOT_FOUND', `Handoff ${input.handoffId} not found`, 404);
      }
      if (current.revision !== input.expectedRevision) {
        throw new YiDotError(
          'REVISION_CONFLICT',
          `Handoff ${input.handoffId} revision mismatch`,
          409,
        );
      }
      const allowed = LEGAL_HANDOFF_TRANSITIONS[current.state];
      if (!allowed.includes(input.nextState)) {
        throw new YiDotError(
          'REVISION_CONFLICT',
          `Illegal handoff transition '${current.state}' -> '${input.nextState}'`,
          409,
        );
      }
      if (input.nextState === 'running') {
        this.assertGrantActiveForHandoff(current.grantId, current.ownerUserId, this.now());
      }
      this.mainDb
        .prepareCached(
          `UPDATE handoffs
           SET state = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(input.nextState, this.now().toISOString(), input.handoffId, input.expectedRevision);
      const updated = this.getById(input.handoffId);
      if (updated === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Updated handoff missing', 500);
      }
      return updated;
    }, 'immediate');
  }

  private assertGrantActiveForHandoff(
    grantId: GrantId,
    ownerUserId: UserId,
    nowDate: Date,
  ): void {
    const raw: unknown = this.mainDb
      .prepareCached(
        `SELECT id, owner_user_id, scope_kind, scope_id, max_calls, calls_used, expires_at, revoked_at
         FROM grants WHERE id = ?`,
      )
      .get(grantId);
    if (raw === undefined) {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} not found`, 403);
    }
    const grant = GrantRowSchema.parse(raw);
    if (grant.owner_user_id !== ownerUserId) {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} owner mismatch`, 403);
    }
    if (grant.scope_kind !== 'handoff') {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} is not scoped to handoff`, 403);
    }
    if (grant.revoked_at !== null) {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} has been revoked`, 403);
    }
    const expiresAtMs = Date.parse(grant.expires_at);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowDate.getTime()) {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} has expired`, 403);
    }
    if (grant.calls_used >= grant.max_calls) {
      throw new YiDotError('GRANT_INVALID', `Grant ${grantId} quota exhausted`, 403);
    }
  }
}
