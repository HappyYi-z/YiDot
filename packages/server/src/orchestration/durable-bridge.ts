import {
  YiDotError,
  parseRequestId,
  type SessionId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import type { ActivatedDurableSession, DurableSessionManager } from '@yidot/runtime-durable';

export interface DurableBridgeSubmitInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly requestId: string;
  readonly content: string;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
}

/**
 * Coordinates per-session ActivatedDurableSession handles over L5 DurableSessionManager.
 * Enforces verify-before-activate (INV-L5-02), StopOnly teardown (INV-L6-08),
 * and deterministic cleanup of all open handles on shutdown.
 */
export class DurableTurnBridge {
  private readonly manager: DurableSessionManager;
  private readonly activeSessions = new Map<SessionId, ActivatedDurableSession>();

  constructor(manager: DurableSessionManager) {
    this.manager = manager;
  }

  async submit(input: DurableBridgeSubmitInput): Promise<{
    readonly receiptId: string;
    readonly text: string;
  }> {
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

    const admitted = await session.submitInput({
      requestId: parseRequestId(input.requestId),
      content: input.content,
    });
    const text =
      admitted.deduplicated
        ? `durable replayed (${admitted.receipt.state})`
        : `durable accepted (${admitted.receipt.state})`;
    return {
      receiptId: admitted.receipt.inputId,
      text,
    };
  }

  async stopSession(sessionId: SessionId): Promise<void> {
    this.activeSessions.delete(sessionId);
    const stopOnly = await this.manager.openStopOnly(sessionId);
    await stopOnly.abortAllAndClose();
  }

  async closeAll(): Promise<void> {
    this.activeSessions.clear();
    await this.manager.closeAll();
  }
}
