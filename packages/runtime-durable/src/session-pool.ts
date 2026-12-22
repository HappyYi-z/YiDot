import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  Harness,
  type HarnessOptions,
  type RegistryReader,
  type Storage,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { DatabaseContext } from '@yidot/core';
import { YiDotError, type SessionId } from '@yidot/protocol';
import type { DurableOwnershipRegistry } from './ownership.js';
import {
  createStopOnlySession,
  createUnverifiedSession,
  type ActivatedSessionHooks,
  type ReconcileHook,
} from './session-handles.js';
import type {
  DurableOwnershipLease,
  StopOnlyDurableSession,
  UnverifiedDurableSession,
} from './types.js';

export interface DurableSessionManagerOptions<Tool extends ToolRegistration = ToolRegistration> {
  readonly mainDb: DatabaseContext;
  readonly storageDir: string;
  readonly ownership: DurableOwnershipRegistry;
  readonly models: Models;
  readonly registry: RegistryReader<Tool>;
  readonly registryFactory?: (sessionId: SessionId) => RegistryReader<Tool>;
  readonly settings?: HarnessOptions<Tool>['settings'];
  readonly maxWarmSessions?: number;
  readonly idleCloseMs?: number;
  readonly reconcileHook?: ReconcileHook;
  readonly activatedHooks?: ActivatedSessionHooks;
}

interface WarmEntry {
  readonly sessionId: SessionId;
  readonly harness: Harness;
  readonly storage: Storage;
  readonly lease: DurableOwnershipLease;
  lastTouchedAt: number;
  closing: boolean;
}

const DEFAULT_MAX_WARM_SESSIONS = 64;
const DEFAULT_IDLE_CLOSE_MS = 300_000;

export class DurableSessionManager<Tool extends ToolRegistration = ToolRegistration> {
  private readonly mainDb: DatabaseContext;
  private readonly storageDir: string;
  private readonly ownership: DurableOwnershipRegistry;
  private readonly models: Models;
  private readonly registry: RegistryReader<Tool>;
  private readonly registryFactory: ((sessionId: SessionId) => RegistryReader<Tool>) | undefined;
  private readonly settings: HarnessOptions<Tool>['settings'];
  private readonly maxWarmSessions: number;
  private readonly idleCloseMs: number;
  private readonly reconcileHook: ReconcileHook | undefined;
  private readonly activatedHooks: ActivatedSessionHooks | undefined;
  private readonly warm = new Map<SessionId, WarmEntry>();
  private readonly pendingOps = new Map<SessionId, Promise<void>>();

  constructor(options: DurableSessionManagerOptions<Tool>) {
    this.mainDb = options.mainDb;
    this.storageDir = path.resolve(options.storageDir);
    this.ownership = options.ownership;
    this.models = options.models;
    this.registry = options.registry;
    this.registryFactory = options.registryFactory;
    this.settings = options.settings;
    this.maxWarmSessions = Math.max(1, options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS);
    this.idleCloseMs = Math.max(1_000, options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS);
    this.reconcileHook = options.reconcileHook;
    this.activatedHooks = options.activatedHooks;
  }

  get warmSessionCount(): number {
    return this.warm.size;
  }

  sessionDatabasePath(sessionId: SessionId): string {
    return path.join(this.storageDir, `${sessionId}.sqlite`);
  }

  async openForVerification(sessionId: SessionId): Promise<UnverifiedDurableSession> {
    return this.withSessionLock(sessionId, async () => {
      if (this.warm.has(sessionId)) {
        await this.closeWarmEntry(sessionId);
      }
      await this.evictIfAtCapacity();

      const dbPath = this.sessionDatabasePath(sessionId);
      const lease = this.ownership.acquire(sessionId, dbPath);

      let storage: Storage | undefined;
      let harness: Harness | undefined;
      try {
        storage = await openNodeSqliteStorage(lease.canonicalDatabasePath);
        const harnessOptions: HarnessOptions<Tool> = {
          models: this.models,
          registry: this.registryFactory !== undefined ? this.registryFactory(sessionId) : this.registry,
          ...(this.settings !== undefined ? { settings: this.settings } : {}),
        };
        harness = await Harness.open(storage, harnessOptions, BACKGROUND_CONTEXT);
      } catch (error) {
        await this.cleanupFailedOpen(harness, storage, lease);
        this.markSessionBlocked(sessionId);
        throw new YiDotError(
          'DURABLE_SESSION_BLOCKED',
          `Failed to open durable storage for session ${sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          503,
          { sessionId },
        );
      }

      const entry: WarmEntry = {
        sessionId,
        harness,
        storage,
        lease,
        lastTouchedAt: Date.now(),
        closing: false,
      };
      this.warm.set(sessionId, entry);

      return createUnverifiedSession({
        mainDb: this.mainDb,
        harness,
        storage,
        lease,
        ...(this.reconcileHook !== undefined ? { reconcileHook: this.reconcileHook } : {}),
        ...(this.activatedHooks !== undefined ? { activatedHooks: this.activatedHooks } : {}),
        onTouch: () => {
          entry.lastTouchedAt = Date.now();
          // Refresh insertion order for O(1) LRU eviction
          if (this.warm.get(sessionId) === entry) {
            this.warm.delete(sessionId);
            this.warm.set(sessionId, entry);
          }
        },
        onClose: () => this.closeWarmEntry(sessionId),
      });
    });
  }

  /**
   * INV-L6-08: Stop-Only path with empty Models and empty Registry (zero credentials, zero tools).
   */
  async openStopOnly(sessionId: SessionId): Promise<StopOnlyDurableSession> {
    return this.withSessionLock(sessionId, async () => {
      if (this.warm.has(sessionId)) {
        await this.closeWarmEntry(sessionId);
      }

      const dbPath = this.sessionDatabasePath(sessionId);
      const lease = this.ownership.acquire(sessionId, dbPath);

      let storage: Storage | undefined;
      let harness: Harness | undefined;
      try {
        storage = await openNodeSqliteStorage(lease.canonicalDatabasePath);
        harness = await Harness.open(
          storage,
          {
            models: createModels(),
            registry: createRegistry(),
            settings: { compaction: { enabled: false }, retry: { enabled: false } },
          },
          BACKGROUND_CONTEXT,
        );
      } catch (error) {
        await this.cleanupFailedOpen(harness, storage, lease);
        throw error;
      }

      const closedHarness = harness;
      const closedStorage = storage;
      return createStopOnlySession({
        harness: closedHarness,
        lease,
        onClose: async () => {
          await this.cleanupFailedOpen(closedHarness, closedStorage, lease);
        },
      });
    });
  }

  async evictIdleSessions(nowMs = Date.now()): Promise<number> {
    const victims: SessionId[] = [];
    for (const [sid, entry] of this.warm.entries()) {
      if (nowMs - entry.lastTouchedAt >= this.idleCloseMs) {
        victims.push(sid);
      }
    }
    for (const sid of victims) {
      await this.closeWarmEntry(sid);
    }
    return victims.length;
  }

  async closeSession(sessionId: SessionId): Promise<void> {
    await this.withSessionLock(sessionId, async () => {
      await this.closeWarmEntry(sessionId);
    });
  }

  async destroySession(sessionId: SessionId): Promise<void> {
    await this.withSessionLock(sessionId, async () => {
      await this.closeWarmEntry(sessionId);
      const base = this.sessionDatabasePath(sessionId);
      for (const suffix of ['', '-wal', '-shm', '.owner.sqlite', '.owner.sqlite-wal', '.owner.sqlite-shm']) {
        fs.rmSync(`${base}${suffix}`, { force: true });
      }
    });
  }

  async closeAll(): Promise<void> {
    const ids = [...this.warm.keys()];
    for (const sid of ids) {
      await this.closeWarmEntry(sid);
    }
    this.ownership.releaseAll();
  }

  private async evictIfAtCapacity(): Promise<void> {
    while (this.warm.size >= this.maxWarmSessions) {
      const oldestKey = this.warm.keys().next().value;
      if (oldestKey === undefined) break;
      await this.closeWarmEntry(oldestKey);
    }
  }

  private async closeWarmEntry(sessionId: SessionId): Promise<void> {
    const entry = this.warm.get(sessionId);
    if (entry === undefined || entry.closing) return;
    entry.closing = true;
    this.warm.delete(sessionId);
    await this.cleanupFailedOpen(entry.harness, entry.storage, entry.lease);
  }

  private async cleanupFailedOpen(
    harness: Harness | undefined,
    storage: Storage | undefined,
    lease: DurableOwnershipLease,
  ): Promise<void> {
    try {
      if (harness !== undefined) {
        await harness.close(BACKGROUND_CONTEXT);
      } else if (storage !== undefined) {
        await storage.close(BACKGROUND_CONTEXT);
      }
    } catch {
      // Best-effort teardown so lock is always released.
    } finally {
      lease.release();
    }
  }

  private markSessionBlocked(sessionId: SessionId): void {
    try {
      this.mainDb
        .prepareCached(`UPDATE sessions SET runtime_state = 'blocked', updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), sessionId);
    } catch {
      // Ignore if session row does not exist.
    }
  }

  private async withSessionLock<T>(sessionId: SessionId, fn: () => Promise<T>): Promise<T> {
    const prior = this.pendingOps.get(sessionId) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate);
    this.pendingOps.set(sessionId, tail);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.pendingOps.get(sessionId) === tail) {
        this.pendingOps.delete(sessionId);
      }
    }
  }
}
