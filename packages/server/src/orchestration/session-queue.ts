import type { ExecutionMode } from '@yidot/protocol';
import { serializeQueueKey, type SessionQueueKey } from '../types.js';

interface LaneState {
  tail: Promise<void>;
  quiesced: boolean;
  quiesceResolvers: Array<() => void>;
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
 * Keyed serial execution lane with selective container semaphore (INV-L1-01, INV-L1-06):
 * - Same (workspaceId, sessionId, scope) tasks strictly execute FIFO one at a time.
 * - Container semaphore caps ONLY `executionMode === 'container'`; `host` never blocks on it.
 * - `quiesce(key)` drains active task, blocks new enqueues, and bumps runnerGeneration.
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
    task: (generation: number) => Promise<T>,
  ): Promise<T> {
    const lane = this.getOrCreateLane(key);
    const run = async (): Promise<T> => {
      while (lane.quiesced) {
        await new Promise<void>((resolve) => {
          lane.quiesceResolvers.push(resolve);
        });
      }
      const myGeneration = lane.generation;
      if (executionMode === 'container') {
        await this.acquireContainerSlot();
        try {
          return await task(myGeneration);
        } finally {
          this.releaseContainerSlot();
        }
      }
      return task(myGeneration);
    };

    const resultPromise = lane.tail.then(run, run);
    lane.tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  async quiesce(key: SessionQueueKey): Promise<QuiesceHandle> {
    const lane = this.getOrCreateLane(key);
    lane.quiesced = true;
    await lane.tail;
    lane.generation += 1;
    let released = false;
    return {
      generation: lane.generation,
      release: () => {
        if (released) return;
        released = true;
        lane.quiesced = false;
        const waiters = lane.quiesceResolvers.splice(0, lane.quiesceResolvers.length);
        for (const resolve of waiters) {
          resolve();
        }
      },
    };
  }

  async stopAll(): Promise<void> {
    const allTails = [...this.lanes.values()].map((lane) => lane.tail);
    await Promise.allSettled(allTails);
  }

  private getOrCreateLane(key: SessionQueueKey): LaneState {
    const id = serializeQueueKey(key);
    let lane = this.lanes.get(id);
    if (lane === undefined) {
      lane = { tail: Promise.resolve(), quiesced: false, quiesceResolvers: [], generation: 0 };
      this.lanes.set(id, lane);
    }
    return lane;
  }

  private async acquireContainerSlot(): Promise<void> {
    if (this.activeContainers < this.maxConcurrentContainers) {
      this.activeContainers += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.containerWaiters.push(resolve);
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
