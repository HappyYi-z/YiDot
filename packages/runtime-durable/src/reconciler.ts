import { z } from 'zod';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  ROOT_CONVERSATION_ID,
  type Cursor,
  type Harness,
  type Storage,
  type SubmissionRecord,
} from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import type { FenceEpoch, SessionId } from '@yidot/protocol';
import {
  InputLedgerStore,
  mapSubmissionStatusToReceiptState,
} from './input-ledger.js';
import type { ReconcileHook } from './session-handles.js';

export type ReadOnlyDurableStorage = Pick<
  Storage,
  'submissionByRequest' | 'scanSubmissions' | 'entry'
>;

const StoredPayloadSchema = z.object({
  content: z.string(),
  whenBusy: z.enum(['steer', 'followUp', 'reject']).optional(),
});

const UserModelMessageSchema = z.object({
  role: z.literal('user'),
  content: z.union([z.string(), z.array(z.unknown())]),
});

export interface ReconciliationSummary {
  readonly reconciledReceipts: number;
  readonly uncertainApprovals: number;
}

/**
 * Pre-activation full-ledger reconciler (INV-L5-02, INV-L5-03, INV-L5-05, INV-L6-05).
 * Executes strictly BEFORE `harness.resume()` using read-only Storage queries so no task
 * scheduling can run before cross-store consistency is verified.
 */
export class DurableReconciler implements ReconcileHook {
  private readonly inputLedger: InputLedgerStore;

  constructor(inputLedger = new InputLedgerStore()) {
    this.inputLedger = inputLedger;
  }

  async reconcileBeforeActivate(input: {
    readonly mainDb: DatabaseContext;
    readonly harness: Harness;
    readonly storage: ReadOnlyDurableStorage;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
  }): Promise<{ readonly ok: true; readonly summary: ReconciliationSummary } | { readonly ok: false; readonly detail: string }> {
    const { mainDb, storage, sessionId, fenceEpoch } = input;

    // 1. INV-L6-05 / F07: Any approval left in 'dispatching' from a prior fence_epoch MUST transition to 'uncertain'.
    const uncertainApprovals = this.settleStaleDispatchingApprovals(mainDb, sessionId, fenceEpoch);

    // 2. Load all main-DB input receipts and native durable submissions.
    const receipts = this.inputLedger.listBySession(mainDb, sessionId);
    const nativeSubmissions = await this.scanAllNativeSubmissions(storage);

    const nativeByRequestId = new Map<string, SubmissionRecord>();
    for (const sub of nativeSubmissions) {
      if (sub.type === 'input' && sub.requestId !== undefined) {
        nativeByRequestId.set(sub.requestId, sub);
      }
    }

    const receiptsByRequestId = new Map<string, (typeof receipts)[number]>(
      receipts.map((r) => [r.request_id, r]),
    );

    // 3. Reverse backup-skew check (F04): native storage has an input requestId absent from main DB.
    for (const [nativeReqId] of nativeByRequestId.entries()) {
      if (!receiptsByRequestId.has(nativeReqId)) {
        return {
          ok: false,
          detail: `Backup skew: native input submission requestId '${nativeReqId}' is missing from main DB ledger`,
        };
      }
    }

    // 4. Forward reconciliation (F02, F03, F04) for each main-DB receipt.
    let reconciledReceipts = 0;
    for (const receipt of receipts) {
      const nativeSub = nativeByRequestId.get(receipt.request_id);

      // F04: Main DB recorded a committed submission_id, but native DB lacks it or has mismatched ID.
      if (receipt.submission_id !== null) {
        if (nativeSub === undefined || Number(nativeSub.id) !== receipt.submission_id) {
          return {
            ok: false,
            detail: `Backup skew: receipt ${receipt.id} expects native submission ${receipt.submission_id}, found ${
              nativeSub === undefined ? 'none' : String(nativeSub.id)
            }`,
          };
        }
        // Keep state in sync if native submission settled before crash.
        const mapped = mapSubmissionStatusToReceiptState(nativeSub);
        if (receipt.state === 'submitted' && mapped.state !== 'submitted') {
          this.updateReceiptState(
            mainDb,
            sessionId,
            receipt.id,
            Number(nativeSub.id),
            mapped.state,
            mapped.failureJson,
            fenceEpoch,
          );
          reconciledReceipts += 1;
        }
        continue;
      }

      // F02: Main DB has 'admitted' (no submission_id) and native storage also has no submission -> safe uncommitted intent.
      if (nativeSub === undefined) {
        continue;
      }

      // F03: Main DB stuck in 'admitted' while native storage ALREADY admitted it before crash -> verify content then backfill.
      const digestCheck = await this.verifyNativeEntryMatchesReceipt(
        storage,
        nativeSub,
        receipt.payload_json,
      );
      if (!digestCheck.ok) {
        return digestCheck;
      }

      const mapped = mapSubmissionStatusToReceiptState(nativeSub);
      this.updateReceiptState(
        mainDb,
        sessionId,
        receipt.id,
        Number(nativeSub.id),
        mapped.state,
        mapped.failureJson,
        fenceEpoch,
      );
      reconciledReceipts += 1;
    }

    return {
      ok: true,
      summary: { reconciledReceipts, uncertainApprovals },
    };
  }

  private settleStaleDispatchingApprovals(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    currentFenceEpoch: FenceEpoch,
  ): number {
    return mainDb.transaction(() => {
      const now = new Date().toISOString();
      const result = mainDb
        .prepareCached(
          `UPDATE approvals
           SET state = 'uncertain', settled_at = ?, resolution = 'reconciled_after_crash_stale_fence'
           WHERE session_id = ? AND state = 'dispatching' AND fence_epoch < ?`,
        )
        .run(now, sessionId, currentFenceEpoch);
      return Number(result.changes);
    }, 'immediate');
  }

  private async scanAllNativeSubmissions(
    storage: ReadOnlyDurableStorage,
  ): Promise<SubmissionRecord[]> {
    const out: SubmissionRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanSubmissions(
        { conversationId: ROOT_CONVERSATION_ID },
        256,
        cursor,
        BACKGROUND_CONTEXT,
      );
      out.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return out;
  }

  private async verifyNativeEntryMatchesReceipt(
    storage: ReadOnlyDurableStorage,
    nativeSub: SubmissionRecord,
    payloadJson: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
    const parsedPayload = StoredPayloadSchema.safeParse(JSON.parse(payloadJson));
    if (!parsedPayload.success) {
      return { ok: false, detail: 'Corrupted payload_json in input_receipts' };
    }
    if (!('entry' in nativeSub) || nativeSub.entry === undefined) {
      return { ok: true };
    }
    const found = await storage.entry(nativeSub.entry, BACKGROUND_CONTEXT);
    if (found === undefined) {
      return { ok: false, detail: `Native entry ${String(nativeSub.entry)} missing for submission ${String(nativeSub.id)}` };
    }
    const firstModelMsg = found.entry.model?.[0];
    const parsedMsg = UserModelMessageSchema.safeParse(firstModelMsg);
    if (parsedMsg.success && typeof parsedMsg.data.content === 'string') {
      if (parsedMsg.data.content !== parsedPayload.data.content) {
        return {
          ok: false,
          detail: `Native entry content diverged from input_receipt payload for request ${nativeSub.requestId ?? ''}`,
        };
      }
    }
    return { ok: true };
  }

  private updateReceiptState(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    inputId: string,
    submissionId: number,
    state: 'submitted' | 'completed' | 'failed',
    failureJson: string | null,
    fenceEpoch: FenceEpoch,
  ): void {
    const completedAt = state === 'submitted' ? null : new Date().toISOString();
    mainDb.transaction(() => {
      mainDb
        .prepareCached(
          `UPDATE input_receipts
           SET submission_id = ?, state = ?, failure_json = ?, completed_at = ?, fence_epoch = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(submissionId, state, failureJson, completedAt, fenceEpoch, inputId, sessionId);
    }, 'immediate');
  }
}
