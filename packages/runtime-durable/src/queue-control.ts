import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type Harness,
  type InboxItem,
  type TaskId,
} from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import {
  QueueControlIdSchema,
  QueueDigestSchema,
  YiDotError,
  type DurableTaskToken,
  type FenceEpoch,
  type QueueControlId,
  type QueueDigest,
  type RequestId,
  type SessionId,
} from '@yidot/protocol';
import {
  canonicalInputPayloadJson,
  InputLedgerStore,
  sha256Hex,
} from './input-ledger.js';
import {
  QueueControlRowSchema,
  type QueueControlCommand,
  type QueueControlReceipt,
  type QueueControlRequest,
  type QueueControlRow,
} from './types.js';

export function computeQueueDigestFromItems(items: readonly InboxItem[]): QueueDigest {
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

/**
 * Optimistic queue control engine (INV-L5-06):
 * - Idempotent by `(sessionId, requestId)` with command digest binding.
 * - Verifies `expectedQueueDigest` inside the same native Durable commit that mutates `InboxDoc`.
 * - Exact `abort_task(taskId)` never cancels newer runs or unrelated queued inputs.
 */
export class QueueControlEngine {
  private readonly inputLedger: InputLedgerStore;

  constructor(inputLedger = new InputLedgerStore()) {
    this.inputLedger = inputLedger;
  }

  async applyControl(input: {
    readonly mainDb: DatabaseContext;
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
    readonly request: QueueControlRequest;
  }): Promise<QueueControlReceipt> {
    const { mainDb, harness, conversation, sessionId, fenceEpoch, request } = input;
    const commandJson = JSON.stringify(request.command);
    const commandDigest = sha256Hex(commandJson);

    const existing = this.findByRequest(mainDb, sessionId, request.requestId);
    if (existing !== undefined) {
      if (existing.command_digest !== commandDigest) {
        throw new YiDotError(
          'IDEMPOTENCY_CONFLICT',
          `Queue control request ${request.requestId} already bound to a different command`,
          409,
          { sessionId, requestId: request.requestId },
        );
      }
      if (existing.state === 'applied' || existing.state === 'rejected') {
        const currentQueueDigest = await this.readCurrentDigest(harness);
        return {
          controlId: existing.id,
          sessionId,
          requestId: request.requestId,
          state: existing.state,
          currentQueueDigest,
          ...(existing.reason !== null ? { reason: existing.reason } : {}),
        };
      }
    }

    const controlId = existing?.id ?? QueueControlIdSchema.parse(`qc_${crypto.randomUUID()}`);
    if (existing === undefined) {
      mainDb.transaction(() => {
        mainDb
          .prepareCached(
            `INSERT INTO queue_controls(
               id, session_id, request_id, expected_queue_digest, command_json,
               command_digest, state, fence_epoch, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          )
          .run(
            controlId,
            sessionId,
            request.requestId,
            request.expectedQueueDigest,
            commandJson,
            commandDigest,
            fenceEpoch,
            new Date().toISOString(),
          );
      }, 'immediate');
    }

    const outcome =
      request.command.kind === 'abort_task'
        ? await this.applyAbortTask(harness, request.command.taskId)
        : await this.applyInboxMutation(
            mainDb,
            conversation,
            sessionId,
            fenceEpoch,
            request.expectedQueueDigest,
            request.command,
          );

    const finalState: 'applied' | 'rejected' = outcome.applied ? 'applied' : 'rejected';
    mainDb.transaction(() => {
      mainDb
        .prepareCached(
          `UPDATE queue_controls
           SET state = ?, reason = ?, settled_at = ?, fence_epoch = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(
          finalState,
          outcome.reason ?? null,
          new Date().toISOString(),
          fenceEpoch,
          controlId,
          sessionId,
        );
    }, 'immediate');

    const currentQueueDigest = await this.readCurrentDigest(harness);
    return {
      controlId,
      sessionId,
      requestId: request.requestId,
      state: finalState,
      currentQueueDigest,
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    };
  }

  private async applyAbortTask(
    harness: Harness,
    taskToken: DurableTaskToken,
  ): Promise<{ readonly applied: boolean; readonly reason?: string }> {
    const inspection = await harness.inspect(BACKGROUND_CONTEXT);
    let nativeTaskId: TaskId | undefined;
    for (const item of inspection.tasks) {
      if (Number(item.record.id) === Number(taskToken)) {
        nativeTaskId = item.record.id;
        break;
      }
    }
    if (nativeTaskId === undefined) {
      return { applied: false, reason: 'TASK_ALREADY_TERMINAL_OR_NOT_FOUND' };
    }
    const abortOutcome = await harness.abortTask(nativeTaskId, BACKGROUND_CONTEXT);
    if (abortOutcome === 'terminal') {
      return { applied: false, reason: 'TASK_ALREADY_TERMINAL_OR_NOT_FOUND' };
    }
    return { applied: true };
  }

  private async applyInboxMutation(
    mainDb: DatabaseContext,
    conversation: Conversation,
    sessionId: SessionId,
    fenceEpoch: FenceEpoch,
    expectedQueueDigest: QueueDigest,
    command: Exclude<QueueControlCommand, { readonly kind: 'abort_task' }>,
  ): Promise<{ readonly applied: boolean; readonly reason?: string }> {
    const subIdByInputId = new Map<string, number>();
    if (command.kind === 'reorder') {
      for (const inputId of command.orderedInputIds) {
        const rec = this.inputLedger.findByInputId(mainDb, sessionId, inputId);
        if (rec === undefined || rec.submission_id === null) {
          return { applied: false, reason: 'INPUT_NOT_QUEUED' };
        }
        subIdByInputId.set(inputId, rec.submission_id);
      }
    } else {
      const rec = this.inputLedger.findByInputId(mainDb, sessionId, command.targetInputId);
      if (rec === undefined || rec.submission_id === null) {
        return { applied: false, reason: 'INPUT_NOT_QUEUED' };
      }
      subIdByInputId.set(command.targetInputId, rec.submission_id);
    }

    const result = await conversation.commit(async (tx): Promise<{
      readonly applied: boolean;
      readonly reason?: string;
    }> => {
      const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
      const currentDigest = computeQueueDigestFromItems(inbox.items);
      if (currentDigest !== expectedQueueDigest) {
        return { applied: false, reason: 'QUEUE_DIGEST_MISMATCH' };
      }

      switch (command.kind) {
        case 'edit': {
          const targetSubId = subIdByInputId.get(command.targetInputId);
          const item = inbox.items.find(
            (i) => i.mode !== 'write' && Number(i.id) === targetSubId,
          );
          if (item === undefined || item.mode === 'write') {
            return { applied: false, reason: 'INPUT_ALREADY_PLACED_OR_SETTLED' };
          }
          item.content = command.newContent;
          return { applied: true };
        }
        case 'steer': {
          const targetSubId = subIdByInputId.get(command.targetInputId);
          const item = inbox.items.find(
            (i) => i.mode !== 'write' && Number(i.id) === targetSubId,
          );
          if (item === undefined || item.mode === 'write') {
            return { applied: false, reason: 'INPUT_ALREADY_PLACED_OR_SETTLED' };
          }
          item.mode = 'steer';
          return { applied: true };
        }
        case 'cancel': {
          const targetSubId = subIdByInputId.get(command.targetInputId);
          const idx = inbox.items.findIndex(
            (i) => i.mode !== 'write' && Number(i.id) === targetSubId,
          );
          if (idx === -1) {
            return { applied: false, reason: 'INPUT_ALREADY_PLACED_OR_SETTLED' };
          }
          const target = inbox.items[idx];
          if (target === undefined) {
            return { applied: false, reason: 'INPUT_ALREADY_PLACED_OR_SETTLED' };
          }
          tx.settleSubmission(target.id, { status: 'unanswered', reason: 'aborted' });
          inbox.items.splice(idx, 1);
          return { applied: true };
        }
        case 'reorder': {
          const wantedSubIds = command.orderedInputIds
            .map((id) => subIdByInputId.get(id))
            .filter((n): n is number => n !== undefined);
          const queuedInputsBySubId = new Map<number, InboxItem>();
          for (const item of inbox.items) {
            if (item.mode !== 'write') {
              queuedInputsBySubId.set(Number(item.id), item);
            }
          }
          if (wantedSubIds.length !== queuedInputsBySubId.size) {
            return { applied: false, reason: 'REORDER_SET_MISMATCH' };
          }
          const reorderedInputs: InboxItem[] = [];
          for (const subId of wantedSubIds) {
            const matched = queuedInputsBySubId.get(subId);
            if (matched === undefined) {
              return { applied: false, reason: 'INPUT_ALREADY_PLACED_OR_SETTLED' };
            }
            reorderedInputs.push(matched);
          }
          const writes = inbox.items.filter((i) => i.mode === 'write');
          inbox.items = [...writes, ...reorderedInputs];
          return { applied: true };
        }
      }
    }, BACKGROUND_CONTEXT);

    if (result.applied) {
      this.syncReceiptAfterInboxMutation(mainDb, sessionId, fenceEpoch, command);
    }
    return result;
  }

  private syncReceiptAfterInboxMutation(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    fenceEpoch: FenceEpoch,
    command: Exclude<QueueControlCommand, { readonly kind: 'abort_task' }>,
  ): void {
    if (command.kind === 'edit') {
      const existing = this.inputLedger.findByInputId(mainDb, sessionId, command.targetInputId);
      if (existing === undefined) return;
      const payloadJson = canonicalInputPayloadJson({
        requestId: existing.request_id,
        content: command.newContent,
      });
      const payloadDigest = sha256Hex(payloadJson);
      mainDb.transaction(() => {
        mainDb
          .prepareCached(
            `UPDATE input_receipts
             SET payload_json = ?, payload_digest = ?, fence_epoch = ?
             WHERE id = ? AND session_id = ?`,
          )
          .run(payloadJson, payloadDigest, fenceEpoch, command.targetInputId, sessionId);
      }, 'immediate');
    } else if (command.kind === 'cancel') {
      mainDb.transaction(() => {
        mainDb
          .prepareCached(
            `UPDATE input_receipts
             SET state = 'failed', failure_json = ?, completed_at = ?, fence_epoch = ?
             WHERE id = ? AND session_id = ?`,
          )
          .run(
            JSON.stringify({ code: 'CANCELLED_BY_QUEUE_CONTROL', message: 'Cancelled before placement' }),
            new Date().toISOString(),
            fenceEpoch,
            command.targetInputId,
            sessionId,
          );
      }, 'immediate');
    }
  }

  private async readCurrentDigest(harness: Harness): Promise<QueueDigest> {
    const inbox = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    return computeQueueDigestFromItems(inbox?.items ?? []);
  }

  private findByRequest(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    requestId: RequestId,
  ): QueueControlRow | undefined {
    const raw: unknown = mainDb
      .prepareCached(
        `SELECT id, session_id, request_id, expected_queue_digest, command_json,
                command_digest, state, reason, fence_epoch, created_at, settled_at
         FROM queue_controls
         WHERE session_id = ? AND request_id = ?`,
      )
      .get(sessionId, requestId);
    return raw === undefined ? undefined : QueueControlRowSchema.parse(raw);
  }
}

export type QueueControlIdRef = QueueControlId;
