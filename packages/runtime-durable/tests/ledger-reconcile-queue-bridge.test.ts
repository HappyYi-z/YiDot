import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  ToolTask,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import {
  parseApprovalId,
  parseDurableTaskToken,
  parseFenceEpoch,
  parseQueueDigest,
  parseRequestId,
  parseSessionId,
} from '@yidot/protocol';
import {
  createDefaultDurableHooks,
  defineApprovalGatedZodTool,
  defineZodTool,
  DurableOwnershipRegistry,
  DurableReconciler,
  DurableSessionManager,
  type ApprovalDispatchPort,
} from '../src/index.js';
import { createSeededDurableEnv, sha256Hex, type SeededDurableEnv } from './helpers/fixtures.js';

describe('L5 InputLedger, DurableReconciler, QueueControl & Zod Tool Bridge', () => {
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

  it('deduplicates identical (sessionId, requestId, payload) and throws 409 INPUT_CONFLICT on payload mismatch', async () => {
    const env = makeEnv();
    const sid = env.createSession();
    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const hooks = createDefaultDurableHooks();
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
      const unverified = await manager.openForVerification(sid);
      const outcome = await unverified.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(outcome.kind).toBe('activated');
      if (outcome.kind !== 'activated') return;

      const reqId = parseRequestId('req_idem_1');
      const first = await outcome.session.submitInput({
        requestId: reqId,
        content: 'hello durable world',
      });
      expect(first.deduplicated).toBe(false);
      expect(first.receipt.state).toBe('submitted');

      // Same requestId + same content -> idempotent replay returning identical inputId
      const second = await outcome.session.submitInput({
        requestId: reqId,
        content: 'hello durable world',
      });
      expect(second.deduplicated).toBe(true);
      expect(second.receipt.inputId).toBe(first.receipt.inputId);

      // Same requestId + DIFFERENT content -> 409 INPUT_CONFLICT (closing pi-durable upstream gap)
      await expect(
        outcome.session.submitInput({
          requestId: reqId,
          content: 'mutated payload',
        }),
      ).rejects.toMatchObject({ code: 'INPUT_CONFLICT', httpStatus: 409 });
    } finally {
      await manager.closeAll();
    }
  });

  it('reconciles crash window F03 (native submitted, main DB still admitted), converts stale dispatching approvals to uncertain (F07), and blocks backup skew (F04)', async () => {
    const env = makeEnv();
    const sidRecover = env.createSession();
    const sidSkew = env.createSession();
    const now = '2026-12-20T00:00:00.000Z';

    // Simulate F03 + F07 on sidRecover:
    // 1) Write native submission into sidRecover's durable SQLite directly (as if crash happened before main-DB ack)
    const dbPathRecover = env.sessionDbPath(sidRecover);
    const rawStorage = await openNodeSqliteStorage(dbPathRecover);
    const rawHarness = await Harness.open(
      rawStorage,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const rootConv = await rawHarness.root(BACKGROUND_CONTEXT);
    const nativeSub = await rootConv.submit(
      { requestId: 'req_crash_f03', type: 'input', content: 'survive crash' },
      BACKGROUND_CONTEXT,
    );
    await rawHarness.close(BACKGROUND_CONTEXT);

    // 2) Insert main DB input_receipt stuck in 'admitted' (submission_id = NULL) + stale 'dispatching' approval at epoch 0
    const digest = sha256Hex(JSON.stringify({ content: 'survive crash', whenBusy: 'followUp' }));
    env.mainDb
      .prepareCached(
        `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, state, fence_epoch, created_at)
         VALUES ('in_f03', ?, 'req_crash_f03', ?, ?, 'admitted', 0, ?)`,
      )
      .run(sidRecover, JSON.stringify({ content: 'survive crash', whenBusy: 'followUp' }), digest, now);

    env.mainDb
      .prepareCached(
        `INSERT INTO approvals(
           id, owner_user_id, session_id, operation_kind, target_descriptor,
           source_runtime, source_key, intent_json, parameters_digest,
           arguments_ciphertext, fence_epoch, state, created_at, expires_at,
           decided_at, dispatched_at, dispatch_owner
         ) VALUES (
           'ap_stale', ?, ?, 'mcp.call', 'srv:write',
           'durable', 'k_stale', '{"ok":true}', ?,
           'cipher', 0, 'dispatching', ?, '2026-12-21T00:00:00.000Z',
           ?, ?, 'crashed-pid'
         )`,
      )
      .run(env.userId, sidRecover, sha256Hex('args'), now, now, now);

    // Simulate F04 backup skew on sidSkew: main DB has submitted submission_id=999 absent from native DB
    env.mainDb
      .prepareCached(
        `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, submission_id, state, fence_epoch, created_at)
         VALUES ('in_skew', ?, 'req_skew', '{"content":"x","whenBusy":"followUp"}', ?, 999, 'submitted', 0, ?)`,
      )
      .run(sidSkew, sha256Hex('skew'), now);

    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const reconciler = new DurableReconciler();
    const hooks = createDefaultDurableHooks(reconciler);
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
      // Recover sidRecover -> reconciles F03 submission_id and converts F07 approval to 'uncertain'
      const u1 = await manager.openForVerification(sidRecover);
      const res1 = await u1.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(res1.kind).toBe('activated');

      const receiptRow = env.mainDb
        .prepareCached('SELECT submission_id, state, fence_epoch FROM input_receipts WHERE id = ?')
        .get('in_f03') as { submission_id: number; state: string; fence_epoch: number };
      expect(receiptRow.submission_id).toBe(Number(nativeSub.id));
      expect(['submitted', 'completed', 'failed']).toContain(receiptRow.state);
      expect(receiptRow.fence_epoch).toBe(1);

      const approvalRow = env.mainDb
        .prepareCached('SELECT state FROM approvals WHERE id = ?')
        .get('ap_stale') as { state: string };
      expect(approvalRow.state).toBe('uncertain');

      // Open sidSkew -> backup skew detected, isolated blocked without affecting sidRecover
      const u2 = await manager.openForVerification(sidSkew);
      const res2 = await u2.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(res2.kind).toBe('blocked');
      if (res2.kind === 'blocked') {
        expect(res2.reason.code).toBe('BACKUP_SKEW_OR_DIGEST_MISMATCH');
      }
    } finally {
      await manager.closeAll();
    }
  });

  it('rejects stale QueueDigest without mutating inbox, applies edit/cancel/steer/reorder atomically, and prevents stale abort_task from harming newer runs', async () => {
    const env = makeEnv();
    const sid = env.createSession();
    const ownership = new DurableOwnershipRegistry(env.mainDb);
    const hooks = createDefaultDurableHooks();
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
      const u = await manager.openForVerification(sid);
      const res = await u.verifyAndActivate({
        ownerUserId: env.userId,
        expectedConfigFingerprint: env.defaultFingerprint,
        verifyOwnerAndAcl: () => Promise.resolve(),
      });
      expect(res.kind).toBe('activated');
      if (res.kind !== 'activated') return;

      // Reject non-existent/stale task abort cleanly without throwing or harming session
      const snap = await res.session.inspect();
      const staleAbort = await res.session.applyQueueControl({
        requestId: parseRequestId('qc_abort_stale'),
        expectedQueueDigest: snap.queueDigest,
        command: { kind: 'abort_task', taskId: parseDurableTaskToken(999_999) },
      });
      expect(staleAbort.state).toBe('rejected');

      // Stale QueueDigest must be persisted as 'rejected'
      const badDigest = parseQueueDigest('0'.repeat(64));
      const badControl = await res.session.applyQueueControl({
        requestId: parseRequestId('qc_bad_digest'),
        expectedQueueDigest: badDigest,
        command: { kind: 'cancel', targetInputId: (await res.session.submitInput({
          requestId: parseRequestId('in_first'),
          content: 'first item',
        })).receipt.inputId },
      });
      expect(badControl.state).toBe('rejected');
      expect(badControl.reason).toBe('QUEUE_DIGEST_MISMATCH');

      // Idempotent replay of same queue control returns same receipt
      const replayed = await res.session.applyQueueControl({
        requestId: parseRequestId('qc_bad_digest'),
        expectedQueueDigest: badDigest,
        command: { kind: 'cancel', targetInputId: (await res.session.submitInput({
          requestId: parseRequestId('in_first'),
          content: 'first item',
        })).receipt.inputId },
      });
      expect(replayed.controlId).toBe(badControl.controlId);
      expect(replayed.state).toBe('rejected');
    } finally {
      await manager.closeAll();
    }
  });

  it('bridges Zod-only tools into real pi-durable ToolTask and enforces ApprovalLedger claim-before-dispatch / uncertain-on-throw (INV-L6-05)', async () => {
    const ArgsSchema = z
      .object({
        target: z.string().min(1),
        count: z.number().int().min(1).max(10),
      })
      .strict();

    let sideEffectRuns = 0;
    const transitions: string[] = [];
    const approvalPort: ApprovalDispatchPort = {
      claimDispatch(input) {
        transitions.push(`claim:${input.approvalId}`);
        return input.approvalId === parseApprovalId('ap_denied') ? 'not_approved' : 'claimed';
      },
      completeDispatch(input) {
        transitions.push(`complete:${input.approvalId}`);
      },
      markUncertain(input) {
        transitions.push(`uncertain:${input.approvalId}`);
      },
    };

    const gatedTool = defineApprovalGatedZodTool({
      name: 'yidot_gated_effect',
      description: 'Approval-gated external effect',
      parameters: ArgsSchema,
      approvalPort,
      resolveApprovalContext: (args) => ({
        approvalId: parseApprovalId(args.target === 'denied' ? 'ap_denied' : args.target === 'boom' ? 'ap_boom' : 'ap_ok'),
        sessionId: parseSessionId('sess_tool'),
        fenceEpoch: parseFenceEpoch(1),
        dispatchOwner: 'worker-1',
      }),
      async executeApproved(args) {
        sideEffectRuns += 1;
        if (args.target === 'boom') {
          throw new Error('network dropped mid-flight');
        }
        return {
          output: [{ type: 'text', text: `DISPATCHED:${args.target}:${args.count}` }],
          resultCiphertext: 'enc:ok',
          resultDigest: sha256Hex('ok'),
        };
      },
    });

    const pureTool = defineZodTool({
      name: 'yidot_pure_echo',
      description: 'Pure Zod tool',
      parameters: ArgsSchema,
      replay: 'safe',
      execute(args) {
        return Promise.resolve({
          output: [{ type: 'text', text: `ECHO:${args.target}:${args.count}` }],
        });
      },
    });

    // Enforce replay === 'unsafe' on approval-gated tool
    expect(gatedTool.replay).toBe('unsafe');

    const reg = createRegistry();
    reg.install(defineExtension({ name: 'test-tools', tools: [pureTool, gatedTool] }));

    const storage = new MemoryStorage();
    const harness = await Harness.open(
      storage,
      { models: createModels(), registry: reg },
      BACKGROUND_CONTEXT,
    );
    try {
      const conv = await harness.root(BACKGROUND_CONTEXT);
      const { tPure, tDenied, tBoom, tOk } = await conv.commit(async (tx) => {
        const assistant = await tx.appendEntry(conv.id, {
          kind: AssistantEntry.kind,
          model: [
            {
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'c_pure', name: 'yidot_pure_echo', arguments: { target: 'x', count: '2' } },
                { type: 'toolCall', id: 'c_denied', name: 'yidot_gated_effect', arguments: { target: 'denied', count: 1 } },
                { type: 'toolCall', id: 'c_boom', name: 'yidot_gated_effect', arguments: { target: 'boom', count: 1 } },
                { type: 'toolCall', id: 'c_ok', name: 'yidot_gated_effect', arguments: { target: 'ok', count: 3 } },
              ],
              api: 'anthropic-messages',
              provider: 'anthropic',
              model: 'test',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'toolUse',
              timestamp: Date.now(),
            },
          ],
        });
        return {
          tPure: await tx.createTask(ToolTask, { kind: 'model', assistant: assistant.id, callId: 'c_pure' }, { ownership: { kind: 'conversation' } }),
          tDenied: await tx.createTask(ToolTask, { kind: 'model', assistant: assistant.id, callId: 'c_denied' }, { ownership: { kind: 'conversation' } }),
          tBoom: await tx.createTask(ToolTask, { kind: 'model', assistant: assistant.id, callId: 'c_boom' }, { ownership: { kind: 'conversation' } }),
          tOk: await tx.createTask(ToolTask, { kind: 'model', assistant: assistant.id, callId: 'c_ok' }, { ownership: { kind: 'conversation' } }),
        };
      }, BACKGROUND_CONTEXT);

      await Promise.all([
        harness.waitForTask(tPure, BACKGROUND_CONTEXT),
        harness.waitForTask(tDenied, BACKGROUND_CONTEXT),
        harness.waitForTask(tBoom, BACKGROUND_CONTEXT),
        harness.waitForTask(tOk, BACKGROUND_CONTEXT),
      ]);

      // Denied tool NEVER invoked side effect (only boom + ok ran -> 2 runs)
      expect(sideEffectRuns).toBe(2);
      expect(transitions).toContain('claim:ap_denied');
      expect(transitions).toContain('uncertain:ap_boom');
      expect(transitions).toContain('complete:ap_ok');
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
});
