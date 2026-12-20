import { z } from 'zod';

export const RuntimeUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  durationMs: z.number().nonnegative().optional(),
  numTurns: z.number().int().nonnegative().optional(),
});
export type RuntimeUsage = z.infer<typeof RuntimeUsageSchema>;

export const RuntimeResultSchema = z.object({
  sessionId: z.string().min(1),
  text: z.string(),
  finalizationReason: z.enum(['completed', 'interrupted', 'error', 'truncated']),
  stopReason: z.string().optional(),
  usage: RuntimeUsageSchema.optional(),
  error: z.string().optional(),
});
export type RuntimeResult = z.infer<typeof RuntimeResultSchema>;

export const RuntimeEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text_delta'),
    sessionId: z.string().min(1),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('thinking_delta'),
    sessionId: z.string().min(1),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('tool_start'),
    sessionId: z.string().min(1),
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
    input: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('tool_update'),
    sessionId: z.string().min(1),
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
    progressText: z.string().optional(),
  }),
  z.object({
    type: z.literal('tool_end'),
    sessionId: z.string().min(1),
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
    isError: z.boolean(),
    resultSummary: z.string().optional(),
  }),
  z.object({
    type: z.literal('usage'),
    sessionId: z.string().min(1),
    usage: RuntimeUsageSchema,
  }),
  z.object({
    type: z.literal('status'),
    sessionId: z.string().min(1),
    statusText: z.string(),
  }),
  z.object({
    type: z.literal('compaction_start'),
    sessionId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('compaction_end'),
    sessionId: z.string().min(1),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('subtask'),
    sessionId: z.string().min(1),
    subtaskId: z.string().min(1),
    lifecycle: z.enum(['created', 'started', 'completed', 'failed', 'cancelled']),
    summary: z.string().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('model_observation'),
    sessionId: z.string().min(1),
    callId: z.string().min(1),
    phase: z.enum(['start', 'end']),
    state: z.enum(['completed', 'error', 'unknown']).optional(),
  }),
  z.object({
    type: z.literal('result'),
    sessionId: z.string().min(1),
    result: RuntimeResultSchema,
  }),
  z.object({
    type: z.literal('error'),
    sessionId: z.string().min(1),
    error: z.string(),
    fatal: z.boolean(),
  }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

export const StreamScopeSchema = z.enum(['main', 'subtask', 'system']);
export type StreamScope = z.infer<typeof StreamScopeSchema>;

export const StreamDisplayLevelSchema = z.enum(['primary', 'detail', 'debug']);
export type StreamDisplayLevel = z.infer<typeof StreamDisplayLevelSchema>;

const StreamBase = {
  scope: StreamScopeSchema,
  displayLevel: StreamDisplayLevelSchema,
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
};

export const StreamEventSchema = z.discriminatedUnion('eventType', [
  z.object({
    ...StreamBase,
    eventType: z.literal('text_delta'),
    text: z.string(),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('thinking_delta'),
    text: z.string(),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('tool_use_start'),
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('tool_use_end'),
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
    isError: z.boolean(),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('status'),
    statusText: z.string(),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('approval_required'),
    approvalId: z.string().min(1),
    operationKind: z.string().min(1),
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('usage'),
    usage: RuntimeUsageSchema,
  }),
  z.object({
    ...StreamBase,
    eventType: z.literal('turn_finished'),
    finalizationReason: z.enum(['completed', 'interrupted', 'error', 'truncated']),
  }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;
