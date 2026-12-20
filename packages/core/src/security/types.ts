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
  type ApprovalId,
  type ChannelAccountId,
  type DotId,
  type GoalId,
  type GrantId,
  type HandoffId,
  type McpServerId,
  type MemoryId,
  type Permission,
  type ProviderId,
  type RoomId,
  type ScheduleId,
  type SessionId,
  type Sha256Hex,
  type TurnId,
  type UserId,
  type UserRole,
  type UserStatus,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';

/**
 * Private unforgeable capability witness symbols used strictly inside `packages/core/src/security`.
 * MUST NEVER be exported from `packages/core/src/security/index.ts` or `@yidot/core`.
 */
export const AUTH_WITNESS_CAP: unique symbol = Symbol('YiDotAuthWitness');
export const HOST_EXEC_WITNESS_CAP: unique symbol = Symbol('YiDotHostExecWitness');
export const STOP_ONLY_WITNESS_CAP: unique symbol = Symbol('YiDotStopOnlyWitness');
export const MOUNT_PLAN_WITNESS_CAP: unique symbol = Symbol('YiDotMountPlanWitness');

export interface Clock {
  now(): Date;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
};

export const SealedEnvelopeSchema = z
  .string()
  .regex(/^v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]*$/)
  .brand<'SealedEnvelope'>();
export type SealedEnvelope = z.infer<typeof SealedEnvelopeSchema>;
export const parseSealedEnvelope = (input: unknown): SealedEnvelope =>
  SealedEnvelopeSchema.parse(input);

export const SecretPurposeSchema = z.enum([
  'provider.api_key',
  'channel.credentials',
  'mcp.secrets',
  'workspace.env',
  'approval.arguments',
  'approval.result',
  'telemetry.credentials',
]);
export type SecretPurpose = z.infer<typeof SecretPurposeSchema>;

export interface SecretAadContext {
  readonly ownerUserId: UserId | 'system';
  readonly recordId: string;
  readonly purpose: SecretPurpose;
}

export const TokenPurposeSchema = z.enum(['browser.session', 'machine.callback']);
export type TokenPurpose = z.infer<typeof TokenPurposeSchema>;

export const AccessSurfaceSchema = z.enum(['http', 'ws', 'channel', 'tool_ipc']);
export type AccessSurface = z.infer<typeof AccessSurfaceSchema>;

export interface AuthPrincipal {
  readonly userId: UserId;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly permissions: ReadonlySet<Permission>;
  readonly authSessionId: string;
  readonly surface: AccessSurface;
}

export type ResourceTarget =
  | { readonly kind: 'workspace'; readonly id: WorkspaceId }
  | { readonly kind: 'session'; readonly id: SessionId }
  | { readonly kind: 'memory'; readonly id: MemoryId }
  | { readonly kind: 'schedule'; readonly id: ScheduleId }
  | { readonly kind: 'goal'; readonly id: GoalId }
  | { readonly kind: 'room'; readonly id: RoomId }
  | { readonly kind: 'handoff'; readonly id: HandoffId }
  | { readonly kind: 'approval'; readonly id: ApprovalId }
  | { readonly kind: 'grant'; readonly id: GrantId }
  | { readonly kind: 'dot'; readonly id: DotId }
  | { readonly kind: 'mcp_server'; readonly id: McpServerId }
  | { readonly kind: 'provider'; readonly id: ProviderId }
  | { readonly kind: 'channel_account'; readonly id: ChannelAccountId };

export type ResourceAction = 'read' | 'modify' | 'delete' | 'change_dot' | 'decide';

export type AuthorizedResource<TKind extends ResourceTarget['kind'] = ResourceTarget['kind']> = {
  readonly [K in TKind]: {
    readonly [AUTH_WITNESS_CAP]: true;
    readonly kind: K;
    readonly resourceId: Extract<ResourceTarget, { readonly kind: K }>['id'];
    readonly ownerUserId: UserId;
    readonly actor: AuthPrincipal;
    readonly action: ResourceAction;
  };
}[TKind];

export interface HostExecutionWitness {
  readonly [HOST_EXEC_WITNESS_CAP]: true;
  readonly ownerUserId: UserId;
  readonly verifiedAt: UtcIsoTimestamp;
  readonly revocationEpoch: number;
}

export interface StopOnlyWitness {
  readonly [STOP_ONLY_WITNESS_CAP]: true;
  readonly ownerUserId: UserId;
  readonly sessionId: SessionId;
  readonly actorUserId: UserId;
}

export interface VerifiedMountSpec {
  readonly realHostPath: string;
  readonly containerTargetPath: string;
  readonly readonly: boolean;
}

export interface VerifiedMountPlan {
  readonly [MOUNT_PLAN_WITNESS_CAP]: true;
  readonly mounts: readonly VerifiedMountSpec[];
  readonly allowlistDigest: Sha256Hex;
  readonly validatedAt: UtcIsoTimestamp;
}

export interface ExecutionContextTag {
  readonly origin: 'human_turn' | 'schedule' | 'subtask' | 'goal';
  readonly workspaceId: WorkspaceId;
  readonly isHomeWorkspace: boolean;
  readonly isDefaultDot: boolean;
  readonly turnId?: TurnId;
}

export const GrantScopeKindSchema = z.enum(['session', 'handoff', 'workspace']);
export type GrantScopeKind = z.infer<typeof GrantScopeKindSchema>;

export const GrantRecordSchema = z.object({
  grantId: GrantIdSchema,
  ownerUserId: UserIdSchema,
  scopeKind: GrantScopeKindSchema,
  scopeId: z.string().min(1),
  allowedTools: z.array(z.string().min(1)),
  maxCalls: z.number().int().nonnegative(),
  callsUsed: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  expiresAt: UtcIsoTimestampSchema,
  revokedAt: UtcIsoTimestampSchema.nullable(),
  createdAt: UtcIsoTimestampSchema,
});
export type GrantRecord = Readonly<z.infer<typeof GrantRecordSchema>>;

export const ApprovalSourceRuntimeSchema = z.enum(['coding', 'durable']);
export type ApprovalSourceRuntime = z.infer<typeof ApprovalSourceRuntimeSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: ApprovalIdSchema,
  ownerUserId: UserIdSchema,
  sessionId: SessionIdSchema,
  grantId: GrantIdSchema.nullable(),
  operation: ApprovalOperationSchema,
  targetDescriptor: z.string().min(1),
  sourceRuntime: ApprovalSourceRuntimeSchema,
  sourceKey: z.string().min(1),
  parametersDigest: Sha256HexSchema,
  fenceEpoch: FenceEpochSchema,
  state: ApprovalStateSchema,
  createdAt: UtcIsoTimestampSchema,
  expiresAt: UtcIsoTimestampSchema,
  decidedAt: UtcIsoTimestampSchema.nullable(),
  dispatchedAt: UtcIsoTimestampSchema.nullable(),
  dispatchOwner: z.string().nullable(),
  settledAt: UtcIsoTimestampSchema.nullable(),
  resultDigest: Sha256HexSchema.nullable(),
  resolution: z.string().nullable(),
});
export type ApprovalRecord = Readonly<z.infer<typeof ApprovalRecordSchema>>;

/** Narrow L6 remote device dispatch seam (ADR-0001 D2; no heavy device runtime in v1). */
export interface DeviceDispatchTransport {
  dispatch(input: {
    readonly deviceId: string;
    readonly capability: string;
    readonly resourcePath: string;
    readonly args: Record<string, unknown>;
    readonly signal: AbortSignal;
    readonly markDispatched: () => void;
  }): Promise<{ readonly payload: unknown }>;
}

/** Compile-time prohibition against passing async PromiseLike callbacks into synchronous SQLite transactions. */
export type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;
