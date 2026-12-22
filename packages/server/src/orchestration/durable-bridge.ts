import crypto from 'node:crypto';
import type { AuthPrincipal, DatabaseContext, SecurityKernel, UsageStore } from '@yidot/core';
import {
  YiDotError,
  parseRequestId,
  parseRunId,
  type ProviderId,
  type RuntimeEvent,
  type SessionId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import type {
  ActivatedDurableSession,
  DurableModelDelegate,
  DurableSessionManager,
  DurableSessionSnapshot,
  MeteredModelTransport,
  QueueControlReceipt,
  QueueControlRequest,
} from '@yidot/runtime-durable';
import type { ProviderRegistry } from '../providers/provider-client.js';
import { loadSessionJoinRow } from './turn-snapshot.js';

export interface DurableBridgeSubmitInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly instructions: string;
  readonly requestId: string;
  readonly content: string;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
  readonly onEvent?: (event: RuntimeEvent) => void;
}

export type DurableTurnOutcome =
  | {
      readonly kind: 'completed';
      readonly receiptId: string;
      readonly replyText: string;
      readonly answerEntryId: string;
    }
  | {
      readonly kind: 'aborted';
      readonly receiptId: string;
      readonly reason: string;
      readonly detail: string;
    }
  | {
      readonly kind: 'failed';
      readonly receiptId: string;
      readonly reason: string;
      readonly detail: string;
    }
  | {
      readonly kind: 'replayed_completed';
      readonly receiptId: string;
      readonly answerMessageId: string | null;
      readonly recoveredReplyText?: string;
    }
  | {
      readonly kind: 'replayed_failed';
      readonly receiptId: string;
      readonly code: string;
      readonly message: string;
    };

export interface DurableBridgeQueueControlInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
  readonly request: QueueControlRequest;
}

/**
 * Coordinates per-session ActivatedDurableSession handles over L5 DurableSessionManager.
 * Enforces verify-before-activate (INV-L5-02), real Harness execution with event projection,
 * StopOnly teardown (INV-L6-08), and deterministic cleanup of all open handles on shutdown.
 */
export class DurableTurnBridge {
  private readonly manager: DurableSessionManager;
  private readonly activeSessions = new Map<SessionId, ActivatedDurableSession>();
  private readonly lastSnapshots = new Map<SessionId, DurableSessionSnapshot>();

  constructor(manager: DurableSessionManager) {
    this.manager = manager;
  }

  getCachedSnapshot(sessionId: SessionId): DurableSessionSnapshot | null {
    return this.lastSnapshots.get(sessionId) ?? null;
  }

  async executeTurn(input: DurableBridgeSubmitInput): Promise<DurableTurnOutcome> {
    const session = await this.ensureActivated(input);
    const stopWatch = input.onEvent !== undefined ? session.watchEvents(input.onEvent) : () => {};
    try {
      await session.configureAgent({
        providerId: input.providerId,
        modelId: input.modelId,
        instructions: input.instructions,
      });
      const admitted = await session.submitInput({
        requestId: parseRequestId(input.requestId),
        content: input.content,
      });
      const receipt = admitted.receipt;
      if (admitted.deduplicated) {
        switch (receipt.state) {
          case 'completed': {
            if (receipt.answerMessageId !== null) {
              return {
                kind: 'replayed_completed',
                receiptId: receipt.inputId,
                answerMessageId: receipt.answerMessageId,
              };
            }
            const recovered = await session.readSubmissionAnswer(receipt.submissionId);
            if (recovered.status === 'completed') {
              return {
                kind: 'replayed_completed',
                receiptId: receipt.inputId,
                answerMessageId: null,
                recoveredReplyText: recovered.replyText,
              };
            }
            return {
              kind: 'replayed_failed',
              receiptId: receipt.inputId,
              code: recovered.reason,
              message: recovered.detail,
            };
          }
          case 'failed':
            return {
              kind: 'replayed_failed',
              receiptId: receipt.inputId,
              code: receipt.failureCode,
              message: receipt.failureMessage,
            };
          case 'submitted': {
            const settled = await session.awaitSubmission(receipt.submissionId);
            await this.refreshSnapshotSafe(input.sessionId, session);
            return this.mapSettlement(receipt.inputId, settled);
          }
          case 'admitted':
            return {
              kind: 'failed',
              receiptId: receipt.inputId,
              reason: 'admitted_incomplete',
              detail: 'Input receipt was admitted without a durable submission',
            };
        }
      }
      if (receipt.state === 'failed') {
        await this.refreshSnapshotSafe(input.sessionId, session);
        return {
          kind: 'failed',
          receiptId: receipt.inputId,
          reason: receipt.failureCode,
          detail: receipt.failureMessage,
        };
      }
      if (receipt.state === 'admitted') {
        throw new YiDotError('INTERNAL_ERROR', 'Durable submission missing after submitInput', 500);
      }
      const settled = await session.awaitSubmission(receipt.submissionId);
      await this.refreshSnapshotSafe(input.sessionId, session);
      return this.mapSettlement(receipt.inputId, settled);
    } finally {
      stopWatch();
    }
  }

  async evictSessions(sessionIds: readonly SessionId[]): Promise<void> {
    for (const sid of sessionIds) {
      this.activeSessions.delete(sid);
      this.lastSnapshots.delete(sid);
      await this.manager.closeSession(sid);
    }
  }

  async destroySession(sessionId: SessionId): Promise<void> {
    this.activeSessions.delete(sessionId);
    this.lastSnapshots.delete(sessionId);
    await this.manager.destroySession(sessionId);
  }

  async applyQueueControl(input: DurableBridgeQueueControlInput): Promise<QueueControlReceipt> {
    const session = await this.ensureActivated(input);
    const receipt = await session.applyQueueControl(input.request);
    await this.refreshSnapshotSafe(input.sessionId, session);
    return receipt;
  }

  async stopSession(sessionId: SessionId): Promise<void> {
    const active = this.activeSessions.get(sessionId);
    this.activeSessions.delete(sessionId);
    this.lastSnapshots.delete(sessionId);
    if (active !== undefined) {
      try {
        await active.abortConversation({ includeBackground: true });
      } catch {
        // Proceed to StopOnly teardown even if active abort already raced with close.
      }
    }
    const stopOnly = await this.manager.openStopOnly(sessionId);
    await stopOnly.abortAllAndClose();
  }

  async closeAll(): Promise<void> {
    this.activeSessions.clear();
    this.lastSnapshots.clear();
    await this.manager.closeAll();
  }

  private mapSettlement(
    receiptId: string,
    settled: Awaited<ReturnType<ActivatedDurableSession['awaitSubmission']>>,
  ): DurableTurnOutcome {
    switch (settled.status) {
      case 'completed':
        return { kind: 'completed', receiptId, replyText: settled.replyText, answerEntryId: settled.answerEntryId };
      case 'aborted':
        return { kind: 'aborted', receiptId, reason: settled.reason, detail: settled.detail };
      case 'failed':
        return { kind: 'failed', receiptId, reason: settled.reason, detail: settled.detail };
    }
  }

  private async refreshSnapshotSafe(sessionId: SessionId, session: ActivatedDurableSession): Promise<void> {
    try {
      const snap = await session.inspect();
      this.lastSnapshots.set(sessionId, snap);
    } catch {
      // Session may have been concurrently closed/stopped during teardown.
    }
  }

  private async ensureActivated(input: {
    readonly sessionId: SessionId;
    readonly ownerUserId: UserId;
    readonly expectedConfigFingerprint: Sha256Hex;
    readonly verifyOwnerAndAcl: () => Promise<void>;
  }): Promise<ActivatedDurableSession> {
    let session = this.activeSessions.get(input.sessionId);
    if (session === undefined) {
      const unverified = await this.manager.openForVerification(input.sessionId);
      const outcome = await unverified.verifyAndActivate({
        ownerUserId: input.ownerUserId,
        expectedConfigFingerprint: input.expectedConfigFingerprint,
        verifyOwnerAndAcl: input.verifyOwnerAndAcl,
      });
      if (outcome.kind === 'blocked') {
        await outcome.session.close();
        throw new YiDotError(
          'DURABLE_SESSION_BLOCKED',
          `Durable session ${input.sessionId} blocked: ${outcome.reason.code}`,
          409,
          { sessionId: input.sessionId, reason: outcome.reason.code },
        );
      }
      session = outcome.session;
      this.activeSessions.set(input.sessionId, session);
    }
    return session;
  }
}

export function createDurableModelDelegate(deps: {
  readonly db: DatabaseContext;
  readonly security: SecurityKernel;
  readonly transport: MeteredModelTransport;
  readonly providers: ProviderRegistry;
  readonly usage: UsageStore;
  readonly loadOwnerPrincipal: (userId: UserId) => AuthPrincipal | null;
}): DurableModelDelegate {
  return {
    invoke: async (input) => {
      const row = loadSessionJoinRow(deps.db, input.sessionId);
      const ownerActor = deps.loadOwnerPrincipal(row.owner_user_id);
      if (ownerActor === null) {
        throw new YiDotError('UNAUTHORIZED', 'Session owner account is not active', 401);
      }
      const runId = parseRunId(`drun_${crypto.randomUUID()}`);
      const dispatched = await deps.transport.dispatch({
        sessionId: input.sessionId,
        runId,
        providerId: input.providerId,
        modelId: input.modelId,
        enqueuedAtMs: Date.now(),
        parentSignal: input.signal,
        authorizeDispatch: () => {
          deps.security.authorizeResource(ownerActor, { kind: 'session', id: input.sessionId }, 'modify');
          return Promise.resolve();
        },
        invoke: (opts) =>
          deps.providers.invoke({
            sessionId: input.sessionId,
            runId,
            ownerUserId: row.owner_user_id,
            providerId: input.providerId,
            modelId: input.modelId,
            prompt: input.prompt,
            systemPrompt: input.systemPrompt,
            tools: input.tools,
            exchanges: input.exchanges,
            priorMessages: input.priorMessages,
            signal: opts.signal,
          }),
      });
      deps.usage.recordRunUsage({
        runId,
        userId: row.owner_user_id,
        workspaceId: row.workspace_id,
        sessionId: input.sessionId,
        providerId: input.providerId,
        modelId: input.modelId,
        inputTokens: dispatched.inputTokens,
        outputTokens: dispatched.outputTokens,
        cacheReadTokens: dispatched.cacheReadTokens,
        verifiedCostUsd: dispatched.costUsd,
      });
      return {
        text: dispatched.text,
        toolCalls: dispatched.toolCalls,
        stopReason: dispatched.stopReason,
        inputTokens: dispatched.inputTokens,
        outputTokens: dispatched.outputTokens,
        cacheReadTokens: dispatched.cacheReadTokens,
        reportedCostUsd: dispatched.costUsd,
      };
    },
  };
}
