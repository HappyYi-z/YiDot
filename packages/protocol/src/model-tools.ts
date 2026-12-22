import { z } from 'zod';
import { ErrorCodeSchema } from './errors.js';

export const ToolDefinitionSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(1_024),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ModelToolCallSchema = z.object({
  toolCallId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(128),
  args: z.record(z.string(), z.unknown()).default({}),
});
export type ModelToolCall = z.infer<typeof ModelToolCallSchema>;

export const ModelToolResultOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ok'), output: z.unknown() }),
  z.object({ kind: z.literal('denied'), code: ErrorCodeSchema, message: z.string() }),
  z.object({ kind: z.literal('unknown_tool'), message: z.string() }),
  z.object({ kind: z.literal('error'), code: ErrorCodeSchema, message: z.string() }),
]);
export type ModelToolResultOutcome = z.infer<typeof ModelToolResultOutcomeSchema>;

export const ModelToolResultSchema = z.object({
  toolCallId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(128),
  outcome: ModelToolResultOutcomeSchema,
});
export type ModelToolResult = z.infer<typeof ModelToolResultSchema>;

export const ModelToolExchangeSchema = z.object({
  assistantText: z.string().default(''),
  toolCalls: z.array(ModelToolCallSchema).min(1),
  toolResults: z.array(ModelToolResultSchema),
});
export type ModelToolExchange = z.infer<typeof ModelToolExchangeSchema>;

export const ModelPriorMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
});
export type ModelPriorMessage = z.infer<typeof ModelPriorMessageSchema>;

export type ProviderCompletionOutput =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly stopReason: 'stop' | 'length';
    }
  | {
      readonly kind: 'tool_use';
      readonly text: string;
      readonly toolCalls: readonly [ModelToolCall, ...ModelToolCall[]];
      readonly stopReason: 'tool_use';
    };
