import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DatabaseContext } from '@yidot/core';
import {
  FenceEpochSchema,
  YiDotError,
  type FenceEpoch,
  type SessionId,
} from '@yidot/protocol';
import { OWNERSHIP_CAPABILITY, type DurableOwnershipLease } from './types.js';

const SqliteBusyErrorSchema = z.object({ errcode: z.number() });
const ErrnoErrorSchema = z.object({ code: z.string() });
const FenceRowSchema = z.object({
  engine_kind: z.enum(['coding', 'durable']),
  fence_epoch: FenceEpochSchema,
});

function isSqliteBusyError(error: unknown): boolean {
  const parsed = SqliteBusyErrorSchema.safeParse(error);
  return parsed.success && parsed.data.errcode === 5;
}

function getErrnoCode(error: unknown): string | undefined {
  const parsed = ErrnoErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}

function assertPrivateRegularPath(requestedPath: string): string {
  const absolute = path.resolve(requestedPath);
  const parentDir = path.dirname(absolute);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const canonicalParent = fs.realpathSync(parentDir);

  try {
    const lstat = fs.lstatSync(absolute);
    if (lstat.isSymbolicLink()) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        'Durable storage path must not be a symbolic link or junction',
        400,
      );
    }
    if (!lstat.isFile() || lstat.nlink > 1) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        'Durable storage must be a regular file without hard links',
        400,
      );
    }
    return fs.realpathSync(absolute);
  } catch (error) {
    if (error instanceof YiDotError) throw error;
    if (getErrnoCode(error) !== 'ENOENT') throw error;
    return path.join(canonicalParent, path.basename(absolute));
  }
}

function prepareCoordinatorFile(coordinatorPath: string): {
  readonly dev: number;
  readonly ino: number;
} {
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(
    coordinatorPath,
    fs.constants.O_CREAT | fs.constants.O_RDWR | noFollowFlag,
    0o600,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        'Durable ownership coordinator must be a regular file without hard links',
        400,
      );
    }
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // POSIX permission bits are advisory on Windows NTFS.
    }
    return { dev: stat.dev, ino: stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

interface OwnedCoordinatorEntry {
  readonly sessionId: SessionId;
  readonly coordinator: DatabaseSync;
  readonly coordinatorPath: string;
  readonly fenceEpoch: FenceEpoch;
  released: boolean;
}

/**
 * Injected per-AppContext ownership registry (zero module-level global singletons, INV-L7-02).
 * Strongly pins every live `.owner.sqlite` DatabaseSync connection against V8 GC finalization
 * and atomically advances `sessions.fence_epoch` on acquisition (INV-L5-01).
 */
export class DurableOwnershipRegistry {
  private readonly mainDb: DatabaseContext;
  private readonly liveByPath = new Map<string, OwnedCoordinatorEntry>();

  constructor(mainDb: DatabaseContext) {
    this.mainDb = mainDb;
  }

  get activeCount(): number {
    return this.liveByPath.size;
  }

  isHeld(canonicalDatabasePath: string): boolean {
    return this.liveByPath.has(canonicalDatabasePath);
  }

  acquire(sessionId: SessionId, requestedDatabasePath: string): DurableOwnershipLease {
    // Verify durable engine binding BEFORE creating any coordinator/database files on disk.
    this.assertDurableSessionExists(sessionId);
    const canonicalDatabasePath = assertPrivateRegularPath(requestedDatabasePath);
    if (this.liveByPath.has(canonicalDatabasePath)) {
      throw new YiDotError(
        'DURABLE_DATABASE_OWNED',
        `Durable session ${sessionId} is already owned in this process`,
        409,
        { sessionId },
      );
    }

    const coordinatorPath = `${canonicalDatabasePath}.owner.sqlite`;
    const preOpenIdentity = prepareCoordinatorFile(coordinatorPath);

    let coordinator: DatabaseSync | undefined;
    try {
      coordinator = new DatabaseSync(coordinatorPath);
      coordinator.exec('PRAGMA busy_timeout = 0');
      coordinator.exec('BEGIN IMMEDIATE');

      // Re-verify file identity after DatabaseSync open to narrow TOCTOU window
      const postOpenStat = fs.lstatSync(coordinatorPath);
      if (
        postOpenStat.isSymbolicLink() ||
        !postOpenStat.isFile() ||
        postOpenStat.nlink > 1 ||
        postOpenStat.ino !== preOpenIdentity.ino ||
        postOpenStat.dev !== preOpenIdentity.dev
      ) {
        throw new YiDotError(
          'VALIDATION_FAILED',
          'Durable ownership coordinator identity changed during open',
          409,
        );
      }
    } catch (error) {
      try {
        coordinator?.close();
      } catch {
        // Ignore cleanup close error.
      }
      if (error instanceof YiDotError) throw error;
      if (isSqliteBusyError(error)) {
        throw new YiDotError(
          'DURABLE_DATABASE_OWNED',
          `Another process already owns durable session ${sessionId}`,
          409,
          { sessionId },
        );
      }
      throw error;
    }

    let fenceEpoch: FenceEpoch;
    try {
      fenceEpoch = this.advanceFenceEpoch(sessionId);
    } catch (error) {
      try {
        coordinator.close();
      } catch {
        // Ignore cleanup close error.
      }
      throw error;
    }

    const entry: OwnedCoordinatorEntry = {
      sessionId,
      coordinator,
      coordinatorPath,
      fenceEpoch,
      released: false,
    };
    this.liveByPath.set(canonicalDatabasePath, entry);

    const releaseEntry = (): void => {
      if (entry.released) return;
      entry.released = true;
      this.liveByPath.delete(canonicalDatabasePath);
      try {
        entry.coordinator.close();
      } catch {
        // Ignore close errors during teardown.
      }
    };

    const lease: DurableOwnershipLease = {
      [OWNERSHIP_CAPABILITY]: true,
      sessionId,
      canonicalDatabasePath,
      coordinatorPath,
      fenceEpoch,
      get isReleased(): boolean {
        return entry.released;
      },
      assertLive(): void {
        if (entry.released) {
          throw new YiDotError(
            'STALE_FENCE_EPOCH',
            `Ownership lease for session ${sessionId} has already been released`,
            409,
            { sessionId, fenceEpoch },
          );
        }
      },
      release: releaseEntry,
    };

    return lease;
  }

  releaseAll(): void {
    const entries = [...this.liveByPath.values()];
    this.liveByPath.clear();
    for (const entry of entries) {
      if (entry.released) continue;
      entry.released = true;
      try {
        entry.coordinator.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  }

  private assertDurableSessionExists(sessionId: SessionId): FenceEpoch {
    const raw: unknown = this.mainDb
      .prepareCached('SELECT engine_kind, fence_epoch FROM sessions WHERE id = ?')
      .get(sessionId);
    if (raw === undefined) {
      throw new YiDotError('NOT_FOUND', `Session ${sessionId} does not exist`, 404, { sessionId });
    }
    const parsed = FenceRowSchema.parse(raw);
    if (parsed.engine_kind !== 'durable') {
      throw new YiDotError(
        'ENGINE_UNSUPPORTED',
        `Session ${sessionId} is bound to '${parsed.engine_kind}', not 'durable'`,
        409,
        { sessionId, engineKind: parsed.engine_kind },
      );
    }
    return parsed.fence_epoch;
  }

  private advanceFenceEpoch(sessionId: SessionId): FenceEpoch {
    return this.mainDb.transaction(() => {
      const currentEpoch = this.assertDurableSessionExists(sessionId);
      const nextEpoch = FenceEpochSchema.parse(currentEpoch + 1);
      this.mainDb
        .prepareCached(
          'UPDATE sessions SET fence_epoch = ?, updated_at = ? WHERE id = ? AND fence_epoch = ?',
        )
        .run(nextEpoch, new Date().toISOString(), sessionId, currentEpoch);
      return nextEpoch;
    }, 'immediate');
  }
}
