import crypto from 'node:crypto';
import {
  UtcIsoTimestampSchema,
  YiDotError,
  toUtcIsoTimestamp,
  type ApprovalId,
  type ChannelAccountId,
  type DotId,
  type GoalId,
  type GrantId,
  type HandoffId,
  type McpServerId,
  type MemoryId,
  type ProviderId,
  type RoomId,
  type ScheduleId,
  type SessionId,
  type Sha256Hex,
  type TurnId,
  type UserId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import {
  CONTROL_CHAR_REGEX,
  HTTP_METHOD_REGEX,
  SessionTokenPayloadSchema,
  UserAuthRowSchema,
  authorizeMcpServerRow,
  authorizeProviderRow,
  authorizeWorkspaceRow,
  buildMachineCallbackPayload,
  checkLiveAuthSession,
  extractSingleCookie,
  normalizeStrictOrigin,
  parsePermissionsJson,
  readLiveUserRow,
  requireResourceOwner,
  verifyHomeDefaultDotInDb,
} from './auth-helpers.js';
import { computeSha256Hex } from './crypto-primitives.js';
import type { SecretsVault } from './crypto-vault.js';
import {
  AUTH_WITNESS_CAP,
  HOST_EXEC_WITNESS_CAP,
  STOP_ONLY_WITNESS_CAP,
  SYSTEM_CLOCK,
  type AccessSurface,
  type AuthPrincipal,
  type AuthorizedResource,
  type Clock,
  type ExecutionContextTag,
  type HostExecutionWitness,
  type ResourceAction,
  type ResourceTarget,
  type StopOnlyWitness,
} from './types.js';

const DEFAULT_COOKIE_NAME = 'yidot_session';
const DEFAULT_CALLBACK_MAX_SKEW_MS = 60_000;
const DEFAULT_CALLBACK_REPLAY_WINDOW_MS = 120_000;
const DEFAULT_MAX_CALLBACK_REPLAY_ENTRIES = 10_000;

export interface SecurityKernelOptions {
  readonly db: DatabaseContext;
  readonly vault: SecretsVault;
  readonly clock?: Clock;
  readonly cookieName?: string;
  readonly callbackMaxSkewMs?: number;
  readonly callbackReplayWindowMs?: number;
  readonly maxCallbackReplayEntries?: number;
}

export interface IssuedSessionCookie {
  readonly authSessionId: string;
  readonly token: string;
  readonly cookieHeader: string;
  readonly setCookieHeader: string;
  readonly expiresAt: UtcIsoTimestamp;
}

export class SecurityKernel {
  private readonly db: DatabaseContext;
  private readonly vault: SecretsVault;
  private readonly clock: Clock;
  private readonly cookieName: string;
  private readonly callbackMaxSkewMs: number;
  private readonly callbackReplayWindowMs: number;
  private readonly maxCallbackReplayEntries: number;
  private readonly activeRevocations = new Map<UserId, number>();
  private readonly revocationEpochs = new Map<UserId, number>();
  private readonly seenCallbackSignatures = new Map<Sha256Hex, number>();

  constructor(options: SecurityKernelOptions) {
    const maxSkew = options.callbackMaxSkewMs ?? DEFAULT_CALLBACK_MAX_SKEW_MS;
    if (!Number.isInteger(maxSkew) || maxSkew <= 0 || maxSkew > DEFAULT_CALLBACK_MAX_SKEW_MS) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        `callbackMaxSkewMs must be an integer between 1 and ${DEFAULT_CALLBACK_MAX_SKEW_MS}`,
        400,
      );
    }
    const maxReplay = options.maxCallbackReplayEntries ?? DEFAULT_MAX_CALLBACK_REPLAY_ENTRIES;
    if (!Number.isInteger(maxReplay) || maxReplay < 1) {
      throw new YiDotError('VALIDATION_FAILED', 'maxCallbackReplayEntries must be >= 1', 400);
    }
    this.db = options.db;
    this.vault = options.vault;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.cookieName = options.cookieName ?? DEFAULT_COOKIE_NAME;
    this.callbackMaxSkewMs = maxSkew;
    this.callbackReplayWindowMs =
      options.callbackReplayWindowMs ?? Math.max(DEFAULT_CALLBACK_REPLAY_WINDOW_MS, maxSkew * 2);
    this.maxCallbackReplayEntries = maxReplay;
  }

  issueSessionCookie(userId: UserId, ttlMs: number): IssuedSessionCookie {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new YiDotError('VALIDATION_FAILED', 'Session ttlMs must be positive', 400);
    }
    const liveUser = readLiveUserRow(this.db, userId);
    if (liveUser === null || liveUser.status !== 'active') {
      throw new YiDotError('UNAUTHORIZED', 'User account is not active', 401);
    }
    const now = this.clock.now();
    const createdAt = toUtcIsoTimestamp(now);
    const expiresAt = toUtcIsoTimestamp(new Date(now.getTime() + ttlMs));
    const authSessionId = `as_${crypto.randomUUID()}`;
    const token = this.vault.signToken('browser.session', { sid: authSessionId, uid: userId }, ttlMs);
    const tokenHash = computeSha256Hex(token);

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO user_sessions(id, user_id, token_hash, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, NULL, ?)`,
        )
        .run(authSessionId, userId, tokenHash, expiresAt, createdAt);
    }, 'immediate');

    const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000));
    return {
      authSessionId,
      token,
      cookieHeader: `${this.cookieName}=${token}`,
      setCookieHeader: `${this.cookieName}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`,
      expiresAt,
    };
  }

  revokeAuthSession(authSessionId: string): void {
    const nowIso = toUtcIsoTimestamp(this.clock.now());
    this.db.transaction(() => {
      this.db
        .prepareCached('UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
        .run(nowIso, authSessionId);
    }, 'immediate');
  }

  assertAuthSessionActive(principal: AuthPrincipal): void {
    checkLiveAuthSession(this.db, toUtcIsoTimestamp(this.clock.now()), principal.authSessionId, principal.userId);
  }

  authenticateCookie(
    cookieHeader: string | undefined,
    surface: AccessSurface,
    options?: { readonly allowDisabledForStopOnly?: boolean },
  ): AuthPrincipal {
    const rawToken = extractSingleCookie(cookieHeader, this.cookieName);
    if (rawToken === null) {
      throw new YiDotError('UNAUTHORIZED', 'Missing or malformed session cookie', 401);
    }
    const payload = this.vault.verifyToken('browser.session', rawToken, SessionTokenPayloadSchema);
    const tokenHash = computeSha256Hex(rawToken);
    const raw: unknown = this.db
      .prepareCached(
        `SELECT s.id AS session_id, s.user_id, s.expires_at, s.revoked_at,
                u.role, u.status, u.permissions_json
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.token_hash = ?`,
      )
      .get(payload.sid, tokenHash);
    if (raw === undefined) throw new YiDotError('UNAUTHORIZED', 'Session not found', 401);
    const row = UserAuthRowSchema.parse(raw);
    const nowIso = toUtcIsoTimestamp(this.clock.now());
    if (row.user_id !== payload.uid || row.revoked_at !== null || nowIso >= row.expires_at) {
      throw new YiDotError('UNAUTHORIZED', 'Session expired or revoked', 401);
    }
    const allowDisabled = options?.allowDisabledForStopOnly === true;
    if (row.status === 'deleted' || (!allowDisabled && row.status !== 'active')) {
      throw new YiDotError('UNAUTHORIZED', 'User account is not active', 401);
    }
    return Object.freeze({
      userId: row.user_id,
      role: row.role,
      status: row.status,
      permissions: parsePermissionsJson(row.permissions_json),
      authSessionId: row.session_id,
      surface,
    });
  }

  verifyWebSocketUpgrade(input: {
    readonly originHeader: string | undefined;
    readonly cookieHeader: string | undefined;
    readonly allowedOrigins: readonly string[];
  }): AuthPrincipal {
    if (input.originHeader === undefined) {
      throw new YiDotError('FORBIDDEN', 'Missing WebSocket Origin header', 403);
    }
    const normalizedOrigin = normalizeStrictOrigin(input.originHeader);
    if (normalizedOrigin === null) {
      throw new YiDotError('FORBIDDEN', 'Invalid or null WebSocket Origin header', 403);
    }
    const allowedSet = new Set<string>();
    for (const candidate of input.allowedOrigins) {
      const normalized = normalizeStrictOrigin(candidate);
      if (normalized !== null) allowedSet.add(normalized);
    }
    if (allowedSet.size === 0 || !allowedSet.has(normalizedOrigin)) {
      throw new YiDotError('FORBIDDEN', 'WebSocket Origin is not in allowlist', 403);
    }
    return this.authenticateCookie(input.cookieHeader, 'ws');
  }

  signMachineCallback(input: {
    readonly method: string;
    readonly pathWithQuery: string;
    readonly rawBody: string | Uint8Array;
    readonly timestamp?: UtcIsoTimestamp;
  }): { readonly timestamp: UtcIsoTimestamp; readonly signature: Sha256Hex } {
    const timestamp = input.timestamp ?? toUtcIsoTimestamp(this.clock.now());
    const canonical = buildMachineCallbackPayload(timestamp, input.method, input.pathWithQuery, input.rawBody);
    return { timestamp, signature: this.vault.signHmacSignature('machine.callback', canonical) };
  }

  verifyMachineCallback(input: {
    readonly method: string;
    readonly pathWithQuery: string;
    readonly rawBody: string | Uint8Array;
    readonly timestamp: string;
    readonly signature: string;
  }): void {
    const parsedTs = UtcIsoTimestampSchema.safeParse(input.timestamp);
    if (
      !parsedTs.success ||
      !HTTP_METHOD_REGEX.test(input.method) ||
      !input.pathWithQuery.startsWith('/') ||
      CONTROL_CHAR_REGEX.test(input.pathWithQuery)
    ) {
      throw new YiDotError('UNAUTHORIZED', 'Invalid machine callback request metadata', 401);
    }
    const nowMs = this.clock.now().getTime();
    if (Math.abs(nowMs - Date.parse(parsedTs.data)) > this.callbackMaxSkewMs) {
      throw new YiDotError('UNAUTHORIZED', 'Machine callback timestamp outside allowed skew window', 401);
    }
    const canonical = buildMachineCallbackPayload(parsedTs.data, input.method, input.pathWithQuery, input.rawBody);
    if (!this.vault.verifyHmacSignature('machine.callback', canonical, input.signature)) {
      throw new YiDotError('UNAUTHORIZED', 'Invalid machine callback signature', 401);
    }
    for (const [key, expiresAtMs] of this.seenCallbackSignatures.entries()) {
      if (expiresAtMs <= nowMs) this.seenCallbackSignatures.delete(key);
    }
    const replayKey = computeSha256Hex(`${input.signature}:${canonical}`);
    if (this.seenCallbackSignatures.has(replayKey)) {
      throw new YiDotError('UNAUTHORIZED', 'Replayed machine callback rejected', 401);
    }
    if (this.seenCallbackSignatures.size >= this.maxCallbackReplayEntries) {
      throw new YiDotError('UNAUTHORIZED', 'Machine callback replay cache saturated', 429);
    }
    this.seenCallbackSignatures.set(replayKey, nowMs + this.callbackReplayWindowMs);
  }

  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'workspace'; readonly id: WorkspaceId }, action: ResourceAction): AuthorizedResource<'workspace'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'session'; readonly id: SessionId }, action: ResourceAction): AuthorizedResource<'session'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'memory'; readonly id: MemoryId }, action: ResourceAction): AuthorizedResource<'memory'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'schedule'; readonly id: ScheduleId }, action: ResourceAction): AuthorizedResource<'schedule'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'goal'; readonly id: GoalId }, action: ResourceAction): AuthorizedResource<'goal'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'room'; readonly id: RoomId }, action: ResourceAction): AuthorizedResource<'room'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'handoff'; readonly id: HandoffId }, action: ResourceAction): AuthorizedResource<'handoff'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'approval'; readonly id: ApprovalId }, action: ResourceAction): AuthorizedResource<'approval'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'grant'; readonly id: GrantId }, action: ResourceAction): AuthorizedResource<'grant'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'dot'; readonly id: DotId }, action: ResourceAction): AuthorizedResource<'dot'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'mcp_server'; readonly id: McpServerId }, action: ResourceAction): AuthorizedResource<'mcp_server'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'provider'; readonly id: ProviderId }, action: ResourceAction): AuthorizedResource<'provider'>;
  authorizeResource(actor: AuthPrincipal, target: { readonly kind: 'channel_account'; readonly id: ChannelAccountId }, action: ResourceAction): AuthorizedResource<'channel_account'>;
  authorizeResource(actor: AuthPrincipal, target: ResourceTarget, action: ResourceAction): AuthorizedResource;
  authorizeResource(actor: AuthPrincipal, target: ResourceTarget, action: ResourceAction): AuthorizedResource {
    const liveUser = readLiveUserRow(this.db, actor.userId);
    if (liveUser === null || liveUser.status !== 'active') {
      throw new YiDotError('FORBIDDEN', 'User account is not active', 403);
    }
    if (action === 'decide' && target.kind !== 'approval') {
      throw new YiDotError('VALIDATION_FAILED', 'Action decide is only valid for approvals', 400);
    }
    const freshActor: AuthPrincipal = Object.freeze({
      userId: actor.userId,
      role: liveUser.role,
      status: liveUser.status,
      permissions: liveUser.permissions,
      authSessionId: actor.authSessionId,
      surface: actor.surface,
    });

    switch (target.kind) {
      case 'workspace':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: authorizeWorkspaceRow(this.db, target.id, actor.userId, action), actor: freshActor, action });
      case 'session':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM sessions WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'memory':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT w.owner_user_id FROM memory_items m JOIN workspaces w ON w.id = m.workspace_id WHERE m.id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'schedule':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM schedules WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'goal':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM goals WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'room':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM rooms WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'handoff':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM handoffs WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'approval': {
        const ownerUserId = requireResourceOwner(this.db, 'SELECT owner_user_id FROM approvals WHERE id = ?', target.id, actor.userId);
        if (action === 'decide' && freshActor.surface !== 'http' && freshActor.surface !== 'ws') {
          throw new YiDotError('FORBIDDEN', 'Approval decisions require HTTP or WebSocket human surface', 403);
        }
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId, actor: freshActor, action });
      }
      case 'grant':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM grants WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'dot':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM dots WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
      case 'mcp_server':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: authorizeMcpServerRow(this.db, target.id, actor.userId, liveUser, action), actor: freshActor, action });
      case 'provider':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: authorizeProviderRow(this.db, target.id, actor.userId, liveUser, action), actor: freshActor, action });
      case 'channel_account':
        return Object.freeze<AuthorizedResource>({ [AUTH_WITNESS_CAP]: true, kind: target.kind, resourceId: target.id, ownerUserId: requireResourceOwner(this.db, 'SELECT owner_user_id FROM channel_accounts WHERE id = ?', target.id, actor.userId), actor: freshActor, action });
    }
  }

  authorizeMemoryWrite(actor: AuthPrincipal, ctx: ExecutionContextTag): AuthorizedResource<'workspace'> {
    const witness = this.authorizeResource(actor, { kind: 'workspace', id: ctx.workspaceId }, 'modify');
    if (ctx.origin !== 'human_turn') {
      throw new YiDotError('FORBIDDEN', 'Workspace memory is read-only outside interactive human turns', 403);
    }
    return witness;
  }

  authorizeOwnerProfile(actor: AuthPrincipal, ctx: ExecutionContextTag, expectedTurnId: TurnId): AuthorizedResource<'workspace'> {
    const witness = this.authorizeResource(actor, { kind: 'workspace', id: ctx.workspaceId }, 'modify');
    if (ctx.origin !== 'human_turn' || ctx.turnId === undefined || ctx.turnId !== expectedTurnId || !ctx.isHomeWorkspace || !ctx.isDefaultDot) {
      throw new YiDotError('FORBIDDEN', 'OwnerProfile access requires Home Workspace, default Dot, and exact turnId', 403);
    }
    verifyHomeDefaultDotInDb(this.db, ctx.workspaceId, actor.userId);
    return witness;
  }

  acquireHostExecutionWitness(ownerUserId: UserId): HostExecutionWitness {
    if ((this.activeRevocations.get(ownerUserId) ?? 0) > 0) {
      throw new YiDotError('HOST_EXECUTION_FORBIDDEN', 'Host execution is fenced during privilege revocation', 403);
    }
    const liveUser = readLiveUserRow(this.db, ownerUserId);
    if (liveUser === null || liveUser.role !== 'admin' || liveUser.status !== 'active') {
      throw new YiDotError('HOST_EXECUTION_FORBIDDEN', 'Host execution requires a live active admin user', 403);
    }
    return Object.freeze<HostExecutionWitness>({
      [HOST_EXEC_WITNESS_CAP]: true,
      ownerUserId,
      verifiedAt: toUtcIsoTimestamp(this.clock.now()),
      revocationEpoch: this.revocationEpochs.get(ownerUserId) ?? 0,
    });
  }

  async withHostPrivilegeRevocation<T>(userId: UserId, drainFn: () => Promise<T>): Promise<T> {
    this.activeRevocations.set(userId, (this.activeRevocations.get(userId) ?? 0) + 1);
    this.revocationEpochs.set(userId, (this.revocationEpochs.get(userId) ?? 0) + 1);
    try {
      return await drainFn();
    } finally {
      const remaining = (this.activeRevocations.get(userId) ?? 1) - 1;
      if (remaining <= 0) this.activeRevocations.delete(userId);
      else this.activeRevocations.set(userId, remaining);
    }
  }

  authorizeStopOnly(actor: AuthPrincipal, sessionId: SessionId): StopOnlyWitness {
    const liveUser = readLiveUserRow(this.db, actor.userId);
    if (liveUser === null || liveUser.status === 'deleted') {
      throw new YiDotError('FORBIDDEN', 'Deleted user cannot acquire StopOnly witness', 403);
    }
    const ownerUserId = requireResourceOwner(this.db, 'SELECT owner_user_id FROM sessions WHERE id = ?', sessionId, actor.userId);
    return Object.freeze<StopOnlyWitness>({ [STOP_ONLY_WITNESS_CAP]: true, ownerUserId, sessionId, actorUserId: actor.userId });
  }
}
