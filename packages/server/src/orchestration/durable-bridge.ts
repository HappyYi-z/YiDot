import {
  YiDotError,
  parseRequestId,
  type SessionId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import type {
  ActivatedDurableSession,
  DurableSessionManager,
  DurableSessionSnapshot,
  QueueControlReceipt,
  QueueControlRequest,
} from '@yidot/runtime-durable';

export interface DurableBridgeSubmitInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly requestId: string;
  readonly content: string;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
}

export interface DurableBridgeQueueControlInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
  readonly request: QueueControlRequest;
}

/**
 * Coordinates per-session ActivatedDurableSession handles over L5 DurableSessionManager.
 * Enforces verify-before-activate (INV-L5-02), StopOnly teardown (INV-L6-08),
 * and deterministic cleanup of all open handles on shutdown.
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

  async submit(input: DurableBridgeSubmitInput): Promise<{
    readonly receiptId: string;
    readonly state: string;
    readonly deduplicated: boolean;
  }> {
    const session = await this.ensureActivated(input);
    const admitted = await session.submitInput({
      requestId: parseRequestId(input.requestId),
      content: input.content,
    });
    const snap = await session.inspect();
    this.lastSnapshots.set(input.sessionId, snap);
    return {
      receiptId: admitted.receipt.inputId,
      state: admitted.receipt.state,
      deduplicated: admitted.deduplicated,
    };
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
    const snap = await session.inspect();
    this.lastSnapshots.set(input.sessionId, snap);
    return receipt;
  }

  async stopSession(sessionId: SessionId): Promise<void> {
    this.activeSessions.delete(sessionId);
    this.lastSnapshots.delete(sessionId);
    const stopOnly = await this.manager.openStopOnly(sessionId);
    await stopOnly.abortAllAndClose();
  }

  async closeAll(): Promise<void> {
    this.activeSessions.clear();
    this.lastSnapshots.clear();
    await this.manager.closeAll();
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
