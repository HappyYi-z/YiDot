import { z } from 'zod';
import {
  PricingStatusSchema,
  ProviderIdSchema,
  RunIdSchema,
  SessionIdSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
  type PricingStatus,
  type ProviderId,
  type RunId,
  type SessionId,
  type UserId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';

export const TraceIdSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/, 'TraceId must be 32 lowercase hex characters');
export type TraceId = z.infer<typeof TraceIdSchema>;

export const SpanIdSchema = z
  .string()
  .regex(/^[0-9a-f]{16}$/, 'SpanId must be 16 lowercase hex characters');
export type SpanId = z.infer<typeof SpanIdSchema>;

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LogRecordSchema = z.object({
  ts: UtcIsoTimestampSchema,
  level: LogLevelSchema,
  msg: z.string(),
  traceId: TraceIdSchema.optional(),
  spanId: SpanIdSchema.optional(),
});
export type LogRecord = z.infer<typeof LogRecordSchema>;

export const AuditMetadataValueSchema = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type AuditMetadataValue = z.infer<typeof AuditMetadataValueSchema>;

export const AuditEventInputSchema = z.object({
  actorUserId: UserIdSchema.nullable(),
  action: z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/),
  resourceKind: z.string().min(1).max(64),
  resourceId: z.string().min(1).max(128).nullable(),
  metadata: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), AuditMetadataValueSchema),
});
export type AuditEventInput = z.infer<typeof AuditEventInputSchema>;

export const AuditEventRowSchema = z.object({
  id: z.string().min(1),
  actor_user_id: UserIdSchema.nullable(),
  action: z.string().min(1),
  resource_kind: z.string().min(1),
  resource_id: z.string().nullable(),
  metadata_json: z.string(),
  created_at: UtcIsoTimestampSchema,
});

export interface AuditEventRecord {
  readonly id: string;
  readonly actorUserId: UserId | null;
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceId: string | null;
  readonly metadata: Readonly<Record<string, AuditMetadataValue>>;
  readonly createdAt: UtcIsoTimestamp;
}

export interface AuditQueryFilter {
  readonly actorUserId?: UserId;
  readonly action?: string;
  readonly resourceKind?: string;
  readonly resourceId?: string;
  readonly limit?: number;
}

export const UsageRecordInputSchema = z.object({
  runId: RunIdSchema,
  userId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  sessionId: SessionIdSchema,
  providerId: ProviderIdSchema.nullable(),
  modelId: z.string().min(1).max(128),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  verifiedCostUsd: z.number().finite().nonnegative().nullable(),
});
export type UsageRecordInput = z.infer<typeof UsageRecordInputSchema>;

export const UsageRecordRowSchema = z.object({
  id: z.string().min(1),
  run_id: RunIdSchema,
  user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema,
  session_id: SessionIdSchema,
  provider_id: ProviderIdSchema.nullable(),
  model_id: z.string().min(1),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  pricing_status: PricingStatusSchema,
  cost_usd: z.number().finite().nonnegative().nullable(),
  created_at: UtcIsoTimestampSchema,
});

export interface UsageRecord {
  readonly id: string;
  readonly runId: RunId;
  readonly userId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly providerId: ProviderId | null;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly pricingStatus: PricingStatus;
  readonly costUsd: number | null;
  readonly createdAt: UtcIsoTimestamp;
}

export interface UsageSummaryFilter {
  readonly userId?: UserId;
  readonly workspaceId?: WorkspaceId;
  readonly sessionId?: SessionId;
  readonly since?: UtcIsoTimestamp;
}

export interface UsageSummary {
  readonly totalRuns: number;
  readonly pricedRuns: number;
  readonly unpricedRuns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly verifiedCostUsd: number;
}

const DecimalNanoSchema = z.string().regex(/^\d{1,20}$/, 'Must be decimal unix nanoseconds');

export const SanitizedSpanAttributesSchema = z
  .object({
    'yidot.session_id': z.string().min(1).max(128).optional(),
    'yidot.workspace_id': z.string().min(1).max(128).optional(),
    'yidot.run_id': z.string().min(1).max(128).optional(),
    'yidot.turn_id': z.string().min(1).max(128).optional(),
    'yidot.engine_kind': z.enum(['coding', 'durable']).optional(),
    'yidot.provider_id': z.string().min(1).max(128).optional(),
    'yidot.model_id': z.string().min(1).max(128).optional(),
    'yidot.queue_wait_ms': z.number().int().nonnegative().optional(),
    'yidot.provider_latency_ms': z.number().int().nonnegative().optional(),
    'yidot.input_tokens': z.number().int().nonnegative().optional(),
    'yidot.output_tokens': z.number().int().nonnegative().optional(),
    'yidot.pricing_status': PricingStatusSchema.optional(),
    'yidot.config_fingerprint': z.string().regex(/^[0-9a-f]{64}$/).optional(),
    'yidot.outcome': z.enum(['ok', 'error', 'timeout', 'cancelled']).optional(),
  })
  .strict();

export const SanitizedSpanSchema = z
  .object({
    traceId: TraceIdSchema,
    spanId: SpanIdSchema,
    parentSpanId: SpanIdSchema.optional(),
    name: z.string().min(1).max(128),
    kind: z.enum(['internal', 'server', 'client']).default('internal'),
    startTimeUnixNano: DecimalNanoSchema,
    endTimeUnixNano: DecimalNanoSchema,
    statusCode: z.enum(['unset', 'ok', 'error']).default('ok'),
    attributes: SanitizedSpanAttributesSchema.default({}),
  })
  .strict();
export type SanitizedSpan = z.infer<typeof SanitizedSpanSchema>;
export type SanitizedSpanInput = z.input<typeof SanitizedSpanSchema>;

export const OtlpCircuitStateSchema = z.enum(['closed', 'open', 'half_open']);
export type OtlpCircuitState = z.infer<typeof OtlpCircuitStateSchema>;

export const OtlpExporterOptionsSchema = z.object({
  endpoint: z.string().url(),
  serviceName: z.string().min(1).max(128).default('yidot'),
  authHeader: z.string().min(1).max(1024).optional(),
  allowInsecureLoopback: z.boolean().default(false),
  maxQueueSpans: z.number().int().positive().max(10_000).default(64),
  maxQueueBytes: z.number().int().positive().max(4 * 1024 * 1024).default(65_536),
  timeoutMs: z.number().int().positive().max(30_000).default(3_000),
  failureThreshold: z.number().int().positive().max(100).default(3),
  cooldownMs: z.number().int().positive().max(600_000).default(30_000),
});

export interface OtlpExporterMetrics {
  readonly circuitState: OtlpCircuitState;
  readonly queuedSpans: number;
  readonly queuedBytes: number;
  readonly exportedSpans: number;
  readonly droppedSpans: number;
  readonly rejectedSpans: number;
  readonly failedBatches: number;
  readonly timedOutBatches: number;
}

export const SENSITIVE_LOG_KEY_REGEX =
  /^(?:api[-_]?key|password|passwd|cookie|set[-_]?cookie|authorization|token|secret|prompt|content|body|raw[-_]?prompt|private[-_]?key)$/i;
