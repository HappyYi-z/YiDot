import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ApprovalIdSchema,
  ApprovalOperationSchema,
  ApprovalStateSchema,
  FenceEpochSchema,
  GrantIdSchema,
  SessionIdSchema,
  Sha256HexSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
  YiDotError,
  parseGrantId,
  toUtcIsoTimestamp,
  type ApprovalId,
  type ApprovalOperation,
  type FenceEpoch,
  type GrantId,
  type SessionId,
  type Sha256Hex,
  type UserId,
  type UtcIsoTimestamp,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import {
  ApprovalSourceRuntimeSchema,
  GrantScopeKindSchema,
  type ApprovalRecord,
  type ApprovalSourceRuntime,
  type AuthorizedResource,
  type Clock,
  type GrantRecord,
  type GrantScopeKind,
} from './types.js';

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

export const GrantRowSchema = z.object({
  id: GrantIdSchema,
  owner_user_id: UserIdSchema,
  scope_kind: GrantScopeKindSchema,
  scope_id: z.string().min(1),
  allowed_tools_json: z.string(),
  max_calls: z.number().int().nonnegative(),
  calls_used: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  expires_at: UtcIsoTimestampSchema,
  revoked_at: UtcIsoTimestampSchema.nullable(),
  created_at: UtcIsoTimestampSchema,
});
export type GrantRow = z.infer<typeof GrantRowSchema>;

export const ApprovalRowSchema = z.object({
  id: ApprovalIdSchema,
  owner_user_id: UserIdSchema,
  session_id: SessionIdSchema,
  grant_id: GrantIdSchema.nullable(),
  operation_kind: z.string().min(1),
  target_descriptor: z.string().min(1),
  source_runtime: ApprovalSourceRuntimeSchema,
  source_key: z.string().min(1),
  intent_json: z.string(),
  parameters_digest: Sha256HexSchema,
  arguments_ciphertext: z.string().min(1),
  fence_epoch: FenceEpochSchema,
  state: ApprovalStateSchema,
  created_at: UtcIsoTimestampSchema,
  expires_at: UtcIsoTimestampSchema,
  decided_at: UtcIsoTimestampSchema.nullable(),
  dispatched_at: UtcIsoTimestampSchema.nullable(),
  dispatch_owner: z.string().nullable(),
  settled_at: UtcIsoTimestampSchema.nullable(),
  result_ciphertext: z.string().nullable(),
  result_digest: Sha256HexSchema.nullable(),
  resolution: z.string().nullable(),
});
export type ApprovalRow = z.infer<typeof ApprovalRowSchema>;

export const SessionFenceRowSchema = z.object({
  id: SessionIdSchema,
  owner_user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema,
  fence_epoch: FenceEpochSchema,
});
export type SessionFenceRow = z.infer<typeof SessionFenceRowSchema>;

export const AllowedToolsArraySchema = z.array(z.string().min(1));
export const IdempotencyCheckRowSchema = z.object({
  payload_digest: Sha256HexSchema,
  response_json: z.string(),
});
export const ApprovalOwnerStateRowSchema = z.object({ owner_user_id: z.string(), state: z.string() });
export const ApprovalCiphertextRowSchema = z.object({ arguments_ciphertext: z.string().min(1) });
export const ApprovalResultCiphertextRowSchema = z.object({ result_ciphertext: z.string().nullable() });

export interface IssueGrantInput {
  readonly grantId?: GrantId;
  readonly ownerUserId: UserId;
  readonly scopeKind: GrantScopeKind;
  readonly scopeId: string;
  readonly allowedTools: readonly string[];
  readonly maxCalls: number;
  readonly expiresAt: UtcIsoTimestamp;
}

export interface RevokeGrantResult {
  readonly grant: GrantRecord;
  readonly cancelledApprovals: number;
  readonly uncertainApprovals: number;
}

export interface ProposeApprovalInput {
  readonly approvalId?: ApprovalId;
  readonly ownerUserId: UserId;
  readonly sessionId: SessionId;
  readonly grantId?: GrantId | null;
  readonly operation: ApprovalOperation;
  readonly targetDescriptor: string;
  readonly sourceRuntime: ApprovalSourceRuntime;
  readonly sourceKey: string;
  readonly argumentsPayload: Record<string, unknown>;
  readonly expiresAt: UtcIsoTimestamp;
  readonly fenceEpoch?: FenceEpoch;
  /** Explicitly ignored per INV-L6-07: tool metadata never bypasses approval. */
  readonly readOnlyHint?: boolean;
}

export interface DecideApprovalResult {
  readonly approval: ApprovalRecord;
  readonly deduplicated: boolean;
}

export interface ExecuteWithClaimInput<TResult> {
  readonly approvalId: ApprovalId;
  readonly ownerUserId: UserId;
  readonly sessionId: SessionId;
  readonly parametersDigest: Sha256Hex;
  readonly fenceEpoch: FenceEpoch;
  readonly dispatchOwner: string;
  readonly resultSchema: z.ZodType<TResult>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly dispatchFn: (ctx: { readonly signal: AbortSignal }) => Promise<{
    readonly result: unknown;
    readonly resultDigest?: Sha256Hex;
  }>;
}

export type ExecuteWithClaimOutcome<TResult> =
  | { readonly status: 'not_sent'; readonly reason: 'not_approved' | 'stale_fence' }
  | { readonly status: 'completed'; readonly approval: ApprovalRecord; readonly result: TResult }
  | { readonly status: 'uncertain'; readonly approval: ApprovalRecord; readonly reason: string };

export interface CancelScopeResult {
  readonly cancelledCount: number;
  readonly uncertainCount: number;
}

export const APPROVAL_SELECT_COLUMNS = `
  id, owner_user_id, session_id, grant_id, operation_kind, target_descriptor,
  source_runtime, source_key, intent_json, parameters_digest, arguments_ciphertext,
  fence_epoch, state, created_at, expires_at, decided_at, dispatched_at,
  dispatch_owner, settled_at, result_ciphertext, result_digest, resolution
`;

export const GRANT_SELECT_COLUMNS = `
  id, owner_user_id, scope_kind, scope_id, allowed_tools_json,
  max_calls, calls_used, revision, expires_at, revoked_at, created_at
`;

export function validateAllowedTools(tools: readonly string[]): string[] {
  const deduped = new Set<string>();
  for (const tool of tools) {
    const trimmed = tool.trim();
    if (trimmed.length === 0 || trimmed.includes('*') || CONTROL_CHAR_REGEX.test(trimmed)) {
      throw new YiDotError('VALIDATION_FAILED', `Invalid tool allowlist entry '${tool}'`, 400);
    }
    deduped.add(trimmed);
  }
  return [...deduped].sort();
}

export function isOperationAllowedByGrant(
  operation: ApprovalOperation,
  allowedTools: readonly string[],
): boolean {
  switch (operation.kind) {
    case 'mcp.call':
      return (
        allowedTools.includes(operation.registeredName) ||
        allowedTools.includes(operation.toolName)
      );
    case 'artifact.create_private':
      return allowedTools.includes('artifact.create_private');
    case 'device.call':
      return (
        allowedTools.includes(operation.capability) ||
        allowedTools.includes(`${operation.deviceId}:${operation.capability}`)
      );
  }
}

export function rowToGrantRecord(row: GrantRow): GrantRecord {
  return Object.freeze({
    grantId: row.id,
    ownerUserId: row.owner_user_id,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    allowedTools: AllowedToolsArraySchema.parse(JSON.parse(row.allowed_tools_json)),
    maxCalls: row.max_calls,
    callsUsed: row.calls_used,
    revision: row.revision,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  });
}

export function rowToApprovalRecord(row: ApprovalRow): ApprovalRecord {
  return Object.freeze({
    approvalId: row.id,
    ownerUserId: row.owner_user_id,
    sessionId: row.session_id,
    grantId: row.grant_id,
    operation: ApprovalOperationSchema.parse(JSON.parse(row.intent_json)),
    targetDescriptor: row.target_descriptor,
    sourceRuntime: row.source_runtime,
    sourceKey: row.source_key,
    parametersDigest: row.parameters_digest,
    fenceEpoch: row.fence_epoch,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    dispatchedAt: row.dispatched_at,
    dispatchOwner: row.dispatch_owner,
    settledAt: row.settled_at,
    resultDigest: row.result_digest,
    resolution: row.resolution,
  });
}

export function requireGrantRow(db: DatabaseContext, grantId: GrantId, ownerUserId: UserId): GrantRow {
  const raw: unknown = db
    .prepareCached(`SELECT ${GRANT_SELECT_COLUMNS} FROM grants WHERE id = ? AND owner_user_id = ?`)
    .get(grantId, ownerUserId);
  if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
  return GrantRowSchema.parse(raw);
}

export function requireApprovalRow(db: DatabaseContext, approvalId: ApprovalId, ownerUserId: UserId): ApprovalRow {
  const raw: unknown = db
    .prepareCached(`SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals WHERE id = ? AND owner_user_id = ?`)
    .get(approvalId, ownerUserId);
  if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
  return ApprovalRowSchema.parse(raw);
}

export function isGrantCurrentlyValid(
  db: DatabaseContext,
  grantId: GrantId,
  ownerUserId: UserId,
  nowIso: UtcIsoTimestamp,
): boolean {
  const raw: unknown = db
    .prepareCached(`SELECT ${GRANT_SELECT_COLUMNS} FROM grants WHERE id = ? AND owner_user_id = ?`)
    .get(grantId, ownerUserId);
  if (raw === undefined) return false;
  const grant = GrantRowSchema.parse(raw);
  return grant.revoked_at === null && nowIso < grant.expires_at && grant.calls_used < grant.max_calls;
}

export function assertGrantUsable(
  db: DatabaseContext,
  grantId: GrantId,
  ownerUserId: UserId,
  sessionId: SessionId,
  workspaceId: string,
  operation: ApprovalOperation,
  nowIso: UtcIsoTimestamp,
): void {
  const raw: unknown = db
    .prepareCached(`SELECT ${GRANT_SELECT_COLUMNS} FROM grants WHERE id = ? AND owner_user_id = ?`)
    .get(grantId, ownerUserId);
  if (raw === undefined) {
    throw new YiDotError('GRANT_INVALID', 'Grant not found or not owned by user', 403);
  }
  const grant = GrantRowSchema.parse(raw);
  if (grant.revoked_at !== null || nowIso >= grant.expires_at || grant.calls_used >= grant.max_calls) {
    throw new YiDotError('GRANT_INVALID', 'Grant is revoked, expired, or exhausted', 403);
  }
  if (grant.scope_kind === 'session' && grant.scope_id !== sessionId) {
    throw new YiDotError('GRANT_INVALID', 'Grant scope does not match session', 403);
  }
  if (grant.scope_kind === 'workspace' && grant.scope_id !== workspaceId) {
    throw new YiDotError('GRANT_INVALID', 'Grant scope does not match workspace', 403);
  }
  const allowedTools = AllowedToolsArraySchema.parse(JSON.parse(grant.allowed_tools_json));
  if (!isOperationAllowedByGrant(operation, allowedTools)) {
    throw new YiDotError('GRANT_INVALID', 'Operation is not permitted by grant allowlist', 403);
  }
}

export function insertGrantRecord(db: DatabaseContext, clock: Clock, input: IssueGrantInput): GrantRecord {
  const expiresParsed = UtcIsoTimestampSchema.safeParse(input.expiresAt);
  if (!expiresParsed.success) {
    throw new YiDotError('VALIDATION_FAILED', 'Grant expiresAt must be canonical UTC ISO-8601', 400);
  }
  if (!Number.isInteger(input.maxCalls) || input.maxCalls < 0) {
    throw new YiDotError('VALIDATION_FAILED', 'Grant maxCalls must be a non-negative integer', 400);
  }
  if (input.scopeId.trim().length === 0 || CONTROL_CHAR_REGEX.test(input.scopeId)) {
    throw new YiDotError('VALIDATION_FAILED', 'Grant scopeId is invalid', 400);
  }
  const nowIso = toUtcIsoTimestamp(clock.now());
  if (expiresParsed.data <= nowIso) {
    throw new YiDotError('VALIDATION_FAILED', 'Grant expiresAt must be in the future', 400);
  }
  const allowedTools = validateAllowedTools(input.allowedTools);
  const grantId = input.grantId ?? parseGrantId(`grt_${crypto.randomUUID()}`);

  return db.transaction(() => {
    db.prepareCached(
      `INSERT INTO grants(
         id, owner_user_id, scope_kind, scope_id, allowed_tools_json,
         max_calls, calls_used, revision, expires_at, revoked_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, NULL, ?)`,
    ).run(
      grantId,
      input.ownerUserId,
      input.scopeKind,
      input.scopeId,
      JSON.stringify(allowedTools),
      input.maxCalls,
      expiresParsed.data,
      nowIso,
    );
    return rowToGrantRecord(requireGrantRow(db, grantId, input.ownerUserId));
  }, 'immediate');
}

export function revokeGrantAndCascade(
  db: DatabaseContext,
  clock: Clock,
  witness: AuthorizedResource<'grant'>,
  reason: string,
): RevokeGrantResult {
  if (witness.action !== 'modify' && witness.action !== 'delete') {
    throw new YiDotError('FORBIDDEN', 'Revoking a grant requires a modify or delete witness', 403);
  }
  const nowIso = toUtcIsoTimestamp(clock.now());
  return db.transaction(() => {
    const existing = requireGrantRow(db, witness.resourceId, witness.ownerUserId);
    if (existing.revoked_at === null) {
      db.prepareCached(
        'UPDATE grants SET revoked_at = ?, revision = revision + 1 WHERE id = ? AND owner_user_id = ?',
      ).run(nowIso, witness.resourceId, witness.ownerUserId);
    }
    const cancelled = db
      .prepareCached(
        `UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = ?
         WHERE grant_id = ? AND owner_user_id = ? AND state IN ('pending', 'approved')`,
      )
      .run(nowIso, reason, witness.resourceId, witness.ownerUserId);
    const uncertain = db
      .prepareCached(
        `UPDATE approvals SET state = 'uncertain', settled_at = ?, resolution = ?
         WHERE grant_id = ? AND owner_user_id = ? AND state = 'dispatching'`,
      )
      .run(nowIso, reason, witness.resourceId, witness.ownerUserId);
    return {
      grant: rowToGrantRecord(requireGrantRow(db, witness.resourceId, witness.ownerUserId)),
      cancelledApprovals: Number(cancelled.changes),
      uncertainApprovals: Number(uncertain.changes),
    };
  }, 'immediate');
}
