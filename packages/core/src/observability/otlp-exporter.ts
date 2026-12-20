import { YiDotError } from '@yidot/protocol';
import {
  OtlpExporterOptionsSchema,
  SanitizedSpanSchema,
  type OtlpCircuitState,
  type OtlpExporterMetrics,
  type SanitizedSpan,
  type SanitizedSpanInput,
} from './types.js';

interface QueuedBatchItem {
  readonly span: SanitizedSpan;
  readonly bytes: number;
}

interface OtlpAttributeValue {
  readonly stringValue?: string;
  readonly intValue?: string;
  readonly doubleValue?: number;
  readonly boolValue?: boolean;
}

interface OtlpWireSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: { readonly code: number };
  readonly attributes: readonly { readonly key: string; readonly value: OtlpAttributeValue }[];
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '169.254.169.254' || lower === 'metadata.google.internal';
}

function validateOtlpEndpoint(rawEndpoint: string, allowInsecureLoopback: boolean): string {
  const url = new URL(rawEndpoint);
  if (isBlockedMetadataHost(url.hostname)) {
    throw new YiDotError('VALIDATION_FAILED', 'OTLP metadata endpoint is forbidden', 400);
  }
  if (url.protocol === 'https:') {
    return url.toString();
  }
  if (url.protocol === 'http:' && allowInsecureLoopback && isLoopbackHost(url.hostname)) {
    return url.toString();
  }
  throw new YiDotError(
    'VALIDATION_FAILED',
    'OTLP endpoint must use HTTPS (or explicitly allowed loopback HTTP)',
    400,
  );
}

function encodeSpanKind(kind: SanitizedSpan['kind']): number {
  switch (kind) {
    case 'internal':
      return 1;
    case 'server':
      return 2;
    case 'client':
      return 3;
  }
}

function encodeStatusCode(status: SanitizedSpan['statusCode']): number {
  switch (status) {
    case 'unset':
      return 0;
    case 'ok':
      return 1;
    case 'error':
      return 2;
  }
}

function encodeAttributeValue(value: string | number | boolean): OtlpAttributeValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (Number.isInteger(value)) return { intValue: String(value) };
  return { doubleValue: value };
}

function serializeOtlpPayload(serviceName: string, spans: readonly SanitizedSpan[]): string {
  const wireSpans: OtlpWireSpan[] = spans.map((span) => {
    const attributes: { key: string; value: OtlpAttributeValue }[] = [];
    for (const [key, value] of Object.entries(span.attributes)) {
      if (value !== undefined) {
        attributes.push({ key, value: encodeAttributeValue(value) });
      }
    }
    return {
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
      name: span.name,
      kind: encodeSpanKind(span.kind),
      startTimeUnixNano: span.startTimeUnixNano,
      endTimeUnixNano: span.endTimeUnixNano,
      status: { code: encodeStatusCode(span.statusCode) },
      attributes,
    };
  });

  return JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
        },
        scopeSpans: [
          {
            scope: { name: 'yidot.observability' },
            spans: wireSpans,
          },
        ],
      },
    ],
  });
}

export interface OtlpTraceExporterConfig {
  readonly endpoint: string;
  readonly serviceName?: string;
  readonly authHeader?: string;
  readonly allowInsecureLoopback?: boolean;
  readonly maxQueueSpans?: number;
  readonly maxQueueBytes?: number;
  readonly timeoutMs?: number;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly now?: () => number;
}

/**
 * Zero-SDK OTLP/HTTP JSON trace exporter (INV-L7-03..05):
 * - Fail-open bounded queue (spans + UTF-8 bytes), drop-tail without throwing.
 * - Single-in-flight pump with real AbortController timeout (unref() timer).
 * - 3-state circuit breaker: closed -> open -> half_open -> closed.
 */
export class OtlpTraceExporter {
  private readonly endpoint: string;
  private readonly serviceName: string;
  private readonly authHeader: string | undefined;
  private readonly maxQueueSpans: number;
  private readonly maxQueueBytes: number;
  private readonly timeoutMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  private readonly queue: QueuedBatchItem[] = [];
  private queuedBytes = 0;
  private circuitState: OtlpCircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private activePump: Promise<void> | null = null;
  private activeAbort: AbortController | null = null;
  private closed = false;

  private exportedSpans = 0;
  private droppedSpans = 0;
  private rejectedSpans = 0;
  private failedBatches = 0;
  private timedOutBatches = 0;

  constructor(config: OtlpTraceExporterConfig) {
    const parsed = OtlpExporterOptionsSchema.parse(config);
    this.endpoint = validateOtlpEndpoint(parsed.endpoint, parsed.allowInsecureLoopback);
    this.serviceName = parsed.serviceName;
    this.authHeader = parsed.authHeader;
    this.maxQueueSpans = parsed.maxQueueSpans;
    this.maxQueueBytes = parsed.maxQueueBytes;
    this.timeoutMs = parsed.timeoutMs;
    this.failureThreshold = parsed.failureThreshold;
    this.cooldownMs = parsed.cooldownMs;
    this.now = config.now ?? (() => Date.now());
  }

  enqueue(input: SanitizedSpanInput): boolean {
    if (this.closed) {
      this.droppedSpans += 1;
      return false;
    }

    const parsed = SanitizedSpanSchema.safeParse(input);
    if (!parsed.success) {
      this.rejectedSpans += 1;
      return false;
    }

    const currentMs = this.now();
    if (this.circuitState === 'open') {
      if (currentMs - this.openedAtMs >= this.cooldownMs) {
        this.circuitState = 'half_open';
      } else {
        this.droppedSpans += 1;
        return false;
      }
    }

    const serializedBytes = Buffer.byteLength(serializeOtlpPayload(this.serviceName, [parsed.data]), 'utf8');
    if (
      this.queue.length >= this.maxQueueSpans ||
      this.queuedBytes + serializedBytes > this.maxQueueBytes
    ) {
      this.droppedSpans += 1;
      return false;
    }

    this.queue.push({ span: parsed.data, bytes: serializedBytes });
    this.queuedBytes += serializedBytes;
    void this.schedulePump();
    return true;
  }

  async flush(): Promise<void> {
    while (this.activePump !== null) {
      await this.activePump;
    }
    if (this.queue.length > 0 && !this.closed && !this.isCircuitOpen()) {
      const pump = this.schedulePump();
      if (pump !== null) {
        await pump;
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.activeAbort?.abort();
    if (this.activePump !== null) {
      await this.activePump;
    }
    this.droppedSpans += this.queue.length;
    this.queue.length = 0;
    this.queuedBytes = 0;
  }

  getMetrics(): OtlpExporterMetrics {
    return Object.freeze({
      circuitState: this.circuitState,
      queuedSpans: this.queue.length,
      queuedBytes: this.queuedBytes,
      exportedSpans: this.exportedSpans,
      droppedSpans: this.droppedSpans,
      rejectedSpans: this.rejectedSpans,
      failedBatches: this.failedBatches,
      timedOutBatches: this.timedOutBatches,
    });
  }

  private schedulePump(): Promise<void> | null {
    if (this.activePump !== null || this.closed || this.queue.length === 0) return this.activePump;
    this.activePump = this.drainQueue().finally(() => {
      this.activePump = null;
    });
    return this.activePump;
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0 && !this.closed) {
      if (this.circuitState === 'open') {
        this.droppedSpans += this.queue.length;
        this.queue.length = 0;
        this.queuedBytes = 0;
        return;
      }

      const batch = this.queue.splice(0, this.circuitState === 'half_open' ? 1 : this.queue.length);
      for (const item of batch) {
        this.queuedBytes = Math.max(0, this.queuedBytes - item.bytes);
      }
      const spans = batch.map((b) => b.span);
      const ok = await this.sendBatch(spans);
      if (!ok && this.isCircuitOpen()) {
        this.droppedSpans += this.queue.length;
        this.queue.length = 0;
        this.queuedBytes = 0;
        return;
      }
    }
  }

  private isCircuitOpen(): boolean {
    return this.circuitState === 'open';
  }

  private async sendBatch(spans: readonly SanitizedSpan[]): Promise<boolean> {
    const controller = new AbortController();
    this.activeAbort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref();

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.authHeader !== undefined) {
        headers.authorization = this.authHeader;
      }
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: serializeOtlpPayload(this.serviceName, spans),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.recordFailure(false);
        return false;
      }
      this.exportedSpans += spans.length;
      this.consecutiveFailures = 0;
      this.circuitState = 'closed';
      return true;
    } catch {
      this.recordFailure(timedOut);
      return false;
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  private recordFailure(timedOut: boolean): void {
    this.failedBatches += 1;
    if (timedOut) {
      this.timedOutBatches += 1;
    }
    this.consecutiveFailures += 1;
    if (this.circuitState === 'half_open' || this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = 'open';
      this.openedAtMs = this.now();
    }
  }
}
