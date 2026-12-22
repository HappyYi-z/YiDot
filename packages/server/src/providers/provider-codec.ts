import {
  YiDotError,
  type ModelPriorMessage,
  type ModelToolCall,
  type ModelToolExchange,
  type ModelToolResult,
  type ProviderCompletionOutput,
  type ToolDefinition,
} from '@yidot/protocol';
import { z } from 'zod';

export interface ProviderCodecRequest {
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolDefinition[];
  readonly exchanges?: readonly ModelToolExchange[];
  readonly priorMessages?: readonly ModelPriorMessage[];
}

export interface ParsedProviderResponse {
  readonly completion: ProviderCompletionOutput;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
}

const AnthropicContentBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({ type: z.literal('thinking'), thinking: z.string().optional() }),
]);

const AnthropicResponseSchema = z.object({
  stop_reason: z.string().nullable().optional(),
  content: z.array(AnthropicContentBlockSchema),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().default(0),
      output_tokens: z.number().int().nonnegative().default(0),
      cache_read_input_tokens: z.number().int().nonnegative().default(0),
    })
    .optional(),
});

const OpenAiToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function').optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
});

const OpenAiResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable().optional(),
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z.array(OpenAiToolCallSchema).optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().default(0),
      completion_tokens: z.number().int().nonnegative().default(0),
    })
    .optional(),
});

const JsonObjectSchema = z.record(z.string(), z.unknown());

function formatToolResultPayload(result: ModelToolResult): { readonly content: string; readonly isError: boolean } {
  switch (result.outcome.kind) {
    case 'ok': {
      const out = result.outcome.output;
      return {
        content: typeof out === 'string' ? out : JSON.stringify(out ?? null),
        isError: false,
      };
    }
    case 'denied':
      return { content: JSON.stringify({ error: result.outcome.code, message: result.outcome.message }), isError: true };
    case 'unknown_tool':
      return { content: JSON.stringify({ error: 'UNKNOWN_TOOL', message: result.outcome.message }), isError: true };
    case 'error':
      return { content: JSON.stringify({ error: result.outcome.code, message: result.outcome.message }), isError: true };
  }
}

export function buildAnthropicRequestBody(modelId: string, input: ProviderCodecRequest): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  for (const prior of input.priorMessages ?? []) {
    messages.push({ role: prior.role, content: prior.content });
  }
  messages.push({ role: 'user', content: input.prompt });
  for (const ex of input.exchanges ?? []) {
    const assistantBlocks: Record<string, unknown>[] = [];
    if (ex.assistantText.length > 0) {
      assistantBlocks.push({ type: 'text', text: ex.assistantText });
    }
    for (const tc of ex.toolCalls) {
      assistantBlocks.push({ type: 'tool_use', id: tc.toolCallId, name: tc.toolName, input: tc.args });
    }
    messages.push({ role: 'assistant', content: assistantBlocks });
    if (ex.toolResults.length > 0) {
      const resultBlocks = ex.toolResults.map((tr) => {
        const formatted = formatToolResultPayload(tr);
        return {
          type: 'tool_result',
          tool_use_id: tr.toolCallId,
          content: formatted.content,
          ...(formatted.isError ? { is_error: true } : {}),
        };
      });
      messages.push({ role: 'user', content: resultBlocks });
    }
  }
  const tools = input.tools ?? [];
  return {
    model: modelId,
    max_tokens: 4096,
    ...(input.systemPrompt.length > 0 ? { system: input.systemPrompt } : {}),
    messages,
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        }
      : {}),
  };
}

export function parseAnthropicResponse(rawJson: unknown): ParsedProviderResponse {
  const parsed = AnthropicResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new YiDotError('PROVIDER_ERROR', `Invalid Anthropic response schema: ${parsed.error.message}`, 502);
  }
  const textParts: string[] = [];
  const toolCalls: ModelToolCall[] = [];
  for (const block of parsed.data.content) {
    switch (block.type) {
      case 'text':
        textParts.push(block.text);
        break;
      case 'tool_use':
        toolCalls.push({ toolCallId: block.id, toolName: block.name, args: block.input });
        break;
      case 'thinking':
        break;
    }
  }
  const text = textParts.join('');
  const firstCall = toolCalls[0];
  const completion: ProviderCompletionOutput =
    firstCall !== undefined
      ? { kind: 'tool_use', text, toolCalls: [firstCall, ...toolCalls.slice(1)], stopReason: 'tool_use' }
      : { kind: 'text', text, stopReason: parsed.data.stop_reason === 'max_tokens' ? 'length' : 'stop' };
  return {
    completion,
    inputTokens: parsed.data.usage?.input_tokens ?? 0,
    outputTokens: parsed.data.usage?.output_tokens ?? 0,
    cacheReadTokens: parsed.data.usage?.cache_read_input_tokens ?? 0,
  };
}

export function buildOpenAiRequestBody(modelId: string, input: ProviderCodecRequest): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  if (input.systemPrompt.length > 0) {
    messages.push({ role: 'system', content: input.systemPrompt });
  }
  for (const prior of input.priorMessages ?? []) {
    messages.push({ role: prior.role, content: prior.content });
  }
  messages.push({ role: 'user', content: input.prompt });
  for (const ex of input.exchanges ?? []) {
    messages.push({
      role: 'assistant',
      content: ex.assistantText.length > 0 ? ex.assistantText : null,
      tool_calls: ex.toolCalls.map((tc) => ({
        id: tc.toolCallId,
        type: 'function',
        function: { name: tc.toolName, arguments: JSON.stringify(tc.args) },
      })),
    });
    for (const tr of ex.toolResults) {
      const formatted = formatToolResultPayload(tr);
      messages.push({ role: 'tool', tool_call_id: tr.toolCallId, content: formatted.content });
    }
  }
  const tools = input.tools ?? [];
  return {
    model: modelId,
    messages,
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }
      : {}),
  };
}

export function parseOpenAiResponse(rawJson: unknown): ParsedProviderResponse {
  const parsed = OpenAiResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new YiDotError('PROVIDER_ERROR', `Invalid OpenAI response schema: ${parsed.error.message}`, 502);
  }
  const choice = parsed.data.choices[0];
  if (choice === undefined) {
    throw new YiDotError('PROVIDER_ERROR', 'OpenAI response contained zero choices', 502);
  }
  const text = choice.message.content ?? '';
  const toolCalls: ModelToolCall[] = [];
  for (const tc of choice.message.tool_calls ?? []) {
    let argsRaw: unknown;
    try {
      argsRaw = tc.function.arguments.trim().length > 0 ? JSON.parse(tc.function.arguments) : {};
    } catch {
      throw new YiDotError('PROVIDER_ERROR', `Malformed tool_call arguments JSON for '${tc.function.name}'`, 502);
    }
    const argsParsed = JsonObjectSchema.safeParse(argsRaw);
    if (!argsParsed.success) {
      throw new YiDotError('PROVIDER_ERROR', `Tool call arguments for '${tc.function.name}' must be an object`, 502);
    }
    toolCalls.push({ toolCallId: tc.id, toolName: tc.function.name, args: argsParsed.data });
  }
  const firstCall = toolCalls[0];
  const completion: ProviderCompletionOutput =
    firstCall !== undefined
      ? { kind: 'tool_use', text, toolCalls: [firstCall, ...toolCalls.slice(1)], stopReason: 'tool_use' }
      : { kind: 'text', text, stopReason: choice.finish_reason === 'length' ? 'length' : 'stop' };
  return {
    completion,
    inputTokens: parsed.data.usage?.prompt_tokens ?? 0,
    outputTokens: parsed.data.usage?.completion_tokens ?? 0,
    cacheReadTokens: 0,
  };
}
