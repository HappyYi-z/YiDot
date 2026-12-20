import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CORE_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  DatabaseContext,
  SchemaDowngradeError,
  type MigrationStep,
} from '../src/db/index.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-db-'));
}

describe('L7 DatabaseContext & Schema v1 invariants', () => {
  it('initializes Schema v1 with exactly 30 physical base tables + 1 FTS5 virtual table under 500ms', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'yidot.sqlite');
    const startedAt = performance.now();
    const ctx = DatabaseContext.open({
      path: dbPath,
      backupDir: path.join(dir, 'backups'),
    });
    try {
      ctx.migrate(CORE_MIGRATIONS);
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeLessThan(500);

      expect(ctx.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
      expect(ctx.pragmaScalar('journal_mode')).toBe('wal');
      expect(ctx.pragmaScalar('synchronous')).toBe(2);
      expect(ctx.pragmaScalar('foreign_keys')).toBe(1);

      const allTables = ctx
        .prepareCached(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE 'memory_fts_%'
           ORDER BY name`,
        )
        .all() as Array<{ name: string; sql: string }>;

      const virtualTables = allTables.filter((t) =>
        t.sql.toUpperCase().startsWith('CREATE VIRTUAL TABLE'),
      );
      const baseTables = allTables.filter(
        (t) => !t.sql.toUpperCase().startsWith('CREATE VIRTUAL TABLE'),
      );

      expect(baseTables).toHaveLength(30);
      expect(virtualTables.map((t) => t.name)).toEqual(['memory_fts']);
    } finally {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches prepared statements and clears them on close', () => {
    const ctx = DatabaseContext.open({ path: ':memory:' });
    ctx.migrate(CORE_MIGRATIONS);
    const s1 = ctx.prepareCached('SELECT 1 AS v');
    const s2 = ctx.prepareCached('SELECT 1 AS v');
    expect(s1).toBe(s2);
    expect(ctx.cachedStatementCount).toBe(1);
    ctx.close();
    expect(ctx.cachedStatementCount).toBe(0);
    expect(ctx.isClosed).toBe(true);
  });

  it('supports re-entrant transactions via SAVEPOINT rollback', () => {
    const ctx = DatabaseContext.open({ path: ':memory:' });
    try {
      ctx.migrate(CORE_MIGRATIONS);
      ctx.transaction(() => {
        ctx
          .prepareCached(
            'INSERT INTO system_config(key, value_json, updated_at) VALUES (?, ?, ?)',
          )
          .run('outer_key', '"ok"', '2026-12-20T00:00:00.000Z');

        expect(() =>
          ctx.transaction(() => {
            ctx
              .prepareCached(
                'INSERT INTO system_config(key, value_json, updated_at) VALUES (?, ?, ?)',
              )
              .run('inner_key', '"rollback"', '2026-12-20T00:00:00.000Z');
            throw new Error('inner boom');
          }),
        ).toThrow('inner boom');
      }, 'immediate');

      const outer = ctx
        .prepareCached('SELECT value_json FROM system_config WHERE key = ?')
        .get('outer_key') as { value_json: string } | undefined;
      const inner = ctx
        .prepareCached('SELECT value_json FROM system_config WHERE key = ?')
        .get('inner_key');

      expect(outer?.value_json).toBe('"ok"');
      expect(inner).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  it('creates a verified pre-migration backup before upgrading and refuses downgrade', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'yidot.sqlite');
    const backupDir = path.join(dir, 'backups');

    const ctx = DatabaseContext.open({ path: dbPath, backupDir });
    try {
      ctx.migrate(CORE_MIGRATIONS);
      ctx
        .prepareCached(
          'INSERT INTO system_config(key, value_json, updated_at) VALUES (?, ?, ?)',
        )
        .run('marker', '"v1"', '2026-12-20T00:00:00.000Z');

      const nextVersion = CURRENT_SCHEMA_VERSION + 1;
      const vNextMigration: MigrationStep = {
        version: nextVersion,
        name: `test_v${nextVersion}`,
        up(tx) {
          tx.prepareCached(
            'INSERT INTO system_config(key, value_json, updated_at) VALUES (?, ?, ?)',
          ).run('marker_next', '"upgraded"', '2026-12-20T00:01:00.000Z');
        },
      };

      const result = ctx.migrate([...CORE_MIGRATIONS, vNextMigration]);
      expect(result.fromVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(result.toVersion).toBe(nextVersion);
      expect(result.backupPath).toBeTruthy();
      expect(fs.existsSync(result.backupPath!)).toBe(true);

      // Verify backup snapshot is valid SQLite at CURRENT_SCHEMA_VERSION without next write
      const backupCtx = DatabaseContext.open({ path: result.backupPath! });
      try {
        expect(backupCtx.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        expect(backupCtx.pragmaScalar('quick_check')).toBe('ok');
        expect(
          backupCtx
            .prepareCached('SELECT value_json FROM system_config WHERE key = ?')
            .get('marker_next'),
        ).toBeUndefined();
      } finally {
        backupCtx.close();
      }

      // Opening next-version database with only CORE_MIGRATIONS MUST refuse downgrade
      expect(() => ctx.migrate(CORE_MIGRATIONS)).toThrow(SchemaDowngradeError);
    } finally {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces sessions.engine_kind immutability and approvals state/immutability triggers in SQLite', () => {
    const ctx = DatabaseContext.open({ path: ':memory:' });
    try {
      ctx.migrate(CORE_MIGRATIONS);
      const now = '2026-12-20T00:00:00.000Z';

      ctx
        .prepareCached(
          `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
           VALUES ('u1', 'alice', 'Alice', 'hash', 'admin', 'active', '[]', ?, ?)`,
        )
        .run(now, now);
      ctx
        .prepareCached(
          `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
           VALUES ('d1', 'u1', 'Mini', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
        )
        .run('h'.repeat(64), now, now);
      ctx
        .prepareCached(
          `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
           VALUES ('w1', 'u1', 'd1', 'Home', 'home-u1', 'container', 1, 'pending', 0, ?, ?)`,
        )
        .run(now, now);
      ctx
        .prepareCached(
          `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, created_at, updated_at)
           VALUES ('s1', 'w1', 'u1', 'Main', 'coding', 'ready', ?, 1, ?, ?)`,
        )
        .run('f'.repeat(64), now, now);

      // INV-L4-01: engine_kind is immutable at DB level
      expect(() =>
        ctx
          .prepareCached(`UPDATE sessions SET engine_kind = 'durable' WHERE id = 's1'`)
          .run(),
      ).toThrow(/engine_kind is immutable/i);

      // Insert approval intent
      ctx
        .prepareCached(
          `INSERT INTO approvals(
             id, owner_user_id, session_id, operation_kind, target_descriptor,
             source_runtime, source_key, intent_json, parameters_digest,
             arguments_ciphertext, fence_epoch, state, created_at, expires_at
           ) VALUES (
             'a1', 'u1', 's1', 'mcp.call', 'srv:tool',
             'durable', 'k1', '{"ok":true}', ?, 'cipher-args', 0, 'pending', ?, ?
           )`,
        )
        .run('p'.repeat(64), now, '2026-12-21T00:00:00.000Z');

      // INV-L6-06: intent fields immutable
      expect(() =>
        ctx
          .prepareCached(`UPDATE approvals SET parameters_digest = ? WHERE id = 'a1'`)
          .run('q'.repeat(64)),
      ).toThrow(/approval intent is immutable/i);

      // Illegal state jump: pending -> dispatching blocked
      expect(() =>
        ctx
          .prepareCached(
            `UPDATE approvals SET state = 'dispatching', dispatched_at = ?, dispatch_owner = 'p1' WHERE id = 'a1'`,
          )
          .run(now),
      ).toThrow(/invalid approval state transition/i);

      // Legal path: pending -> approved -> dispatching -> uncertain
      ctx
        .prepareCached(
          `UPDATE approvals SET state = 'approved', decided_at = ? WHERE id = 'a1'`,
        )
        .run(now);
      ctx
        .prepareCached(
          `UPDATE approvals SET state = 'dispatching', dispatched_at = ?, dispatch_owner = 'p1' WHERE id = 'a1'`,
        )
        .run(now);
      // Dispatch identity immutable once set
      expect(() =>
        ctx
          .prepareCached(`UPDATE approvals SET dispatch_owner = 'p2' WHERE id = 'a1'`)
          .run(),
      ).toThrow(/dispatch identity is immutable/i);

      ctx
        .prepareCached(
          `UPDATE approvals SET state = 'uncertain', settled_at = ? WHERE id = 'a1'`,
        )
        .run(now);

      // Terminal state cannot transition again
      expect(() =>
        ctx
          .prepareCached(`UPDATE approvals SET state = 'completed' WHERE id = 'a1'`)
          .run(),
      ).toThrow(/invalid approval state transition/i);
    } finally {
      ctx.close();
    }
  });

  it('supports FTS5 trigram full-text search with bm25 and snippet on memory_fts', () => {
    const ctx = DatabaseContext.open({ path: ':memory:' });
    try {
      ctx.migrate(CORE_MIGRATIONS);
      ctx
        .prepareCached(
          `INSERT INTO memory_fts(memory_id, workspace_id, title, content, canonical_key)
           VALUES ('m1', 'w1', '架构决策', 'YiDot 全仓统一使用 node:sqlite 存储引擎', 'sqlite-engine')`,
        )
        .run();

      const rows = ctx
        .prepareCached(
          `SELECT memory_id, bm25(memory_fts, 0, 0, 3, 1, 2) AS rank,
                  snippet(memory_fts, 3, '[', ']', '...', 32) AS snippet
           FROM memory_fts
           WHERE workspace_id = 'w1' AND memory_fts MATCH ?`,
        )
        .all('"node:sqlite"') as Array<{
        memory_id: string;
        rank: number;
        snippet: string;
      }>;

      expect(rows).toHaveLength(1);
      expect(rows[0]?.memory_id).toBe('m1');
      expect(rows[0]?.snippet).toContain('[node:sqlite]');
    } finally {
      ctx.close();
    }
  });

  it('enforces Schema v2 monotonic fence_epoch, stale-epoch write guards, and goal/handoff terminal immutability', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v2.sqlite');
    const ctx = DatabaseContext.open({ path: dbPath, synchronous: 'NORMAL' });
    try {
      expect(ctx.pragmaScalar('synchronous')).toBe(1);
      ctx.migrate(CORE_MIGRATIONS);
      const now = '2026-12-20T00:00:00.000Z';
      const digest = 'a'.repeat(64);

      ctx
        .prepareCached(
          `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
           VALUES ('u1', 'alice', 'Alice', 'hash', 'admin', 'active', '[]', ?, ?)`,
        )
        .run(now, now);
      ctx
        .prepareCached(
          `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
           VALUES ('d1', 'u1', 'Mini', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
        )
        .run(digest, now, now);
      ctx
        .prepareCached(
          `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
           VALUES ('w1', 'u1', 'd1', 'Home', 'home-u1', 'container', 1, 'pending', 0, ?, ?)`,
        )
        .run(now, now);
      ctx
        .prepareCached(
          `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
           VALUES ('s1', 'w1', 'u1', 'Dur', 'durable', 'ready', ?, 1, 2, ?, ?)`,
        )
        .run(digest, now, now);

      // 1. sessions.fence_epoch must be monotonic
      expect(() =>
        ctx.prepareCached(`UPDATE sessions SET fence_epoch = 1 WHERE id = 's1'`).run(),
      ).toThrow(/fence_epoch must be monotonic/i);

      // 2. Stale input_receipts insert rejected; current epoch accepted
      expect(() =>
        ctx
          .prepareCached(
            `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, state, fence_epoch, created_at)
             VALUES ('ir1', 's1', 'req1', '{"text":"hi"}', ?, 'admitted', 1, ?)`,
          )
          .run(digest, now),
      ).toThrow(/STALE_FENCE_EPOCH/i);

      ctx
        .prepareCached(
          `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, state, fence_epoch, created_at)
           VALUES ('ir1', 's1', 'req1', '{"text":"hi"}', ?, 'admitted', 2, ?)`,
        )
        .run(digest, now);

      // Advance epoch -> stale update without matching epoch rejected
      ctx.prepareCached(`UPDATE sessions SET fence_epoch = 3 WHERE id = 's1'`).run();
      expect(() =>
        ctx
          .prepareCached(`UPDATE input_receipts SET state = 'submitted', fence_epoch = 2 WHERE id = 'ir1'`)
          .run(),
      ).toThrow(/STALE_FENCE_EPOCH/i);
      ctx
        .prepareCached(`UPDATE input_receipts SET state = 'submitted', fence_epoch = 3 WHERE id = 'ir1'`)
        .run();

      // 3. Stale queue_controls insert rejected; current epoch accepted
      expect(() =>
        ctx
          .prepareCached(
            `INSERT INTO queue_controls(id, session_id, request_id, expected_queue_digest, command_json, command_digest, state, fence_epoch, created_at)
             VALUES ('qc1', 's1', 'qreq1', ?, '{"kind":"cancel"}', ?, 'pending', 2, ?)`,
          )
          .run(digest, digest, now),
      ).toThrow(/STALE_FENCE_EPOCH/i);

      // 4. Stale approval dispatch claim rejected by DB trigger
      ctx
        .prepareCached(
          `INSERT INTO approvals(
             id, owner_user_id, session_id, operation_kind, target_descriptor,
             source_runtime, source_key, intent_json, parameters_digest,
             arguments_ciphertext, fence_epoch, state, created_at, expires_at
           ) VALUES (
             'ap1', 'u1', 's1', 'mcp.call', 'srv:tool',
             'durable', 'k1', '{"ok":true}', ?, 'cipher', 2, 'approved', ?, ?
           )`,
        )
        .run(digest, now, '2026-12-21T00:00:00.000Z');
      expect(() =>
        ctx
          .prepareCached(
            `UPDATE approvals SET state = 'dispatching', dispatched_at = ?, dispatch_owner = 'p1', fence_epoch = 2 WHERE id = 'ap1'`,
          )
          .run(now),
      ).toThrow(/STALE_FENCE_EPOCH/i);

      // 5. Goal & Handoff terminal states immutable
      ctx
        .prepareCached(
          `INSERT INTO goals(id, owner_user_id, workspace_id, session_id, objective, criteria_json, frozen_context_digest, state, budget_max_runs, runs_used, revision, created_at, updated_at)
           VALUES ('g1', 'u1', 'w1', 's1', 'Ship', '[]', ?, 'completed', 5, 1, 1, ?, ?)`,
        )
        .run(digest, now, now);
      expect(() =>
        ctx.prepareCached(`UPDATE goals SET state = 'active' WHERE id = 'g1'`).run(),
      ).toThrow(/goal terminal state is immutable/i);

      ctx
        .prepareCached(
          `INSERT INTO grants(id, owner_user_id, scope_kind, scope_id, allowed_tools_json, max_calls, calls_used, revision, expires_at, created_at)
           VALUES ('gr1', 'u1', 'handoff', 'h1', '[]', 5, 0, 1, '2026-12-21T00:00:00.000Z', ?)`,
        )
        .run(now);
      ctx
        .prepareCached(
          `INSERT INTO handoffs(id, owner_user_id, origin_kind, origin_id, target_dot_id, session_id, grant_id, state, revision, created_at, updated_at)
           VALUES ('h1', 'u1', 'goal', 'g1', 'd1', 's1', 'gr1', 'uncertain', 1, ?, ?)`,
        )
        .run(now, now);
      expect(() =>
        ctx.prepareCached(`UPDATE handoffs SET state = 'running' WHERE id = 'h1'`).run(),
      ).toThrow(/handoff terminal state is immutable/i);
    } finally {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
