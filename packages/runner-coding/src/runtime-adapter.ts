import {
  ModelToolCallSchema,
  YiDotError,
  type ModelToolCall,
  type ModelToolExchange,
  type ModelToolResult,
  type ModelToolResultOutcome,
  type RunId,
  type RunInputEnvelope,
  type RunnerToHostFrame,
  type RuntimeUsage,
  type ToolDefinition,
  type TurnId,
} from '@yidot/protocol';
import { z } from 'zod';

const DEFAULT_MAX_RUN_MS = 120_000;
const DEFAULT_BROKER_TIMEOUT_MS = 15_000;

const ModelCompletionResponseSchema = z.object({
  text: z.string().default(''),
  toolCalls: z.array(ModelToolCallSchema).optional(),
  stopReason: z.enum(['stop', 'length', 'tool_use']).optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadInputTokens: z.number().int().nonnegative().optional(),
      costUsd: z.number().nonnegative().nullable().optional(),
    })
    .optional(),
});

export interface ModelTurnRequest {
  readonly prompt: string;
  readonly systemPrompt: string;
  readonly modelId: string;
  readonly toolNames: readonly string[];
  readonly tools: readonly ToolDefinition[];
  readonly exchanges: readonly ModelToolExchange[];
  readonly toolResults: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly result: unknown;
  }[];
  readonly signal: AbortSignal;
}

export interface ModelTurnResponse {
  readonly text: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly stopReason?: 'stop' | 'length' | 'tool_use';
  readonly usage: RuntimeUsage;
}

export interface CodingModelDriver {
  complete(envelope: RunInputEnvelope, request: ModelTurnRequest): Promise<ModelTurnResponse>;
}

export class HttpProxyModelDriver implements CodingModelDriver {
  async complete(envelope: RunInputEnvelope, request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const base = envelope.modelProxy.baseUrl.endsWith('/')
      ? envelope.modelProxy.baseUrl.slice(0, -1)
      : envelope.modelProxy.baseUrl;
    const response = await fetch(`${base}/v1/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${envelope.modelProxy.ephemeralToken}`,
      },
      body: JSON.stringify({
        runId: envelope.runId,
        sessionId: envelope.sessionId,
        modelId: request.modelId,
        prompt: request.prompt,
        systemPrompt: request.systemPrompt,
        toolNames: request.toolNames,
        tools: request.tools,
        exchanges: request.exchanges,
        toolResults: request.toolResults,
      }),
      signal: request.signal,
    });
    if (!response.ok) {
      throw new YiDotError('PROVIDER_ERROR', `Model proxy returned HTTP ${response.status}`, 502);
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new YiDotError('PROVIDER_ERROR', 'Model proxy returned invalid JSON', 502);
    }
    const parsed = ModelCompletionResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new YiDotError('PROVIDER_ERROR', `Invalid model proxy response: ${parsed.error.message}`, 502);
    }
    const usage: RuntimeUsage = {
      inputTokens: parsed.data.usage?.inputTokens ?? 0,
      outputTokens: parsed.data.usage?.outputTokens ?? 0,
      ...(parsed.data.usage?.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: parsed.data.usage.cacheReadInputTokens } : {}),
      ...(parsed.data.usage?.costUsd !== undefined ? { costUsd: parsed.data.usage.costUsd } : {}),
    };
    return {
      text: parsed.data.text,
      toolCalls: parsed.data.toolCalls ?? [],
      ...(parsed.data.stopReason !== undefined ? { stopReason: parsed.data.stopReason } : {}),
      usage,
    };
  }
}

export interface CodingSessionRunnerOptions {
  readonly send: (frame: RunnerToHostFrame) => void;
  readonly callBroker: (
    runId: RunId,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly driver?: CodingModelDriver;
}

interface ActiveRun {
  readonly runId: RunId;
  readonly abortController: AbortController;
  readonly pendingSteers: string[];
  readonly task: Promise<void>;
}

interface LoopTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  verifiedCostUsd: number | null;
  stepsCompleted: number;
  compacted: boolean;
}

type LoopStepState =
  | { readonly phase: 'model_turn'; readonly step: number; readonly prompt: string; readonly lastText: string }
  | { readonly phase: 'execute_tools'; readonly step: number; readonly prompt: string; readonly assistantText: string; readonly calls: readonly ModelToolCall[] }
  | { readonly phase: 'settled'; readonly reason: 'completed' | 'interrupted' | 'error' | 'truncated'; readonly text: string; readonly error?: string };

function outcomeSummary(outcome: ModelToolResultOutcome): string {
  switch (outcome.kind) {
    case 'ok': return 'ok';
    case 'denied': return `${outcome.code}: ${outcome.message}`;
    case 'unknown_tool': return outcome.message;
    case 'error': return `${outcome.code}: ${outcome.message}`;
  }
}

/**
 * Bounded, cancellable multi-step execution-plane loop driven by an explicit
 * `LoopStepState` discriminated union (`model_turn | execute_tools | settled`).
 */
export class CodingSessionRunner {
  private readonly send: (frame: RunnerToHostFrame) => void;
  private readonly callBroker: CodingSessionRunnerOptions['callBroker'];
  private readonly driver: CodingModelDriver;
  private activeRun: ActiveRun | null = null;
  private lastEnvelope: RunInputEnvelope | null = null;

  constructor(options: CodingSessionRunnerOptions) {
    this.send = options.send;
    this.callBroker = options.callBroker;
    this.driver = options.driver ?? new HttpProxyModelDriver();
  }

  startRun(envelope: RunInputEnvelope): void {
    this.lastEnvelope = envelope;
    if (this.activeRun !== null) this.activeRun.abortController.abort();
    const abortController = new AbortController();
    const pendingSteers: string[] = [];
    const task = this.executeRun(envelope, abortController.signal, pendingSteers).finally(() => {
      if (this.activeRun?.runId === envelope.runId) this.activeRun = null;
    });
    this.activeRun = { runId: envelope.runId, abortController, pendingSteers, task };
  }

  followUp(runId: RunId, turnId: TurnId, prompt: string): void {
    if (this.lastEnvelope !== null) this.startRun({ ...this.lastEnvelope, runId, turnId, prompt });
  }

  steer(runId: RunId, prompt: string): void {
    if (this.activeRun?.runId === runId) this.activeRun.pendingSteers.push(prompt);
  }

  abortRun(runId: RunId): void {
    if (this.activeRun?.runId === runId) this.activeRun.abortController.abort();
  }

  async waitIdle(): Promise<void> {
    if (this.activeRun !== null) await this.activeRun.task;
  }

  private async invokeSingleTool(
    envelope: RunInputEnvelope,
    call: ModelToolCall,
    allowedSet: ReadonlySet<string>,
    runSignal: AbortSignal,
    brokerTimeoutMs: number,
  ): Promise<ModelToolResultOutcome> {
    if (!allowedSet.has(call.toolName)) {
      return { kind: 'denied', code: 'TOOL_NOT_ALLOWED', message: `Tool '${call.toolName}' is not in session allowlist` };
    }
    const timeoutController = new AbortController();
    let timedOut = false;
    const onRunAbort = (): void => timeoutController.abort(runSignal.reason);
    runSignal.addEventListener('abort', onRunAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new YiDotError('PROVIDER_TIMEOUT', `Broker call '${call.toolName}' timed out`, 504));
    }, brokerTimeoutMs);
    timer.unref();
    try {
      const output = await this.callBroker(envelope.runId, call.toolName, call.args, timeoutController.signal);
      return { kind: 'ok', output };
    } catch (error) {
      if (timedOut) {
        return { kind: 'error', code: 'PROVIDER_TIMEOUT', message: `Tool '${call.toolName}' timed out after ${brokerTimeoutMs}ms` };
      }
      if (runSignal.aborted) throw error;
      if (error instanceof YiDotError && error.code === 'TOOL_NOT_ALLOWED') {
        return { kind: 'denied', code: error.code, message: error.message };
      }
      const code = error instanceof YiDotError ? error.code : 'TOOL_EXECUTION_FAILED';
      const message = error instanceof Error ? error.message : 'Tool call failed';
      return { kind: 'error', code, message };
    } finally {
      clearTimeout(timer);
      runSignal.removeEventListener('abort', onRunAbort);
    }
  }

  private async executeRun(
    envelope: RunInputEnvelope,
    parentSignal: AbortSignal,
    pendingSteers: string[],
  ): Promise<void> {
    const budgetController = new AbortController();
    const onParentAbort = (): void => budgetController.abort(parentSignal.reason);
    if (parentSignal.aborted) budgetController.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });

    const maxRunMs = envelope.maxRunMs ?? DEFAULT_MAX_RUN_MS;
    const brokerTimeoutMs = envelope.brokerTimeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;
    let deadlineHit = false;
    const deadlineTimer = setTimeout(() => {
      deadlineHit = true;
      budgetController.abort(new YiDotError('PROVIDER_TIMEOUT', 'Run deadline exceeded', 504));
    }, maxRunMs);
    deadlineTimer.unref();

    const allowedSet = new Set(envelope.toolNames);
    const exchanges: ModelToolExchange[] = [];
    const flatToolResults: { toolCallId: string; toolName: string; result: unknown }[] = [];
    const totals: LoopTotals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, verifiedCostUsd: null, stepsCompleted: 0, compacted: false };
    let state: LoopStepState = { phase: 'model_turn', step: 0, prompt: envelope.prompt, lastText: '' };

    try {
      while (state.phase !== 'settled') {
        if (budgetController.signal.aborted) {
          state = deadlineHit
            ? { phase: 'settled', reason: 'error', text: '', error: 'PROVIDER_TIMEOUT' }
            : { phase: 'settled', reason: 'interrupted', text: '' };
          break;
        }
        switch (state.phase) {
          case 'model_turn': {
            if (state.step >= envelope.maxTurns) {
              state = { phase: 'settled', reason: 'truncated', text: state.lastText, error: 'MAX_STEPS_EXCEEDED' };
              break;
            }
            const nextPrompt: string = pendingSteers.length > 0 ? `${state.prompt}\n${pendingSteers.splice(0).join('\n')}` : state.prompt;
            const response = await this.driver.complete(envelope, {
              prompt: nextPrompt,
              systemPrompt: envelope.systemPrompt,
              modelId: envelope.modelId,
              toolNames: envelope.allowTools ? envelope.toolNames : [],
              tools: envelope.allowTools ? (envelope.tools ?? []) : [],
              exchanges,
              toolResults: flatToolResults,
              signal: budgetController.signal,
            });
            totals.stepsCompleted += 1;
            totals.inputTokens += response.usage.inputTokens;
            totals.outputTokens += response.usage.outputTokens;
            totals.cacheReadInputTokens += response.usage.cacheReadInputTokens ?? 0;
            if (response.usage.costUsd !== undefined && response.usage.costUsd !== null) {
              totals.verifiedCostUsd = (totals.verifiedCostUsd ?? 0) + response.usage.costUsd;
            }
            this.send({ type: 'context_usage', runId: envelope.runId, inputTokens: response.usage.inputTokens });
            this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'usage', sessionId: envelope.sessionId, usage: response.usage } });
            if (envelope.autoCompactEnabled && !totals.compacted && envelope.compactThresholdTokens !== undefined && response.usage.inputTokens >= envelope.compactThresholdTokens) {
              totals.compacted = true;
              this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'compaction_start', sessionId: envelope.sessionId, reason: 'threshold' } });
              this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'compaction_end', sessionId: envelope.sessionId } });
            }
            if (response.text.length > 0) {
              this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'text_delta', sessionId: envelope.sessionId, delta: response.text } });
            }
            if (!envelope.allowTools || response.toolCalls.length === 0) {
              state = { phase: 'settled', reason: 'completed', text: response.text.length > 0 ? response.text : state.lastText };
              break;
            }
            state = { phase: 'execute_tools', step: state.step, prompt: nextPrompt, assistantText: response.text, calls: response.toolCalls };
            break;
          }
          case 'execute_tools': {
            const roundResults: ModelToolResult[] = [];
            for (const call of state.calls) {
              if (budgetController.signal.aborted) {
                state = deadlineHit
                  ? { phase: 'settled', reason: 'error', text: state.assistantText, error: 'PROVIDER_TIMEOUT' }
                  : { phase: 'settled', reason: 'interrupted', text: state.assistantText };
                break;
              }
              this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'tool_start', sessionId: envelope.sessionId, toolName: call.toolName, toolCallId: call.toolCallId, input: call.args } });
              const outcome = await this.invokeSingleTool(envelope, call, allowedSet, budgetController.signal, brokerTimeoutMs);
              roundResults.push({ toolCallId: call.toolCallId, toolName: call.toolName, outcome });
              flatToolResults.push({ toolCallId: call.toolCallId, toolName: call.toolName, result: outcome.kind === 'ok' ? outcome.output : outcome });
              this.send({
                type: 'runtime_event',
                runId: envelope.runId,
                event: { type: 'tool_end', sessionId: envelope.sessionId, toolName: call.toolName, toolCallId: call.toolCallId, isError: outcome.kind !== 'ok', resultSummary: outcomeSummary(outcome) },
              });
            }
            if (state.phase === 'execute_tools') {
              exchanges.push({ assistantText: state.assistantText, toolCalls: [...state.calls], toolResults: roundResults });
              state = { phase: 'model_turn', step: state.step + 1, prompt: state.prompt, lastText: state.assistantText };
            }
            break;
          }
        }
      }
    } catch (error) {
      if (parentSignal.aborted) {
        state = { phase: 'settled', reason: 'interrupted', text: '' };
      } else if (deadlineHit) {
        state = { phase: 'settled', reason: 'error', text: '', error: 'PROVIDER_TIMEOUT' };
      } else {
        const message = error instanceof Error ? error.message : 'runner_error';
        this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'error', sessionId: envelope.sessionId, error: message, fatal: true } });
        state = { phase: 'settled', reason: 'error', text: '', error: message };
      }
    } finally {
      clearTimeout(deadlineTimer);
      parentSignal.removeEventListener('abort', onParentAbort);
    }

    this.emitSettled(envelope, state.text, state.reason, {
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadInputTokens: totals.cacheReadInputTokens,
      costUsd: totals.verifiedCostUsd,
      numTurns: totals.stepsCompleted,
    }, state.error);
  }

  private emitSettled(
    envelope: RunInputEnvelope,
    text: string,
    finalizationReason: 'completed' | 'interrupted' | 'error' | 'truncated',
    usage: RuntimeUsage,
    error?: string,
  ): void {
    const result = { sessionId: envelope.sessionId, text, finalizationReason, usage, ...(error !== undefined ? { error } : {}) };
    this.send({ type: 'runtime_event', runId: envelope.runId, event: { type: 'result', sessionId: envelope.sessionId, result } });
    this.send({ type: 'run_settled', runId: envelope.runId, result });
  }
}
