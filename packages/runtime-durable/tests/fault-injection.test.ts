import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry } from '@earendil-works/pi-durable';
import { parseRequestId, YiDotError } from '@yidot/protocol';
import {
  createDefaultDurableHooks,
  DurableOwnershipRegistry,
  DurableSessionManager,
} from '../src/index.js';
import { createSeededDurableEnv, type SeededDurableEnv } from './helpers/fixtures.js';

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'helpers',
  'sigkill-worker.mjs',
);

function spawnWorker(
  mode: string,
  mainDbPath: string,
  sessionDbPath: string,
  sessionId: string,
  extraNodeArgs: readonly string[] = [],
): Promise<{ readonly child: ChildProcess; readonly readyLine: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [...extraNodeArgs, WORKER_SCRIPT, mode, mainDbPath, sessionDbPath, sessionId],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl !== -1 && out.includes('READY:')) {
        resolve({ child, readyLine: out.slice(0, nl).trim() });
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      if (!out.includes('READY:')) {
        reject(new Error(`Worker(${mode}) exited early (${String(code)}): ${err}`));
      }
    });
  });
}

function killAndWait(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}

describe('Suite 5B: Real multi-process SIGKILL fault injection, --expose-gc retention, corruption isolation & LRU FD bound', () => {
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

  it('rejects live competing process and recovers cleanly across real SIGKILL at F01, F02, F03, and F07 crash boundaries', async () => {
    const env = makeEnv();
    const hooks = createDefaultDurableHooks();
    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const manager = new DurableSessionManager({
      mainDb: env.mainDb,
      storageDir: env.durableDir,
      ownership,
      models: createModels(),
      registry: createRegistry(),
      reconcileHook: hooks.reconciler,
      activatedHooks: hooks.activated,
    });

    try {
      // --- F01: Live contention rejected -> SIGKILL -> immediate takeover ---
      const s1 = env.createSession();
      const w1 = await spawnWorker('hold_lock', env.mainDb.dbPath, env.sessionDbPath(s1), s1);
      expect(w1.readyLine).toBe('READY:1');

      await expect(manager.openForVerification(s1)).rejects.toMatchObject({
        code: 'DURABLE_DATABASE_OWNED',
        httpStatus: 409,
      });

      await killAndWait(w1.child);
      const u1 = await manager.openForVerification(s1);
      expect(u1.fenceEpoch).toBe(2);
      await u1.close();

      // --- F02: SIGKILL after main-DB 'admitted', before native submit ---
      const s2 = env.createSession();
      const w2 = await spawnWorker('crash_f02_admitted', env.mainDb.dbPath, env.sessionDbPath(s2), s2);
      expect(w2.readyLine).toBe('READY:1');
      await killAndWait(w2.child);

      const u2 = await manager.openForVerification(s2);
      const act2 = await u2.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(act2.kind).toBe('activated');
      if (act2.kind !== 'activated') return;

      // Retry same requestId + same payload succeeds; conflicting payload fails 409 INPUT_CONFLICT
      const retryOk = await act2.session.submitInput({
        requestId: parseRequestId('req_f02'),
        content: 'f02 payload',
      });
      expect(retryOk.receipt.state).toBe('submitted');
      await expect(
        act2.session.submitInput({
          requestId: parseRequestId('req_f02'),
          content: 'different payload',
        }),
      ).rejects.toMatchObject({ code: 'INPUT_CONFLICT', httpStatus: 409 });

      // --- F03: SIGKILL after native submit, before main-DB ack ---
      const s3 = env.createSession();
      const w3 = await spawnWorker(
        'crash_f03_native_submitted',
        env.mainDb.dbPath,
        env.sessionDbPath(s3),
        s3,
      );
      const [, epochStr, subIdStr] = w3.readyLine.split(':');
      expect(Number(epochStr)).toBe(1);
      const expectedNativeSubId = Number(subIdStr);
      await killAndWait(w3.child);

      const u3 = await manager.openForVerification(s3);
      const act3 = await u3.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(act3.kind).toBe('activated');
      const row3 = env.mainDb
        .prepareCached('SELECT submission_id, state, fence_epoch FROM input_receipts WHERE id = ?')
        .get('in_f03_proc') as { submission_id: number; state: string; fence_epoch: number };
      expect(row3.submission_id).toBe(expectedNativeSubId);
      expect(row3.fence_epoch).toBe(2);

      // --- F07: SIGKILL after approval entered 'dispatching' -> reconciled to 'uncertain' ---
      const s4 = env.createSession();
      const w4 = await spawnWorker(
        'crash_f07_dispatching',
        env.mainDb.dbPath,
        env.sessionDbPath(s4),
        s4,
      );
      expect(w4.readyLine).toBe('READY:1');
      await killAndWait(w4.child);

      const u4 = await manager.openForVerification(s4);
      const act4 = await u4.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(act4.kind).toBe('activated');
      const apRow = env.mainDb
        .prepareCached('SELECT state FROM approvals WHERE id = ?')
        .get('ap_f07_proc') as { state: string };
      expect(apRow.state).toBe('uncertain');
    } finally {
      await manager.closeAll();
    }
  }, 25_000);

  it('retains .owner.sqlite lock across forced V8 GC (--expose-gc) and releases deterministically on shutdown', async () => {
    const env = makeEnv();
    const sid = env.createSession();
    const ownership = new DurableOwnershipRegistry(env.mainDb);

    const w = await spawnWorker(
      'gc_retain',
      env.mainDb.dbPath,
      env.sessionDbPath(sid),
      sid,
      ['--expose-gc'],
    );
    try {
      expect(w.readyLine).toBe('READY:1');

      // Even after 6 forced GC cycles + 24 MiB pressure in child, parent MUST still be rejected!
      expect(() => ownership.acquire(sid, env.sessionDbPath(sid))).toThrow(YiDotError);

      // Signal clean release in child -> parent acquires at epoch 2
      const exited = new Promise<void>((res) => w.child.once('exit', () => res()));
      w.child.stdin?.write('release\n');
      await exited;

      const lease = ownership.acquire(sid, env.sessionDbPath(sid));
      expect(lease.fenceEpoch).toBe(2);
      lease.release();
    } finally {
      if (w.child.exitCode === null) {
        await killAndWait(w.child);
      }
      ownership.releaseAll();
    }
  });

  it('isolates a physically corrupted session file (INV-L5-03) and bounds warm handles <= maxWarmSessions across 20 sessions', async () => {
    const env = makeEnv();
    const hooks = createDefaultDurableHooks();
    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const manager = new DurableSessionManager({
      mainDb: env.mainDb,
      storageDir: env.durableDir,
      ownership,
      models: createModels(),
      registry: createRegistry(),
      maxWarmSessions: 4,
      reconcileHook: hooks.reconciler,
      activatedHooks: hooks.activated,
    });

    try {
      // Corrupt sBad header on disk
      const sBad = env.createSession();
      fs.writeFileSync(env.sessionDbPath(sBad), Buffer.alloc(128, 0xff));

      await expect(manager.openForVerification(sBad)).rejects.toMatchObject({
        code: 'DURABLE_SESSION_BLOCKED',
      });
      const badState = env.mainDb
        .prepareCached('SELECT runtime_state FROM sessions WHERE id = ?')
        .get(sBad) as { runtime_state: string };
      expect(badState.runtime_state).toBe('blocked');

      // Rotate across 20 healthy sessions with maxWarmSessions = 4 -> zero loss, FD count bounded <= 4
      const healthyIds = Array.from({ length: 20 }, () => env.createSession());
      for (let i = 0; i < healthyIds.length; i++) {
        const sid = healthyIds[i]!;
        const u = await manager.openForVerification(sid);
        const res = await u.verifyAndActivate({
          ownerUserId: env.userId,
          expectedConfigFingerprint: env.defaultFingerprint,
          verifyOwnerAndAcl: () => Promise.resolve(),
        });
        expect(res.kind).toBe('activated');
        if (res.kind === 'activated') {
          await res.session.submitInput({
            requestId: parseRequestId(`rot_${i}`),
            content: `msg_${i}`,
          });
        }
        expect(manager.warmSessionCount).toBeLessThanOrEqual(4);
        expect(ownership.activeCount).toBeLessThanOrEqual(4);
      }

      // Reopen evicted session 0 and verify its committed input receipt is intact & idempotent
      const firstId = healthyIds[0]!;
      const uReopen = await manager.openForVerification(firstId);
      const reopenRes = await uReopen.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(reopenRes.kind).toBe('activated');
      if (reopenRes.kind === 'activated') {
        const dedup = await reopenRes.session.submitInput({
          requestId: parseRequestId('rot_0'),
          content: 'msg_0',
        });
        expect(dedup.deduplicated).toBe(true);
      }
    } finally {
      await manager.closeAll();
      expect(ownership.activeCount).toBe(0);
    }
  }, 25_000);
});
