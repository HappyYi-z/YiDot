import crypto from 'node:crypto';
import type { AuthPrincipal, DatabaseContext, SecurityKernel } from '@yidot/core';
import {
  GoalIdSchema, ScheduleIdSchema, SessionIdSchema, UserIdSchema, UtcIsoTimestampSchema,
  WorkspaceIdSchema, YiDotError, parseScheduleId, parseSchedulerLeaseToken, toUtcIsoTimestamp,
  type GoalId, type ScheduleId, type SchedulerLeaseToken, type SessionId, type UserId,
  type UtcIsoTimestamp, type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import { requireOwnedGoalInWorkspace, requireOwnedSessionInWorkspace } from '../http/resource-resolver.js';
import { computeNextCronRun, parseCronExpression } from './cron-expr.js';

const ScheduleKindSchema = z.enum(['cron', 'interval', 'once']);
const ContextModeSchema = z.enum(['session', 'isolated']);
const ScheduleStatusSchema = z.enum(['active', 'paused', 'deleted']);
const RunStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'missed']);
const NotifyStatusSchema = z.enum(['pending', 'delivered', 'skipped', 'failed']);

const ScheduleRowSchema = z.object({
  id: ScheduleIdSchema, owner_user_id: UserIdSchema, workspace_id: WorkspaceIdSchema,
  session_id: SessionIdSchema.nullable(), goal_id: GoalIdSchema.nullable(),
  kind: ScheduleKindSchema, spec: z.string(), context_mode: ContextModeSchema,
  prompt: z.string(), status: ScheduleStatusSchema, revision: z.number().int().positive(),
  next_run_at: z.string().nullable(), created_at: z.string(), updated_at: z.string(),
});

const RunRowSchema = z.object({
  id: z.string(), schedule_id: ScheduleIdSchema, owner_user_id: UserIdSchema,
  workspace_id: WorkspaceIdSchema, idempotency_key: z.string(),
  definition_snapshot_json: z.string(), status: RunStatusSchema,
  notification_status: NotifyStatusSchema, lease_owner: z.string().nullable(),
  lease_token: z.string().nullable(), lease_expires_at: z.string().nullable(),
  started_at: z.string().nullable(), completed_at: z.string().nullable(),
  error_text: z.string().nullable(), created_at: z.string(),
});

export interface CreateScheduleInput {
  readonly workspaceId: WorkspaceId;
  readonly sessionId?: SessionId | null;
  readonly goalId?: GoalId | null;
  readonly kind: z.infer<typeof ScheduleKindSchema>;
  readonly spec: string;
  readonly contextMode: z.infer<typeof ContextModeSchema>;
  readonly prompt: string;
}

export interface ScheduleRecord {
  readonly scheduleId: ScheduleId; readonly ownerUserId: UserId;
  readonly workspaceId: WorkspaceId; readonly sessionId: SessionId | null;
  readonly goalId: GoalId | null; readonly kind: z.infer<typeof ScheduleKindSchema>;
  readonly spec: string; readonly contextMode: z.infer<typeof ContextModeSchema>;
  readonly prompt: string; readonly status: z.infer<typeof ScheduleStatusSchema>;
  readonly revision: number; readonly nextRunAt: string | null;
}

export interface ScheduleRunRecord {
  readonly runId: string; readonly scheduleId: ScheduleId;
  readonly status: z.infer<typeof RunStatusSchema>;
  readonly notificationStatus: z.infer<typeof NotifyStatusSchema>;
  readonly idempotencyKey: string; readonly errorText: string | null;
  readonly createdAt: string;
}

export interface ScheduledJobContext {
  readonly runId: string; readonly scheduleId: ScheduleId;
  readonly ownerUserId: UserId; readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId | null; readonly goalId: GoalId | null;
  readonly contextMode: z.infer<typeof ContextModeSchema>;
  readonly prompt: string; readonly leaseToken: SchedulerLeaseToken | null;
}

export interface RecoverySummary {
  readonly missedCount: number; readonly queuedOnceCount: number;
  readonly expiredLeasesCount: number;
}

export interface SchedulerOptions {
  readonly db: DatabaseContext; readonly security: SecurityKernel;
  readonly executeRun: (job: ScheduledJobContext) => Promise<void>;
  readonly notifyRun?: (run: { readonly runId: string; readonly scheduleId: ScheduleId; readonly ownerUserId: UserId; readonly workspaceId: WorkspaceId }) => Promise<void>;
  readonly leaseDurationMs?: number; readonly leaseOwner?: string;
  readonly now?: () => Date;
}

function rowToSchedule(row: z.infer<typeof ScheduleRowSchema>): ScheduleRecord {
  return Object.freeze({
    scheduleId: row.id, ownerUserId: row.owner_user_id, workspaceId: row.workspace_id,
    sessionId: row.session_id, goalId: row.goal_id, kind: row.kind, spec: row.spec,
    contextMode: row.context_mode, prompt: row.prompt, status: row.status,
    revision: row.revision, nextRunAt: row.next_run_at,
  });
}

function rowToRun(row: z.infer<typeof RunRowSchema>): ScheduleRunRecord {
  return Object.freeze({
    runId: row.id, scheduleId: row.schedule_id, status: row.status,
    notificationStatus: row.notification_status, idempotencyKey: row.idempotency_key,
    errorText: row.error_text, createdAt: row.created_at,
  });
}

function computeNextRunAt(kind: ScheduleRecord['kind'], spec: string, after: Date): UtcIsoTimestamp {
  switch (kind) {
    case 'cron':
      parseCronExpression(spec);
      return toUtcIsoTimestamp(computeNextCronRun(spec, after));
    case 'interval': {
      const ms = Number.parseInt(spec, 10);
      if (!Number.isInteger(ms) || ms < 1_000) {
        throw new YiDotError('VALIDATION_FAILED', 'Interval spec must be integer ms >= 1000', 400);
      }
      return toUtcIsoTimestamp(new Date(after.getTime() + ms));
    }
    case 'once': {
      const parsed = UtcIsoTimestampSchema.safeParse(spec);
      if (!parsed.success) {
        throw new YiDotError('VALIDATION_FAILED', 'Once spec must be canonical UTC ISO-8601', 400);
      }
      return parsed.data;
    }
  }
}

/**
 * Single-host lease scheduler (INV-L1-07, INV-L5-04):
 * - Periodic overdue schedules record ONE 'missed' row and jump strictly past now.
 * - Overdue 'once' schedules enqueue ONE catch-up run.
 * - Execution status and notification_status are decoupled so notification retries never re-run the task.
 */
export class Scheduler {
  private readonly db: DatabaseContext;
  private readonly security: SecurityKernel;
  private readonly executeRun: SchedulerOptions['executeRun'];
  private readonly notifyRun: SchedulerOptions['notifyRun'];
  private readonly leaseDurationMs: number;
  private readonly leaseOwner: string;
  private readonly now: () => Date;
  private readonly activeGoalLeases = new Map<string, { readonly goalId: GoalId; readonly expiresAtMs: number }>();
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<void> | null = null;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.db = options.db; this.security = options.security;
    this.executeRun = options.executeRun; this.notifyRun = options.notifyRun;
    this.leaseDurationMs = Math.max(5_000, options.leaseDurationMs ?? 60_000);
    this.leaseOwner = options.leaseOwner ?? `host:${process.pid}`;
    this.now = options.now ?? (() => new Date());
  }

  createSchedule(actor: AuthPrincipal, input: CreateScheduleInput): ScheduleRecord {
    this.security.authorizeResource(actor, { kind: 'workspace', id: input.workspaceId }, 'modify');
    if (input.contextMode === 'session' && (input.sessionId === undefined || input.sessionId === null)) {
      throw new YiDotError('VALIDATION_FAILED', 'contextMode=session requires a bound sessionId', 400);
    }
    if (input.sessionId !== undefined && input.sessionId !== null) {
      requireOwnedSessionInWorkspace(this.db, actor.userId, input.workspaceId, input.sessionId);
    }
    if (input.goalId !== undefined && input.goalId !== null) {
      requireOwnedGoalInWorkspace(this.db, actor.userId, input.workspaceId, input.goalId);
    }
    const prompt = input.prompt.trim();
    if (prompt.length === 0) throw new YiDotError('VALIDATION_FAILED', 'Schedule prompt must not be empty', 400);
    const nowDate = this.now();
    const nowIso = toUtcIsoTimestamp(nowDate);
    const nextRunAt = computeNextRunAt(input.kind, input.spec, nowDate);
    const scheduleId = parseScheduleId(`sch_${crypto.randomUUID()}`);

    this.db.transaction(() => {
      this.db.prepareCached(
        `INSERT INTO schedules(id, owner_user_id, workspace_id, session_id, goal_id, kind, spec, context_mode, prompt, status, revision, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
      ).run(scheduleId, actor.userId, input.workspaceId, input.sessionId ?? null, input.goalId ?? null, input.kind, input.spec, input.contextMode, prompt, nextRunAt, nowIso, nowIso);
    }, 'immediate');
    return this.requireOwned(actor, scheduleId);
  }

  listSchedules(actor: AuthPrincipal): readonly ScheduleRecord[] {
    const rows = this.db.prepareCached(
      `SELECT id, owner_user_id, workspace_id, session_id, goal_id, kind, spec, context_mode, prompt, status, revision, next_run_at, created_at, updated_at
       FROM schedules WHERE owner_user_id = ? AND status != 'deleted' ORDER BY created_at DESC`,
    ).all(actor.userId);
    return rows.map((r) => rowToSchedule(ScheduleRowSchema.parse(r)));
  }

  listScheduleRuns(actor: AuthPrincipal, scheduleId: ScheduleId): readonly ScheduleRunRecord[] {
    this.security.authorizeResource(actor, { kind: 'schedule', id: scheduleId }, 'read');
    const rows = this.db.prepareCached(
      `SELECT id, schedule_id, owner_user_id, workspace_id, idempotency_key, definition_snapshot_json, status, notification_status, lease_owner, lease_token, lease_expires_at, started_at, completed_at, error_text, created_at
       FROM schedule_runs WHERE schedule_id = ? AND owner_user_id = ? ORDER BY created_at DESC, id DESC`,
    ).all(scheduleId, actor.userId);
    return rows.map((r) => rowToRun(RunRowSchema.parse(r)));
  }

  pauseSchedule(actor: AuthPrincipal, scheduleId: ScheduleId, expectedRevision: number): ScheduleRecord {
    return this.transitionStatus(actor, scheduleId, expectedRevision, 'paused');
  }

  resumeSchedule(actor: AuthPrincipal, scheduleId: ScheduleId, expectedRevision: number): ScheduleRecord {
    return this.transitionStatus(actor, scheduleId, expectedRevision, 'active');
  }

  deleteSchedule(actor: AuthPrincipal, scheduleId: ScheduleId): void {
    this.security.authorizeResource(actor, { kind: 'schedule', id: scheduleId }, 'delete');
    this.db.prepareCached(`UPDATE schedules SET status = 'deleted', next_run_at = NULL, updated_at = ? WHERE id = ? AND owner_user_id = ?`)
      .run(toUtcIsoTimestamp(this.now()), scheduleId, actor.userId);
  }

  verifyGoalLease(goalId: GoalId, token: SchedulerLeaseToken): boolean {
    const entry = this.activeGoalLeases.get(token);
    if (entry === undefined || entry.goalId !== goalId) return false;
    return this.now().getTime() <= entry.expiresAtMs;
  }

  recoverOnBoot(): RecoverySummary {
    const nowDate = this.now();
    const nowIso = toUtcIsoTimestamp(nowDate);
    return this.db.transaction(() => {
      const expired = this.db.prepareCached(
        `UPDATE schedule_runs SET status = 'failed', error_text = 'lease_expired', completed_at = ?
         WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
      ).run(nowIso, nowIso);

      const overdueRows = this.db.prepareCached(
        `SELECT id, owner_user_id, workspace_id, session_id, goal_id, kind, spec, context_mode, prompt, status, revision, next_run_at, created_at, updated_at
         FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at < ?`,
      ).all(nowIso);

      let missedCount = 0;
      let queuedOnceCount = 0;
      for (const raw of overdueRows) {
        const s = ScheduleRowSchema.parse(raw);
        if (s.kind === 'once') {
          const idemKey = `sched:${s.id}:${s.next_run_at ?? nowIso}`;
          const info = this.db.prepareCached(
            `INSERT OR IGNORE INTO schedule_runs(id, schedule_id, owner_user_id, workspace_id, idempotency_key, definition_snapshot_json, status, notification_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', 'pending', ?)`,
          ).run(`srun_${crypto.randomUUID()}`, s.id, s.owner_user_id, s.workspace_id, idemKey, JSON.stringify({ prompt: s.prompt, goalId: s.goal_id }), nowIso);
          if (info.changes === 1) queuedOnceCount += 1;
          this.db.prepareCached(`UPDATE schedules SET next_run_at = NULL, updated_at = ? WHERE id = ?`).run(nowIso, s.id);
        } else {
          const idemKey = `sched:${s.id}:missed:${s.next_run_at ?? nowIso}`;
          const info = this.db.prepareCached(
            `INSERT OR IGNORE INTO schedule_runs(id, schedule_id, owner_user_id, workspace_id, idempotency_key, definition_snapshot_json, status, notification_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'missed', 'skipped', ?)`,
          ).run(`srun_${crypto.randomUUID()}`, s.id, s.owner_user_id, s.workspace_id, idemKey, JSON.stringify({ missedAt: s.next_run_at }), nowIso);
          if (info.changes === 1) missedCount += 1;
          const nextFuture = computeNextRunAt(s.kind, s.spec, nowDate);
          this.db.prepareCached(`UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ?`).run(nextFuture, nowIso, s.id);
        }
      }
      return { missedCount, queuedOnceCount, expiredLeasesCount: Number(expired.changes) };
    }, 'immediate');
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.activeTick !== null) {
      await this.activeTick;
      return;
    }
    this.activeTick = this.runTickBody().finally(() => {
      this.activeTick = null;
    });
    await this.activeTick;
  }

  start(intervalMs = 5_000): void {
    if (this.timer !== null) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, Math.max(100, intervalMs));
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeTick !== null) {
      await this.activeTick;
    }
    this.activeGoalLeases.clear();
  }

  private async runTickBody(): Promise<void> {
    const claimed = this.materializeAndClaimDueRuns();
    for (const job of claimed) {
      const token = job.leaseToken;
      try {
        await this.executeRun(job);
        this.db.prepareCached(`UPDATE schedule_runs SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'running'`)
          .run(toUtcIsoTimestamp(this.now()), job.runId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'schedule_run_error';
        this.db.prepareCached(`UPDATE schedule_runs SET status = 'failed', notification_status = 'skipped', error_text = ?, completed_at = ? WHERE id = ? AND status = 'running'`)
          .run(msg.slice(0, 512), toUtcIsoTimestamp(this.now()), job.runId);
      } finally {
        if (token !== null) this.activeGoalLeases.delete(token);
      }
    }
    await this.retryPendingNotifications();
  }

  private materializeAndClaimDueRuns(): ScheduledJobContext[] {
    const nowDate = this.now();
    const nowIso = toUtcIsoTimestamp(nowDate);
    const leaseExpiresMs = nowDate.getTime() + this.leaseDurationMs;
    const leaseExpiresIso = toUtcIsoTimestamp(new Date(leaseExpiresMs));

    return this.db.transaction(() => {
      const due = this.db.prepareCached(
        `SELECT id, owner_user_id, workspace_id, session_id, goal_id, kind, spec, context_mode, prompt, status, revision, next_run_at, created_at, updated_at
         FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?`,
      ).all(nowIso);
      for (const raw of due) {
        const s = ScheduleRowSchema.parse(raw);
        const idemKey = `sched:${s.id}:${s.next_run_at ?? nowIso}`;
        this.db.prepareCached(
          `INSERT OR IGNORE INTO schedule_runs(id, schedule_id, owner_user_id, workspace_id, idempotency_key, definition_snapshot_json, status, notification_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', 'pending', ?)`,
        ).run(`srun_${crypto.randomUUID()}`, s.id, s.owner_user_id, s.workspace_id, idemKey, JSON.stringify({ prompt: s.prompt, goalId: s.goal_id }), nowIso);
        const nextRunAt = s.kind === 'once' ? null : computeNextRunAt(s.kind, s.spec, nowDate);
        this.db.prepareCached(`UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ?`).run(nextRunAt, nowIso, s.id);
      }

      const queuedRows = this.db.prepareCached(
        `SELECT r.id AS run_id, s.id, s.owner_user_id, s.workspace_id, s.session_id, s.goal_id, s.context_mode, s.prompt
         FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id
         WHERE r.status = 'queued' ORDER BY r.created_at ASC LIMIT 16`,
      ).all();
      const jobs: ScheduledJobContext[] = [];
      for (const raw of queuedRows) {
        const row = z.object({
          run_id: z.string(), id: ScheduleIdSchema, owner_user_id: UserIdSchema,
          workspace_id: WorkspaceIdSchema, session_id: SessionIdSchema.nullable(),
          goal_id: GoalIdSchema.nullable(), context_mode: ContextModeSchema, prompt: z.string(),
        }).parse(raw);
        const leaseToken = parseSchedulerLeaseToken(`slease_${crypto.randomUUID()}`);
        const upd = this.db.prepareCached(
          `UPDATE schedule_runs SET status = 'running', lease_owner = ?, lease_token = ?, lease_expires_at = ?, started_at = ? WHERE id = ? AND status = 'queued'`,
        ).run(this.leaseOwner, leaseToken, leaseExpiresIso, nowIso, row.run_id);
        if (upd.changes !== 1) continue;
        if (row.goal_id !== null) {
          this.activeGoalLeases.set(leaseToken, { goalId: row.goal_id, expiresAtMs: leaseExpiresMs });
        }
        jobs.push({
          runId: row.run_id, scheduleId: row.id, ownerUserId: row.owner_user_id,
          workspaceId: row.workspace_id, sessionId: row.session_id, goalId: row.goal_id,
          contextMode: row.context_mode, prompt: row.prompt,
          leaseToken: row.goal_id !== null ? leaseToken : null,
        });
      }
      return jobs;
    }, 'immediate');
  }

  private async retryPendingNotifications(): Promise<void> {
    if (this.notifyRun === undefined) return;
    const rows = this.db.prepareCached(
      `SELECT id, schedule_id, owner_user_id, workspace_id FROM schedule_runs
       WHERE status = 'completed' AND notification_status IN ('pending', 'failed') ORDER BY created_at ASC LIMIT 16`,
    ).all();
    for (const raw of rows) {
      const r = z.object({ id: z.string(), schedule_id: ScheduleIdSchema, owner_user_id: UserIdSchema, workspace_id: WorkspaceIdSchema }).parse(raw);
      try {
        await this.notifyRun({ runId: r.id, scheduleId: r.schedule_id, ownerUserId: r.owner_user_id, workspaceId: r.workspace_id });
        this.db.prepareCached(`UPDATE schedule_runs SET notification_status = 'delivered' WHERE id = ?`).run(r.id);
      } catch {
        this.db.prepareCached(`UPDATE schedule_runs SET notification_status = 'failed' WHERE id = ?`).run(r.id);
      }
    }
  }

  private transitionStatus(actor: AuthPrincipal, scheduleId: ScheduleId, expectedRevision: number, status: 'active' | 'paused'): ScheduleRecord {
    this.security.authorizeResource(actor, { kind: 'schedule', id: scheduleId }, 'modify');
    const info = this.db.prepareCached(
      `UPDATE schedules SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_user_id = ? AND revision = ? AND status != 'deleted'`,
    ).run(status, toUtcIsoTimestamp(this.now()), scheduleId, actor.userId, expectedRevision);
    if (info.changes !== 1) throw new YiDotError('REVISION_CONFLICT', 'Schedule revision conflict', 409);
    return this.requireOwned(actor, scheduleId);
  }

  private requireOwned(actor: AuthPrincipal, scheduleId: ScheduleId): ScheduleRecord {
    const raw: unknown = this.db.prepareCached(
      `SELECT id, owner_user_id, workspace_id, session_id, goal_id, kind, spec, context_mode, prompt, status, revision, next_run_at, created_at, updated_at
       FROM schedules WHERE id = ? AND owner_user_id = ?`,
    ).get(scheduleId, actor.userId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Schedule not found', 404);
    return rowToSchedule(ScheduleRowSchema.parse(raw));
  }
}
