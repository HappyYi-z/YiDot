import { z } from 'zod';
import { ApprovalOperationSchema, ApprovalStateSchema } from './approvals.js';
import {
  EngineKindSchema,
  ExecutionModeSchema,
  SessionRuntimeStateSchema,
  UserRoleSchema,
  UserStatusSchema,
} from './enums.js';
import {
  ApprovalIdSchema,
  DotIdSchema,
  FenceEpochSchema,
  GrantIdSchema,
  ProviderIdSchema,
  SessionIdSchema,
  Sha256HexSchema,
  TurnIdSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
} from './ids.js';
import { ContextBudgetAssessmentSchema } from './prompt.js';

export const ApiErrorBodySchema = z.object({
  code: z.string().min(1),
  message: z.string(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export const AuthUserSummarySchema = z.object({
  userId: UserIdSchema,
  username: z.string().min(1),
  displayName: z.string().min(1),
  role: UserRoleSchema,
});
export type AuthUserSummary = z.infer<typeof AuthUserSummarySchema>;

export const RegisterResponseSchema = z.object({
  user: AuthUserSummarySchema,
  defaultDot: z.object({ dotId: DotIdSchema }),
  homeWorkspace: z.object({ workspaceId: WorkspaceIdSchema }),
});
export type RegisterResponse = z.infer<typeof RegisterResponseSchema>;

export const LoginResponseSchema = z.object({
  userId: UserIdSchema,
  role: UserRoleSchema,
});
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

export const AuthMeResponseSchema = z.object({
  userId: UserIdSchema,
  username: z.string().min(1),
  displayName: z.string().min(1),
  role: UserRoleSchema,
  status: UserStatusSchema,
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const WorkspaceSummarySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  dotId: DotIdSchema,
  name: z.string().min(1),
  executionMode: ExecutionModeSchema,
  isHome: z.union([z.boolean(), z.number().int()]),
  onboardingState: z.string().optional(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const WorkspaceListResponseSchema = z.object({
  workspaces: z.array(WorkspaceSummarySchema),
});
export type WorkspaceListResponse = z.infer<typeof WorkspaceListResponseSchema>;

export const SessionSummarySchema = z.object({
  sessionId: SessionIdSchema,
  workspaceId: WorkspaceIdSchema.optional(),
  title: z.string().min(1),
  engineKind: EngineKindSchema,
  runtimeState: SessionRuntimeStateSchema,
  updatedAt: z.string().optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionListResponseSchema = z.object({
  sessions: z.array(SessionSummarySchema),
});
export type SessionListResponse = z.infer<typeof SessionListResponseSchema>;

export const CreateSessionResponseSchema = z.object({
  sessionId: SessionIdSchema,
  workspaceId: WorkspaceIdSchema,
  title: z.string().min(1),
  engineKind: EngineKindSchema,
  providerId: ProviderIdSchema.nullable(),
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;

export const PersistedMessageSchema = z.object({
  id: z.string().min(1),
  senderKind: z.enum(['user', 'dot', 'system']),
  senderId: z.string().min(1),
  senderName: z.string().min(1),
  content: z.string(),
  createdAt: z.string().min(1),
});
export type PersistedMessage = z.infer<typeof PersistedMessageSchema>;

export const ApprovalViewSchema = z.object({
  approvalId: ApprovalIdSchema,
  ownerUserId: UserIdSchema,
  sessionId: SessionIdSchema,
  grantId: GrantIdSchema.nullable(),
  operation: ApprovalOperationSchema,
  targetDescriptor: z.string().min(1),
  sourceRuntime: z.enum(['coding', 'durable']),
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
export type ApprovalView = z.infer<typeof ApprovalViewSchema>;

export const ApprovalListResponseSchema = z.object({
  approvals: z.array(ApprovalViewSchema),
});
export type ApprovalListResponse = z.infer<typeof ApprovalListResponseSchema>;

export const ApprovalDecisionResponseSchema = z.object({
  approval: ApprovalViewSchema,
  deduplicated: z.boolean(),
});
export type ApprovalDecisionResponse = z.infer<typeof ApprovalDecisionResponseSchema>;

export const CapabilityPreviewFreshnessSchema = z.enum([
  'none',
  'current',
  'stale_profile',
  'stale_config',
]);

export const CapabilityPreviewViewSchema = z.object({
  sessionId: SessionIdSchema,
  dotId: DotIdSchema,
  freshness: CapabilityPreviewFreshnessSchema,
  expectedDotIdentityHash: Sha256HexSchema,
  expectedConfigFingerprint: Sha256HexSchema,
  promptHash: Sha256HexSchema,
  skillManifestHash: Sha256HexSchema,
  mcpManifestHash: Sha256HexSchema,
  estimatedStartupTokens: z.number().int().nonnegative(),
  lastRunAt: UtcIsoTimestampSchema.nullable(),
});
export type CapabilityPreviewView = z.infer<typeof CapabilityPreviewViewSchema>;

export const DurableQueueViewSchema = z.object({
  scheduling: z.enum(['paused', 'running', 'closing']),
  fenceEpoch: z.number().int().nonnegative(),
  runtimeState: SessionRuntimeStateSchema,
  liveTaskIds: z.array(z.number().int().positive()),
  pendingSubmissionCount: z.number().int().nonnegative(),
  queueDigest: Sha256HexSchema,
});
export type DurableQueueView = z.infer<typeof DurableQueueViewSchema>;

export const SessionSnapshotResponseSchema = z.object({
  session: SessionSummarySchema,
  messages: z.array(PersistedMessageSchema),
  approvals: z.array(ApprovalViewSchema),
  preview: CapabilityPreviewViewSchema,
  budget: ContextBudgetAssessmentSchema,
  latestSeq: z.number().int().nonnegative(),
  durableQueue: DurableQueueViewSchema.nullable().optional(),
});
export type SessionSnapshotResponse = z.infer<typeof SessionSnapshotResponseSchema>;

export const SingleTurnResponseSchema = z.object({
  engineKind: EngineKindSchema,
  status: z.enum(['completed', 'failed', 'aborted', 'pending']).default('completed'),
  sessionId: SessionIdSchema,
  workspaceId: WorkspaceIdSchema,
  turnId: TurnIdSchema,
  replyText: z.string(),
  committedCursor: z
    .object({
      timestamp: UtcIsoTimestampSchema,
      messageId: z.string().min(1),
    })
    .nullable(),
  receiptId: z.string().min(1).optional(),
  recordedAt: UtcIsoTimestampSchema,
});
export type SingleTurnResponse = z.infer<typeof SingleTurnResponseSchema>;

export const StopSessionResponseSchema = z.object({
  stopped: z.boolean(),
  sessionId: SessionIdSchema,
});
export type StopSessionResponse = z.infer<typeof StopSessionResponseSchema>;
