import { z } from 'zod';
import {
  ApprovalIdSchema, DotIdSchema, DurableTaskTokenSchema, FenceEpochSchema, GoalIdSchema,
  GrantIdSchema, HandoffIdSchema, InputIdSchema, QueueControlIdSchema, QueueDigestSchema,
  RequestIdSchema, SessionIdSchema, SessionRuntimeStateSchema, Sha256HexSchema, UserIdSchema,
  WorkspaceIdSchema,
  type ApprovalDispatchPort, type DotId, type DurableTaskToken, type FenceEpoch, type GoalId,
  type GrantId, type HandoffId, type InputId, type ProviderId, type QueueControlId, type QueueDigest,
  type RequestId, type RuntimeEvent, type SchedulerLeaseToken, type SessionId, type SessionRuntimeState,
  type Sha256Hex, type UserId, type WorkspaceId,
} from '@yidot/protocol';

export const OWNERSHIP_CAPABILITY: unique symbol = Symbol('YiDotDurableOwnership');

export interface DurableOwnershipLease {
  readonly [OWNERSHIP_CAPABILITY]: true;
  readonly sessionId: SessionId;
  readonly canonicalDatabasePath: string;
  readonly coordinatorPath: string;
  readonly fenceEpoch: FenceEpoch;
  readonly isReleased: boolean;
  assertLive(): void;
  release(): void;
}

export const SessionOriginKindSchema = z.enum([
  'private',
  'room_handoff',
  'goal',
  'schedule',
]);
export type SessionOriginKind = z.infer<typeof SessionOriginKindSchema>;

export const SessionDbRowSchema = z.object({
  id: SessionIdSchema,
  workspace_id: WorkspaceIdSchema,
  owner_user_id: UserIdSchema,
  engine_kind: z.enum(['coding', 'durable']),
  runtime_state: SessionRuntimeStateSchema,
  config_fingerprint: Sha256HexSchema,
  fence_epoch: FenceEpochSchema,
  origin_kind: SessionOriginKindSchema.nullable(),
  origin_id: z.string().nullable(),
});
export type SessionDbRow = z.infer<typeof SessionDbRowSchema>;

export const InputReceiptStateSchema = z.enum(['admitted', 'submitted', 'completed', 'failed']);
export type InputReceiptState = z.infer<typeof InputReceiptStateSchema>;

export const InputReceiptRowSchema = z.object({
  id: InputIdSchema,
  session_id: SessionIdSchema,
  request_id: RequestIdSchema,
  payload_json: z.string(),
  payload_digest: Sha256HexSchema,
  submission_id: z.number().int().positive().nullable(),
  answer_message_id: z.string().nullable(),
  state: InputReceiptStateSchema,
  failure_json: z.string().nullable(),
  fence_epoch: FenceEpochSchema,
  created_at: z.string(),
  completed_at: z.string().nullable(),
});
export type InputReceiptRow = z.infer<typeof InputReceiptRowSchema>;

export type InputReceiptRecord =
  | {
      readonly state: 'admitted';
      readonly inputId: InputId;
      readonly sessionId: SessionId;
      readonly requestId: RequestId;
      readonly payloadDigest: Sha256Hex;
      readonly fenceEpoch: FenceEpoch;
    }
  | {
      readonly state: 'submitted';
      readonly inputId: InputId;
      readonly sessionId: SessionId;
      readonly requestId: RequestId;
      readonly payloadDigest: Sha256Hex;
      readonly fenceEpoch: FenceEpoch;
      readonly submissionId: number;
    }
  | {
      readonly state: 'completed';
      readonly inputId: InputId;
      readonly sessionId: SessionId;
      readonly requestId: RequestId;
      readonly payloadDigest: Sha256Hex;
      readonly fenceEpoch: FenceEpoch;
      readonly submissionId: number;
      readonly answerMessageId: string | null;
    }
  | {
      readonly state: 'failed';
      readonly inputId: InputId;
      readonly sessionId: SessionId;
      readonly requestId: RequestId;
      readonly payloadDigest: Sha256Hex;
      readonly fenceEpoch: FenceEpoch;
      readonly submissionId?: number;
      readonly failureCode: string;
      readonly failureMessage: string;
    };

export const QueueControlCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('edit'),
    targetInputId: InputIdSchema,
    newContent: z.string().min(1),
  }),
  z.object({
    kind: z.literal('cancel'),
    targetInputId: InputIdSchema,
  }),
  z.object({
    kind: z.literal('steer'),
    targetInputId: InputIdSchema,
  }),
  z.object({
    kind: z.literal('reorder'),
    orderedInputIds: z.tuple([InputIdSchema]).rest(InputIdSchema),
  }),
  z.object({
    kind: z.literal('abort_task'),
    taskId: DurableTaskTokenSchema,
  }),
]);
export type QueueControlCommand = z.infer<typeof QueueControlCommandSchema>;

export const QueueControlStateSchema = z.enum(['pending', 'applied', 'rejected']);
export type QueueControlState = z.infer<typeof QueueControlStateSchema>;

export const QueueControlRowSchema = z.object({
  id: QueueControlIdSchema,
  session_id: SessionIdSchema,
  request_id: RequestIdSchema,
  expected_queue_digest: QueueDigestSchema,
  command_json: z.string(),
  command_digest: Sha256HexSchema,
  state: QueueControlStateSchema,
  reason: z.string().nullable(),
  fence_epoch: FenceEpochSchema,
  created_at: z.string(),
  settled_at: z.string().nullable(),
});
export type QueueControlRow = z.infer<typeof QueueControlRowSchema>;

export interface QueueControlRequest {
  readonly requestId: RequestId;
  readonly expectedQueueDigest: QueueDigest;
  readonly command: QueueControlCommand;
}

export interface QueueControlReceipt {
  readonly controlId: QueueControlId;
  readonly sessionId: SessionId;
  readonly requestId: RequestId;
  readonly state: 'applied' | 'rejected';
  readonly currentQueueDigest: QueueDigest;
  readonly reason?: string;
}

export const GoalStateSchema = z.enum(['active', 'paused', 'completed', 'cancelled', 'failed']);
export type GoalState = z.infer<typeof GoalStateSchema>;

export const GoalEvidenceSchema = z.object({
  kind: z.enum(['artifact_hash', 'approval_receipt']),
  refId: z.string().min(1),
  digest: Sha256HexSchema,
  verifiedAt: z.string().min(1),
});
export type GoalEvidence = z.infer<typeof GoalEvidenceSchema>;

export const GoalRowSchema = z.object({
  id: GoalIdSchema,
  owner_user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema,
  session_id: SessionIdSchema.nullable(),
  objective: z.string().min(1),
  criteria_json: z.string(),
  frozen_context_digest: Sha256HexSchema,
  state: GoalStateSchema,
  budget_max_runs: z.number().int().positive(),
  runs_used: z.number().int().nonnegative(),
  evidence_json: z.string(),
  revision: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type GoalRow = z.infer<typeof GoalRowSchema>;

export interface GoalRecord {
  readonly goalId: GoalId;
  readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId | null;
  readonly objective: string;
  readonly criteria: readonly string[];
  readonly frozenContextDigest: Sha256Hex;
  readonly state: GoalState;
  readonly budgetMaxRuns: number;
  readonly runsUsed: number;
  readonly evidence: readonly GoalEvidence[];
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const HandoffOriginKindSchema = z.enum(['room', 'goal']);
export type HandoffOriginKind = z.infer<typeof HandoffOriginKindSchema>;

export const HandoffStateSchema = z.enum([
  'pending',
  'running',
  'paused',
  'completed',
  'cancelled',
  'failed',
  'uncertain',
]);
export type HandoffState = z.infer<typeof HandoffStateSchema>;

export const HandoffRowSchema = z.object({
  id: HandoffIdSchema,
  owner_user_id: UserIdSchema,
  origin_kind: HandoffOriginKindSchema,
  origin_id: z.string().min(1),
  source_message_id: z.string().nullable(),
  target_dot_id: DotIdSchema,
  session_id: SessionIdSchema,
  grant_id: GrantIdSchema,
  state: HandoffStateSchema,
  revision: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type HandoffRow = z.infer<typeof HandoffRowSchema>;

export interface HandoffRecord {
  readonly handoffId: HandoffId;
  readonly ownerUserId: UserId;
  readonly originKind: HandoffOriginKind;
  readonly originId: string;
  readonly sourceMessageId: string | null;
  readonly targetDotId: DotId;
  readonly sessionId: SessionId;
  readonly grantId: GrantId;
  readonly state: HandoffState;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DurableSessionSnapshot {
  readonly sessionId: SessionId;
  readonly scheduling: 'paused' | 'running' | 'closing';
  readonly fenceEpoch: FenceEpoch;
  readonly runtimeState: SessionRuntimeState;
  readonly liveTaskIds: readonly DurableTaskToken[];
  readonly pendingSubmissionCount: number;
  readonly queueDigest: QueueDigest;
}

export interface DurableInputSubmission {
  readonly requestId: RequestId;
  readonly content: string;
  readonly whenBusy?: 'steer' | 'followUp' | 'reject';
}

export interface InputAdmissionResult {
  readonly receipt: InputReceiptRecord;
  readonly deduplicated: boolean;
}

export interface DurableVerificationContext {
  readonly ownerUserId: UserId;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly goalLease?: {
    readonly goalId: GoalId;
    readonly leaseToken: SchedulerLeaseToken;
  };
  verifyOwnerAndAcl(): Promise<void>;
  verifyGoalLease?(goalId: GoalId, leaseToken: SchedulerLeaseToken): Promise<boolean>;
}

export type DurableBlockReason =
  | { readonly code: 'STORAGE_MISSING_OR_CORRUPT'; readonly detail: string }
  | { readonly code: 'BACKUP_SKEW_OR_DIGEST_MISMATCH'; readonly detail: string }
  | {
      readonly code: 'CONFIG_FINGERPRINT_DRIFT';
      readonly expected: Sha256Hex;
      readonly actual: Sha256Hex;
    }
  | { readonly code: 'OWNER_OR_ACL_REVOKED'; readonly detail: string }
  | { readonly code: 'GOAL_LEASE_REQUIRED'; readonly goalId: GoalId };

export type SessionActivationOutcome =
  | { readonly kind: 'activated'; readonly session: ActivatedDurableSession }
  | {
      readonly kind: 'blocked';
      readonly session: BlockedDurableSession;
      readonly reason: DurableBlockReason;
    };

export interface StopOnlyResult {
  readonly sessionId: SessionId;
  readonly aborted: boolean;
  readonly withdrawnWrites: number;
}

export interface UnverifiedDurableSession {
  readonly phase: 'unverified';
  readonly sessionId: SessionId;
  readonly fenceEpoch: FenceEpoch;
  inspect(): Promise<DurableSessionSnapshot>;
  verifyAndActivate(ctx: DurableVerificationContext): Promise<SessionActivationOutcome>;
  close(): Promise<void>;
}

export interface DurableHostToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodType;
  readonly replay?: 'safe' | 'unsafe';
  execute(
    args: unknown,
    context: { readonly sessionId: SessionId; readonly signal: AbortSignal },
  ): Promise<{ readonly output: string; readonly isError: boolean }>;
}

export interface DurableAgentConfig {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly instructions: string;
}

export type DurableSubmissionSettlement =
  | { readonly status: 'completed'; readonly answerEntryId: string; readonly replyText: string }
  | { readonly status: 'aborted'; readonly reason: string; readonly detail: string }
  | { readonly status: 'failed'; readonly reason: string; readonly detail: string };

export interface ActivatedDurableSession {
  readonly phase: 'activated';
  readonly sessionId: SessionId;
  readonly fenceEpoch: FenceEpoch;
  inspect(): Promise<DurableSessionSnapshot>;
  configureAgent(config: DurableAgentConfig): Promise<void>;
  submitInput(input: DurableInputSubmission): Promise<InputAdmissionResult>;
  awaitSubmission(submissionId: number): Promise<DurableSubmissionSettlement>;
  readSubmissionAnswer(submissionId: number): Promise<DurableSubmissionSettlement>;
  applyQueueControl(cmd: QueueControlRequest): Promise<QueueControlReceipt>;
  abortTask(taskId: DurableTaskToken): Promise<'marked' | 'terminal' | 'not_found'>;
  abortConversation(options?: { readonly includeBackground?: boolean }): Promise<void>;
  watchEvents(listener: (event: RuntimeEvent) => void): () => void;
  close(): Promise<void>;
}

export interface StopOnlyDurableSession {
  readonly phase: 'stop_only';
  readonly sessionId: SessionId;
  readonly fenceEpoch: FenceEpoch;
  abortAllAndClose(): Promise<StopOnlyResult>;
}

export interface BlockedDurableSession {
  readonly phase: 'blocked';
  readonly sessionId: SessionId;
  readonly reason: DurableBlockReason;
  close(): Promise<void>;
}

export type { ApprovalDispatchPort };

export const ApprovalIdRefSchema = ApprovalIdSchema;
