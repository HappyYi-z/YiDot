import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_MIGRATIONS,
  DatabaseContext,
  DotRegistry,
  SecretsVault,
  SecurityKernel,
} from '@yidot/core';
import {
  parseDotId,
  parseUserId,
  parseWorkspaceId,
  YiDotError,
  type SchedulerLeaseToken,
} from '@yidot/protocol';
import { GoalEngine, GoalStore } from '@yidot/runtime-durable';
import {
  computeNextCronRun,
  parseCronExpression,
} from '../src/orchestration/cron-expr.js';
import { Scheduler } from '../src/orchestration/scheduler.js';

const openDbs: DatabaseContext[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function seedContext(initialNow: Date) {
  const db = DatabaseContext.open({ path: ':memory:' });
  openDbs.push(db);
  db.migrate(CORE_MIGRATIONS);

  let currentMs = initialNow.getTime();
  const clock = { now: () => new Date(currentMs) };
  const advanceMs = (delta: number): void => {
    currentMs += delta;
  };

  const vault = new SecretsVault({
    activeKeyId: 'k1',
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 5) }],
    clock,
  });
  const security = new SecurityKernel({ db, vault, clock });
  const dots = new DotRegistry(db, { now: clock.now });

  const userId = parseUserId('u-sched-1');
  const nowIso = initialNow.toISOString();
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'alice', 'Alice', 'hash', 'admin', 'active', '[]', ?, ?)`,
  ).run(userId, nowIso, nowIso);
  const dot = dots.create({
    dotId: parseDotId('d-sched-1'),
    ownerUserId: userId,
    displayName: 'Dot',
    isDefault: true,
    prompts: { identity: 'id', soul: 's', workflow: 'w', tools: 't' },
    policy: {
      managedSkills: { mode: 'inherit' },
      hostSkills: { mode: 'disabled' },
      hostContextEnabled: false,
      allowedMcpServerIds: [],
      autoCompactEnabled: false,
    },
  });
  const workspaceId = parseWorkspaceId('w-sched-1');
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Home', 'home-sched', 'container', 1, 'pending', 0, ?, ?)`,
  ).run(workspaceId, userId, dot.dotId, nowIso, nowIso);

  const cookie = security.issueSessionCookie(userId, 3_600_000);
  const principal = security.authenticateCookie(cookie.cookieHeader, 'http');

  return { db, security, principal, userId, workspaceId, clock, advanceMs };
}

describe('L1 Pure 5-field UTC cron evaluator', () => {
  it('parses wildcards, steps, ranges, and lists, and rejects invalid specs', () => {
    const parsed = parseCronExpression('*/15 9-17 * * 1,3,5');
    expect(parsed.minute).toEqual([0, 15, 30, 45]);
    expect(parsed.dayOfWeek).toEqual([1, 3, 5]);

    const next = computeNextCronRun('0,30 9 * * *', new Date('2026-12-21T08:59:30.000Z'));
    expect(next.toISOString()).toBe('2026-12-21T09:00:00.000Z');

    const afterExact = computeNextCronRun('0,30 9 * * *', new Date('2026-12-21T09:00:00.000Z'));
    expect(afterExact.toISOString()).toBe('2026-12-21T09:30:00.000Z');

    expect(() => parseCronExpression('60 * * * *')).toThrow(YiDotError);
    expect(() => parseCronExpression('* * *')).toThrow(YiDotError);
    expect(() => parseCronExpression('*/0 * * * *')).toThrow(YiDotError);
  });
});

describe('L1 Scheduler recovery, notification decoupling, and Goal Lease (INV-L1-07, INV-L5-04)', () => {
  it('marks overdue cron/interval as single missed row without storm, catches up overdue once once, and expires stale running leases', async () => {
    const start = new Date('2026-12-20T00:00:00.000Z');
    const ctx = seedContext(start);
    const scheduler = new Scheduler({
      db: ctx.db,
      security: ctx.security,
      now: ctx.clock.now,
      executeRun: async () => undefined,
      notifyRun: async () => undefined,
    });

    const cronSched = scheduler.createSchedule(ctx.principal, {
      workspaceId: ctx.workspaceId,
      kind: 'cron',
      spec: '0 * * * *',
      contextMode: 'isolated',
      prompt: 'hourly report',
    });
    const onceSched = scheduler.createSchedule(ctx.principal, {
      workspaceId: ctx.workspaceId,
      kind: 'once',
      spec: '2026-12-20T02:00:00.000Z',
      contextMode: 'isolated',
      prompt: 'one-shot reminder',
    });
    const staleSched = scheduler.createSchedule(ctx.principal, {
      workspaceId: ctx.workspaceId,
      kind: 'interval',
      spec: '3600000',
      contextMode: 'isolated',
      prompt: 'stale lease job',
    });

    // Inject an expired running lease row
    ctx.db
      .prepareCached(
        `INSERT INTO schedule_runs(id, schedule_id, owner_user_id, workspace_id, idempotency_key, definition_snapshot_json, status, notification_status, lease_owner, lease_token, lease_expires_at, started_at, created_at)
         VALUES ('srun_stale', ?, ?, ?, 'sched:stale:1', '{}', 'running', 'pending', 'old-host', 'tok-old', '2026-12-20T00:05:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      )
      .run(staleSched.scheduleId, ctx.userId, ctx.workspaceId);

    // Simulate 72 hours downtime
    ctx.advanceMs(72 * 3_600_000);
    const recovery = scheduler.recoverOnBoot();
    expect(recovery.missedCount).toBe(2);
    expect(recovery.queuedOnceCount).toBe(1);
    expect(recovery.expiredLeasesCount).toBe(1);

    const cronRuns = scheduler.listScheduleRuns(ctx.principal, cronSched.scheduleId);
    expect(cronRuns).toHaveLength(1);
    expect(cronRuns[0]?.status).toBe('missed');

    const cronAfter = scheduler.listSchedules(ctx.principal).find((s) => s.scheduleId === cronSched.scheduleId);
    expect(cronAfter?.nextRunAt).toBeTruthy();
    expect(Date.parse(cronAfter?.nextRunAt ?? '')).toBeGreaterThan(ctx.clock.now().getTime());

    const onceRuns = scheduler.listScheduleRuns(ctx.principal, onceSched.scheduleId);
    expect(onceRuns).toHaveLength(1);
    expect(onceRuns[0]?.status).toBe('queued');

    const staleRuns = scheduler.listScheduleRuns(ctx.principal, staleSched.scheduleId);
    expect(staleRuns.find((r) => r.runId === 'srun_stale')?.status).toBe('failed');
  });

  it('retries failed notifications without re-executing completed runs (INV-L1-07) and verifies Goal leases (INV-L5-04)', async () => {
    const start = new Date('2026-12-21T00:00:00.000Z');
    const ctx = seedContext(start);
    const goalEngine = new GoalEngine(new GoalStore(ctx.db));
    const goal = goalEngine.createGoal({
      ownerUserId: ctx.userId,
      workspaceId: ctx.workspaceId,
      objective: 'Verify lease',
      criteria: ['runs'],
      frozenContextDigest: 'a'.repeat(64),
      budgetMaxRuns: 3,
    });

    let executeCalls = 0;
    let notifyCalls = 0;
    let seenLeaseValid = false;
    let capturedToken: SchedulerLeaseToken | null = null;

    const scheduler = new Scheduler({
      db: ctx.db,
      security: ctx.security,
      now: ctx.clock.now,
      executeRun: async (job) => {
        executeCalls += 1;
        if (job.goalId !== null && job.leaseToken !== null) {
          capturedToken = job.leaseToken;
          goalEngine.recordScheduledRun({
            goalId: job.goalId,
            leaseToken: job.leaseToken,
            verifyLease: (gId, tok) => scheduler.verifyGoalLease(gId, tok),
          });
          seenLeaseValid = true;
        }
      },
      notifyRun: async () => {
        notifyCalls += 1;
        if (notifyCalls <= 3) {
          throw new Error(`notify failure ${notifyCalls}`);
        }
      },
    });

    const sched = scheduler.createSchedule(ctx.principal, {
      workspaceId: ctx.workspaceId,
      goalId: goal.goalId,
      kind: 'once',
      spec: '2026-12-21T00:01:00.000Z',
      contextMode: 'isolated',
      prompt: 'advance goal',
    });

    ctx.advanceMs(60_000);
    await scheduler.tick();
    expect(executeCalls).toBe(1);
    expect(notifyCalls).toBe(1);
    expect(seenLeaseValid).toBe(true);
    // Lease must be invalidated immediately after run finishes
    expect(capturedToken).not.toBeNull();
    expect(scheduler.verifyGoalLease(goal.goalId, capturedToken!)).toBe(false);

    // Next 3 ticks retry notification ONLY; executeRun stays strictly 1
    await scheduler.tick();
    await scheduler.tick();
    await scheduler.tick();
    expect(executeCalls).toBe(1);
    expect(notifyCalls).toBe(4);

    const runs = scheduler.listScheduleRuns(ctx.principal, sched.scheduleId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('completed');
    expect(runs[0]?.notificationStatus).toBe('delivered');
  });
});
