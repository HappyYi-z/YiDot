import { z } from 'zod';

const IdStringSchema = z
  .string()
  .trim()
  .min(1, 'Identifier must not be empty')
  .max(128, 'Identifier must not exceed 128 characters')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Identifier contains control characters');

export const UserIdSchema = IdStringSchema.brand<'UserId'>();
export const DotIdSchema = IdStringSchema.brand<'DotId'>();
export const WorkspaceIdSchema = IdStringSchema.brand<'WorkspaceId'>();
export const SessionIdSchema = IdStringSchema.brand<'SessionId'>();
export const RoomIdSchema = IdStringSchema.brand<'RoomId'>();
export const TurnIdSchema = IdStringSchema.brand<'TurnId'>();
export const RunIdSchema = IdStringSchema.brand<'RunId'>();
export const InputIdSchema = IdStringSchema.brand<'InputId'>();
export const GoalIdSchema = IdStringSchema.brand<'GoalId'>();
export const HandoffIdSchema = IdStringSchema.brand<'HandoffId'>();
export const ScheduleIdSchema = IdStringSchema.brand<'ScheduleId'>();
export const GrantIdSchema = IdStringSchema.brand<'GrantId'>();
export const ApprovalIdSchema = IdStringSchema.brand<'ApprovalId'>();
export const MemoryIdSchema = IdStringSchema.brand<'MemoryId'>();
export const ProviderIdSchema = IdStringSchema.brand<'ProviderId'>();
export const McpServerIdSchema = IdStringSchema.brand<'McpServerId'>();
export const ChannelAccountIdSchema = IdStringSchema.brand<'ChannelAccountId'>();
export const ChannelBindingIdSchema = IdStringSchema.brand<'ChannelBindingId'>();

export type UserId = z.infer<typeof UserIdSchema>;
export type DotId = z.infer<typeof DotIdSchema>;
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;
export type SessionId = z.infer<typeof SessionIdSchema>;
export type RoomId = z.infer<typeof RoomIdSchema>;
export type TurnId = z.infer<typeof TurnIdSchema>;
export type RunId = z.infer<typeof RunIdSchema>;
export type InputId = z.infer<typeof InputIdSchema>;
export type GoalId = z.infer<typeof GoalIdSchema>;
export type HandoffId = z.infer<typeof HandoffIdSchema>;
export type ScheduleId = z.infer<typeof ScheduleIdSchema>;
export type GrantId = z.infer<typeof GrantIdSchema>;
export type ApprovalId = z.infer<typeof ApprovalIdSchema>;
export type MemoryId = z.infer<typeof MemoryIdSchema>;
export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type McpServerId = z.infer<typeof McpServerIdSchema>;
export type ChannelAccountId = z.infer<typeof ChannelAccountIdSchema>;
export type ChannelBindingId = z.infer<typeof ChannelBindingIdSchema>;

export const parseUserId = (input: unknown): UserId => UserIdSchema.parse(input);
export const parseDotId = (input: unknown): DotId => DotIdSchema.parse(input);
export const parseWorkspaceId = (input: unknown): WorkspaceId => WorkspaceIdSchema.parse(input);
export const parseSessionId = (input: unknown): SessionId => SessionIdSchema.parse(input);
export const parseRoomId = (input: unknown): RoomId => RoomIdSchema.parse(input);
export const parseTurnId = (input: unknown): TurnId => TurnIdSchema.parse(input);
export const parseRunId = (input: unknown): RunId => RunIdSchema.parse(input);
export const parseInputId = (input: unknown): InputId => InputIdSchema.parse(input);
export const parseGoalId = (input: unknown): GoalId => GoalIdSchema.parse(input);
export const parseHandoffId = (input: unknown): HandoffId => HandoffIdSchema.parse(input);
export const parseScheduleId = (input: unknown): ScheduleId => ScheduleIdSchema.parse(input);
export const parseGrantId = (input: unknown): GrantId => GrantIdSchema.parse(input);
export const parseApprovalId = (input: unknown): ApprovalId => ApprovalIdSchema.parse(input);
export const parseMemoryId = (input: unknown): MemoryId => MemoryIdSchema.parse(input);
export const parseProviderId = (input: unknown): ProviderId => ProviderIdSchema.parse(input);
export const parseMcpServerId = (input: unknown): McpServerId => McpServerIdSchema.parse(input);
export const parseChannelAccountId = (input: unknown): ChannelAccountId => ChannelAccountIdSchema.parse(input);
export const parseChannelBindingId = (input: unknown): ChannelBindingId => ChannelBindingIdSchema.parse(input);

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Must be a lowercase 64-character SHA-256 hex digest');
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

export const FenceEpochSchema = z.number().int().nonnegative().brand<'FenceEpoch'>();
export type FenceEpoch = z.infer<typeof FenceEpochSchema>;
export const parseFenceEpoch = (input: unknown): FenceEpoch => FenceEpochSchema.parse(input);

export const RequestIdSchema = z
  .string()
  .min(1, 'requestId must not be empty')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'requestId contains control characters')
  .refine(
    (v) => new TextEncoder().encode(v).byteLength <= 256,
    'requestId must not exceed 256 UTF-8 bytes',
  )
  .brand<'RequestId'>();
export type RequestId = z.infer<typeof RequestIdSchema>;
export const parseRequestId = (input: unknown): RequestId => RequestIdSchema.parse(input);

export const QueueControlIdSchema = IdStringSchema.brand<'QueueControlId'>();
export type QueueControlId = z.infer<typeof QueueControlIdSchema>;
export const parseQueueControlId = (input: unknown): QueueControlId =>
  QueueControlIdSchema.parse(input);

export const QueueDigestSchema = Sha256HexSchema.brand<'QueueDigest'>();
export type QueueDigest = z.infer<typeof QueueDigestSchema>;
export const parseQueueDigest = (input: unknown): QueueDigest => QueueDigestSchema.parse(input);

export const DurableTaskTokenSchema = z
  .number()
  .int()
  .positive()
  .brand<'DurableTaskToken'>();
export type DurableTaskToken = z.infer<typeof DurableTaskTokenSchema>;
export const parseDurableTaskToken = (input: unknown): DurableTaskToken =>
  DurableTaskTokenSchema.parse(input);

export const SchedulerLeaseTokenSchema = IdStringSchema.brand<'SchedulerLeaseToken'>();
export type SchedulerLeaseToken = z.infer<typeof SchedulerLeaseTokenSchema>;
export const parseSchedulerLeaseToken = (input: unknown): SchedulerLeaseToken =>
  SchedulerLeaseTokenSchema.parse(input);

/** Canonical 24-character UTC ISO-8601 timestamp (preserves SQLite lexicographical ordering). */
export const UtcIsoTimestampSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    'Must be canonical 24-character UTC ISO-8601 timestamp',
  )
  .refine((value) => {
    const parsedMs = Date.parse(value);
    return Number.isFinite(parsedMs) && new Date(parsedMs).toISOString() === value;
  }, 'Must be a valid calendar UTC ISO-8601 timestamp')
  .brand<'UtcIsoTimestamp'>();
export type UtcIsoTimestamp = z.infer<typeof UtcIsoTimestampSchema>;
export const parseUtcIsoTimestamp = (input: unknown): UtcIsoTimestamp =>
  UtcIsoTimestampSchema.parse(input);
export const toUtcIsoTimestamp = (date: Date = new Date()): UtcIsoTimestamp =>
  UtcIsoTimestampSchema.parse(date.toISOString());
