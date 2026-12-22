import type { DatabaseContext } from '@yidot/core';
import {
  DotIdSchema,
  EngineKindSchema,
  GoalIdSchema,
  SessionIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  type DotId,
  type EngineKind,
  type GoalId,
  type SessionId,
  type UserId,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';

const DotOwnerRowSchema = z.object({
  id: DotIdSchema,
  owner_user_id: UserIdSchema,
  status: z.enum(['active', 'archived']),
});

const SessionAssocRowSchema = z.object({
  id: SessionIdSchema,
  workspace_id: WorkspaceIdSchema,
  owner_user_id: UserIdSchema,
  engine_kind: EngineKindSchema,
});

const GoalAssocRowSchema = z.object({
  id: GoalIdSchema,
  workspace_id: WorkspaceIdSchema,
  owner_user_id: UserIdSchema,
});

function notFound(): YiDotError {
  return new YiDotError('NOT_FOUND', 'Resource not found', 404);
}

/**
 * Single authoritative ownership & state resolver for associated resources (P0-3, P0-4).
 * Anti-enumeration: missing and foreign-owned rows both map strictly to 404 NOT_FOUND.
 */
export function requireOwnedActiveDot(
  db: DatabaseContext,
  actorUserId: UserId,
  dotId: DotId,
): DotId {
  const raw: unknown = db
    .prepareCached('SELECT id, owner_user_id, status FROM dots WHERE id = ?')
    .get(dotId);
  if (raw === undefined) throw notFound();
  const row = DotOwnerRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw notFound();
  if (row.status !== 'active') {
    throw new YiDotError('VALIDATION_FAILED', 'Target Dot is archived', 400);
  }
  return row.id;
}

export function requireOwnedSessionInWorkspace(
  db: DatabaseContext,
  actorUserId: UserId,
  workspaceId: WorkspaceId,
  sessionId: SessionId,
): { readonly sessionId: SessionId; readonly workspaceId: WorkspaceId; readonly engineKind: EngineKind } {
  const raw: unknown = db
    .prepareCached('SELECT id, workspace_id, owner_user_id, engine_kind FROM sessions WHERE id = ?')
    .get(sessionId);
  if (raw === undefined) throw notFound();
  const row = SessionAssocRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw notFound();
  if (row.workspace_id !== workspaceId) {
    throw new YiDotError('VALIDATION_FAILED', 'Session does not belong to target workspace', 400);
  }
  return { sessionId: row.id, workspaceId: row.workspace_id, engineKind: row.engine_kind };
}

export function requireOwnedGoalInWorkspace(
  db: DatabaseContext,
  actorUserId: UserId,
  workspaceId: WorkspaceId,
  goalId: GoalId,
): GoalId {
  const raw: unknown = db
    .prepareCached('SELECT id, workspace_id, owner_user_id FROM goals WHERE id = ?')
    .get(goalId);
  if (raw === undefined) throw notFound();
  const row = GoalAssocRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw notFound();
  if (row.workspace_id !== workspaceId) {
    throw new YiDotError('VALIDATION_FAILED', 'Goal does not belong to target workspace', 400);
  }
  return row.id;
}

export function requireOwnedSessionWithEngine<E extends EngineKind>(
  db: DatabaseContext,
  actorUserId: UserId,
  sessionId: SessionId,
  requiredEngine: E,
): { readonly sessionId: SessionId; readonly workspaceId: WorkspaceId; readonly engineKind: E } {
  const raw: unknown = db
    .prepareCached('SELECT id, workspace_id, owner_user_id, engine_kind FROM sessions WHERE id = ?')
    .get(sessionId);
  if (raw === undefined) throw notFound();
  const row = SessionAssocRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw notFound();
  if (row.engine_kind !== requiredEngine) {
    throw new YiDotError(
      'ENGINE_UNSUPPORTED',
      `Session ${sessionId} uses '${row.engine_kind}', expected '${requiredEngine}'`,
      409,
    );
  }
  return { sessionId: row.id, workspaceId: row.workspace_id, engineKind: requiredEngine };
}
