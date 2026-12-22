import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type { HostExecutionWitness, VerifiedMountPlan } from '@yidot/core';
import {
  MAX_RUNNER_FRAME_BYTES,
  RUNNER_FRAME_PREFIX,
  RunnerToHostFrameSchema,
  YiDotError,
  type HostToRunnerFrame,
  type RunInputEnvelope,
  type RuntimeEvent,
  type RuntimeResult,
} from '@yidot/protocol';

export interface CodingProcessRunInput {
  readonly envelope: RunInputEnvelope;
  readonly executionProof:
    | { readonly mode: 'host'; readonly witness: HostExecutionWitness }
    | { readonly mode: 'container'; readonly mountPlan: VerifiedMountPlan };
  readonly onEvent?: (event: RuntimeEvent) => void;
  readonly onBrokerRequest?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CodingProcessLauncherOptions {
  readonly cliPath: string;
  readonly defaultTimeoutMs?: number;
}

/**
 * Spawns `@yidot/runner-coding` compiled CLI subprocess via async child_process.spawn.
 * Requires an unforgeable L6 HostExecutionWitness (host) or VerifiedMountPlan (container).
 * Communicates strictly via YIDOT_FRAME_V1: sentinel NDJSON frames (<= 4 MiB/line).
 */
export class CodingProcessLauncher {
  private readonly cliPath: string;
  private readonly defaultTimeoutMs: number;

  constructor(options: CodingProcessLauncherOptions) {
    this.cliPath = options.cliPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  async runSingleTurn(input: CodingProcessRunInput): Promise<RuntimeResult> {
    if (input.signal?.aborted) {
      throw new YiDotError('INTERNAL_ERROR', 'Coding turn aborted', 409);
    }
    // Minimal clean environment — zero provider API keys, zero DB paths (INV-L4-03)
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
    };
    const child = spawn(process.execPath, [this.cliPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    child.stdin.on('error', () => {
      // Child may exit or close stdin before a trailing abort/shutdown frame finishes flushing.
    });
    const writeFrame = (frame: HostToRunnerFrame): void => {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${RUNNER_FRAME_PREFIX}${JSON.stringify(frame)}\n`);
      }
    };

    const rl = readline.createInterface({ input: child.stdout });
    let settled = false;
    let onAbort: (() => void) | undefined;

    try {
      return await new Promise<RuntimeResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          writeFrame({ type: 'abort_run', runId: input.envelope.runId, reason: 'timeout' });
          child.kill('SIGTERM');
          reject(new YiDotError('INTERNAL_ERROR', 'Coding runner timed out', 504));
        }, timeoutMs);
        timer.unref();

        const finishOk = (result: RuntimeResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const finishErr = (err: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        };

        if (input.signal !== undefined) {
          onAbort = (): void => {
            writeFrame({ type: 'abort_run', runId: input.envelope.runId, reason: 'stopped' });
            child.kill('SIGTERM');
            finishErr(new YiDotError('INTERNAL_ERROR', 'Coding turn aborted', 409));
          };
          if (input.signal.aborted) {
            onAbort();
            return;
          }
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        child.once('error', (err) => finishErr(err));
        child.once('exit', (code) => {
          if (!settled) {
            finishErr(
              new YiDotError(
                'INTERNAL_ERROR',
                `Coding runner exited unexpectedly with code ${String(code)}`,
                502,
              ),
            );
          }
        });

        rl.on('line', (line) => {
          if (Buffer.byteLength(line, 'utf8') > MAX_RUNNER_FRAME_BYTES) {
            child.kill('SIGTERM');
            finishErr(
              new YiDotError('VALIDATION_FAILED', 'Runner frame exceeded 4 MiB limit', 502),
            );
            return;
          }
          if (!line.startsWith(RUNNER_FRAME_PREFIX)) return;

          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(line.slice(RUNNER_FRAME_PREFIX.length));
          } catch {
            finishErr(new YiDotError('VALIDATION_FAILED', 'Malformed runner JSON frame', 502));
            return;
          }

          const parsed = RunnerToHostFrameSchema.safeParse(parsedJson);
          if (!parsed.success) {
            finishErr(new YiDotError('VALIDATION_FAILED', 'Invalid runner frame schema', 502));
            return;
          }

          const frame = parsed.data;
          switch (frame.type) {
            case 'ready':
              writeFrame({ type: 'start_run', envelope: input.envelope });
              break;
            case 'runtime_event':
              input.onEvent?.(frame.event);
              break;
            case 'context_usage':
              break;
            case 'broker_request': {
              const handler = input.onBrokerRequest;
              if (handler === undefined) {
                writeFrame({
                  type: 'broker_response',
                  rpcId: frame.rpcId,
                  ok: false,
                  errorCode: 'FORBIDDEN',
                  errorMessage: 'No broker handler authorized for this session',
                });
                break;
              }
              void handler(frame.method, frame.params).then(
                (result) =>
                  writeFrame({
                    type: 'broker_response',
                    rpcId: frame.rpcId,
                    ok: true,
                    result,
                  }),
                (err: unknown) =>
                  writeFrame({
                    type: 'broker_response',
                    rpcId: frame.rpcId,
                    ok: false,
                    errorCode: err instanceof YiDotError ? err.code : 'FORBIDDEN',
                    errorMessage: err instanceof Error ? err.message : 'broker_denied',
                  }),
              );
              break;
            }
            case 'run_settled':
              finishOk(frame.result);
              break;
            case 'protocol_error':
              finishErr(new YiDotError(frame.code, frame.message, 502));
              break;
          }
        });
      });
    } finally {
      if (input.signal !== undefined && onAbort !== undefined) {
        input.signal.removeEventListener('abort', onAbort);
      }
      rl.close();
      if (child.exitCode === null && !child.killed) {
        writeFrame({ type: 'shutdown' });
        child.kill('SIGTERM');
      }
    }
  }
}
