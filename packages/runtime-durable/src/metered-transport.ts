import {
  YiDotError,
  type ModelToolCall,
  type PricingStatus,
  type RunId,
  type SessionId,
} from '@yidot/protocol';

export const DEFAULT_MODEL_TRANSPORT_TIMEOUT_MS = 60_000;

export interface ProviderInvokeOptions {
  readonly signal: AbortSignal;
  /** Strictly 0: SDK internal silent retries are forbidden (INV-L4-04). */
  readonly maxRetries: 0;
  readonly timeoutMs: number;
}

export interface ProviderInvokeResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly toolCalls?: readonly ModelToolCall[];
  readonly stopReason?: 'stop' | 'length' | 'tool_use';
  /**
   * Verified provider-reported USD cost; `null` or `undefined` is recorded honestly
   * as `pricingStatus: 'unpriced'` (INV-L7-05), never disguised as `$0`.
   */
  readonly reportedCostUsd?: number | null;
}

export interface ModelTelemetryRecord {
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly providerId: string;
  readonly modelId: string;
  readonly queueWaitMs: number;
  readonly providerLatencyMs: number;
  readonly outcome: 'completed' | 'error' | 'timeout';
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly pricingStatus: PricingStatus;
  readonly costUsd: number | null;
}

export interface MeteredDispatchRequest {
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly providerId: string;
  readonly modelId: string;
  readonly enqueuedAtMs: number;
  readonly timeoutMs?: number;
  readonly parentSignal?: AbortSignal;
  /** Live authorization gate checked immediately before each provider dispatch (INV-L4-04 / INV-L6-03). */
  authorizeDispatch(): Promise<void>;
  invoke(options: ProviderInvokeOptions): Promise<ProviderInvokeResult>;
}

export interface MeteredDispatchResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly toolCalls: readonly ModelToolCall[];
  readonly stopReason: 'stop' | 'length' | 'tool_use';
  readonly pricingStatus: PricingStatus;
  readonly costUsd: number | null;
  readonly queueWaitMs: number;
  readonly providerLatencyMs: number;
}

export interface MeteredModelTransportOptions {
  readonly defaultTimeoutMs?: number;
  readonly now?: () => number;
  readonly onTelemetry?: (record: ModelTelemetryRecord) => void;
}

/**
 * Metered transport boundary (INV-L4-04, INV-L7-04, INV-L7-05):
 * - Authorizes before metering (rejected attempts never consume provider quota).
 * - Forces `maxRetries: 0` to eliminate hidden SDK retries.
 * - Enforces a hard 60s default transport timeout via AbortSignal.
 * - Separates queue wait duration from actual provider latency.
 */
export class MeteredModelTransport {
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;
  private readonly onTelemetry: ((record: ModelTelemetryRecord) => void) | undefined;

  constructor(options: MeteredModelTransportOptions = {}) {
    this.defaultTimeoutMs = Math.max(
      1,
      options.defaultTimeoutMs ?? DEFAULT_MODEL_TRANSPORT_TIMEOUT_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  async dispatch(request: MeteredDispatchRequest): Promise<MeteredDispatchResult> {
    // 1. Live authorization gate before any network dispatch or quota metering.
    await request.authorizeDispatch();

    const dispatchStartMs = this.now();
    const queueWaitMs = Math.max(0, dispatchStartMs - request.enqueuedAtMs);
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.defaultTimeoutMs);

    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = (): void => {
      controller.abort(request.parentSignal?.reason);
    };
    if (request.parentSignal !== undefined) {
      if (request.parentSignal.aborted) {
        controller.abort(request.parentSignal.reason);
      } else {
        request.parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Model transport timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const raw = await request.invoke({
        signal: controller.signal,
        maxRetries: 0,
        timeoutMs,
      });
      const providerLatencyMs = Math.max(0, this.now() - dispatchStartMs);
      const isPriced =
        typeof raw.reportedCostUsd === 'number' &&
        Number.isFinite(raw.reportedCostUsd) &&
        raw.reportedCostUsd >= 0;
      const pricingStatus: PricingStatus = isPriced ? 'priced' : 'unpriced';
      const costUsd = isPriced ? (raw.reportedCostUsd ?? null) : null;

      this.emitTelemetry({
        sessionId: request.sessionId,
        runId: request.runId,
        providerId: request.providerId,
        modelId: request.modelId,
        queueWaitMs,
        providerLatencyMs,
        outcome: 'completed',
        inputTokens: raw.inputTokens,
        outputTokens: raw.outputTokens,
        pricingStatus,
        costUsd,
      });

      return {
        text: raw.text,
        inputTokens: raw.inputTokens,
        outputTokens: raw.outputTokens,
        cacheReadTokens: raw.cacheReadTokens ?? 0,
        toolCalls: raw.toolCalls ?? [],
        stopReason: raw.stopReason ?? ((raw.toolCalls?.length ?? 0) > 0 ? 'tool_use' : 'stop'),
        pricingStatus,
        costUsd,
        queueWaitMs,
        providerLatencyMs,
      };
    } catch (error) {
      const providerLatencyMs = Math.max(0, this.now() - dispatchStartMs);
      this.emitTelemetry({
        sessionId: request.sessionId,
        runId: request.runId,
        providerId: request.providerId,
        modelId: request.modelId,
        queueWaitMs,
        providerLatencyMs,
        outcome: timedOut ? 'timeout' : 'error',
        inputTokens: 0,
        outputTokens: 0,
        pricingStatus: 'unpriced',
        costUsd: null,
      });
      if (timedOut) {
        throw new YiDotError(
          'PROVIDER_TIMEOUT',
          `Model transport timeout after ${timeoutMs}ms`,
          504,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (request.parentSignal !== undefined) {
        request.parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private emitTelemetry(record: ModelTelemetryRecord): void {
    if (this.onTelemetry === undefined) return;
    try {
      this.onTelemetry(record);
    } catch {
      // INV-L7-03: Telemetry is strictly fail-open and never disrupts business dispatch.
    }
  }
}
