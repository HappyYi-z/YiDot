import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry } from '@earendil-works/pi-durable';
import { parseGoalId, YiDotError } from '@yidot/protocol';
import {
  DurableOwnershipRegistry,
  DurableSessionManager,
} from '../src/index.js';
import { createSeededDurableEnv, sha256Hex, type SeededDurableEnv } from './helpers/fixtures.js';

describe('L5 DurableOwnershipRegistry & DurableSessionManager typestate lifecycle', () => {
  const envs: SeededDurableEnv[] = [];

  function makeEnv(): SeededDurableEnv {
    const env = createSeededDurableEnv();
    envs.push(env);
    return env;
  }

  afterEach(() => {
    while (envs.length > 0) {
      envs.pop()?.cleanup();
    }
  });

  it('acquires exclusive .owner.sqlite lock, atomically increments sessions.fence_epoch, rejects re-entry and hardlinks', () => {
    const env = makeEnv();
    const sid = env.createSession();
    const dbPath = env.sessionDbPath(sid);
    const registry = new DurableOwnershipRegistry(env.mainDb);

    try {
      const lease1 = registry.acquire(sid, dbPath);
      expect(lease1.fenceEpoch).toBe(1);
      expect(registry.activeCount).toBe(1);

      // Same-process duplicate acquisition rejected immediately
      expect(() => registry.acquire(sid, dbPath)).toThrow(YiDotError);
      try {
        registry.acquire(sid, dbPath);
      } catch (err) {
        expect(err).toBeInstanceOf(YiDotError);
        expect((err as YiDotError).code).toBe('DURABLE_DATABASE_OWNED');
      }

      // Release and re-acquire increments fence_epoch monotonically to 2
      lease1.release();
      expect(lease1.isReleased).toBe(true);
      expect(registry.activeCount).toBe(0);

      const lease2 = registry.acquire(sid, dbPath);
      expect(lease2.fenceEpoch).toBe(2);
      lease2.release();

      // Reject hardlinked database path
      const hardlinkTarget = path.join(env.durableDir, 'hardlink-origin.sqlite');
      const hardlinkAlias = path.join(env.durableDir, 'hardlink-alias.sqlite');
      fs.writeFileSync(hardlinkTarget, 'dummy');
      fs.linkSync(hardlinkTarget, hardlinkAlias);
      const sid2 = env.createSession();
      expect(() => registry.acquire(sid2, hardlinkAlias)).toThrow(/hard link/i);
    } finally {
      registry.releaseAll();
    }
  });

  it('keeps Harness paused on openForVerification (INV-L5-02), blocks on config drift (INV-L5-03), and enforces Goal Lease (INV-L5-04)', async () => {
    const env = makeEnv();
    const sidNormal = env.createSession();
    const sidDrift = env.createSession();
    const goalId = parseGoalId('goal_1');
    const sidGoal = env.createSession({ originKind: 'goal', originId: goalId });

    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const manager = new DurableSessionManager({
      mainDb: env.mainDb,
      storageDir: env.durableDir,
      ownership,
      models: createModels(),
      registry: createRegistry(),
      maxWarmSessions: 4,
    });

    try {
      // 1. Open -> paused (not activated)
      const unverified = await manager.openForVerification(sidNormal);
      const snapBefore = await unverified.inspect();
      expect(snapBefore.scheduling).toBe('paused');

      // 2. Verify & Activate -> running
      const activatedOutcome = await unverified.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(activatedOutcome.kind).toBe('activated');
      if (activatedOutcome.kind === 'activated') {
        const snapAfter = await activatedOutcome.session.inspect();
        expect(snapAfter.scheduling).toBe('running');
      }

      // 3. Config fingerprint drift -> isolated blocked (INV-L5-03) without affecting sidNormal
      const unverifiedDrift = await manager.openForVerification(sidDrift);
      const driftOutcome = await unverifiedDrift.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: sha256Hex('drifted-config'),
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(driftOutcome.kind).toBe('blocked');
      if (driftOutcome.kind === 'blocked') {
        expect(driftOutcome.reason.code).toBe('CONFIG_FINGERPRINT_DRIFT');
      }
      const driftRow = env.mainDb
        .prepareCached('SELECT runtime_state FROM sessions WHERE id = ?')
        .get(sidDrift) as { runtime_state: string };
      expect(driftRow.runtime_state).toBe('blocked');

      // 4. Goal session without Scheduler Lease cannot activate (INV-L5-04)
      const unverifiedGoal = await manager.openForVerification(sidGoal);
      const goalOutcome = await unverifiedGoal.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(goalOutcome.kind).toBe('blocked');
      if (goalOutcome.kind === 'blocked') {
        expect(goalOutcome.reason.code).toBe('GOAL_LEASE_REQUIRED');
      }
    } finally {
      await manager.closeAll();
    }
  });

  it('evicts idle sessions when warm LRU pool reaches maxWarmSessions and supports Stop-Only path (INV-L6-08)', async () => {
    const env = makeEnv();
    const s1 = env.createSession();
    const s2 = env.createSession();
    const s3 = env.createSession();

    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const manager = new DurableSessionManager({
      mainDb: env.mainDb,
      storageDir: env.durableDir,
      ownership,
      models: createModels(),
      registry: createRegistry(),
      maxWarmSessions: 2,
    });

    try {
      for (const sid of [s1, s2, s3]) {
        const u = await manager.openForVerification(sid);
        const res = await u.verifyAndActivate({
          ownerUserId: env.userId,
          expectedConfigFingerprint: env.defaultFingerprint,
          verifyOwnerAndAcl: () => Promise.resolve(),
        });
        expect(res.kind).toBe('activated');
      }

      // Bounded LRU pool keeps at most 2 active warm handles and 2 OS locks
      expect(manager.warmSessionCount).toBeLessThanOrEqual(2);
      expect(ownership.activeCount).toBeLessThanOrEqual(2);

      // Stop-Only path closes cleanly with zero models/tools (INV-L6-08)
      await manager.closeSession(s1);
      const stopOnly = await manager.openStopOnly(s1);
      const stopResult = await stopOnly.abortAllAndClose();
      expect(stopResult.aborted).toBe(true);
    } finally {
      await manager.closeAll();
      expect(ownership.activeCount).toBe(0);
    }
  });
});
