import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  HostToRunnerFrameSchema,
  MAX_RUNNER_FRAME_BYTES,
  RUNNER_FRAME_PREFIX,
  YiDotError,
  type HostToRunnerFrame,
  type RunId,
  type RunnerToHostFrame,
} from '@yidot/protocol';

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly cleanup: () => void;
}

export interface FrameChannelOptions {
  readonly input: Readable;
  readonly send: (frame: RunnerToHostFrame) => void;
  readonly onFrame: (frame: HostToRunnerFrame) => void;
  readonly onError?: (error: Error) => void;
  readonly maxFrameBytes?: number;
}

/**
 * Sentinel-prefixed duplex NDJSON frame channel (YIDOT_FRAME_V1:<json>\n).
 * Enforces byte limit before JSON.parse to prevent heap OOM from oversized lines,
 * ignores non-prefixed stray lines, and correlates concurrent broker RPCs by rpcId.
 */
export class FrameChannel {
  private readonly input: Readable;
  private readonly sendFn: (frame: RunnerToHostFrame) => void;
  private readonly onFrame: (frame: HostToRunnerFrame) => void;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly maxFrameBytes: number;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly onDataBound: (chunk: Buffer | string) => void;
  private buffer = Buffer.alloc(0);
  private skippingOversized = false;
  private closed = false;

  constructor(options: FrameChannelOptions) {
    this.input = options.input;
    this.sendFn = options.send;
    this.onFrame = options.onFrame;
    this.onError = options.onError;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_RUNNER_FRAME_BYTES;
    this.onDataBound = (chunk) => this.handleChunk(chunk);
    this.input.on('data', this.onDataBound);
  }

  send(frame: RunnerToHostFrame): void {
    if (this.closed) return;
    this.sendFn(frame);
  }

  callBroker(
    runId: RunId,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new YiDotError('INTERNAL_ERROR', 'FrameChannel is closed', 500));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new YiDotError('INTERNAL_ERROR', 'Broker RPC aborted', 499));
    }
    const rpcId = `rpc_${crypto.randomUUID()}`;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pendingRpcs.get(rpcId);
        if (entry === undefined) return;
        this.pendingRpcs.delete(rpcId);
        entry.cleanup();
        reject(new YiDotError('INTERNAL_ERROR', `Broker RPC '${method}' aborted`, 499));
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingRpcs.set(rpcId, { resolve, reject, cleanup });
      this.send({ type: 'broker_request', rpcId, runId, method, params });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.onDataBound);
    for (const [rpcId, entry] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(rpcId);
      entry.cleanup();
      entry.reject(new YiDotError('INTERNAL_ERROR', 'FrameChannel closed', 500));
    }
  }

  private handleChunk(chunk: Buffer | string): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    let offset = 0;

    while (offset < incoming.byteLength) {
      const newlineIdx = incoming.indexOf(0x0a, offset);
      if (newlineIdx === -1) {
        const remainder = incoming.subarray(offset);
        if (this.skippingOversized) {
          return;
        }
        if (this.buffer.byteLength + remainder.byteLength > this.maxFrameBytes) {
          this.skippingOversized = true;
          this.buffer = Buffer.alloc(0);
          this.reportError(
            new YiDotError(
              'VALIDATION_FAILED',
              `Incoming runner frame exceeded ${this.maxFrameBytes} bytes`,
              413,
            ),
          );
          return;
        }
        this.buffer = Buffer.concat([this.buffer, remainder]);
        return;
      }

      const segment = incoming.subarray(offset, newlineIdx);
      offset = newlineIdx + 1;

      if (this.skippingOversized) {
        this.skippingOversized = false;
        this.buffer = Buffer.alloc(0);
        continue;
      }

      if (this.buffer.byteLength + segment.byteLength > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        this.reportError(
          new YiDotError(
            'VALIDATION_FAILED',
            `Incoming runner frame exceeded ${this.maxFrameBytes} bytes`,
            413,
          ),
        );
        continue;
      }

      const fullLine = this.buffer.byteLength > 0 ? Buffer.concat([this.buffer, segment]) : segment;
      this.buffer = Buffer.alloc(0);
      this.processLine(fullLine.toString('utf8').replace(/\r$/, ''));
    }
  }

  private processLine(line: string): void {
    if (!line.startsWith(RUNNER_FRAME_PREFIX)) return;
    const rawJson = line.slice(RUNNER_FRAME_PREFIX.length);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      this.reportError(new YiDotError('VALIDATION_FAILED', 'Malformed JSON frame', 400));
      return;
    }

    const parsedFrame = HostToRunnerFrameSchema.safeParse(parsedJson);
    if (!parsedFrame.success) {
      this.reportError(new YiDotError('VALIDATION_FAILED', 'Invalid HostToRunnerFrame', 400));
      return;
    }

    const frame = parsedFrame.data;
    if (frame.type === 'broker_response') {
      const pending = this.pendingRpcs.get(frame.rpcId);
      if (pending !== undefined) {
        this.pendingRpcs.delete(frame.rpcId);
        pending.cleanup();
        if (frame.ok) {
          pending.resolve(frame.result);
        } else {
          pending.reject(
            new YiDotError(
              frame.errorCode ?? 'INTERNAL_ERROR',
              frame.errorMessage ?? 'Broker request failed',
              500,
            ),
          );
        }
      }
    }
    this.onFrame(frame);
  }

  private reportError(error: Error): void {
    this.onError?.(error);
  }
}
