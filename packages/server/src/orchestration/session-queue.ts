import { YiDotError, type ExecutionMode } from '@yidot/protocol';
import { serializeQueueKey, type SessionQueueKey } from '../types.js';

type LaneItem =
  | {
      readonly kind: 'task';
      readonly executionMode: ExecutionMode;
      readonly controller: AbortController;
      readonly execute: (generation: number, signal: AbortSignal) => Promise<void>;
      readonly abortQueued: (error: YiDotError) => void;
    }
  | {
      readonly kind: 'barrier';
      readonly onEntered: (generation: number) => void;
      readonly releaseGate: Promise<void>;
    };

interface LaneState {
  readonly items: LaneItem[];
  pumping: boolean;
  active: { readonly controller: AbortController; readonly settled: Promise<void> } | null;
  generation: number;
}

export interface QuiesceHandle {
  readonly generation: number;
  release(): void;
}

export interface SessionQueueOptions {
  readonly maxConcurrentContainers?: number;
}

/**
 * Constructive FIFO lane scheduler (INV-L1-01, INV-L1-06):
 * - Represents work and quiesce boundaries explicitly in a single FIFO `LaneItem[]`.
 * - A `barrier` only waits for items placed BEFORE it in the FIFO; later enqueues sit
 *   strictly behind `barrier.releaseGate`, making quiesce deadlock structurally impossible.
 * - `stop(key)` cancels queued tasks and aborts the active task's AbortSignal before awaiting teardown.
 */
export class SessionQueue {
  private readonly maxConcurrentContainers: number;
  private readonly lanes = new Map<string, LaneState>();
  private activeContainers = 0;
  private readonly containerWaiters: Array<() => void> = [];

  constructor(options: SessionQueueOptions = {}) {
    this.maxConcurrentContainers = Math.max(1, options.maxConcurrentContainers ?? 4);
  }

  getGeneration(key: SessionQueueKey): number {
    return this.getOrCreateLane(key).generation;
  }

  enqueue<T>(
    key: SessionQueueKey,
    executionMode: ExecutionMode,
    task: (generation: number, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const lane = this.getOrCreateLane(key);
    const controller = new AbortController();

    return new Promise<T>((resolve, reject) => {
      const item: LaneItem = {
        kind: 'task',
        executionMode,
        controller,
        execute: async (generation, signal) => {
          try {
            const value = await task(generation, signal);
            resolve(value);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        abortQueued: (error) => {
          controller.abort(error);
          reject(error);
        },
      };
      lane.items.push(item);
      this.pumpLane(lane);
    });
  }

  quiesce(key: SessionQueueKey): Promise<QuiesceHandle> {
    const lane = this.getOrCreateLane(key);
    let releaseGateFn: () => void = () => {};
    const releaseGate = new Promise<void>((resolve) => {
      releaseGateFn = resolve;
    });

    return new Promise<QuiesceHandle>((resolveEntered) => {
      const barrier: LaneItem = {
        kind: 'barrier',
        releaseGate,
        onEntered: (generation) => {
          let released = false;
          resolveEntered({
            generation,
            release: () => {
              if (released) return;
              released = true;
              releaseGateFn();
            },
          });
        },
      };
      lane.items.push(barrier);
      this.pumpLane(lane);
    });
  }

  async stop(key: SessionQueueKey, reason = 'Session stopped'): Promise<void> {
    const lane = this.lanes.get(serializeQueueKey(key));
    if (lane === undefined) return;
    await this.stopLane(lane, reason);
  }

  async stopAll(reason = 'Server shutting down'): Promise<void> {
    const lanes = [...this.lanes.values()];
    await Promise.allSettled(lanes.map((lane) => this.stopLane(lane, reason)));
  }

  private async stopLane(lane: LaneState, reason: string): Promise<void> {
    const err = new YiDotError('INTERNAL_ERROR', reason, 409);
    lane.generation += 1;

    // Cancel all queued tasks while preserving any quiesce barriers so callers never hang.
    const remaining: LaneItem[] = [];
    for (const item of lane.items) {
      if (item.kind === 'task') {
        item.abortQueued(err);
      } else {
        remaining.push(item);
      }
    }
    lane.items.length = 0;
    lane.items.push(...remaining);

    const active = lane.active;
    if (active !== null) {
      active.controller.abort(err);
      await active.settled;
    }
  }

  private pumpLane(lane: LaneState): void {
    if (lane.pumping) return;
    lane.pumping = true;
    void (async () => {
      try {
        while (lane.items.length > 0) {
          const item = lane.items.shift();
          if (item === undefined) break;

          switch (item.kind) {
            case 'barrier': {
              lane.generation += 1;
              item.onEntered(lane.generation);
              await item.releaseGate;
              break;
            }
            case 'task': {
              if (item.controller.signal.aborted) {
                break;
              }
              const generation = lane.generation;
              const settled = (async () => {
                if (item.executionMode === 'container') {
                  await this.acquireContainerSlot(item.controller.signal);
                  try {
                    if (item.controller.signal.aborted) {
                      item.abortQueued(new YiDotError('INTERNAL_ERROR', 'Session stopped', 409));
                      return;
                    }
                    await item.execute(generation, item.controller.signal);
                  } finally {
                    this.releaseContainerSlot();
                  }
                  return;
                }
                await item.execute(generation, item.controller.signal);
              })().catch(() => {
                // Rejection already forwarded to task caller promise.
              });
              lane.active = { controller: item.controller, settled };
              await settled;
              lane.active = null;
              break;
            }
            default: {
              const _exhaustive: never = item;
              void _exhaustive;
              break;
            }
          }
        }
      } finally {
        lane.pumping = false;
      }
    })();
  }

  private getOrCreateLane(key: SessionQueueKey): LaneState {
    const id = serializeQueueKey(key);
    let lane = this.lanes.get(id);
    if (lane === undefined) {
      lane = { items: [], pumping: false, active: null, generation: 0 };
      this.lanes.set(id, lane);
    }
    return lane;
  }

  private async acquireContainerSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new YiDotError('INTERNAL_ERROR', 'Session stopped', 409);
    }
    if (this.activeContainers < this.maxConcurrentContainers) {
      this.activeContainers += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const idx = this.containerWaiters.indexOf(waiter);
        if (idx >= 0) this.containerWaiters.splice(idx, 1);
        reject(new YiDotError('INTERNAL_ERROR', 'Session stopped', 409));
      };
      this.containerWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseContainerSlot(): void {
    const next = this.containerWaiters.shift();
    if (next !== undefined) {
      next();
    } else {
      this.activeContainers = Math.max(0, this.activeContainers - 1);
    }
  }
}
