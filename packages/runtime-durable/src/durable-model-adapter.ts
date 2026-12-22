import {
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type JsonValue,
  type Message,
  type Model,
  type Models,
  type TextContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import {
  ProviderIdSchema,
  SessionIdSchema,
  type ModelPriorMessage,
  type ModelToolCall,
  type ModelToolExchange,
  type ModelToolResult,
  type ProviderId,
  type SessionId,
  type ToolDefinition,
} from '@yidot/protocol';
import { z } from 'zod';
import type { ProviderInvokeResult } from './metered-transport.js';

export const DURABLE_PROVIDER_ID = 'yidot';

export interface DurableModelInvokeInput {
  readonly sessionId: SessionId;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly systemPrompt: string;
  readonly priorMessages: readonly ModelPriorMessage[];
  readonly prompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly exchanges: readonly ModelToolExchange[];
  readonly signal: AbortSignal;
}

export interface DurableModelDelegate {
  invoke(input: DurableModelInvokeInput): Promise<ProviderInvokeResult>;
}

const EncodedModelRefSchema = z.object({
  s: SessionIdSchema,
  p: ProviderIdSchema,
  m: z.string().min(1),
});

export function encodeDurableModelId(sessionId: SessionId, providerId: ProviderId, modelId: string): string {
  return JSON.stringify({ s: sessionId, p: providerId, m: modelId });
}

export function decodeDurableModelId(encoded: string): {
  readonly sessionId: SessionId;
  readonly providerId: ProviderId;
  readonly modelId: string;
} {
  const parsed = EncodedModelRefSchema.parse(JSON.parse(encoded));
  return { sessionId: parsed.s, providerId: parsed.p, modelId: parsed.m };
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === 'object') {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return value.description ?? 'Symbol';
  return null;
}

function toJsonObject(record: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out[k] = toJsonValue(v);
  }
  return out;
}

function extractUserText(content: Extract<Message, { role: 'user' }>['content']): string {
  if (typeof content === 'string') return content;
  return content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('');
}

function convertTranscriptToInvokeInput(
  ref: { readonly sessionId: SessionId; readonly providerId: ProviderId; readonly modelId: string },
  transcript: TranscriptContext,
  signal: AbortSignal,
): DurableModelInvokeInput {
  const systemPrompt = getCurrentSystemPrompt(transcript.messages);
  const tools: ToolDefinition[] = getCurrentTools(transcript.messages).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: toJsonObject(Object.fromEntries(Object.entries(t.parameters))),
  }));

  const nonSystem = transcript.messages.filter((m) => m.role !== 'system');
  let lastUserIdx = -1;
  for (let i = 0; i < nonSystem.length; i += 1) {
    if (nonSystem[i]?.role === 'user') lastUserIdx = i;
  }

  const priorMessages: ModelPriorMessage[] = [];
  for (let i = 0; i < Math.max(0, lastUserIdx); i += 1) {
    const msg = nonSystem[i];
    if (msg === undefined) continue;
    if (msg.role === 'user') {
      priorMessages.push({ role: 'user', content: extractUserText(msg.content) });
    } else if (msg.role === 'assistant') {
      const text = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('');
      if (text.length > 0) priorMessages.push({ role: 'assistant', content: text });
    }
  }

  const lastUser = lastUserIdx >= 0 ? nonSystem[lastUserIdx] : undefined;
  const prompt = lastUser !== undefined && lastUser.role === 'user' ? extractUserText(lastUser.content) : '';

  const exchanges: { assistantText: string; toolCalls: ModelToolCall[]; toolResults: ModelToolResult[] }[] = [];
  for (let i = lastUserIdx + 1; i < nonSystem.length; i += 1) {
    const msg = nonSystem[i];
    if (msg === undefined) continue;
    if (msg.role === 'assistant') {
      const assistantText = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('');
      const toolCalls: ModelToolCall[] = msg.content
        .filter((b): b is ToolCall => b.type === 'toolCall')
        .map((b) => ({ toolCallId: b.id, toolName: b.name, args: b.arguments }));
      if (toolCalls.length > 0) {
        exchanges.push({ assistantText, toolCalls, toolResults: [] });
      }
    } else if (msg.role === 'toolResult') {
      const current = exchanges[exchanges.length - 1];
      if (current === undefined) continue;
      const text = msg.content.filter((b): b is TextContent => b.type === 'text').map((b) => b.text).join('');
      current.toolResults.push({
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        outcome: msg.isError
          ? { kind: 'error', code: 'TOOL_EXECUTION_FAILED', message: text }
          : { kind: 'ok', output: text },
      });
    }
  }

  return {
    sessionId: ref.sessionId,
    providerId: ref.providerId,
    modelId: ref.modelId,
    systemPrompt,
    priorMessages,
    prompt,
    tools,
    exchanges,
    signal,
  };
}

function makeDynamicModel(encodedId: string): Model<'anthropic-messages'> {
  return {
    id: encodedId,
    name: encodedId,
    api: 'anthropic-messages',
    provider: DURABLE_PROVIDER_ID,
    baseUrl: 'http://127.0.0.1:0',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

/**
 * Bridges `@earendil-works/pi-durable` Harness `Models` interface into YiDot's
 * MeteredModelTransport + ProviderRegistry delegate with zero SDK retries.
 */
export function createDurableModels(delegate: DurableModelDelegate): Models {
  const base = createModels();
  const streamFn = (model: Model<Api>, context: TranscriptContext, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const signal = options?.signal ?? new AbortController().signal;
    const ref = decodeDurableModelId(model.id);

    void (async () => {
      const startedAt = Date.now();
      const partial: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: DURABLE_PROVIDER_ID,
        model: model.id,
        usage: emptyUsage(),
        stopReason: 'pending',
        timestamp: startedAt,
      };
      stream.push({ type: 'start', partial });
      try {
        const invokeInput = convertTranscriptToInvokeInput(ref, context, signal);
        const result = await delegate.invoke(invokeInput);
        const usage: Usage = {
          input: result.inputTokens,
          output: result.outputTokens,
          cacheRead: result.cacheReadTokens ?? 0,
          cacheWrite: 0,
          totalTokens: result.inputTokens + result.outputTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        const content: (TextContent | ToolCall)[] = [];
        if (result.text.length > 0) {
          const textBlock: TextContent = { type: 'text', text: result.text };
          const idx = content.push(textBlock) - 1;
          partial.content = [...content];
          stream.push({ type: 'text_start', contentIndex: idx, partial });
          stream.push({ type: 'text_delta', contentIndex: idx, delta: result.text, partial });
          stream.push({ type: 'text_end', contentIndex: idx, content: result.text, partial });
        }
        const calls = result.toolCalls ?? [];
        for (const tc of calls) {
          const callBlock: ToolCall = {
            type: 'toolCall',
            id: tc.toolCallId,
            name: tc.toolName,
            arguments: toJsonObject(tc.args),
          };
          const idx = content.push(callBlock) - 1;
          partial.content = [...content];
          stream.push({ type: 'toolcall_start', contentIndex: idx, partial });
          stream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: callBlock, partial });
        }
        const reason: 'stop' | 'length' | 'toolUse' =
          calls.length > 0 ? 'toolUse' : result.stopReason === 'length' ? 'length' : 'stop';
        const finalMsg: AssistantMessage = {
          ...partial,
          content,
          usage,
          stopReason: reason,
          timestamp: Date.now(),
        };
        stream.push({ type: 'done', reason, message: finalMsg });
      } catch (error) {
        const aborted = signal.aborted;
        const message = error instanceof Error ? error.message : 'Durable model invocation failed';
        const errMsg: AssistantMessage = {
          ...partial,
          stopReason: aborted ? 'aborted' : 'error',
          errorMessage: message,
          timestamp: Date.now(),
        };
        stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: errMsg });
      } finally {
        stream.end();
      }
    })();

    return stream;
  };

  const provider = createProvider({
    id: DURABLE_PROVIDER_ID,
    name: 'YiDot Provider Bridge',
    auth: {
      apiKey: {
        name: 'YiDot Internal Bridge',
        resolve: () => Promise.resolve({ auth: { apiKey: 'internal' }, source: 'yidot' }),
      },
    },
    models: [],
    api: { stream: streamFn, streamSimple: streamFn },
  });
  base.setProvider(provider);

  const originalGetModel = base.getModel.bind(base);
  const wrapped: Models = {
    ...base,
    getProviders: () => base.getProviders(),
    getProvider: (id) => base.getProvider(id),
    getModels: (p) => base.getModels(p),
    getModel: (p, id) => (p === DURABLE_PROVIDER_ID ? makeDynamicModel(id) : originalGetModel(p, id)),
    getModelsOfType: (t, p) => base.getModelsOfType(t, p),
    getModelOfType: (t, p, id) => base.getModelOfType(t, p, id),
    getAllModels: (p) => base.getAllModels(p),
    refresh: (opts) => base.refresh(opts),
    checkAuth: (id, opts) => base.checkAuth(id, opts),
    getAvailable: (id, opts) => base.getAvailable(id, opts),
    getAvailableOfType: (t, id, opts) => base.getAvailableOfType(t, id, opts),
    getAllAvailable: (id, opts) => base.getAllAvailable(id, opts),
    getAuth: base.getAuth.bind(base),
    login: (id, t, inter, opts) => base.login(id, t, inter, opts),
    logout: (id, opts) => base.logout(id, opts),
    stream: (m, c, o) => base.stream(m, c, o),
    complete: (m, c, o) => base.complete(m, c, o),
    streamSimple: (m, c, o) => base.streamSimple(m, c, o),
    completeSimple: (m, c, o) => base.completeSimple(m, c, o),
    streamDeferred: (m, h, o) => base.streamDeferred(m, h, o),
    fetchDeferred: (m, h, o) => base.fetchDeferred(m, h, o),
    cancelDeferred: (m, h, o) => base.cancelDeferred(m, h, o),
    generateImages: (m, c, o) => base.generateImages(m, c, o),
    classify: (m, c, o) => base.classify(m, c, o),
  };
  return wrapped;
}
