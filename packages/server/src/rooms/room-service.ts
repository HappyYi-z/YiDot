import crypto from 'node:crypto';
import type { ApprovalLedger, AuthPrincipal, DatabaseContext, SecurityKernel } from '@yidot/core';
import {
  RoomIdSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
  YiDotError,
  parseRoomId,
  parseSessionId,
  toUtcIsoTimestamp,
  type DotId,
  type RoomId,
  type UserId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';
import type { HandoffRecord, HandoffService } from '@yidot/runtime-durable';
import { z } from 'zod';
import { requireOwnedActiveDot } from '../http/resource-resolver.js';

const RoomRowSchema = z.object({
  id: RoomIdSchema,
  owner_user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema,
  name: z.string(),
  description: z.string(),
  revision: z.number().int().positive(),
  created_at: z.string(),
});

const RoomMessageRowSchema = z.object({
  id: z.string(),
  sender_kind: z.enum(['user', 'dot', 'system']),
  sender_id: z.string(),
  sender_name: z.string(),
  content: z.string(),
  created_at: z.string(),
});

export interface RoomRecord {
  readonly roomId: RoomId;
  readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly createdAt: string;
}

export interface RoomMessageRecord {
  readonly id: string;
  readonly senderKind: 'user' | 'dot' | 'system';
  readonly senderId: string;
  readonly senderName: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface RoomServiceOptions {
  readonly db: DatabaseContext;
  readonly security: SecurityKernel;
  readonly approvals: ApprovalLedger;
  readonly handoffs: HandoffService;
  readonly computeSessionConfig?: (workspaceId: WorkspaceId, dotId: DotId) => {
    readonly providerId: string | null;
    readonly configFingerprint: string;
  };
  readonly now?: () => Date;
}

/**
 * Multi-participant Room orchestration with Grant-scoped Dot handoffs via L5 HandoffService.
 * Room membership never grants implicit cross-user access to private Workspaces or Memory.
 */
export class RoomService {
  private readonly db: DatabaseContext;
  private readonly security: SecurityKernel;
  private readonly approvals: ApprovalLedger;
  private readonly handoffs: HandoffService;
  private readonly computeSessionConfig: RoomServiceOptions['computeSessionConfig'];
  private readonly now: () => Date;

  constructor(options: RoomServiceOptions) {
    this.db = options.db;
    this.security = options.security;
    this.approvals = options.approvals;
    this.handoffs = options.handoffs;
    this.computeSessionConfig = options.computeSessionConfig;
    this.now = options.now ?? (() => new Date());
  }

  createRoom(actor: AuthPrincipal, input: {
    readonly workspaceId: WorkspaceId;
    readonly name: string;
    readonly description?: string;
  }): RoomRecord {
    this.security.authorizeResource(actor, { kind: 'workspace', id: input.workspaceId }, 'modify');
    const name = input.name.trim();
    if (name.length === 0) throw new YiDotError('VALIDATION_FAILED', 'Room name must not be empty', 400);
    const roomId = parseRoomId(`room_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO rooms(id, owner_user_id, workspace_id, name, description, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(roomId, actor.userId, input.workspaceId, name, input.description ?? '', nowIso, nowIso);
      this.db
        .prepareCached(
          `INSERT INTO room_members(room_id, member_kind, member_id, role, added_at)
           VALUES (?, 'user', ?, 'owner', ?)`,
        )
        .run(roomId, actor.userId, nowIso);
    }, 'immediate');

    return this.requireOwned(actor, roomId);
  }

  listRooms(actor: AuthPrincipal): readonly RoomRecord[] {
    const rows = this.db
      .prepareCached(
        `SELECT id, owner_user_id, workspace_id, name, description, revision, created_at
         FROM rooms WHERE owner_user_id = ? AND archived_at IS NULL ORDER BY created_at DESC`,
      )
      .all(actor.userId);
    return rows.map((raw) => {
      const r = RoomRowSchema.parse(raw);
      return Object.freeze({
        roomId: r.id, ownerUserId: r.owner_user_id, workspaceId: r.workspace_id,
        name: r.name, description: r.description, revision: r.revision, createdAt: r.created_at,
      });
    });
  }

  addMember(actor: AuthPrincipal, roomId: RoomId, input: {
    readonly memberKind: 'user' | 'dot';
    readonly memberId: string;
    readonly role: 'owner' | 'member' | 'participant';
  }): void {
    this.security.authorizeResource(actor, { kind: 'room', id: roomId }, 'modify');
    const nowIso = toUtcIsoTimestamp(this.now());
    this.db
      .prepareCached(
        `INSERT OR REPLACE INTO room_members(room_id, member_kind, member_id, role, added_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(roomId, input.memberKind, input.memberId, input.role, nowIso);
  }

  postMessage(actor: AuthPrincipal, roomId: RoomId, input: {
    readonly content: string;
    readonly senderName?: string;
  }): RoomMessageRecord {
    this.security.authorizeResource(actor, { kind: 'room', id: roomId }, 'modify');
    const content = input.content.trim();
    if (content.length === 0) throw new YiDotError('VALIDATION_FAILED', 'Message content must not be empty', 400);
    const id = `rmsg_${crypto.randomUUID()}`;
    const nowIso = toUtcIsoTimestamp(this.now());
    const senderName = input.senderName ?? actor.userId;

    this.db
      .prepareCached(
        `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
         VALUES (?, 'room', ?, 'user', ?, ?, ?, ?)`,
      )
      .run(id, roomId, actor.userId, senderName, content, nowIso);
    return Object.freeze({
      id, senderKind: 'user', senderId: actor.userId, senderName, content, createdAt: nowIso,
    });
  }

  listMessages(actor: AuthPrincipal, roomId: RoomId, limit = 100): readonly RoomMessageRecord[] {
    this.security.authorizeResource(actor, { kind: 'room', id: roomId }, 'read');
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepareCached(
        `SELECT id, sender_kind, sender_id, sender_name, content, created_at FROM (
           SELECT id, sender_kind, sender_id, sender_name, content, created_at
           FROM messages WHERE scope_kind = 'room' AND scope_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ?
         ) ORDER BY created_at ASC, id ASC`,
      )
      .all(roomId, safeLimit);
    return rows.map((raw) => {
      const r = RoomMessageRowSchema.parse(raw);
      return Object.freeze({
        id: r.id, senderKind: r.sender_kind, senderId: r.sender_id,
        senderName: r.sender_name, content: r.content, createdAt: r.created_at,
      });
    });
  }

  createHandoffToDot(actor: AuthPrincipal, roomId: RoomId, input: {
    readonly targetDotId: DotId;
    readonly sourceMessageId?: string | null;
    readonly allowedTools: readonly string[];
    readonly maxCalls: number;
    readonly expiresAt: UtcIsoTimestamp;
  }): HandoffRecord {
    this.security.authorizeResource(actor, { kind: 'room', id: roomId }, 'modify');
    const room = this.requireOwned(actor, roomId);
    const targetDotId = requireOwnedActiveDot(this.db, actor.userId, input.targetDotId);
    if (input.sourceMessageId != null) {
      const msgRow: unknown = this.db
        .prepareCached(`SELECT id FROM messages WHERE id = ? AND scope_kind = 'room' AND scope_id = ?`)
        .get(input.sourceMessageId, roomId);
      if (msgRow === undefined) {
        throw new YiDotError('NOT_FOUND', 'Source message not found in room', 404);
      }
    }
    const expiresAt = UtcIsoTimestampSchema.parse(input.expiresAt);
    const sessionId = parseSessionId(`sess_hoff_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    const initCfg = this.computeSessionConfig?.(room.workspaceId, targetDotId) ?? {
      providerId: null,
      configFingerprint: '0'.repeat(64),
    };

    return this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, origin_kind, origin_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'durable', 'ready', ?, ?, 1, 0, 'room_handoff', ?, ?, ?)`,
        )
        .run(sessionId, room.workspaceId, actor.userId, `Handoff from ${room.name}`, initCfg.providerId, initCfg.configFingerprint, roomId, nowIso, nowIso);

      const grant = this.approvals.issueGrant({
        ownerUserId: actor.userId,
        scopeKind: 'handoff',
        scopeId: sessionId,
        allowedTools: input.allowedTools,
        maxCalls: input.maxCalls,
        expiresAt,
      });

      return this.handoffs.createHandoff({
        ownerUserId: actor.userId,
        originKind: 'room',
        originId: roomId,
        sourceMessageId: input.sourceMessageId ?? null,
        targetDotId,
        sessionId,
        grantId: grant.grantId,
      });
    }, 'immediate');
  }

  private requireOwned(actor: AuthPrincipal, roomId: RoomId): RoomRecord {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT id, owner_user_id, workspace_id, name, description, revision, created_at
         FROM rooms WHERE id = ? AND owner_user_id = ?`,
      )
      .get(roomId, actor.userId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Room not found', 404);
    const r = RoomRowSchema.parse(raw);
    return Object.freeze({
      roomId: r.id, ownerUserId: r.owner_user_id, workspaceId: r.workspace_id,
      name: r.name, description: r.description, revision: r.revision, createdAt: r.created_at,
    });
  }
}
