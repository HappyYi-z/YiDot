import crypto from 'node:crypto';
import {
  buildPromptPlan,
  computeConfigFingerprint,
  computeSha256Hex,
  type DatabaseContext,
  type DotRegistry,
} from '@yidot/core';
import {
  DotIdSchema,
  EngineKindSchema,
  ExecutionModeSchema,
  InteractionModeSchema,
  PersistedMessageSchema,
  ProviderIdSchema,
  SessionIdSchema,
  SessionRuntimeStateSchema,
  SingleTurnResponseSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  type DotId,
  type PersistedMessage,
  type SessionId,
  type Sha256Hex,
  type TurnId,
  type UserId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { MessageCursor, SingleTurnResult } from '../types.js';

export const EMPTY_MANIFEST_HASH = computeSha256Hex('[]');

export const SessionJoinRowSchema = z.object({
  session_id: SessionIdSchema, workspace_id: WorkspaceIdSchema, owner_user_id: UserIdSchema,
  title: z.string().min(1), runtime_state: SessionRuntimeStateSchema, updated_at: z.string().min(1),
  engine_kind: EngineKindSchema, provider_id: ProviderIdSchema.nullable(), dot_id: DotIdSchema,
  execution_mode: ExecutionModeSchema, interaction_mode: InteractionModeSchema,
  is_home: z.number().int(), user_role: z.enum(['admin', 'member']),
  user_status: z.enum(['active', 'disabled', 'deleted']), model_id: z.string().min(1).nullable(),
});
export type SessionJoinRow = z.infer<typeof SessionJoinRowSchema>;

const IdemRowSchema = z.object({
  payload_digest: z.string().min(1),
  response_json: z.string().min(1),
});

const MessageRowSchema = z.object({
  id: z.string().min(1),
  sender_kind: z.enum(['user', 'dot', 'system']),
  sender_id: z.string().min(1),
  sender_name: z.string().min(1),
  content: z.string(),
  created_at: z.string().min(1),
});

export function codingIdempotencyScope(sessionId: SessionId): string {
  return `session.message:${sessionId}`;
}

export function codingPayloadDigest(content: string): Sha256Hex {
  return computeSha256Hex(content);
}

export function lookupCodingIdempotency(
  db: DatabaseContext,
  ownerUserId: UserId,
  sessionId: SessionId,
  requestId: string,
  payloadDigest: Sha256Hex,
): SingleTurnResult | null {
  const raw: unknown = db
    .prepareCached(
      `SELECT payload_digest, response_json FROM idempotency_keys
       WHERE owner_user_id = ? AND scope = ? AND request_id = ?`,
    )
    .get(ownerUserId, codingIdempotencyScope(sessionId), requestId);
  if (raw === undefined) return null;
  const row = IdemRowSchema.parse(raw);
  if (row.payload_digest !== payloadDigest) {
    throw new YiDotError('IDEMPOTENCY_CONFLICT', 'Message requestId reused with different content', 409);
  }
  const parsed = SingleTurnResponseSchema.parse(JSON.parse(row.response_json));
  return {
    engineKind: parsed.engineKind,
    status: parsed.status,
    sessionId: parsed.sessionId,
    workspaceId: parsed.workspaceId,
    turnId: parsed.turnId,
    replyText: parsed.replyText,
    committedCursor: parsed.committedCursor,
    ...(parsed.receiptId !== undefined ? { receiptId: parsed.receiptId } : {}),
    recordedAt: parsed.recordedAt,
  };
}

/**
 * Single atomic commit boundary for coding turns (P0-2):
 * Re-verifies idempotency_keys, inserts user + assistant messages, advances committed cursor,
 * and records the idempotent response in one BEGIN IMMEDIATE transaction.
 */
export function commitCodingTurnAtomically(input: {
  readonly db: DatabaseContext;
  readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly requestId: string;
  readonly payloadDigest: Sha256Hex;
  readonly turnId: TurnId;
  readonly userContent: string;
  readonly dotId: DotId;
  readonly dotDisplayName: string;
  readonly replyText: string;
  readonly userCreatedAt: UtcIsoTimestamp;
  readonly dotCreatedAt: UtcIsoTimestamp;
}): SingleTurnResult {
  const { db, ownerUserId, sessionId, requestId, payloadDigest } = input;
  return db.transaction(() => {
    const existing = lookupCodingIdempotency(db, ownerUserId, sessionId, requestId, payloadDigest);
    if (existing !== null) return existing;

    const userMsgId = `msg_${crypto.randomUUID()}`;
    const dotMsgId = `msg_${crypto.randomUUID()}`;
    const cursor: MessageCursor = { timestamp: input.dotCreatedAt, messageId: dotMsgId };

    db.prepareCached(
      `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
       VALUES (?, 'session', ?, 'user', ?, ?, ?, ?)`,
    ).run(userMsgId, sessionId, ownerUserId, ownerUserId, input.userContent, input.userCreatedAt);
    db.prepareCached(
      `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
       VALUES (?, 'session', ?, 'dot', ?, ?, ?, ?)`,
    ).run(dotMsgId, sessionId, input.dotId, input.dotDisplayName, input.replyText, input.dotCreatedAt);
    db.prepareCached(`UPDATE sessions SET committed_cursor_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(cursor), input.dotCreatedAt, sessionId);

    const result: SingleTurnResult = {
      engineKind: 'coding',
      status: 'completed',
      sessionId,
      workspaceId: input.workspaceId,
      turnId: input.turnId,
      replyText: input.replyText,
      committedCursor: cursor,
      recordedAt: input.userCreatedAt,
    };
    db.prepareCached(
      `INSERT INTO idempotency_keys(
         owner_user_id, scope, request_id, payload_digest, resource_id, response_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(ownerUserId, codingIdempotencyScope(sessionId), requestId, payloadDigest, result.turnId, JSON.stringify(result), input.dotCreatedAt);
    return result;
  }, 'immediate');
}

/**
 * Persists a durable turn's user message exactly once, keyed deterministically by receiptId (P0-2, P1-8).
 * Never writes placeholder/fake assistant messages.
 */
export function persistDurableUserMessageOnce(input: {
  readonly db: DatabaseContext;
  readonly sessionId: SessionId;
  readonly receiptId: string;
  readonly senderId: UserId;
  readonly content: string;
  readonly createdAt: UtcIsoTimestamp;
}): MessageCursor {
  const messageId = `msg_in_${input.receiptId}`;
  const cursor: MessageCursor = { timestamp: input.createdAt, messageId };
  input.db.transaction(() => {
    const info = input.db
      .prepareCached(
        `INSERT OR IGNORE INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
         VALUES (?, 'session', ?, 'user', ?, ?, ?, ?)`,
      )
      .run(messageId, input.sessionId, input.senderId, input.senderId, input.content, input.createdAt);
    if (Number(info.changes) === 1) {
      input.db
        .prepareCached(`UPDATE sessions SET committed_cursor_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(cursor), input.createdAt, input.sessionId);
    }
  }, 'immediate');
  return cursor;
}

/** Returns the latest N messages ordered chronologically ascending (P1-6). */
export function listSessionMessages(
  db: DatabaseContext,
  sessionId: SessionId,
  limit = 200,
): readonly PersistedMessage[] {
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const rows = db
    .prepareCached(
      `SELECT id, sender_kind, sender_id, sender_name, content, created_at FROM (
         SELECT id, sender_kind, sender_id, sender_name, content, created_at
         FROM messages WHERE scope_kind = 'session' AND scope_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`,
    )
    .all(sessionId, safeLimit);
  return rows.map((raw) => {
    const row = MessageRowSchema.parse(raw);
    return PersistedMessageSchema.parse({
      id: row.id, senderKind: row.sender_kind, senderId: row.sender_id,
      senderName: row.sender_name, content: row.content, createdAt: row.created_at,
    });
  });
}

export function loadSessionJoinRow(db: DatabaseContext, sessionId: SessionId): SessionJoinRow {
  const raw: unknown = db
    .prepareCached(
      `SELECT s.id AS session_id, s.workspace_id, s.owner_user_id, s.title, s.runtime_state, s.updated_at,
              s.engine_kind, s.provider_id, w.dot_id, w.execution_mode, w.interaction_mode, w.is_home,
              u.role AS user_role, u.status AS user_status, p.default_model AS model_id
       FROM sessions s JOIN workspaces w ON w.id = s.workspace_id JOIN users u ON u.id = s.owner_user_id
       LEFT JOIN providers p ON p.id = s.provider_id WHERE s.id = ?`,
    )
    .get(sessionId);
  if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Session not found', 404);
  return SessionJoinRowSchema.parse(raw);
}

/** Compiles all 4 Dot prompt sections (identity, soul, workflow, tools) into PromptPlan (P1-9). */
export function compileTurnContext(dots: DotRegistry, row: SessionJoinRow) {
  const dotEff = dots.resolveEffectiveDot(row.dot_id, {
    userId: row.owner_user_id, role: row.user_role, status: row.user_status,
  });
  const promptPlan = buildPromptPlan({
    targetScope: 'main',
    blocks: [
      { id: 'dot.identity', version: dotEff.version, scope: 'both', owner: 'dot', required: true, condition: 'always', text: dotEff.prompts.identity },
      { id: 'dot.soul', version: dotEff.version, scope: 'main', owner: 'dot', required: false, condition: 'main', text: dotEff.prompts.soul },
      { id: 'dot.workflow', version: dotEff.version, scope: 'both', owner: 'dot', required: false, condition: 'always', text: dotEff.prompts.workflow },
      { id: 'dot.tools', version: dotEff.version, scope: 'both', owner: 'dot', required: false, condition: 'always', text: dotEff.prompts.tools },
    ],
  });
  const modelId = row.model_id ?? 'default-model';
  const configFingerprint = computeConfigFingerprint({
    dotIdentityHash: dotEff.identityHash, providerId: row.provider_id ?? 'none', modelId,
    skillManifestHash: EMPTY_MANIFEST_HASH, mcpManifestHash: EMPTY_MANIFEST_HASH,
    executionMode: row.execution_mode, autoCompactEnabled: dotEff.effectivePolicy.autoCompactEnabled,
  });
  return { dotEff, promptPlan, modelId, configFingerprint };
}

/**
 * Recomputes config_fingerprint for all non-blocked sessions matching a workspace or Dot (P0-3).
 * Ensures legitimate workspace/Dot updates never trip CONFIG_FINGERPRINT_DRIFT into blocked state.
 */
export function syncSessionConfigFingerprints(
  db: DatabaseContext,
  dots: DotRegistry,
  filter: { readonly workspaceId?: WorkspaceId; readonly dotId?: DotId },
  updatedAt: UtcIsoTimestamp,
): readonly SessionId[] {
  const rawRows =
    filter.workspaceId !== undefined
      ? db.prepareCached(`SELECT id FROM sessions WHERE workspace_id = ? AND runtime_state != 'blocked'`).all(filter.workspaceId)
      : filter.dotId !== undefined
        ? db.prepareCached(
            `SELECT s.id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
             WHERE w.dot_id = ? AND s.runtime_state != 'blocked'`,
          ).all(filter.dotId)
        : [];
  const ids = rawRows.map((r) => z.object({ id: SessionIdSchema }).parse(r).id);
  if (ids.length === 0) return [];
  db.transaction(() => {
    for (const sid of ids) {
      const row = loadSessionJoinRow(db, sid);
      const compiled = compileTurnContext(dots, row);
      db.prepareCached(`UPDATE sessions SET config_fingerprint = ?, updated_at = ? WHERE id = ? AND runtime_state != 'blocked'`)
        .run(compiled.configFingerprint, updatedAt, sid);
    }
  }, 'immediate');
  return ids;
}
