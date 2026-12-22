import { z } from 'zod';
import { ErrorCodeSchema } from './errors.js';
import { RuntimeEventSchema, RuntimeResultSchema } from './events.js';
import { RunIdSchema, SessionIdSchema, TurnIdSchema } from './ids.js';
import { ToolDefinitionSchema } from './model-tools.js';

export const RUNNER_FRAME_PREFIX = 'YIDOT_FRAME_V1:' as const;
export const MAX_RUNNER_FRAME_BYTES = 4 * 1024 * 1024;

export const RunnerModelProxyConfigSchema = z.object({
  baseUrl: z.string().url(),
  ephemeralToken: z.string().min(16).max(256),
});
export type RunnerModelProxyConfig = z.infer<typeof RunnerModelProxyConfigSchema>;

/**
 * Frozen run input envelope passed from host control plane to runner execution plane.
 * INV-L4-03: Zero raw provider API keys and zero host DB paths enter the runner.
 * INV-L4-05: Only boolean `autoCompactEnabled` is exposed.
 */
export const RunInputEnvelopeSchema = z
  .object({
    protocolVersion: z.literal(1),
    runId: RunIdSchema,
    sessionId: SessionIdSchema,
    turnId: TurnIdSchema,
    workspacePath: z.string().min(1),
    prompt: z.string(),
    systemPrompt: z.string(),
    modelId: z.string().min(1).max(128),
    modelProxy: RunnerModelProxyConfigSchema,
    autoCompactEnabled: z.boolean(),
    allowTools: z.boolean(),
    toolNames: z.array(z.string().min(1).max(128)),
    tools: z.array(ToolDefinitionSchema).optional(),
    maxTurns: z.number().int().positive().max(100).default(16),
    maxRunMs: z.number().int().positive().max(600_000).optional(),
    brokerTimeoutMs: z.number().int().positive().max(120_000).optional(),
    compactThresholdTokens: z.number().int().positive().optional(),
  })
  .strict();
export type RunInputEnvelope = z.infer<typeof RunInputEnvelopeSchema>;

export const HostToRunnerFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start_run'),
    envelope: RunInputEnvelopeSchema,
  }),
  z.object({
    type: z.literal('follow_up'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    prompt: z.string(),
  }),
  z.object({
    type: z.literal('steer'),
    runId: RunIdSchema,
    prompt: z.string(),
  }),
  z.object({
    type: z.literal('abort_run'),
    runId: RunIdSchema,
    reason: z.string().max(256).optional(),
  }),
  z.object({
    type: z.literal('broker_response'),
    rpcId: z.string().min(1).max(128),
    ok: z.boolean(),
    result: z.unknown().optional(),
    errorCode: ErrorCodeSchema.optional(),
    errorMessage: z.string().max(1024).optional(),
  }),
  z.object({
    type: z.literal('shutdown'),
  }),
]);
export type HostToRunnerFrame = z.infer<typeof HostToRunnerFrameSchema>;

export const RunnerToHostFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    protocolVersion: z.literal(1),
    pid: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('runtime_event'),
    runId: RunIdSchema,
    event: RuntimeEventSchema,
  }),
  z.object({
    type: z.literal('context_usage'),
    runId: RunIdSchema,
    inputTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('broker_request'),
    rpcId: z.string().min(1).max(128),
    runId: RunIdSchema,
    method: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('run_settled'),
    runId: RunIdSchema,
    result: RuntimeResultSchema,
  }),
  z.object({
    type: z.literal('protocol_error'),
    code: ErrorCodeSchema,
    message: z.string().max(1024),
  }),
]);
export type RunnerToHostFrame = z.infer<typeof RunnerToHostFrameSchema>;

export interface RuntimeSession {
  startRun(envelope: RunInputEnvelope): Promise<void>;
  followUp(runId: z.infer<typeof RunIdSchema>, turnId: z.infer<typeof TurnIdSchema>, prompt: string): Promise<void>;
  steer(runId: z.infer<typeof RunIdSchema>, prompt: string): Promise<void>;
  abortRun(runId: z.infer<typeof RunIdSchema>, reason?: string): Promise<void>;
  shutdown(): Promise<void>;
}

export interface RuntimeAdapter {
  readonly engineKind: 'coding' | 'durable';
  createSession(onFrame: (frame: RunnerToHostFrame) => void): RuntimeSession;
}
