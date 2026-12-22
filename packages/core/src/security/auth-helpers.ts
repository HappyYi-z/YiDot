import { z } from 'zod';
import {
  PermissionSchema,
  UserIdSchema,
  UserRoleSchema,
  UserStatusSchema,
  UtcIsoTimestampSchema,
  YiDotError,
  type Permission,
  type UserId,
  type UtcIsoTimestamp,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import { computeSha256Hex } from './crypto-primitives.js';

export const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
export const HTTP_METHOD_REGEX = /^[A-Z]{3,16}$/;
const HTTP_ORIGIN_REGEX = /^https?:\/\/[^/?#@\s]+$/i;

export const SessionTokenPayloadSchema = z.object({
  sid: z.string().min(1).max(128),
  uid: UserIdSchema,
});

export const UserAuthRowSchema = z.object({
  session_id: z.string().min(1),
  user_id: UserIdSchema,
  expires_at: UtcIsoTimestampSchema,
  revoked_at: z.string().nullable(),
  role: UserRoleSchema,
  status: UserStatusSchema,
  permissions_json: z.string(),
});

export const LiveUserRowSchema = z.object({
  role: UserRoleSchema,
  status: UserStatusSchema,
  permissions_json: z.string(),
});

export interface LiveUserState {
  readonly role: z.infer<typeof UserRoleSchema>;
  readonly status: z.infer<typeof UserStatusSchema>;
  readonly permissions: ReadonlySet<Permission>;
}

export const OwnerRowSchema = z.object({
  owner_user_id: UserIdSchema,
});

export const WorkspaceAclRowSchema = z.object({
  owner_user_id: UserIdSchema,
  is_home: z.number().int(),
});

export const OwnerProfileCheckRowSchema = z.object({
  is_home: z.number().int(),
  is_default: z.number().int(),
  dot_status: z.enum(['active', 'archived']),
  dot_owner_user_id: UserIdSchema,
});

export const McpServerAclRowSchema = z.object({
  owner_user_id: UserIdSchema.nullable(),
  scope: z.enum(['system', 'user', 'workspace']),
  shared: z.number().int(),
});

export const ProviderEnabledRowSchema = z.object({
  enabled: z.number().int(),
});

const PermissionsArraySchema = z.array(PermissionSchema);

export function createNotFoundError(): YiDotError {
  return new YiDotError('NOT_FOUND', 'Resource not found', 404);
}

export function parsePermissionsJson(rawJson: string): ReadonlySet<Permission> {
  try {
    const parsed = PermissionsArraySchema.safeParse(JSON.parse(rawJson));
    return new Set(parsed.success ? parsed.data : []);
  } catch {
    return new Set();
  }
}

/**
 * Canonicalizes valid HTTP/HTTPS Origins (normalizing default ports :443/:80 and host case)
 * while rejecting missing, `null`, whitespace, control characters, paths, queries, fragments, or userinfo.
 */
export function normalizeStrictOrigin(raw: string): string | null {
  if (raw.length === 0 || CONTROL_CHAR_REGEX.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed !== raw || trimmed.toLowerCase() === 'null') return null;
  if (!HTTP_ORIGIN_REGEX.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.origin === 'null' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }
  return parsed.origin;
}

export function extractSingleCookie(cookieHeader: string | undefined, cookieName: string): string | null {
  if (cookieHeader === undefined || cookieHeader.trim().length === 0) return null;
  let found: string | null = null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    if (trimmed.slice(0, eqIdx).trim() !== cookieName) continue;
    if (found !== null) return null;
    const value = trimmed.slice(eqIdx + 1).trim();
    if (value.length === 0) return null;
    found = value;
  }
  return found;
}

export function buildMachineCallbackPayload(
  timestamp: UtcIsoTimestamp,
  method: string,
  pathWithQuery: string,
  rawBody: string | Uint8Array,
): string {
  const bodyDigest = computeSha256Hex(rawBody);
  return JSON.stringify(['v1', 'machine.callback', timestamp, method, pathWithQuery, bodyDigest]);
}

export function readLiveUserRow(db: DatabaseContext, userId: UserId): LiveUserState | null {
  const raw: unknown = db
    .prepareCached('SELECT role, status, permissions_json FROM users WHERE id = ?')
    .get(userId);
  if (raw === undefined) return null;
  const row = LiveUserRowSchema.parse(raw);
  return {
    role: row.role,
    status: row.status,
    permissions: parsePermissionsJson(row.permissions_json),
  };
}

export function checkLiveAuthSession(
  db: DatabaseContext,
  nowIso: UtcIsoTimestamp,
  authSessionId: string,
  userId: UserId,
): void {
  const raw: unknown = db
    .prepareCached(
      `SELECT s.id AS session_id, s.user_id, s.expires_at, s.revoked_at,
              u.role, u.status, u.permissions_json
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
    )
    .get(authSessionId);
  if (raw === undefined) {
    throw new YiDotError('UNAUTHORIZED', 'Session revoked or not found', 401);
  }
  const row = UserAuthRowSchema.parse(raw);
  if (row.user_id !== userId || row.revoked_at !== null || nowIso >= row.expires_at) {
    throw new YiDotError('UNAUTHORIZED', 'Session expired or revoked', 401);
  }
  if (row.status !== 'active') {
    throw new YiDotError('UNAUTHORIZED', 'User account is not active', 401);
  }
}

export function requireResourceOwner(
  db: DatabaseContext,
  sql: string,
  resourceId: string,
  actorUserId: UserId,
): UserId {
  const raw: unknown = db.prepareCached(sql).get(resourceId);
  if (raw === undefined) throw createNotFoundError();
  const row = OwnerRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw createNotFoundError();
  return row.owner_user_id;
}

export function authorizeWorkspaceRow(
  db: DatabaseContext,
  workspaceId: string,
  actorUserId: UserId,
  action: string,
): UserId {
  const raw: unknown = db
    .prepareCached('SELECT owner_user_id, is_home FROM workspaces WHERE id = ?')
    .get(workspaceId);
  if (raw === undefined) throw createNotFoundError();
  const row = WorkspaceAclRowSchema.parse(raw);
  if (row.owner_user_id !== actorUserId) throw createNotFoundError();
  if (row.is_home === 1 && (action === 'delete' || action === 'change_dot')) {
    throw new YiDotError(
      'HOME_WORKSPACE_IMMUTABLE',
      'Home workspace cannot be deleted or reassigned',
      403,
    );
  }
  return row.owner_user_id;
}

export function authorizeMcpServerRow(
  db: DatabaseContext,
  serverId: string,
  actorUserId: UserId,
  liveUser: LiveUserState,
  action: string,
): UserId {
  const raw: unknown = db
    .prepareCached('SELECT owner_user_id, scope, shared FROM mcp_servers WHERE id = ?')
    .get(serverId);
  if (raw === undefined) throw createNotFoundError();
  const row = McpServerAclRowSchema.parse(raw);
  if (row.scope === 'system') {
    const canReadShared = action === 'read' && (row.shared === 1 || liveUser.role === 'admin');
    const canManageSystem =
      liveUser.role === 'admin' && liveUser.permissions.has('manage_system_config');
    if (!canReadShared && !canManageSystem) throw createNotFoundError();
    return row.owner_user_id ?? actorUserId;
  }
  if (row.owner_user_id === null || row.owner_user_id !== actorUserId) {
    throw createNotFoundError();
  }
  return row.owner_user_id;
}

export function authorizeProviderRow(
  db: DatabaseContext,
  providerId: string,
  actorUserId: UserId,
  liveUser: LiveUserState,
  action: string,
): UserId {
  if (action !== 'read' && liveUser.role !== 'admin') {
    throw new YiDotError('FORBIDDEN', 'Only active administrators may modify providers', 403);
  }
  const raw: unknown = db.prepareCached('SELECT enabled FROM providers WHERE id = ?').get(providerId);
  if (raw === undefined) throw createNotFoundError();
  const providerRow = ProviderEnabledRowSchema.parse(raw);
  if (action === 'read' && providerRow.enabled !== 1 && liveUser.role !== 'admin') {
    throw createNotFoundError();
  }
  return actorUserId;
}

export function verifyHomeDefaultDotInDb(
  db: DatabaseContext,
  workspaceId: string,
  actorUserId: UserId,
): void {
  const raw: unknown = db
    .prepareCached(
      `SELECT w.is_home, d.is_default, d.status AS dot_status, d.owner_user_id AS dot_owner_user_id
       FROM workspaces w JOIN dots d ON d.id = w.dot_id
       WHERE w.id = ? AND w.owner_user_id = ?`,
    )
    .get(workspaceId, actorUserId);
  if (raw === undefined) throw createNotFoundError();
  const row = OwnerProfileCheckRowSchema.parse(raw);
  if (
    row.is_home !== 1 ||
    row.is_default !== 1 ||
    row.dot_status !== 'active' ||
    row.dot_owner_user_id !== actorUserId
  ) {
    throw new YiDotError(
      'FORBIDDEN',
      'OwnerProfile requires database-verified Home Workspace and active default Dot',
      403,
    );
  }
}
