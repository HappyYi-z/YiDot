import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CORE_MIGRATIONS,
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

      expect(ctx.getSchemaVersion()).toBe(1);
      expect(ctx.pragmaScalar('journal_mode')).toBe('wal');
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

      const v2Migration: MigrationStep = {
        version: 2,
        name: 'test_v2',
        up(tx) {
          tx.prepareCached(
            'INSERT INTO system_config(key, value_json, updated_at) VALUES (?, ?, ?)',
          ).run('marker_v2', '"upgraded"', '2026-12-20T00:01:00.000Z');
        },
      };

      const result = ctx.migrate([...CORE_MIGRATIONS, v2Migration]);
      expect(result.fromVersion).toBe(1);
      expect(result.toVersion).toBe(2);
      expect(result.backupPath).toBeTruthy();
      expect(fs.existsSync(result.backupPath!)).toBe(true);

      // Verify backup snapshot is valid SQLite at v1 without v2 write
      const backupCtx = DatabaseContext.open({ path: result.backupPath! });
      try {
        expect(backupCtx.getSchemaVersion()).toBe(1);
        expect(backupCtx.pragmaScalar('quick_check')).toBe('ok');
        expect(
          backupCtx
            .prepareCached('SELECT value_json FROM system_config WHERE key = ?')
            .get('marker_v2'),
        ).toBeUndefined();
      } finally {
        backupCtx.close();
      }

      // Opening v2 database with only v1 migrations MUST refuse downgrade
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
});
