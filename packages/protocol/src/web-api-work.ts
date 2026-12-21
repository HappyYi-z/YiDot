import { z } from 'zod';
import { ProviderApiKindSchema } from './enums.js';
import { StreamEventSchema } from './events.js';
import {
  DotIdSchema,
  GoalIdSchema,
  GrantIdSchema,
  HandoffIdSchema,
  InputIdSchema,
  ProviderIdSchema,
  QueueControlIdSchema,
  RoomIdSchema,
  ScheduleIdSchema,
  SessionIdSchema,
  Sha256HexSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
} from './ids.js';
import { MemoryItemSchema } from './memory.js';

export const DotSkillPolicyViewSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inherit') }),
  z.object({ mode: z.literal('disabled') }),
  z.object({ mode: z.literal('custom'), ids: z.array(z.string().min(1)) }),
]);

export const DotPromptsViewSchema = z.object({
  identity: z.string(),
  soul: z.string(),
  workflow: z.string(),
  tools: z.string(),
});
export type DotPromptsView = z.infer<typeof DotPromptsViewSchema>;

export const DotPolicyViewSchema = z.object({
  managedSkills: DotSkillPolicyViewSchema,
  hostSkills: DotSkillPolicyViewSchema,
  hostContextEnabled: z.boolean(),
  allowedMcpServerIds: z.array(z.string()),
  autoCompactEnabled: z.boolean(),
});
export type DotPolicyView = z.infer<typeof DotPolicyViewSchema>;

export const DotSummarySchema = z.object({
  dotId: DotIdSchema,
  ownerUserId: UserIdSchema,
  displayName: z.string().min(1),
  avatarEmoji: z.string().nullable(),
  avatarColor: z.string().nullable(),
  avatarShape: z.string().nullable(),
  isDefault: z.boolean(),
  version: z.number().int().positive(),
  prompts: DotPromptsViewSchema,
  policy: DotPolicyViewSchema,
  identityHash: Sha256HexSchema,
  status: z.enum(['active', 'archived']),
  createdAt: UtcIsoTimestampSchema,
  updatedAt: UtcIsoTimestampSchema,
});
export type DotSummary = z.infer<typeof DotSummarySchema>;

export const DotListResponseSchema = z.object({
  dots: z.array(DotSummarySchema),
});
export type DotListResponse = z.infer<typeof DotListResponseSchema>;

export const DotPromptVersionViewSchema = z.object({
  id: z.string().min(1),
  dotId: DotIdSchema,
  version: z.number().int().positive(),
  prompts: DotPromptsViewSchema,
  identityHash: Sha256HexSchema,
  createdAt: UtcIsoTimestampSchema,
});
export type DotPromptVersionView = z.infer<typeof DotPromptVersionViewSchema>;

export const DotVersionsResponseSchema = z.object({
  versions: z.array(DotPromptVersionViewSchema),
});
export type DotVersionsResponse = z.infer<typeof DotVersionsResponseSchema>;

export const MemoryListResponseSchema = z.object({
  items: z.array(MemoryItemSchema),
});
export type MemoryListResponse = z.infer<typeof MemoryListResponseSchema>;

export const MemorySearchHitSchema = z.object({
  item: MemoryItemSchema,
  rank: z.number(),
  snippet: z.string(),
  matchStrategy: z.enum(['fts5_trigram', 'short_token_like']),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const MemorySearchResponseSchema = z.object({
  hits: z.array(MemorySearchHitSchema),
});
export type MemorySearchResponse = z.infer<typeof MemorySearchResponseSchema>;

export const ScheduleSummarySchema = z.object({
  scheduleId: ScheduleIdSchema,
  ownerUserId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  sessionId: SessionIdSchema.nullable(),
  goalId: GoalIdSchema.nullable(),
  kind: z.enum(['cron', 'interval', 'once']),
  spec: z.string(),
  contextMode: z.enum(['session', 'isolated']),
  prompt: z.string(),
  status: z.enum(['active', 'paused', 'deleted']),
  revision: z.number().int().positive(),
  nextRunAt: z.string().nullable(),
});
export type ScheduleSummary = z.infer<typeof ScheduleSummarySchema>;

export const ScheduleListResponseSchema = z.object({
  schedules: z.array(ScheduleSummarySchema),
});
export type ScheduleListResponse = z.infer<typeof ScheduleListResponseSchema>;

export const ScheduleRunSummarySchema = z.object({
  runId: z.string().min(1),
  scheduleId: ScheduleIdSchema,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'missed']),
  notificationStatus: z.enum(['pending', 'delivered', 'skipped', 'failed']),
  idempotencyKey: z.string(),
  errorText: z.string().nullable(),
  createdAt: z.string(),
});
export type ScheduleRunSummary = z.infer<typeof ScheduleRunSummarySchema>;

export const ScheduleRunListResponseSchema = z.object({
  runs: z.array(ScheduleRunSummarySchema),
});
export type ScheduleRunListResponse = z.infer<typeof ScheduleRunListResponseSchema>;

export const GoalEvidenceViewSchema = z.object({
  kind: z.enum(['artifact_hash', 'approval_receipt']),
  refId: z.string().min(1),
  digest: Sha256HexSchema,
  verifiedAt: z.string().min(1),
});

export const GoalSummarySchema = z.object({
  goalId: GoalIdSchema,
  ownerUserId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  sessionId: SessionIdSchema.nullable(),
  objective: z.string().min(1),
  criteria: z.array(z.string()),
  frozenContextDigest: Sha256HexSchema,
  state: z.enum(['active', 'paused', 'completed', 'cancelled', 'failed']),
  budgetMaxRuns: z.number().int().positive(),
  runsUsed: z.number().int().nonnegative(),
  evidence: z.array(GoalEvidenceViewSchema),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GoalSummary = z.infer<typeof GoalSummarySchema>;

export const GoalListResponseSchema = z.object({
  goals: z.array(GoalSummarySchema),
});
export type GoalListResponse = z.infer<typeof GoalListResponseSchema>;

export const RoomSummarySchema = z.object({
  roomId: RoomIdSchema,
  ownerUserId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  name: z.string().min(1),
  description: z.string(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
});
export type RoomSummary = z.infer<typeof RoomSummarySchema>;

export const RoomListResponseSchema = z.object({
  rooms: z.array(RoomSummarySchema),
});
export type RoomListResponse = z.infer<typeof RoomListResponseSchema>;

export const RoomMessageViewSchema = z.object({
  id: z.string().min(1),
  senderKind: z.enum(['user', 'dot', 'system']),
  senderId: z.string().min(1),
  senderName: z.string().min(1),
  content: z.string(),
  createdAt: z.string(),
});
export type RoomMessageView = z.infer<typeof RoomMessageViewSchema>;

export const RoomMessageListResponseSchema = z.object({
  messages: z.array(RoomMessageViewSchema),
});
export type RoomMessageListResponse = z.infer<typeof RoomMessageListResponseSchema>;

export const HandoffViewSchema = z.object({
  handoffId: HandoffIdSchema,
  ownerUserId: UserIdSchema,
  originKind: z.enum(['room', 'goal']),
  originId: z.string().min(1),
  sourceMessageId: z.string().nullable(),
  targetDotId: DotIdSchema,
  sessionId: SessionIdSchema,
  grantId: GrantIdSchema,
  state: z.enum(['pending', 'running', 'paused', 'completed', 'cancelled', 'failed', 'uncertain']),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HandoffView = z.infer<typeof HandoffViewSchema>;

export const ProviderSummarySchema = z.object({
  providerId: ProviderIdSchema,
  name: z.string().min(1),
  apiKind: ProviderApiKindSchema,
  baseUrl: z.string().min(1),
  defaultModel: z.string().min(1),
  priority: z.number().int(),
  enabled: z.boolean(),
  isDefault: z.boolean(),
});
export type ProviderSummary = z.infer<typeof ProviderSummarySchema>;

export const ProviderListResponseSchema = z.object({
  providers: z.array(ProviderSummarySchema),
});
export type ProviderListResponse = z.infer<typeof ProviderListResponseSchema>;

export const UsageSummaryResponseSchema = z.object({
  totalRuns: z.number().int().nonnegative(),
  pricedRuns: z.number().int().nonnegative(),
  unpricedRuns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  verifiedCostUsd: z.number().nonnegative(),
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;

export const QueueControlCommandWireSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('edit'), targetInputId: InputIdSchema, newContent: z.string().min(1) }),
  z.object({ kind: z.literal('cancel'), targetInputId: InputIdSchema }),
  z.object({ kind: z.literal('steer'), targetInputId: InputIdSchema }),
  z.object({ kind: z.literal('reorder'), orderedInputIds: z.tuple([InputIdSchema]).rest(InputIdSchema) }),
  z.object({ kind: z.literal('abort_task'), taskId: z.number().int().positive() }),
]);
export type QueueControlCommandWire = z.infer<typeof QueueControlCommandWireSchema>;

export const QueueControlResponseSchema = z.object({
  controlId: QueueControlIdSchema,
  sessionId: SessionIdSchema,
  requestId: z.string().min(1),
  state: z.enum(['applied', 'rejected']),
  currentQueueDigest: Sha256HexSchema,
  reason: z.string().optional(),
});
export type QueueControlResponse = z.infer<typeof QueueControlResponseSchema>;

export const OkResponseSchema = z.object({ ok: z.boolean() });
export const DeletedMemoryResponseSchema = z.object({
  deleted: z.boolean(),
  memoryId: z.string().min(1),
});

export const WsServerFrameSchema = z.union([
  z.object({ seq: z.number().int().positive(), event: StreamEventSchema }),
  z.object({ type: z.literal('subscribed'), sessionId: SessionIdSchema }),
  z.object({ type: z.literal('pong') }),
  z.object({ type: z.literal('error'), code: z.string().min(1) }),
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;
