import { afterEach, describe, expect, it } from 'vitest';
import {
  parseApprovalId,
  parseDotId,
  parseGoalId,
  parseGrantId,
  parseMcpServerId,
  parseMemoryId,
  parseProviderId,
  parseRoomId,
  parseScheduleId,
  parseSessionId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
  YiDotError,
  type Permission,
} from '@yidot/protocol';
import {
  ApprovalLedger,
  CORE_MIGRATIONS,
  DatabaseContext,
  SecretsVault,
  SecurityKernel,
  type AccessSurface,
  type AuthPrincipal,
  type ResourceTarget,
} from '../src/index.js';

function createDeferred<T = void>(): { promise: Promise<T>; resolve(val: T): void; reject(err: unknown): void } {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePrincipal(
  userId: ReturnType<typeof parseUserId>,
  role: 'admin' | 'member',
  status: 'active' | 'disabled' | 'deleted',
  surface: AccessSurface,
  permissions: readonly Permission[] = [],
): AuthPrincipal {
  return {
    userId,
    role,
    status,
    permissions: new Set(permissions),
    authSessionId: `as_${userId}_${surface}`,
    surface,
  };
}

describe('L6 4-Surface ACL, Home Immutability, Live Permissions, Concurrent Host Fence & StopOnly', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupFixture() {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());
    const vault = SecretsVault.generateEphemeral();
    cleanups.push(() => vault.close());
    const kernel = new SecurityKernel({ db, vault });
    const ledger = new ApprovalLedger({ db, vault });

    const now = toUtcIsoTimestamp(new Date('2026-12-20T10:00:00.000Z'));
    const digest = 'a'.repeat(64);
    const uAdmin = parseUserId('u_admin');
    const uBob = parseUserId('u_bob');
    const uDisabled = parseUserId('u_disabled');

    const insertUser = db.prepareCached(
      `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
       VALUES (?, ?, ?, 'hash', ?, ?, ?, ?, ?)`,
    );
    insertUser.run(uAdmin, 'admin', 'Admin', 'admin', 'active', '["manage_system_config"]', now, now);
    insertUser.run(uBob, 'bob', 'Bob', 'member', 'active', '[]', now, now);
    insertUser.run(uDisabled, 'dis', 'Disabled', 'member', 'disabled', '[]', now, now);

    const dBobDefault = parseDotId('dot_bob_default');
    const dBobCustom = parseDotId('dot_bob_custom');
    const dAdminDefault = parseDotId('dot_admin_default');
    const insertDot = db.prepareCached(
      `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, '{}', '{}', ?, 'active', ?, ?)`,
    );
    insertDot.run(dBobDefault, uBob, 'Default', 1, digest, now, now);
    insertDot.run(dBobCustom, uBob, 'Custom', 0, digest, now, now);
    insertDot.run(dAdminDefault, uAdmin, 'Default', 1, digest, now, now);

    const wsBobHome = parseWorkspaceId('ws_bob_home');
    const wsBobWork = parseWorkspaceId('ws_bob_work');
    const wsBobCustomDot = parseWorkspaceId('ws_bob_custom_dot');
    const wsAdminHome = parseWorkspaceId('ws_admin_home');
    const insertWs = db.prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'container', ?, 'pending', 0, ?, ?)`,
    );
    insertWs.run(wsBobHome, uBob, dBobDefault, 'Home', 'dir_bob_home', 1, now, now);
    insertWs.run(wsBobWork, uBob, dBobDefault, 'Work', 'dir_bob_work', 0, now, now);
    insertWs.run(wsBobCustomDot, uBob, dBobCustom, 'Custom', 'dir_bob_custom', 0, now, now);
    insertWs.run(wsAdminHome, uAdmin, dAdminDefault, 'AdminHome', 'dir_admin_home', 1, now, now);

    const sesBob = parseSessionId('ses_bob');
    const sesAdmin = parseSessionId('ses_admin');
    const insertSes = db.prepareCached(
      `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
       VALUES (?, ?, ?, 'Main', 'durable', 'ready', ?, 1, 0, ?, ?)`,
    );
    insertSes.run(sesBob, wsBobHome, uBob, digest, now, now);
    insertSes.run(sesAdmin, wsAdminHome, uAdmin, digest, now, now);

    const memBob = parseMemoryId('mem_bob');
    db.prepareCached(
      `INSERT INTO memory_items(id, workspace_id, kind, title, content, status, importance, confidence, revision, provenance_json, created_at, updated_at)
       VALUES (?, ?, 'fact', 'T', 'C', 'active', 0.5, 1.0, 1, '{}', ?, ?)`,
    ).run(memBob, wsBobHome, now, now);

    const schBob = parseScheduleId('sch_bob');
    db.prepareCached(
      `INSERT INTO schedules(id, owner_user_id, workspace_id, session_id, kind, spec, context_mode, prompt, status, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'once', '2026-12-21T00:00:00.000Z', 'session', 'hi', 'active', 1, ?, ?)`,
    ).run(schBob, uBob, wsBobHome, sesBob, now, now);

    const goalBob = parseGoalId('goal_bob');
    db.prepareCached(
      `INSERT INTO goals(id, owner_user_id, workspace_id, session_id, objective, criteria_json, frozen_context_digest, state, budget_max_runs, runs_used, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Ship', '[]', ?, 'active', 5, 0, 1, ?, ?)`,
    ).run(goalBob, uBob, wsBobHome, sesBob, digest, now, now);

    const roomBob = parseRoomId('room_bob');
    db.prepareCached(
      `INSERT INTO rooms(id, owner_user_id, workspace_id, name, description, revision, created_at, updated_at)
       VALUES (?, ?, ?, 'R', '', 1, ?, ?)`,
    ).run(roomBob, uBob, wsBobHome, now, now);

    const mcpSystemShared = parseMcpServerId('mcp_sys_shared');
    db.prepareCached(
      `INSERT INTO mcp_servers(id, owner_user_id, scope, name, transport, enabled, shared, config_json, policy_json, created_at, updated_at)
       VALUES (?, ?, 'system', 'SharedSys', 'stdio', 1, 1, '{}', '{}', ?, ?)`,
    ).run(mcpSystemShared, uAdmin, now, now);

    const provEnabled = parseProviderId('prov_enabled');
    const provDisabled = parseProviderId('prov_disabled');
    db.prepareCached(
      `INSERT INTO providers(id, name, api_kind, base_url, default_model, api_key_ciphertext, priority, enabled, is_default, created_at, updated_at)
       VALUES (?, 'Anthropic', 'anthropic-messages', 'https://api.example.com', 'm1', 'v1:k1:a:b:c', 1, 1, 1, ?, ?)`,
    ).run(provEnabled, now, now);
    db.prepareCached(
      `INSERT INTO providers(id, name, api_kind, base_url, default_model, api_key_ciphertext, priority, enabled, is_default, created_at, updated_at)
       VALUES (?, 'DisabledProv', 'openai-completions', 'https://api2.example.com', 'm2', 'v1:k1:a:b:c', 2, 0, 0, ?, ?)`,
    ).run(provDisabled, now, now);

    const grantBob = ledger.issueGrant({
      grantId: parseGrantId('grt_bob'),
      ownerUserId: uBob,
      scopeKind: 'session',
      scopeId: sesBob,
      allowedTools: ['github.create_issue'],
      maxCalls: 3,
      expiresAt: toUtcIsoTimestamp(new Date('2026-12-25T00:00:00.000Z')),
    });

    const approvalBob = ledger.proposeApproval({
      approvalId: parseApprovalId('apr_bob'),
      ownerUserId: uBob,
      sessionId: sesBob,
      grantId: grantBob.grantId,
      operation: {
        kind: 'mcp.call',
        serverId: 'srv_1',
        toolName: 'create_issue',
        registeredName: 'github.create_issue',
      },
      targetDescriptor: 'github.create_issue',
      sourceRuntime: 'durable',
      sourceKey: 'k_bob_1',
      argumentsPayload: { title: 'Bug' },
      expiresAt: toUtcIsoTimestamp(new Date('2026-12-25T00:00:00.000Z')),
    });

    return {
      db,
      vault,
      kernel,
      ledger,
      uAdmin,
      uBob,
      uDisabled,
      wsBobHome,
      wsBobWork,
      wsBobCustomDot,
      sesBob,
      sesAdmin,
      memBob,
      schBob,
      goalBob,
      roomBob,
      mcpSystemShared,
      provEnabled,
      provDisabled,
      grantBob,
      approvalBob,
    };
  }

  it('enforces 4-surface zero-admin-cross-owner bypass, indistinguishable 404, Home immutability, live permissions, and system MCP/provider rules', () => {
    const f = setupFixture();
    const surfaces: readonly AccessSurface[] = ['http', 'ws', 'channel', 'tool_ipc'];
    const bobTargets: readonly ResourceTarget[] = [
      { kind: 'workspace', id: f.wsBobWork },
      { kind: 'session', id: f.sesBob },
      { kind: 'memory', id: f.memBob },
      { kind: 'schedule', id: f.schBob },
      { kind: 'goal', id: f.goalBob },
      { kind: 'room', id: f.roomBob },
      { kind: 'grant', id: f.grantBob.grantId },
      { kind: 'approval', id: f.approvalBob.approvalId },
    ];
    const missingTarget: ResourceTarget = { kind: 'workspace', id: parseWorkspaceId('ws_does_not_exist') };

    for (const surface of surfaces) {
      const bob = makePrincipal(f.uBob, 'member', 'active', surface);
      const admin = makePrincipal(f.uAdmin, 'admin', 'active', surface, ['manage_system_config']);
      const disabled = makePrincipal(f.uDisabled, 'member', 'disabled', surface);

      for (const target of bobTargets) {
        const witness = f.kernel.authorizeResource(bob, target, 'read');
        expect(witness.ownerUserId).toBe(f.uBob);
        expect(Object.isFrozen(witness)).toBe(true);

        let adminErr: unknown;
        let missingErr: unknown;
        try {
          f.kernel.authorizeResource(admin, target, 'read');
        } catch (err) {
          adminErr = err;
        }
        try {
          f.kernel.authorizeResource(admin, missingTarget, 'read');
        } catch (err) {
          missingErr = err;
        }
        expect(adminErr).toBeInstanceOf(YiDotError);
        expect(missingErr).toBeInstanceOf(YiDotError);
        if (adminErr instanceof YiDotError && missingErr instanceof YiDotError) {
          expect(adminErr.code).toBe('NOT_FOUND');
          expect(adminErr.httpStatus).toBe(404);
          expect(adminErr.message).toBe(missingErr.message);
          expect(adminErr.details).toBeUndefined();
        }

        expect(() => f.kernel.authorizeResource(disabled, target, 'read')).toThrowError(
          expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }),
        );
      }

      // Home Workspace immutable for delete/change_dot
      expect(f.kernel.authorizeResource(bob, { kind: 'workspace', id: f.wsBobHome }, 'modify').kind).toBe('workspace');
      expect(() => f.kernel.authorizeResource(bob, { kind: 'workspace', id: f.wsBobHome }, 'delete')).toThrowError(
        expect.objectContaining({ code: 'HOME_WORKSPACE_IMMUTABLE', httpStatus: 403 }),
      );
      expect(() => f.kernel.authorizeResource(bob, { kind: 'workspace', id: f.wsBobHome }, 'change_dot')).toThrowError(
        expect.objectContaining({ code: 'HOME_WORKSPACE_IMMUTABLE', httpStatus: 403 }),
      );

      // Action 'decide' forbidden on non-approval resources (400) and restricted to http/ws on approvals
      expect(() => f.kernel.authorizeResource(bob, { kind: 'workspace', id: f.wsBobWork }, 'decide')).toThrowError(
        expect.objectContaining({ code: 'VALIDATION_FAILED', httpStatus: 400 }),
      );
      if (surface === 'http' || surface === 'ws') {
        expect(f.kernel.authorizeResource(bob, { kind: 'approval', id: f.approvalBob.approvalId }, 'decide').action).toBe('decide');
      } else {
        expect(() => f.kernel.authorizeResource(bob, { kind: 'approval', id: f.approvalBob.approvalId }, 'decide')).toThrowError(
          expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }),
        );
      }
    }

    // Shared system MCP server with creator owner_user_id is readable by member, modifiable only by admin with live permission
    const bobHttp = makePrincipal(f.uBob, 'member', 'active', 'http');
    const staleAdminHttp = makePrincipal(f.uAdmin, 'admin', 'active', 'http', ['manage_system_config']);
    expect(f.kernel.authorizeResource(bobHttp, { kind: 'mcp_server', id: f.mcpSystemShared }, 'read').kind).toBe('mcp_server');
    expect(() => f.kernel.authorizeResource(bobHttp, { kind: 'mcp_server', id: f.mcpSystemShared }, 'modify')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }),
    );
    expect(f.kernel.authorizeResource(staleAdminHttp, { kind: 'mcp_server', id: f.mcpSystemShared }, 'modify').kind).toBe('mcp_server');

    // Revoke manage_system_config in DB -> stale principal MUST immediately fail!
    f.db.prepareCached(`UPDATE users SET permissions_json = '[]' WHERE id = ?`).run(f.uAdmin);
    expect(() => f.kernel.authorizeResource(staleAdminHttp, { kind: 'mcp_server', id: f.mcpSystemShared }, 'modify')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }),
    );

    // Provider rules: member can read enabled, cannot see disabled (404), non-admin write returns 403 even for missing ID
    expect(f.kernel.authorizeResource(bobHttp, { kind: 'provider', id: f.provEnabled }, 'read').kind).toBe('provider');
    expect(() => f.kernel.authorizeResource(bobHttp, { kind: 'provider', id: f.provDisabled }, 'read')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }),
    );
    expect(() =>
      f.kernel.authorizeResource(bobHttp, { kind: 'provider', id: parseProviderId('prov_missing') }, 'modify'),
    ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    expect(f.kernel.authorizeResource(staleAdminHttp, { kind: 'provider', id: f.provDisabled }, 'read').kind).toBe('provider');
  });

  it('enforces authorizeMemoryWrite and authorizeOwnerProfile exact turnId + DB Home/Default Dot gates', () => {
    const f = setupFixture();
    const bob = makePrincipal(f.uBob, 'member', 'active', 'tool_ipc');
    const admin = makePrincipal(f.uAdmin, 'admin', 'active', 'tool_ipc');
    const turnId = parseTurnId('turn_exact_1');
    const wrongTurnId = parseTurnId('turn_wrong_2');

    expect(
      f.kernel.authorizeMemoryWrite(bob, {
        origin: 'human_turn',
        workspaceId: f.wsBobHome,
        isHomeWorkspace: true,
        isDefaultDot: true,
        turnId,
      }).resourceId,
    ).toBe(f.wsBobHome);

    for (const origin of ['schedule', 'subtask', 'goal'] as const) {
      expect(() =>
        f.kernel.authorizeMemoryWrite(bob, {
          origin,
          workspaceId: f.wsBobHome,
          isHomeWorkspace: true,
          isDefaultDot: true,
        }),
      ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    }
    expect(() =>
      f.kernel.authorizeMemoryWrite(admin, {
        origin: 'human_turn',
        workspaceId: f.wsBobHome,
        isHomeWorkspace: true,
        isDefaultDot: true,
        turnId,
      }),
    ).toThrowError(expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }));

    expect(
      f.kernel.authorizeOwnerProfile(
        bob,
        { origin: 'human_turn', workspaceId: f.wsBobHome, isHomeWorkspace: true, isDefaultDot: true, turnId },
        turnId,
      ).resourceId,
    ).toBe(f.wsBobHome);

    expect(() =>
      f.kernel.authorizeOwnerProfile(
        bob,
        { origin: 'human_turn', workspaceId: f.wsBobHome, isHomeWorkspace: true, isDefaultDot: true, turnId: wrongTurnId },
        turnId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    expect(() =>
      f.kernel.authorizeOwnerProfile(
        bob,
        { origin: 'human_turn', workspaceId: f.wsBobWork, isHomeWorkspace: true, isDefaultDot: true, turnId },
        turnId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    expect(() =>
      f.kernel.authorizeOwnerProfile(
        bob,
        { origin: 'human_turn', workspaceId: f.wsBobCustomDot, isHomeWorkspace: true, isDefaultDot: true, turnId },
        turnId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
  });

  it('enforces reference-counted concurrent withHostPrivilegeRevocation fence and live DB admin check (INV-L6-03)', async () => {
    const f = setupFixture();

    const w0 = f.kernel.acquireHostExecutionWitness(f.uAdmin);
    expect(w0.ownerUserId).toBe(f.uAdmin);
    expect(w0.revocationEpoch).toBe(0);
    expect(() => f.kernel.acquireHostExecutionWitness(f.uBob)).toThrowError(
      expect.objectContaining({ code: 'HOST_EXECUTION_FORBIDDEN', httpStatus: 403 }),
    );

    const drain1 = createDeferred<string>();
    const drain2 = createDeferred<string>();
    const rev1 = f.kernel.withHostPrivilegeRevocation(f.uAdmin, () => drain1.promise);
    const rev2 = f.kernel.withHostPrivilegeRevocation(f.uAdmin, () => drain2.promise);

    expect(() => f.kernel.acquireHostExecutionWitness(f.uAdmin)).toThrowError(
      expect.objectContaining({ code: 'HOST_EXECUTION_FORBIDDEN', httpStatus: 403 }),
    );

    drain1.resolve('done-1');
    expect(await rev1).toBe('done-1');
    expect(() => f.kernel.acquireHostExecutionWitness(f.uAdmin)).toThrowError(
      expect.objectContaining({ code: 'HOST_EXECUTION_FORBIDDEN', httpStatus: 403 }),
    );

    drain2.reject(new Error('drain-2-boom'));
    await expect(rev2).rejects.toThrow('drain-2-boom');

    expect(f.kernel.acquireHostExecutionWitness(f.uAdmin).revocationEpoch).toBe(2);

    f.db.prepareCached(`UPDATE users SET role = 'member' WHERE id = ?`).run(f.uAdmin);
    expect(() => f.kernel.acquireHostExecutionWitness(f.uAdmin)).toThrowError(
      expect.objectContaining({ code: 'HOST_EXECUTION_FORBIDDEN', httpStatus: 403 }),
    );
  });

  it('grants StopOnlyWitness to disabled/demoted owners via cookie flow without granting decide or Host execution (INV-L6-08)', () => {
    const f = setupFixture();

    const bobCookie = f.kernel.issueSessionCookie(f.uBob, 60_000);
    f.db.prepareCached(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(f.uBob);

    expect(() => f.kernel.authenticateCookie(bobCookie.cookieHeader, 'http')).toThrowError(
      expect.objectContaining({ code: 'UNAUTHORIZED', httpStatus: 401 }),
    );
    const bobHttp = f.kernel.authenticateCookie(bobCookie.cookieHeader, 'http', {
      allowDisabledForStopOnly: true,
    });
    expect(bobHttp.status).toBe('disabled');

    expect(() =>
      f.kernel.authorizeResource(bobHttp, { kind: 'approval', id: f.approvalBob.approvalId }, 'decide'),
    ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    expect(() => f.kernel.acquireHostExecutionWitness(f.uBob)).toThrowError(
      expect.objectContaining({ code: 'HOST_EXECUTION_FORBIDDEN', httpStatus: 403 }),
    );

    expect(() => f.kernel.authorizeStopOnly(bobHttp, f.sesAdmin)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }),
    );
    const stopWitness = f.kernel.authorizeStopOnly(bobHttp, f.sesBob);
    expect(stopWitness.sessionId).toBe(f.sesBob);

    const cancelled = f.ledger.cancelApprovalsForScope(stopWitness, { reason: 'user_stop_only' });
    expect(cancelled.cancelledCount).toBe(1);
    expect(f.ledger.getApproval(f.approvalBob.approvalId, f.uBob)?.state).toBe('cancelled');

    f.db.prepareCached(`UPDATE users SET status = 'deleted' WHERE id = ?`).run(f.uBob);
    expect(() => f.kernel.authorizeStopOnly(bobHttp, f.sesBob)).toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }),
    );
  });
});
