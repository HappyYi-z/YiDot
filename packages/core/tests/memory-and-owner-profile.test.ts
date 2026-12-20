import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_PREFERRED_ADDRESS_KEY,
  parseDotId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  YiDotError,
} from '@yidot/protocol';
import { CORE_MIGRATIONS, DatabaseContext } from '../src/db/index.js';
import { MemoryService, OwnerProfileService } from '../src/memory/index.js';
import { SecretsVault, SecurityKernel } from '../src/security/index.js';

function seedWorkspace() {
  const db = DatabaseContext.open({ path: ':memory:' });
  db.migrate(CORE_MIGRATIONS);
  const now = '2026-12-20T00:00:00.000Z';
  const userId = parseUserId('u-mem-1');
  const defaultDotId = parseDotId('d-default');
  const otherDotId = parseDotId('d-other');
  const homeWsId = parseWorkspaceId('w-home');
  const projectWsId = parseWorkspaceId('w-project');

  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'alice', 'Alice', 'h', 'admin', 'active', '[]', ?, ?)`,
  ).run(userId, now, now);
  db.prepareCached(
    `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
     VALUES (?, ?, 'Default', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
  ).run(defaultDotId, userId, 'a'.repeat(64), now, now);
  db.prepareCached(
    `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
     VALUES (?, ?, 'Other', 0, 1, '{}', '{}', ?, 'active', ?, ?)`,
  ).run(otherDotId, userId, 'b'.repeat(64), now, now);
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, onboarding_revision, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Home', 'home-mem', 'container', 1, 'pending', 0, 0, ?, ?)`,
  ).run(homeWsId, userId, defaultDotId, now, now);
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, onboarding_revision, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Project', 'proj-mem', 'container', 0, 'pending', 0, 0, ?, ?)`,
  ).run(projectWsId, userId, otherDotId, now, now);

  const vault = new SecretsVault({
    activeKeyId: 'k1',
    keys: [{ keyId: 'k1', key: Buffer.alloc(32, 3) }],
  });
  const security = new SecurityKernel({ db, vault });
  const cookie = security.issueSessionCookie(userId, 60_000);
  const principal = security.authenticateCookie(cookie.cookieHeader, 'http');
  return { db, security, principal, userId, homeWsId, projectWsId };
}

const openDbs: DatabaseContext[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('L3 MemoryService & OwnerProfileService (INV-L3-03..06)', () => {
  it('writes atomically with CAS revision, versions, FTS5 trigram + short-token Chinese fallback, and tombstone forget', () => {
    const { db, security, principal, homeWsId } = seedWorkspace();
    openDbs.push(db);
    const memory = new MemoryService({ db, security });

    // Non-human turn rejected (INV-L3-03)
    expect(() =>
      memory.create(
        principal,
        {
          origin: 'schedule',
          workspaceId: homeWsId,
          isHomeWorkspace: true,
          isDefaultDot: true,
        },
        {
          kind: 'fact',
          title: 'Forbidden',
          content: 'Schedule cannot write memory',
          provenance: { sourceType: 'schedule', observedAt: '2026-12-20T00:00:00.000Z' },
        },
      ),
    ).toThrow(YiDotError);

    const humanCtx = {
      origin: 'human_turn' as const,
      workspaceId: homeWsId,
      isHomeWorkspace: true,
      isDefaultDot: true,
      turnId: parseTurnId('turn-1'),
    };

    const created = memory.create(principal, humanCtx, {
      kind: 'decision',
      title: '密钥轮换策略',
      content: '全仓统一使用 node:sqlite 存储并在每周轮换主密钥',
      canonicalKey: 'key-rotation',
      provenance: { sourceType: 'web_user', observedAt: '2026-12-20T00:00:00.000Z' },
    });
    expect(created.revision).toBe(1);

    // Reserved platform key blocked from normal MemoryService
    expect(() =>
      memory.create(principal, humanCtx, {
        kind: 'fact',
        title: 'Spoof',
        content: 'nope',
        canonicalKey: OWNER_PREFERRED_ADDRESS_KEY,
        provenance: { sourceType: 'web_user', observedAt: '2026-12-20T00:00:00.000Z' },
      }),
    ).toThrow(YiDotError);

    // FTS5 trigram match (>= 3 chars)
    const ftsHits = memory.search(principal, homeWsId, 'node:sqlite');
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0]?.matchStrategy).toBe('fts5_trigram');
    expect(ftsHits[0]?.item.memoryId).toBe(created.memoryId);

    // FTS5 metacharacters must not throw
    expect(() => memory.search(principal, homeWsId, '"OR" * (NOT) node:sqlite')).not.toThrow();

    // Short 2-char Chinese fallback (< 3 code points)
    const likeHits = memory.search(principal, homeWsId, '密钥');
    expect(likeHits).toHaveLength(1);
    expect(likeHits[0]?.matchStrategy).toBe('short_token_like');
    expect(likeHits[0]?.item.memoryId).toBe(created.memoryId);

    // Stale CAS revision -> 409 REVISION_CONFLICT
    expect(() =>
      memory.update(principal, humanCtx, created.memoryId, {
        expectedRevision: 99,
        content: 'conflict',
        provenance: { sourceType: 'web_user', observedAt: '2026-12-20T00:01:00.000Z' },
      }),
    ).toThrow(YiDotError);

    // Valid update increments item revision & workspace memory_store_revision
    const updated = memory.update(principal, humanCtx, created.memoryId, {
      expectedRevision: 1,
      content: '全仓统一使用 node:sqlite 存储并在每月轮换主密钥',
      provenance: { sourceType: 'web_user', observedAt: '2026-12-20T00:01:00.000Z' },
    });
    expect(updated.revision).toBe(2);

    const wsRev = db
      .prepareCached('SELECT memory_store_revision FROM workspaces WHERE id = ?')
      .get(homeWsId) as { memory_store_revision: number };
    expect(wsRev.memory_store_revision).toBe(2);

    // Insert a message row to prove forget() NEVER touches messages (INV-L3-04)
    db.prepareCached(
      `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
       VALUES ('msg-1', 'session', 's-1', 'user', 'u-mem-1', 'Alice', 'original message', '2026-12-20T00:00:00.000Z')`,
    ).run();

    memory.forget(principal, humanCtx, created.memoryId, 2);
    expect(memory.search(principal, homeWsId, '密钥')).toHaveLength(0);
    expect(memory.search(principal, homeWsId, 'node:sqlite')).toHaveLength(0);

    const msgStillThere = db
      .prepareCached(`SELECT content FROM messages WHERE id = 'msg-1'`)
      .get() as { content: string } | undefined;
    expect(msgStillThere?.content).toBe('original message');

    const versions = db
      .prepareCached(`SELECT change_type FROM memory_versions WHERE memory_id = ? ORDER BY revision ASC`)
      .all(created.memoryId) as Array<{ change_type: string }>;
    expect(versions.map((v) => v.change_type)).toEqual(['create', 'update', 'forget']);
  });

  it('isolates OwnerProfile reserved key and enforces Home+DefaultDot+exact turnId and onboarding CAS (INV-L3-05)', () => {
    const { db, security, principal, homeWsId, projectWsId } = seedWorkspace();
    openDbs.push(db);
    const memory = new MemoryService({ db, security });
    const profile = new OwnerProfileService({ db, security });
    const turnId = parseTurnId('turn-onboard-1');

    const validCtx = {
      origin: 'human_turn' as const,
      workspaceId: homeWsId,
      isHomeWorkspace: true,
      isDefaultDot: true,
      turnId,
    };

    // Wrong turnId rejected
    expect(() =>
      profile.setPreferredAddress(principal, validCtx, parseTurnId('other-turn'), 'Yi'),
    ).toThrow(YiDotError);

    // Non-home workspace rejected
    expect(() =>
      profile.setPreferredAddress(
        principal,
        {
          origin: 'human_turn',
          workspaceId: projectWsId,
          isHomeWorkspace: false,
          isDefaultDot: false,
          turnId,
        },
        turnId,
        'Yi',
      ),
    ).toThrow(YiDotError);

    const saved = profile.setPreferredAddress(principal, validCtx, turnId, 'Yi');
    expect(saved.preferredAddress).toBe('Yi');

    // Invisible to normal MemoryService search & list
    expect(memory.search(principal, homeWsId, 'Yi')).toHaveLength(0);
    expect(memory.list(principal, homeWsId)).toHaveLength(0);

    // Onboarding CAS progression
    const claimed = profile.transitionOnboarding(principal, validCtx, turnId, {
      expectedRevision: 0,
      targetState: 'claimed',
    });
    expect(claimed.onboardingState).toBe('claimed');
    expect(claimed.onboardingRevision).toBe(1);

    // Stale CAS rejected
    expect(() =>
      profile.transitionOnboarding(principal, validCtx, turnId, {
        expectedRevision: 0,
        targetState: 'completed',
      }),
    ).toThrow(YiDotError);

    const completed = profile.transitionOnboarding(principal, validCtx, turnId, {
      expectedRevision: 1,
      targetState: 'completed',
    });
    expect(completed.onboardingState).toBe('completed');
    expect(completed.onboardingRevision).toBe(2);
  });
});
