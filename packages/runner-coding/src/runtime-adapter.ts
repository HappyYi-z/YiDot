import {
  type RunId,
  type RunInputEnvelope,
  type RunnerToHostFrame,
  type RuntimeUsage,
  type TurnId,
} from '@yidot/protocol';
import { z } from 'zod';

const ModelToolCallSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
});

const ModelCompletionResponseSchema = z.object({
  text: z.string().default(''),
  toolCalls: z.array(ModelToolCallSchema).optional(),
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
  readonly toolResults: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly result: unknown;
  }[];
  readonly signal: AbortSignal;
}

export interface ModelTurnResponse {
  readonly text: string;
  readonly toolCalls: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
  }[];
  readonly usage: RuntimeUsage;
}

export interface CodingModelDriver {
  complete(envelope: RunInputEnvelope, request: ModelTurnRequest): Promise<ModelTurnResponse>;
}

/**
 * Default HTTP driver talking strictly to the host-issued ephemeral HostModelProxy.
 * Never receives or reads raw provider API keys (INV-L4-03).
 */
export class HttpProxyModelDriver implements CodingModelDriver {
  async complete(
    envelope: RunInputEnvelope,
    request: ModelTurnRequest,
  ): Promise<ModelTurnResponse> {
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
        toolResults: request.toolResults,
      }),
      signal: request.signal,
    });
    if (!response.ok) {
      throw new Error(`Model proxy returned HTTP ${response.status}`);
    }
    const raw: unknown = await response.json();
    const parsed = ModelCompletionResponseSchema.parse(raw);
    const usage: RuntimeUsage = {
      inputTokens: parsed.usage?.inputTokens ?? 0,
      outputTokens: parsed.usage?.outputTokens ?? 0,
      ...(parsed.usage?.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: parsed.usage.cacheReadInputTokens }
        : {}),
      ...(parsed.usage?.costUsd !== undefined ? { costUsd: parsed.usage.costUsd } : {}),
    };
    return {
      text: parsed.text,
      toolCalls: parsed.toolCalls ?? [],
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

/**
 * Engine-neutral execution-plane session loop.
 * Supports multi-turn reuse (start_run -> run_settled -> start_run/follow_up -> shutdown),
 * broker RPC tool dispatch, honest autoCompactEnabled lifecycle, and abort_run interruption.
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
    if (this.activeRun !== null) {
      this.activeRun.abortController.abort();
    }
    const abortController = new AbortController();
    const pendingSteers: string[] = [];
    const task = this.executeRun(envelope, abortController.signal, pendingSteers).finally(() => {
      if (this.activeRun?.runId === envelope.runId) {
        this.activeRun = null;
      }
    });
    this.activeRun = {
      runId: envelope.runId,
      abortController,
      pendingSteers,
      task,
    };
  }

  followUp(runId: RunId, turnId: TurnId, prompt: string): void {
    if (this.lastEnvelope === null) return;
    this.startRun({
      ...this.lastEnvelope,
      runId,
      turnId,
      prompt,
    });
  }

  steer(runId: RunId, prompt: string): void {
    if (this.activeRun?.runId === runId) {
      this.activeRun.pendingSteers.push(prompt);
    }
  }

  abortRun(runId: RunId): void {
    if (this.activeRun?.runId === runId) {
      this.activeRun.abortController.abort();
    }
  }

  async waitIdle(): Promise<void> {
    if (this.activeRun !== null) {
      await this.activeRun.task;
    }
  }

  private async executeRun(
    envelope: RunInputEnvelope,
    signal: AbortSignal,
    pendingSteers: string[],
  ): Promise<void> {
    const toolResults: { toolCallId: string; toolName: string; result: unknown }[] = [];
    let currentPrompt = envelope.prompt;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let verifiedCostUsd: number | null = null;
    let finalText = '';
    let compacted = false;

    try {
      for (let turn = 0; turn < envelope.maxTurns; turn++) {
        if (signal.aborted) {
          this.emitSettled(envelope, finalText, 'interrupted', {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cacheReadInputTokens: totalCacheReadTokens,
            costUsd: verifiedCostUsd,
            numTurns: turn,
          });
          return;
        }

        if (pendingSteers.length > 0) {
          const steerText = pendingSteers.splice(0, pendingSteers.length).join('\n');
          currentPrompt = `${currentPrompt}\n${steerText}`;
        }

        const response = await this.driver.complete(envelope, {
          prompt: currentPrompt,
          systemPrompt: envelope.systemPrompt,
          modelId: envelope.modelId,
          toolNames: envelope.allowTools ? envelope.toolNames : [],
          toolResults,
          signal,
        });

        totalInputTokens += response.usage.inputTokens;
        totalOutputTokens += response.usage.outputTokens;
        totalCacheReadTokens += response.usage.cacheReadInputTokens ?? 0;
        if (response.usage.costUsd !== undefined && response.usage.costUsd !== null) {
          verifiedCostUsd = (verifiedCostUsd ?? 0) + response.usage.costUsd;
        }

        this.send({
          type: 'context_usage',
          runId: envelope.runId,
          inputTokens: response.usage.inputTokens,
        });
        this.send({
          type: 'runtime_event',
          runId: envelope.runId,
          event: { type: 'usage', sessionId: envelope.sessionId, usage: response.usage },
        });

        if (
          envelope.autoCompactEnabled &&
          !compacted &&
          envelope.compactThresholdTokens !== undefined &&
          response.usage.inputTokens >= envelope.compactThresholdTokens
        ) {
          compacted = true;
          this.send({
            type: 'runtime_event',
            runId: envelope.runId,
            event: { type: 'compaction_start', sessionId: envelope.sessionId, reason: 'threshold' },
          });
          this.send({
            type: 'runtime_event',
            runId: envelope.runId,
            event: { type: 'compaction_end', sessionId: envelope.sessionId },
          });
        }

        if (response.text.length > 0) {
          finalText = response.text;
          this.send({
            type: 'runtime_event',
            runId: envelope.runId,
            event: { type: 'text_delta', sessionId: envelope.sessionId, delta: response.text },
          });
        }

        if (!envelope.allowTools || response.toolCalls.length === 0) {
          this.emitSettled(envelope, finalText, 'completed', {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cacheReadInputTokens: totalCacheReadTokens,
            costUsd: verifiedCostUsd,
            numTurns: turn + 1,
          });
          return;
        }

        for (const call of response.toolCalls) {
          this.send({
            type: 'runtime_event',
            runId: envelope.runId,
            event: {
              type: 'tool_start',
              sessionId: envelope.sessionId,
              toolName: call.toolName,
              toolCallId: call.toolCallId,
              input: call.args,
            },
          });
          const result = await this.callBroker(envelope.runId, call.toolName, call.args, signal);
          toolResults.push({ toolCallId: call.toolCallId, toolName: call.toolName, result });
          this.send({
            type: 'runtime_event',
            runId: envelope.runId,
            event: {
              type: 'tool_end',
              sessionId: envelope.sessionId,
              toolName: call.toolName,
              toolCallId: call.toolCallId,
              isError: false,
            },
          });
        }
      }

      this.emitSettled(envelope, finalText, 'truncated', {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadInputTokens: totalCacheReadTokens,
        costUsd: verifiedCostUsd,
        numTurns: envelope.maxTurns,
      });
    } catch (error) {
      if (signal.aborted) {
        this.emitSettled(envelope, finalText, 'interrupted', {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cacheReadInputTokens: totalCacheReadTokens,
          costUsd: verifiedCostUsd,
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'runner_error';
      this.send({
        type: 'runtime_event',
        runId: envelope.runId,
        event: { type: 'error', sessionId: envelope.sessionId, error: message, fatal: true },
      });
      this.emitSettled(envelope, finalText, 'error', {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadInputTokens: totalCacheReadTokens,
        costUsd: verifiedCostUsd,
      }, message);
    }
  }

  private emitSettled(
    envelope: RunInputEnvelope,
    text: string,
    finalizationReason: 'completed' | 'interrupted' | 'error' | 'truncated',
    usage: RuntimeUsage,
    error?: string,
  ): void {
    const result = {
      sessionId: envelope.sessionId,
      text,
      finalizationReason,
      usage,
      ...(error !== undefined ? { error } : {}),
    };
    this.send({
      type: 'runtime_event',
      runId: envelope.runId,
      event: { type: 'result', sessionId: envelope.sessionId, result },
    });
    this.send({
      type: 'run_settled',
      runId: envelope.runId,
      result,
    });
  }
}
