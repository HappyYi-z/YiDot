import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Sha256HexSchema,
  YiDotError,
  parseApprovalId,
  parseDotId,
  parseFenceEpoch,
  parseGrantId,
  parseRequestId,
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
  type ApprovalId,
  type ApprovalState,
  type GrantId,
  type SessionId,
  type Sha256Hex,
  type UtcIsoTimestamp,
} from '@yidot/protocol';
import {
  ApprovalLedger,
  CORE_MIGRATIONS,
  DatabaseContext,
  IdempotencyLedger,
  SecretsVault,
  SecurityKernel,
  computeSha256Hex,
  type Clock,
} from '../src/index.js';

function getTotalChanges(db: DatabaseContext): number {
  const row = z.object({ changes: z.number() }).parse(db.prepareCached('SELECT total_changes() AS changes').get());
  return row.changes;
}

function createMutableClock(startIso: string): {
  clock: Clock;
  nowMs(): number;
  advanceMs(deltaMs: number): void;
  setMs(ms: number): void;
} {
  let currentMs = Date.parse(startIso);
  return {
    clock: { now: () => new Date(currentMs) },
    nowMs: () => currentMs,
    advanceMs(deltaMs: number) {
      currentMs += deltaMs;
    },
    setMs(ms: number) {
      currentMs = ms;
    },
  };
}

function seedBaseUsersAndSession(db: DatabaseContext, now: UtcIsoTimestamp) {
  const digest = 'f'.repeat(64);
  const owner = parseUserId('u_owner');
  const other = parseUserId('u_other');
  const dot = parseDotId('dot_default');
  const ws = parseWorkspaceId('ws_home');
  const ses = parseSessionId('ses_main');
  const ses2 = parseSessionId('ses_other');

  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'owner', 'Owner', 'hash', 'admin', 'active', '[]', ?, ?)`,
  ).run(owner, now, now);
  db.prepareCached(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
     VALUES (?, 'other', 'Other', 'hash', 'member', 'active', '[]', ?, ?)`,
  ).run(other, now, now);
  db.prepareCached(
    `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
     VALUES (?, ?, 'Default', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
  ).run(dot, owner, digest, now, now);
  db.prepareCached(
    `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
     VALUES (?, ?, ?, 'Home', 'home_owner', 'container', 1, 'pending', 0, ?, ?)`,
  ).run(ws, owner, dot, now, now);
  db.prepareCached(
    `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
     VALUES (?, ?, ?, 'Main', 'durable', 'ready', ?, 1, 0, ?, ?)`,
  ).run(ses, ws, owner, digest, now, now);
  db.prepareCached(
    `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
     VALUES (?, ?, ?, 'Other', 'durable', 'ready', ?, 1, 0, ?, ?)`,
  ).run(ses2, ws, owner, digest, now, now);

  return { owner, other, dot, ws, ses, ses2 };
}

describe('L6 IdempotencyLedger & ApprovalLedger (pure reads, crash->uncertain, triggers, fast-check N=500)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('enforces synchronous payload-bound IdempotencyLedger replay, 409 conflict, rollback, and runtime PromiseLike guard', () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());
    const now = toUtcIsoTimestamp(new Date('2026-12-20T10:00:00.000Z'));
    const { owner } = seedBaseUsersAndSession(db, now);
    const idem = new IdempotencyLedger({ db });
    const Schema = z.object({ value: z.number() });
    const reqId = parseRequestId('req_1');
    const digestA = computeSha256Hex('payload-A');
    const digestB = computeSha256Hex('payload-B');

    let executions = 0;
    const r1 = idem.runIdempotent({
      ownerUserId: owner,
      scope: 'workspace.create',
      requestId: reqId,
      payloadDigest: digestA,
      responseSchema: Schema,
      execute: () => {
        executions += 1;
        return { value: 42 };
      },
    });
    expect(r1).toEqual({ response: { value: 42 }, deduplicated: false });
    expect(executions).toBe(1);

    const r2 = idem.runIdempotent({
      ownerUserId: owner,
      scope: 'workspace.create',
      requestId: reqId,
      payloadDigest: digestA,
      responseSchema: Schema,
      execute: () => {
        executions += 1;
        return { value: 999 };
      },
    });
    expect(r2).toEqual({ response: { value: 42 }, deduplicated: true });
    expect(executions).toBe(1);

    expect(() =>
      idem.runIdempotent({
        ownerUserId: owner,
        scope: 'workspace.create',
        requestId: reqId,
        payloadDigest: digestB,
        responseSchema: Schema,
        execute: () => ({ value: 7 }),
      }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 }));

    expect(() =>
      idem.runIdempotent({
        ownerUserId: owner,
        scope: 'workspace.create',
        requestId: parseRequestId('req_rollback'),
        payloadDigest: digestA,
        responseSchema: Schema,
        execute: () => {
          db.prepareCached(
            `INSERT INTO system_config(key, value_json, updated_at) VALUES ('tx_probe', '"dirty"', ?)`,
          ).run(now);
          throw new Error('simulated_failure');
        },
      }),
    ).toThrow('simulated_failure');
    expect(db.prepareCached(`SELECT 1 FROM system_config WHERE key = 'tx_probe'`).get()).toBeUndefined();

    const smuggledAsync = (() => Promise.resolve({ value: 1 })) as unknown as () => { value: number };
    expect(() =>
      idem.runIdempotent({
        ownerUserId: owner,
        scope: 'workspace.create',
        requestId: parseRequestId('req_thenable'),
        payloadDigest: digestA,
        responseSchema: Schema,
        execute: smuggledAsync,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTERNAL_ERROR', httpStatus: 500 }));
  });

  it('enforces pure reads, readOnlyHint ignore, grant tool/scope checks, sourceKey intent conflict, schema validation -> uncertain, and triggers', async () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());

    const clockCtl = createMutableClock('2026-12-20T10:00:00.000Z');
    const vault = SecretsVault.generateEphemeral({ clock: clockCtl.clock });
    cleanups.push(() => vault.close());
    const kernel = new SecurityKernel({ db, vault, clock: clockCtl.clock });
    const ledger = new ApprovalLedger({ db, vault, clock: clockCtl.clock });

    const { owner, other, ses, ses2 } = seedBaseUsersAndSession(db, toUtcIsoTimestamp(clockCtl.clock.now()));
    const ownerPrincipal = {
      userId: owner,
      role: 'admin' as const,
      status: 'active' as const,
      permissions: new Set([]),
      authSessionId: 'as_1',
      surface: 'http' as const,
    };

    const op = {
      kind: 'mcp.call' as const,
      serverId: 'srv_git',
      toolName: 'read_repo',
      registeredName: 'git.read_repo',
    };

    // Grant checks: session scope + exhaustive non-MCP allowedTools enforcement
    const scopedGrant = ledger.issueGrant({
      ownerUserId: owner,
      scopeKind: 'session',
      scopeId: ses,
      allowedTools: ['git.read_repo'],
      maxCalls: 3,
      expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 120_000)),
    });
    // Cross-session grant attachment MUST fail (regression for C1 bug)
    expect(() =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses2,
        grantId: scopedGrant.grantId,
        operation: op,
        targetDescriptor: 'git.read_repo',
        sourceRuntime: 'durable',
        sourceKey: 'cross_ses',
        argumentsPayload: { a: 1 },
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 60_000)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'GRANT_INVALID', httpStatus: 403 }));
    // Non-MCP device.call & artifact.create_private MUST be checked against allowedTools (regression for C2 bug)
    expect(() =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        grantId: scopedGrant.grantId,
        operation: { kind: 'device.call', deviceId: 'dev_1', capability: 'camera', resourcePath: '/snap' },
        targetDescriptor: 'dev_1:camera',
        sourceRuntime: 'durable',
        sourceKey: 'wrong_device_tool',
        argumentsPayload: {},
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 60_000)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'GRANT_INVALID', httpStatus: 403 }));
    expect(() =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        grantId: scopedGrant.grantId,
        operation: { kind: 'artifact.create_private', label: 'note', contentBytes: 10 },
        targetDescriptor: 'note',
        sourceRuntime: 'durable',
        sourceKey: 'wrong_artifact_tool',
        argumentsPayload: {},
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 60_000)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'GRANT_INVALID', httpStatus: 403 }));

    // INV-L6-07: readOnlyHint: true MUST NOT bypass approval
    const proposed = ledger.proposeApproval({
      ownerUserId: owner,
      sessionId: ses,
      operation: op,
      targetDescriptor: 'git.read_repo',
      sourceRuntime: 'durable',
      sourceKey: 'call_readonly_spoof',
      argumentsPayload: { repo: 'yidot', ref: 'main' },
      expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 10_000)),
      readOnlyHint: true,
    });
    expect(proposed.state).toBe('pending');

    // Regression for C2 bug: reusing sourceKey with different intent_json or grantId MUST throw 409!
    expect(() =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        operation: { ...op, toolName: 'other_tool' },
        targetDescriptor: 'git.read_repo',
        sourceRuntime: 'durable',
        sourceKey: 'call_readonly_spoof',
        argumentsPayload: { repo: 'yidot', ref: 'main' },
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 10_000)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 }));
    expect(() =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        grantId: scopedGrant.grantId,
        operation: op,
        targetDescriptor: 'git.read_repo',
        sourceRuntime: 'durable',
        sourceKey: 'call_readonly_spoof',
        argumentsPayload: { repo: 'yidot', ref: 'main' },
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 10_000)),
      }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 }));

    // Advance past expiry -> pure read methods cause ZERO SQLite changes
    clockCtl.advanceMs(20_000);
    const changesBefore = getTotalChanges(db);
    expect(ledger.getApproval(proposed.approvalId, owner)?.state).toBe('pending');
    expect(ledger.listSessionApprovals(ses, owner)).toHaveLength(1);
    expect(getTotalChanges(db)).toBe(changesBefore);

    const wExpired = kernel.authorizeResource(ownerPrincipal, { kind: 'approval', id: proposed.approvalId }, 'decide');
    expect(() =>
      ledger.decideApproval(wExpired, {
        requestId: 'dec_expired',
        parametersDigest: proposed.parametersDigest,
        decision: 'approve',
      }),
    ).toThrowError(expect.objectContaining({ code: 'APPROVAL_EXPIRED', httpStatus: 409 }));
    expect(ledger.getApproval(proposed.approvalId, owner)?.state).toBe('cancelled');

    const makeApproved = (key: string) => {
      const p = ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        operation: op,
        targetDescriptor: 'git.read_repo',
        sourceRuntime: 'durable',
        sourceKey: key,
        argumentsPayload: { key },
        expiresAt: toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 60_000)),
      });
      const w = kernel.authorizeResource(ownerPrincipal, { kind: 'approval', id: p.approvalId }, 'decide');
      const dec = ledger.decideApproval(w, {
        requestId: `req_${key}`,
        parametersDigest: p.parametersDigest,
        decision: 'approve',
      });
      expect(dec.deduplicated).toBe(false);
      expect(
        ledger.decideApproval(w, {
          requestId: `req_${key}`,
          parametersDigest: p.parametersDigest,
          decision: 'approve',
        }).deduplicated,
      ).toBe(true);
      return p;
    };

    const ResultSchema = z.object({ created: z.boolean() });

    // 1. Happy path executeWithClaim + wrong ownerUserId rejected pre-claim
    const apOk = makeApproved('k_ok');
    let wrongOwnerCalled = false;
    await expect(
      ledger.executeWithClaim({
        approvalId: apOk.approvalId,
        ownerUserId: other,
        sessionId: ses,
        parametersDigest: apOk.parametersDigest,
        fenceEpoch: parseFenceEpoch(0),
        dispatchOwner: 'worker-wrong',
        resultSchema: ResultSchema,
        dispatchFn: async () => {
          wrongOwnerCalled = true;
          return { result: { created: true } };
        },
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND', httpStatus: 404 }));
    expect(wrongOwnerCalled).toBe(false);

    const okRes = await ledger.executeWithClaim({
      approvalId: apOk.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apOk.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: ResultSchema,
      dispatchFn: async () => ({ result: { created: true } }),
    });
    expect(okRes.status).toBe('completed');
    expect(ledger.readDecryptedResult(apOk.approvalId, owner, ResultSchema)).toEqual({ created: true });

    // 2. Invalid resultSchema MUST settle to 'uncertain' (regression for C2 bug!)
    const apBadSchema = makeApproved('k_bad_schema');
    const badSchemaRes = await ledger.executeWithClaim({
      approvalId: apBadSchema.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apBadSchema.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: ResultSchema,
      dispatchFn: async () => ({ result: { created: 'not-a-boolean' } }),
    });
    expect(badSchemaRes.status).toBe('uncertain');
    expect(ledger.getApproval(apBadSchema.approvalId, owner)?.state).toBe('uncertain');

    // 3. Post-claim throw -> uncertain + ZERO replay
    const apThrow = makeApproved('k_throw');
    let throwCalls = 0;
    const throwRes = await ledger.executeWithClaim({
      approvalId: apThrow.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apThrow.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: ResultSchema,
      dispatchFn: async () => {
        throwCalls += 1;
        throw new Error('socket_reset_after_write');
      },
    });
    expect(throwRes.status).toBe('uncertain');
    const replayAfterThrow = await ledger.executeWithClaim({
      approvalId: apThrow.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apThrow.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-2',
      resultSchema: ResultSchema,
      dispatchFn: async () => {
        throwCalls += 1;
        return { result: { created: true } };
      },
    });
    expect(replayAfterThrow).toEqual({ status: 'not_sent', reason: 'not_approved' });
    expect(throwCalls).toBe(1);

    // 4. Post-claim AbortSignal, timeout, and invalid resultDigest -> uncertain
    const apAbort = makeApproved('k_abort');
    const abortCtl = new AbortController();
    const abortRes = await ledger.executeWithClaim({
      approvalId: apAbort.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apAbort.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: z.unknown(),
      signal: abortCtl.signal,
      dispatchFn: async () => {
        abortCtl.abort(new Error('user_cancelled_inflight'));
        return new Promise<{ result: unknown }>(() => {});
      },
    });
    expect(abortRes.status).toBe('uncertain');

    const apTimeout = makeApproved('k_timeout');
    const timeoutRes = await ledger.executeWithClaim({
      approvalId: apTimeout.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apTimeout.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: z.unknown(),
      timeoutMs: 25,
      dispatchFn: () => new Promise<{ result: unknown }>(() => {}),
    });
    expect(timeoutRes.status).toBe('uncertain');

    const apBadDigest = makeApproved('k_bad_digest');
    const badDigestRes = await ledger.executeWithClaim({
      approvalId: apBadDigest.approvalId,
      ownerUserId: owner,
      sessionId: ses,
      parametersDigest: apBadDigest.parametersDigest,
      fenceEpoch: parseFenceEpoch(0),
      dispatchOwner: 'worker-1',
      resultSchema: z.object({ ok: z.boolean() }),
      dispatchFn: async () => ({
        result: { ok: true },
        resultDigest: Sha256HexSchema.parse('0'.repeat(64)),
      }),
    });
    expect(badDigestRes.status).toBe('uncertain');

    // SQLite trigger hard enforcement
    expect(() =>
      db.prepareCached(`UPDATE approvals SET state = 'approved' WHERE id = ?`).run(apThrow.approvalId),
    ).toThrow(/invalid approval state transition/i);
    expect(() =>
      db.prepareCached(`UPDATE approvals SET parameters_digest = ? WHERE id = ?`).run('9'.repeat(64), apOk.approvalId),
    ).toThrow(/approval intent is immutable/i);
  });

  it('rejects read-only witnesses on revokeGrant/cancelApprovalsForScope and atomically cascades revokeGrant', () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());

    const clockCtl = createMutableClock('2026-12-20T10:00:00.000Z');
    const vault = SecretsVault.generateEphemeral({ clock: clockCtl.clock });
    cleanups.push(() => vault.close());
    const kernel = new SecurityKernel({ db, vault, clock: clockCtl.clock });
    const ledger = new ApprovalLedger({ db, vault, clock: clockCtl.clock });
    const { owner, ses } = seedBaseUsersAndSession(db, toUtcIsoTimestamp(clockCtl.clock.now()));
    const actor = {
      userId: owner,
      role: 'admin' as const,
      status: 'active' as const,
      permissions: new Set([]),
      authSessionId: 'as_1',
      surface: 'http' as const,
    };

    const future = toUtcIsoTimestamp(new Date(clockCtl.nowMs() + 60_000));
    const gTarget = ledger.issueGrant({
      ownerUserId: owner,
      scopeKind: 'session',
      scopeId: ses,
      allowedTools: ['mcp.tool'],
      maxCalls: 5,
      expiresAt: future,
    });
    const gOther = ledger.issueGrant({
      ownerUserId: owner,
      scopeKind: 'session',
      scopeId: ses,
      allowedTools: ['mcp.tool'],
      maxCalls: 5,
      expiresAt: future,
    });

    // Regression: 'read' witnesses MUST NOT revoke grants or cancel approvals
    const readGrantWitness = kernel.authorizeResource(actor, { kind: 'grant', id: gTarget.grantId }, 'read');
    expect(() => ledger.revokeGrant(readGrantWitness)).toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }),
    );
    const readSessionWitness = kernel.authorizeResource(actor, { kind: 'session', id: ses }, 'read');
    expect(() => ledger.cancelApprovalsForScope(readSessionWitness)).toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }),
    );

    const op = { kind: 'mcp.call' as const, serverId: 's1', toolName: 'tool', registeredName: 'mcp.tool' };
    const mk = (key: string, grantId: GrantId | null) =>
      ledger.proposeApproval({
        ownerUserId: owner,
        sessionId: ses,
        grantId,
        operation: op,
        targetDescriptor: 'mcp.tool',
        sourceRuntime: 'durable',
        sourceKey: key,
        argumentsPayload: { key },
        expiresAt: future,
      });

    const apPending = mk('g1_pending', gTarget.grantId);
    const apApproved = mk('g1_approved', gTarget.grantId);
    const apDispatching = mk('g1_dispatching', gTarget.grantId);
    const apOtherGrant = mk('g2_pending', gOther.grantId);
    const apUnbound = mk('unbound_pending', null);

    for (const ap of [apApproved, apDispatching]) {
      const w = kernel.authorizeResource(actor, { kind: 'approval', id: ap.approvalId }, 'decide');
      ledger.decideApproval(w, { requestId: `r_${ap.approvalId}`, parametersDigest: ap.parametersDigest, decision: 'approve' });
    }
    expect(
      ledger.claimDispatch({
        approvalId: apDispatching.approvalId,
        sessionId: ses,
        parametersDigest: apDispatching.parametersDigest,
        fenceEpoch: parseFenceEpoch(0),
        dispatchOwner: 'w1',
      }),
    ).toBe('claimed');

    const grantWitness = kernel.authorizeResource(actor, { kind: 'grant', id: gTarget.grantId }, 'modify');
    const revoked = ledger.revokeGrant(grantWitness, { reason: 'revoked_by_owner' });
    expect(revoked.grant.revokedAt).not.toBeNull();
    expect(revoked.cancelledApprovals).toBe(2);
    expect(revoked.uncertainApprovals).toBe(1);

    expect(ledger.getApproval(apPending.approvalId, owner)?.state).toBe('cancelled');
    expect(ledger.getApproval(apApproved.approvalId, owner)?.state).toBe('cancelled');
    expect(ledger.getApproval(apDispatching.approvalId, owner)?.state).toBe('uncertain');
    expect(ledger.getApproval(apOtherGrant.approvalId, owner)?.state).toBe('pending');
    expect(ledger.getApproval(apUnbound.approvalId, owner)?.state).toBe('pending');
  });

  it('matches Reference Oracle across 500 fixed-seed fast-check stateful command sequences with zero drift', () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());

    const baseStartMs = Date.parse('2026-12-20T10:00:00.000Z');
    const clockCtl = createMutableClock('2026-12-20T10:00:00.000Z');
    const vault = SecretsVault.generateEphemeral({ clock: clockCtl.clock });
    cleanups.push(() => vault.close());
    const kernel = new SecurityKernel({ db, vault, clock: clockCtl.clock });
    const ledger = new ApprovalLedger({ db, vault, clock: clockCtl.clock });

    const { owner, ws } = seedBaseUsersAndSession(db, toUtcIsoTimestamp(new Date(baseStartMs)));
    const ownerActor = {
      userId: owner,
      role: 'admin' as const,
      status: 'active' as const,
      permissions: new Set([]),
      authSessionId: 'as_fc',
      surface: 'http' as const,
    };

    type OracleGrant = { id: GrantId; revoked: boolean; expiresAtMs: number; maxCalls: number; callsUsed: number };
    type OracleApproval = {
      id: ApprovalId;
      grantSlot: number | null;
      parametersDigest: Sha256Hex;
      fenceEpoch: number;
      expiresAtMs: number;
      state: ApprovalState;
      dispatchCount: number;
    };

    const TERMINAL_STATES = new Set<ApprovalState>(['denied', 'cancelled', 'completed', 'uncertain']);

    const commandArb = fc.oneof(
      fc.record({
        kind: fc.constant('propose' as const),
        slot: fc.integer({ min: 0, max: 3 }),
        grantChoice: fc.constantFrom<number | null>(null, 0, 1),
        ttlSec: fc.integer({ min: 10, max: 120 }),
        readOnlyHint: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('decide' as const),
        slot: fc.integer({ min: 0, max: 3 }),
        decision: fc.constantFrom<'approve' | 'deny'>('approve', 'deny'),
        wrongDigest: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('claim' as const),
        slot: fc.integer({ min: 0, max: 3 }),
        staleOffset: fc.constantFrom(0, -1, 1),
        wrongDigest: fc.boolean(),
      }),
      fc.record({ kind: fc.constant('complete' as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ kind: fc.constant('uncertain' as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ kind: fc.constant('revokeGrant' as const), grantSlot: fc.constantFrom(0, 1) }),
      fc.record({ kind: fc.constant('cancelScope' as const) }),
      fc.record({ kind: fc.constant('advanceClock' as const), deltaSec: fc.integer({ min: 1, max: 50 }) }),
      fc.record({ kind: fc.constant('bumpFence' as const) }),
      fc.record({ kind: fc.constant('pureRead' as const), slot: fc.integer({ min: 0, max: 3 }) }),
    );

    let runIdx = 0;
    fc.assert(
      fc.property(fc.array(commandArb, { minLength: 1, maxLength: 24 }), (commands) => {
        runIdx += 1;
        clockCtl.setMs(baseStartMs);
        const nowIso = toUtcIsoTimestamp(new Date(baseStartMs));
        const sesId: SessionId = parseSessionId(`ses_fc_${runIdx}`);
        db.prepareCached(
          `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, config_fingerprint, runtime_revision, fence_epoch, created_at, updated_at)
           VALUES (?, ?, ?, 'FC', 'durable', 'ready', ?, 1, 0, ?, ?)`,
        ).run(sesId, ws, owner, 'f'.repeat(64), nowIso, nowIso);

        let sessionEpoch = 0;
        const grants: [OracleGrant, OracleGrant] = [0, 1].map((gIdx) => {
          const expiresAtMs = baseStartMs + 90_000;
          const g = ledger.issueGrant({
            grantId: parseGrantId(`grt_fc_${runIdx}_${gIdx}`),
            ownerUserId: owner,
            scopeKind: 'session',
            scopeId: sesId,
            allowedTools: ['mcp.op'],
            maxCalls: 2,
            expiresAt: toUtcIsoTimestamp(new Date(expiresAtMs)),
          });
          return { id: g.grantId, revoked: false, expiresAtMs, maxCalls: 2, callsUsed: 0 };
        }) as [OracleGrant, OracleGrant];

        const oracleGrantValid = (g: OracleGrant): boolean =>
          !g.revoked && clockCtl.nowMs() < g.expiresAtMs && g.callsUsed < g.maxCalls;

        const approvals = new Map<number, OracleApproval>();
        let seq = 0;

        for (const cmd of commands) {
          seq += 1;
          switch (cmd.kind) {
            case 'propose': {
              if (approvals.has(cmd.slot)) break;
              const grantObj = cmd.grantChoice === null ? null : grants[cmd.grantChoice] ?? null;
              const expiresAtMs = clockCtl.nowMs() + cmd.ttlSec * 1000;
              const args = { runIdx, slot: cmd.slot };
              const op = { kind: 'mcp.call' as const, serverId: 's', toolName: 'op', registeredName: 'mcp.op' };
              if (grantObj !== null && !oracleGrantValid(grantObj)) {
                expect(() =>
                  ledger.proposeApproval({
                    approvalId: parseApprovalId(`apr_fc_${runIdx}_${cmd.slot}`),
                    ownerUserId: owner,
                    sessionId: sesId,
                    grantId: grantObj.id,
                    operation: op,
                    targetDescriptor: 'mcp.op',
                    sourceRuntime: 'durable',
                    sourceKey: `sk_${cmd.slot}`,
                    argumentsPayload: args,
                    expiresAt: toUtcIsoTimestamp(new Date(expiresAtMs)),
                    readOnlyHint: cmd.readOnlyHint,
                  }),
                ).toThrow(YiDotError);
              } else {
                const created = ledger.proposeApproval({
                  approvalId: parseApprovalId(`apr_fc_${runIdx}_${cmd.slot}`),
                  ownerUserId: owner,
                  sessionId: sesId,
                  grantId: grantObj?.id ?? null,
                  operation: op,
                  targetDescriptor: 'mcp.op',
                  sourceRuntime: 'durable',
                  sourceKey: `sk_${cmd.slot}`,
                  argumentsPayload: args,
                  expiresAt: toUtcIsoTimestamp(new Date(expiresAtMs)),
                  readOnlyHint: cmd.readOnlyHint,
                });
                expect(created.state).toBe('pending');
                approvals.set(cmd.slot, {
                  id: created.approvalId,
                  grantSlot: cmd.grantChoice,
                  parametersDigest: created.parametersDigest,
                  fenceEpoch: sessionEpoch,
                  expiresAtMs,
                  state: 'pending',
                  dispatchCount: 0,
                });
              }
              break;
            }
            case 'decide': {
              const ap = approvals.get(cmd.slot);
              if (ap === undefined) break;
              const witness = kernel.authorizeResource(ownerActor, { kind: 'approval', id: ap.id }, 'decide');
              const digest = cmd.wrongDigest ? Sha256HexSchema.parse('0'.repeat(64)) : ap.parametersDigest;
              const req = { requestId: `dec_${runIdx}_${seq}`, parametersDigest: digest, decision: cmd.decision };
              const boundGrant = ap.grantSlot !== null ? grants[ap.grantSlot] : undefined;
              if (cmd.wrongDigest) {
                expect(() => ledger.decideApproval(witness, req)).toThrowError(
                  expect.objectContaining({ code: 'APPROVAL_DIGEST_MISMATCH' }),
                );
              } else if ((ap.state === 'pending' || ap.state === 'approved') && clockCtl.nowMs() >= ap.expiresAtMs) {
                expect(() => ledger.decideApproval(witness, req)).toThrowError(
                  expect.objectContaining({ code: 'APPROVAL_EXPIRED' }),
                );
                ap.state = 'cancelled';
              } else if (
                ap.state === 'pending' &&
                cmd.decision === 'approve' &&
                boundGrant !== undefined &&
                !oracleGrantValid(boundGrant)
              ) {
                expect(() => ledger.decideApproval(witness, req)).toThrowError(
                  expect.objectContaining({ code: 'GRANT_INVALID' }),
                );
                ap.state = 'cancelled';
              } else if (cmd.decision === 'approve') {
                if (ap.state === 'pending' || ap.state === 'approved') {
                  const res = ledger.decideApproval(witness, req);
                  ap.state = 'approved';
                  expect(res.approval.state).toBe('approved');
                  // Verify immediate idempotent replay returns deduplicated: true
                  expect(ledger.decideApproval(witness, req).deduplicated).toBe(true);
                } else {
                  expect(() => ledger.decideApproval(witness, req)).toThrowError(
                    expect.objectContaining({ code: 'APPROVAL_TRANSITION_INVALID' }),
                  );
                }
              } else {
                if (ap.state === 'pending' || ap.state === 'approved' || ap.state === 'denied') {
                  const res = ledger.decideApproval(witness, req);
                  ap.state = 'denied';
                  expect(res.approval.state).toBe('denied');
                  expect(ledger.decideApproval(witness, req).deduplicated).toBe(true);
                } else {
                  expect(() => ledger.decideApproval(witness, req)).toThrowError(
                    expect.objectContaining({ code: 'APPROVAL_TRANSITION_INVALID' }),
                  );
                }
              }
              break;
            }
            case 'claim': {
              const ap = approvals.get(cmd.slot);
              if (ap === undefined) break;
              const reqEpoch = Math.max(0, sessionEpoch + cmd.staleOffset);
              const digest = cmd.wrongDigest ? Sha256HexSchema.parse('1'.repeat(64)) : ap.parametersDigest;
              const outcome = ledger.claimDispatch({
                approvalId: ap.id,
                sessionId: sesId,
                parametersDigest: digest,
                fenceEpoch: parseFenceEpoch(reqEpoch),
                dispatchOwner: `w_${seq}`,
              });
              const boundGrant = ap.grantSlot !== null ? grants[ap.grantSlot] : undefined;
              if (reqEpoch !== sessionEpoch) {
                expect(outcome).toBe('stale_fence');
              } else if (ap.state !== 'approved') {
                expect(outcome).toBe('not_approved');
              } else if (ap.fenceEpoch !== sessionEpoch) {
                expect(outcome).toBe('stale_fence');
              } else if (cmd.wrongDigest) {
                expect(outcome).toBe('not_approved');
              } else if (clockCtl.nowMs() >= ap.expiresAtMs) {
                expect(outcome).toBe('not_approved');
                ap.state = 'cancelled';
              } else if (boundGrant !== undefined && !oracleGrantValid(boundGrant)) {
                expect(outcome).toBe('not_approved');
                ap.state = 'cancelled';
              } else {
                expect(outcome).toBe('claimed');
                if (boundGrant !== undefined) boundGrant.callsUsed += 1;
                ap.state = 'dispatching';
                ap.dispatchCount += 1;
                expect(ap.dispatchCount).toBeLessThanOrEqual(1);
              }
              break;
            }
            case 'complete': {
              const ap = approvals.get(cmd.slot);
              if (ap === undefined) break;
              const resDigest = computeSha256Hex(`res_${seq}`);
              if (ap.state === 'dispatching') {
                ledger.completeDispatch({ approvalId: ap.id, resultCiphertext: 'v1:k1:a:b:c', resultDigest: resDigest });
                ap.state = 'completed';
              } else {
                expect(() =>
                  ledger.completeDispatch({ approvalId: ap.id, resultCiphertext: 'v1:k1:a:b:c', resultDigest: resDigest }),
                ).toThrowError(expect.objectContaining({ code: 'APPROVAL_TRANSITION_INVALID' }));
              }
              break;
            }
            case 'uncertain': {
              const ap = approvals.get(cmd.slot);
              if (ap === undefined) break;
              if (ap.state === 'dispatching' || ap.state === 'uncertain') {
                ledger.markUncertain({ approvalId: ap.id, reason: 'fault' });
                ap.state = 'uncertain';
              } else {
                expect(() => ledger.markUncertain({ approvalId: ap.id, reason: 'fault' })).toThrowError(
                  expect.objectContaining({ code: 'APPROVAL_TRANSITION_INVALID' }),
                );
              }
              break;
            }
            case 'revokeGrant': {
              const g = grants[cmd.grantSlot];
              if (g === undefined) break;
              const gw = kernel.authorizeResource(ownerActor, { kind: 'grant', id: g.id }, 'modify');
              ledger.revokeGrant(gw, { reason: 'fc_revoke' });
              g.revoked = true;
              for (const ap of approvals.values()) {
                if (ap.grantSlot !== cmd.grantSlot) continue;
                if (ap.state === 'pending' || ap.state === 'approved') ap.state = 'cancelled';
                else if (ap.state === 'dispatching') ap.state = 'uncertain';
              }
              break;
            }
            case 'cancelScope': {
              const sw = kernel.authorizeStopOnly(ownerActor, sesId);
              ledger.cancelApprovalsForScope(sw, { reason: 'fc_stop' });
              for (const ap of approvals.values()) {
                if (ap.state === 'pending' || ap.state === 'approved') ap.state = 'cancelled';
                else if (ap.state === 'dispatching') ap.state = 'uncertain';
              }
              break;
            }
            case 'advanceClock': {
              clockCtl.advanceMs(cmd.deltaSec * 1000);
              break;
            }
            case 'bumpFence': {
              sessionEpoch += 1;
              db.prepareCached('UPDATE sessions SET fence_epoch = ? WHERE id = ?').run(sessionEpoch, sesId);
              break;
            }
            case 'pureRead': {
              const before = getTotalChanges(db);
              const ap = approvals.get(cmd.slot);
              if (ap !== undefined) {
                expect(ledger.getApproval(ap.id, owner)?.state).toBe(ap.state);
              }
              expect(ledger.listSessionApprovals(sesId, owner)).toHaveLength(approvals.size);
              expect(getTotalChanges(db)).toBe(before);
              break;
            }
          }

          for (const ap of approvals.values()) {
            const actual = ledger.getApproval(ap.id, owner);
            expect(actual?.state).toBe(ap.state);
            expect(ap.dispatchCount).toBeLessThanOrEqual(1);
            if (TERMINAL_STATES.has(ap.state)) {
              expect(actual?.settledAt).not.toBeNull();
            }
          }
        }
      }),
      { seed: 20261220, numRuns: 500 },
    );
  });
});
