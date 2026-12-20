import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseProviderId,
  parseRunId,
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  YiDotError,
} from '@yidot/protocol';
import {
  CORE_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  DatabaseContext,
} from '../src/db/index.js';
import {
  AuditSink,
  StructuredLogger,
  UsageStore,
} from '../src/observability/index.js';

function createSeededDb(): {
  db: DatabaseContext;
  userId: ReturnType<typeof parseUserId>;
  workspaceId: ReturnType<typeof parseWorkspaceId>;
  sessionId: ReturnType<typeof parseSessionId>;
  providerId: ReturnType<typeof parseProviderId>;
} {
  const db = DatabaseContext.open({ path: ':memory:' });
  db.migrate(CORE_MIGRATIONS);
  const now = '2026-12-20T00:00:00.000Z';
  const digest = 'a'.repeat(64);
  const userId = parseUserId('u-obs-1');
  const workspaceId = parseWorkspaceId('w-obs-1');
  const sessionId = parseSessionId('s-obs-1');
  const providerId = parseProviderId('p-obs-1');

  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'alice', 'Alice', 'hash', 'admin', 'active', '[]', ?, ?)`,
  ).run(userId, now, now);
  db.prepareCached(
    `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
     VALUES ('d-obs-1', ?, 'Dot', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
  ).run(userId, digest, now, now);
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, 'd-obs-1', 'Home', 'home-obs-1', 'container', 1, 'pending', 0, ?, ?)`,
  ).run(workspaceId, userId, now, now);
  db.prepareCached(
    `INSERT INTO providers(id, name, api_kind, base_url, default_model, api_key_ciphertext, priority, enabled, is_default, created_at, updated_at)
     VALUES (?, 'prov', 'anthropic-messages', 'https://api.example.com', 'claude-test', 'v1:k:n:t:c', 1, 1, 1, ?, ?)`,
  ).run(providerId, now, now);
  db.prepareCached(
    `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
     VALUES (?, ?, ?, 'Main', 'coding', 'ready', ?, ?, 1, 0, ?, ?)`,
  ).run(sessionId, workspaceId, userId, providerId, digest, now, now);

  return { db, userId, workspaceId, sessionId, providerId };
}

function createMemoryStream(): { stream: Writable; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (const line of text.split('\n')) {
        if (line.length > 0) lines.push(line);
      }
      callback();
    },
  });
  return { stream, lines };
}

const openDbs: DatabaseContext[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('L7 Schema v3 audit_events append-only triggers & AuditSink', () => {
  it('migrates to schema v3 and rejects UPDATE and DELETE on audit_events', () => {
    const { db, userId } = createSeededDb();
    openDbs.push(db);

    expect(CURRENT_SCHEMA_VERSION).toBe(3);
    expect(db.getSchemaVersion()).toBe(3);

    const sink = new AuditSink(db);
    const appended = sink.append({
      actorUserId: userId,
      action: 'approval.decided',
      resourceKind: 'approval',
      resourceId: 'ap-1',
      metadata: { decision: 'approved', fenceEpoch: 2 },
    });

    expect(appended.id).toBeTruthy();

    expect(() =>
      db
        .prepareCached(`UPDATE audit_events SET action = 'tampered.action' WHERE id = ?`)
        .run(appended.id),
    ).toThrow(/audit_events is append-only/i);

    expect(() =>
      db.prepareCached(`DELETE FROM audit_events WHERE id = ?`).run(appended.id),
    ).toThrow(/audit_events is append-only/i);
  });

  it('rejects forbidden secret or body keys inside metadata and filters queries', () => {
    const { db, userId } = createSeededDb();
    openDbs.push(db);
    const sink = new AuditSink(db);

    const forbiddenKeys = [
      'prompt',
      'content',
      'apiKey',
      'api_key',
      'password',
      'token',
      'secret',
      'cookie',
      'authorization',
    ];
    for (const key of forbiddenKeys) {
      expect(() =>
        sink.append({
          actorUserId: userId,
          action: 'session.tested',
          resourceKind: 'session',
          resourceId: 's-obs-1',
          metadata: { [key]: 'sensitive-value' },
        }),
      ).toThrow(YiDotError);
    }

    sink.append({
      actorUserId: userId,
      action: 'session.started',
      resourceKind: 'session',
      resourceId: 's-obs-1',
      metadata: { engineKind: 'coding' },
    });
    sink.append({
      actorUserId: userId,
      action: 'approval.decided',
      resourceKind: 'approval',
      resourceId: 'ap-2',
      metadata: { decision: 'denied' },
    });

    const filtered = sink.query({
      actorUserId: userId,
      action: 'session.started',
      resourceKind: 'session',
      resourceId: 's-obs-1',
      limit: 10,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.action).toBe('session.started');
    expect(filtered[0]?.metadata).toEqual({ engineKind: 'coding' });
  });
});

describe('L7 UsageStore honest monotonic ledger (INV-L7-05)', () => {
  it('stores null cost as unpriced (never $0) and never downgrades priced runs', () => {
    const { db, userId, workspaceId, sessionId, providerId } = createSeededDb();
    openDbs.push(db);
    const store = new UsageStore(db);
    const run1 = parseRunId('run-1');
    const run2 = parseRunId('run-2');

    // Initial unpriced callback
    const unpriced = store.recordRunUsage({
      runId: run1,
      userId,
      workspaceId,
      sessionId,
      providerId,
      modelId: 'claude-test',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      verifiedCostUsd: null,
    });
    expect(unpriced.pricingStatus).toBe('unpriced');
    expect(unpriced.costUsd).toBeNull();

    // Subsequent priced callback upgrades run1 and raises tokens monotonically
    const upgraded = store.recordRunUsage({
      runId: run1,
      userId,
      workspaceId,
      sessionId,
      providerId,
      modelId: 'claude-test',
      inputTokens: 80,
      outputTokens: 90,
      cacheReadTokens: 20,
      verifiedCostUsd: 0.0125,
    });
    expect(upgraded.pricingStatus).toBe('priced');
    expect(upgraded.costUsd).toBeCloseTo(0.0125, 6);
    expect(upgraded.inputTokens).toBe(100);
    expect(upgraded.outputTokens).toBe(90);
    expect(upgraded.cacheReadTokens).toBe(20);

    // Late unpriced callback MUST NOT downgrade priced -> unpriced or zero out cost
    const preserved = store.recordRunUsage({
      runId: run1,
      userId,
      workspaceId,
      sessionId,
      providerId,
      modelId: 'claude-test',
      inputTokens: 120,
      outputTokens: 10,
      cacheReadTokens: 0,
      verifiedCostUsd: null,
    });
    expect(preserved.pricingStatus).toBe('priced');
    expect(preserved.costUsd).toBeCloseTo(0.0125, 6);
    expect(preserved.inputTokens).toBe(120);
    expect(preserved.outputTokens).toBe(90);

    // Second unpriced run
    store.recordRunUsage({
      runId: run2,
      userId,
      workspaceId,
      sessionId,
      providerId,
      modelId: 'claude-test',
      inputTokens: 30,
      outputTokens: 20,
      cacheReadTokens: 5,
      verifiedCostUsd: null,
    });

    const summary = store.summarize({ userId });
    expect(summary.totalRuns).toBe(2);
    expect(summary.pricedRuns).toBe(1);
    expect(summary.unpricedRuns).toBe(1);
    expect(summary.verifiedCostUsd).toBeCloseTo(0.0125, 6);
    expect(summary.inputTokens).toBe(150);
    expect(summary.outputTokens).toBe(110);
    expect(summary.cacheReadTokens).toBe(25);
  });
});

describe('L7 StructuredLogger native JSON-Lines writer', () => {
  it('writes valid JSON-Lines with child traceId/spanId and redacts sensitive fields recursively', () => {
    const { stream, lines } = createMemoryStream();
    const logger = new StructuredLogger({
      level: 'debug',
      destination: stream,
      base: { service: 'yidot-test' },
    });
    const child = logger.child({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
    });

    child.info('turn.completed', {
      sessionId: 's-1',
      apiKey: 'sk-super-secret',
      nested: {
        authorization: 'Bearer secret-token',
        prompt: 'raw user prompt',
        items: [{ password: 'pw', cookie: 'sid=123', content: 'private text', safe: 42 }],
      },
      token: 'tok-xyz',
      secret: 'shh',
    });

    expect(lines).toHaveLength(1);
    const serialized = lines[0] ?? '';
    expect(serialized).not.toContain('sk-super-secret');
    expect(serialized).not.toContain('Bearer secret-token');
    expect(serialized).not.toContain('raw user prompt');
    expect(serialized).not.toContain('private text');
    expect(serialized).not.toContain('sid=123');
    expect(serialized).not.toContain('tok-xyz');
    expect(serialized).not.toContain('shh');

    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.msg).toBe('turn.completed');
    expect(parsed.service).toBe('yidot-test');
    expect(parsed.traceId).toBe('0123456789abcdef0123456789abcdef');
    expect(parsed.spanId).toBe('0123456789abcdef');
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect(typeof parsed.ts).toBe('string');

    // Filtered out below min level
    const warnOnly = new StructuredLogger({ level: 'warn', destination: stream });
    warnOnly.info('ignored');
    warnOnly.warn('kept');
    expect(lines).toHaveLength(2);
  });
});
