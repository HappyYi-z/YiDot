import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type Harness,
  type Storage,
} from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import {
  DurableTaskTokenSchema,
  QueueDigestSchema,
  YiDotError,
  type DurableTaskToken,
  type FenceEpoch,
  type QueueDigest,
  type RuntimeEvent,
  type SessionId,
  type SessionRuntimeState,
} from '@yidot/protocol';
import { DURABLE_PROVIDER_ID, encodeDurableModelId } from './durable-model-adapter.js';
import {
  awaitDurableSubmission,
  readDurableSubmissionAnswer,
  resolveNativeTaskId,
} from './durable-submission.js';
import {
  persistSessionBlocked,
  runPreActivationGate,
  type ReconcileHook,
} from './session-verifier.js';
import {
  SessionDbRowSchema,
  type ActivatedDurableSession,
  type BlockedDurableSession,
  type DurableBlockReason,
  type DurableInputSubmission,
  type DurableOwnershipLease,
  type DurableSessionSnapshot,
  type DurableVerificationContext,
  type InputAdmissionResult,
  type QueueControlReceipt,
  type QueueControlRequest,
  type SessionActivationOutcome,
  type StopOnlyDurableSession,
  type StopOnlyResult,
  type UnverifiedDurableSession,
} from './types.js';

export type { ReconcileHook };

export interface ActivatedSessionHooks {
  submitInput(input: {
    readonly mainDb: DatabaseContext;
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
    readonly submission: DurableInputSubmission;
  }): Promise<InputAdmissionResult>;
  applyQueueControl(input: {
    readonly mainDb: DatabaseContext;
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
    readonly request: QueueControlRequest;
  }): Promise<QueueControlReceipt>;
  watchEvents(input: {
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly sessionId: SessionId;
    readonly listener: (event: RuntimeEvent) => void;
  }): () => void;
}

export interface HandleInternalContext {
  readonly mainDb: DatabaseContext;
  readonly harness: Harness;
  readonly storage: Pick<Storage, 'submissionByRequest' | 'scanSubmissions' | 'entry'>;
  readonly lease: DurableOwnershipLease;
  readonly reconcileHook?: ReconcileHook;
  readonly activatedHooks?: ActivatedSessionHooks;
  readonly onClose: () => Promise<void>;
  readonly onTouch: () => void;
}

export async function computeQueueDigest(harness: Harness): Promise<QueueDigest> {
  const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  const items = inbox?.items ?? [];
  const canonical = JSON.stringify(
    items.map((item) =>
      item.mode === 'write'
        ? { id: item.id, mode: item.mode }
        : { id: item.id, mode: item.mode, content: item.content },
    ),
  );
  return QueueDigestSchema.parse(
    crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'),
  );
}

async function readSnapshot(
  mainDb: DatabaseContext,
  harness: Harness,
  sessionId: SessionId,
  fenceEpoch: FenceEpoch,
): Promise<DurableSessionSnapshot> {
  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  const queueDigest = await computeQueueDigest(harness);
  const rawRow: unknown = mainDb
    .prepareCached(
      `SELECT id, workspace_id, owner_user_id, engine_kind, runtime_state,
              config_fingerprint, fence_epoch, origin_kind, origin_id
       FROM sessions WHERE id = ?`,
    )
    .get(sessionId);
  const parsedRow = SessionDbRowSchema.parse(rawRow);
  const runtimeState: SessionRuntimeState = parsedRow.runtime_state;
  const liveTaskIds: DurableTaskToken[] = inspection.tasks.map((t) =>
    DurableTaskTokenSchema.parse(t.record.id),
  );
  return {
    sessionId,
    scheduling: inspection.scheduling,
    fenceEpoch,
    runtimeState,
    liveTaskIds,
    pendingSubmissionCount: inspection.submissions.length,
    queueDigest,
  };
}

export function createBlockedSession(
  sessionId: SessionId,
  reason: DurableBlockReason,
  onClose: () => Promise<void>,
): BlockedDurableSession {
  let closed = false;
  return {
    phase: 'blocked',
    sessionId,
    reason,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await onClose();
    },
  };
}

export function createUnverifiedSession(ctx: HandleInternalContext): UnverifiedDurableSession {
  let consumed = false;
  const { mainDb, harness, storage, lease } = ctx;

  function assertNotConsumed(): void {
    if (consumed) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        `Unverified session handle for ${lease.sessionId} has already been consumed`,
        409,
      );
    }
    lease.assertLive();
  }

  return {
    phase: 'unverified',
    sessionId: lease.sessionId,
    fenceEpoch: lease.fenceEpoch,

    async inspect(): Promise<DurableSessionSnapshot> {
      assertNotConsumed();
      ctx.onTouch();
      return readSnapshot(mainDb, harness, lease.sessionId, lease.fenceEpoch);
    },

    async verifyAndActivate(
      verification: DurableVerificationContext,
    ): Promise<SessionActivationOutcome> {
      assertNotConsumed();
      consumed = true;
      ctx.onTouch();

      let decision;
      try {
        decision = await runPreActivationGate({
          mainDb,
          harness,
          storage,
          lease,
          verification,
          ...(ctx.reconcileHook !== undefined ? { reconcileHook: ctx.reconcileHook } : {}),
        });
      } catch (err) {
        await ctx.onClose();
        throw err;
      }

      if (!decision.ok) {
        if (decision.persistBlocked) {
          persistSessionBlocked(mainDb, lease.sessionId);
        }
        await ctx.onClose();
        return {
          kind: 'blocked',
          reason: decision.reason,
          session: createBlockedSession(lease.sessionId, decision.reason, () => Promise.resolve()),
        };
      }

      const conversation = await harness.root(BACKGROUND_CONTEXT);
      harness.resume();
      return { kind: 'activated', session: createActivatedSession(ctx, conversation) };
    },

    async close(): Promise<void> {
      if (consumed) return;
      consumed = true;
      await ctx.onClose();
    },
  };
}

function createActivatedSession(
  ctx: HandleInternalContext,
  conversation: Conversation,
): ActivatedDurableSession {
  const { mainDb, harness, lease, activatedHooks } = ctx;
  let closed = false;

  function assertActive(): void {
    if (closed) {
      throw new YiDotError(
        'DURABLE_SESSION_BLOCKED',
        `Activated session ${lease.sessionId} is closed`,
        409,
      );
    }
    lease.assertLive();
    ctx.onTouch();
  }

  return {
    phase: 'activated',
    sessionId: lease.sessionId,
    fenceEpoch: lease.fenceEpoch,

    async inspect(): Promise<DurableSessionSnapshot> {
      assertActive();
      return readSnapshot(mainDb, harness, lease.sessionId, lease.fenceEpoch);
    },

    async configureAgent(config): Promise<void> {
      assertActive();
      await conversation.configure(
        {
          model: {
            provider: DURABLE_PROVIDER_ID,
            modelId: encodeDurableModelId(lease.sessionId, config.providerId, config.modelId),
          },
          instructions: config.instructions,
        },
        BACKGROUND_CONTEXT,
      );
    },

    async submitInput(submission: DurableInputSubmission): Promise<InputAdmissionResult> {
      assertActive();
      if (activatedHooks === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'InputLedger hook is not configured', 500);
      }
      return activatedHooks.submitInput({
        mainDb,
        harness,
        conversation,
        sessionId: lease.sessionId,
        fenceEpoch: lease.fenceEpoch,
        submission,
      });
    },

    async awaitSubmission(submissionId: number) {
      assertActive();
      return awaitDurableSubmission(harness, ctx.storage, submissionId);
    },

    async readSubmissionAnswer(submissionId: number) {
      assertActive();
      return readDurableSubmissionAnswer(harness, ctx.storage, submissionId);
    },

    async applyQueueControl(request: QueueControlRequest): Promise<QueueControlReceipt> {
      assertActive();
      if (activatedHooks === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'QueueControl hook is not configured', 500);
      }
      return activatedHooks.applyQueueControl({
        mainDb,
        harness,
        conversation,
        sessionId: lease.sessionId,
        fenceEpoch: lease.fenceEpoch,
        request,
      });
    },

    async abortTask(taskId: DurableTaskToken): Promise<'marked' | 'terminal' | 'not_found'> {
      assertActive();
      const targetId = await resolveNativeTaskId(harness, taskId);
      if (targetId === undefined) return 'not_found';
      return harness.abortTask(targetId, BACKGROUND_CONTEXT);
    },

    async abortConversation(options?: { readonly includeBackground?: boolean }): Promise<void> {
      assertActive();
      await conversation.abort(BACKGROUND_CONTEXT, {
        background: options?.includeBackground ?? false,
      });
    },

    watchEvents(listener: (event: RuntimeEvent) => void): () => void {
      assertActive();
      if (activatedHooks === undefined) return () => {};
      return activatedHooks.watchEvents({
        harness,
        conversation,
        sessionId: lease.sessionId,
        listener,
      });
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await ctx.onClose();
    },
  };
}

export function createStopOnlySession(ctx: {
  readonly harness: Harness;
  readonly lease: DurableOwnershipLease;
  readonly onClose: () => Promise<void>;
}): StopOnlyDurableSession {
  let consumed = false;
  const { harness, lease } = ctx;

  return {
    phase: 'stop_only',
    sessionId: lease.sessionId,
    fenceEpoch: lease.fenceEpoch,

    async abortAllAndClose(): Promise<StopOnlyResult> {
      if (consumed) {
        throw new YiDotError(
          'VALIDATION_FAILED',
          `StopOnly session ${lease.sessionId} has already executed`,
          409,
        );
      }
      consumed = true;
      lease.assertLive();
      let withdrawnWrites = 0;
      try {
        const inspection = await harness.inspect(BACKGROUND_CONTEXT);
        for (const sub of inspection.submissions) {
          if (sub.type === 'write' && sub.status === 'queued') {
            const outcome = await harness.abortSubmission(
              sub.id,
              BACKGROUND_CONTEXT,
              ROOT_CONVERSATION_ID,
            );
            if (outcome === 'aborted') {
              withdrawnWrites += 1;
            }
          }
        }
        const rootConv = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
        if (rootConv !== undefined) {
          await rootConv.abort(BACKGROUND_CONTEXT, { background: true });
        }
        return { sessionId: lease.sessionId, aborted: true, withdrawnWrites };
      } finally {
        await ctx.onClose();
      }
    },
  };
}
