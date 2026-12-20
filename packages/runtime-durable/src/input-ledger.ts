import crypto from 'node:crypto';
import { z } from 'zod';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Conversation, SubmissionRecord } from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import {
  InputIdSchema,
  Sha256HexSchema,
  YiDotError,
  type FenceEpoch,
  type InputId,
  type RequestId,
  type SessionId,
  type Sha256Hex,
} from '@yidot/protocol';
import {
  InputReceiptRowSchema,
  type DurableInputSubmission,
  type InputAdmissionResult,
  type InputReceiptRecord,
  type InputReceiptRow,
} from './types.js';

const FailureJsonSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export function canonicalInputPayloadJson(submission: DurableInputSubmission): string {
  return JSON.stringify({
    content: submission.content,
    whenBusy: submission.whenBusy ?? 'followUp',
  });
}

export function sha256Hex(value: string): Sha256Hex {
  return Sha256HexSchema.parse(crypto.createHash('sha256').update(value, 'utf8').digest('hex'));
}

export function rowToInputReceiptRecord(row: InputReceiptRow): InputReceiptRecord {
  switch (row.state) {
    case 'admitted':
      return {
        state: 'admitted',
        inputId: row.id,
        sessionId: row.session_id,
        requestId: row.request_id,
        payloadDigest: row.payload_digest,
        fenceEpoch: row.fence_epoch,
      };
    case 'submitted':
      return {
        state: 'submitted',
        inputId: row.id,
        sessionId: row.session_id,
        requestId: row.request_id,
        payloadDigest: row.payload_digest,
        fenceEpoch: row.fence_epoch,
        submissionId: row.submission_id ?? 0,
      };
    case 'completed':
      return {
        state: 'completed',
        inputId: row.id,
        sessionId: row.session_id,
        requestId: row.request_id,
        payloadDigest: row.payload_digest,
        fenceEpoch: row.fence_epoch,
        submissionId: row.submission_id ?? 0,
        answerMessageId: row.answer_message_id,
      };
    case 'failed': {
      let failureCode = 'DURABLE_SUBMISSION_FAILED';
      let failureMessage = 'Submission ended without answer';
      if (row.failure_json !== null) {
        try {
          const parsed = FailureJsonSchema.safeParse(JSON.parse(row.failure_json));
          if (parsed.success) {
            failureCode = parsed.data.code;
            failureMessage = parsed.data.message;
          }
        } catch {
          // Retain default failure metadata on malformed JSON.
        }
      }
      return {
        state: 'failed',
        inputId: row.id,
        sessionId: row.session_id,
        requestId: row.request_id,
        payloadDigest: row.payload_digest,
        fenceEpoch: row.fence_epoch,
        ...(row.submission_id !== null ? { submissionId: row.submission_id } : {}),
        failureCode,
        failureMessage,
      };
    }
  }
}

export function mapSubmissionStatusToReceiptState(
  record: SubmissionRecord,
): { readonly state: 'submitted' | 'completed' | 'failed'; readonly failureJson: string | null } {
  switch (record.status) {
    case 'queued':
    case 'placed':
      return { state: 'submitted', failureJson: null };
    case 'done':
      return { state: 'completed', failureJson: null };
    case 'unanswered':
      return {
        state: 'failed',
        failureJson: JSON.stringify({
          code: 'SUBMISSION_UNANSWERED',
          message: `Submission unanswered: ${record.reason}`,
        }),
      };
  }
}

export class InputLedgerStore {
  findByRequest(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    requestId: RequestId,
  ): InputReceiptRow | undefined {
    const raw: unknown = mainDb
      .prepareCached(
        `SELECT id, session_id, request_id, payload_json, payload_digest, submission_id,
                answer_message_id, state, failure_json, fence_epoch, created_at, completed_at
         FROM input_receipts
         WHERE session_id = ? AND request_id = ?`,
      )
      .get(sessionId, requestId);
    return raw === undefined ? undefined : InputReceiptRowSchema.parse(raw);
  }

  findByInputId(
    mainDb: DatabaseContext,
    sessionId: SessionId,
    inputId: InputId,
  ): InputReceiptRow | undefined {
    const raw: unknown = mainDb
      .prepareCached(
        `SELECT id, session_id, request_id, payload_json, payload_digest, submission_id,
                answer_message_id, state, failure_json, fence_epoch, created_at, completed_at
         FROM input_receipts
         WHERE session_id = ? AND id = ?`,
      )
      .get(sessionId, inputId);
    return raw === undefined ? undefined : InputReceiptRowSchema.parse(raw);
  }

  listBySession(mainDb: DatabaseContext, sessionId: SessionId): InputReceiptRow[] {
    const rows: unknown[] = mainDb
      .prepareCached(
        `SELECT id, session_id, request_id, payload_json, payload_digest, submission_id,
                answer_message_id, state, failure_json, fence_epoch, created_at, completed_at
         FROM input_receipts
         WHERE session_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(sessionId);
    return rows.map((r) => InputReceiptRowSchema.parse(r));
  }

  /**
   * Two-step durable admission (INV-L5-05):
   * 1. Persist payload digest binding in main DB (`admitted`) under `fenceEpoch`.
   * 2. Admit to Pi Durable using the EXACT same `requestId` (never synthesize a new key).
   * 3. Record `submission_id` and state back into main DB under `fenceEpoch`.
   */
  async admitAndSubmit(input: {
    readonly mainDb: DatabaseContext;
    readonly conversation: Conversation;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
    readonly submission: DurableInputSubmission;
  }): Promise<InputAdmissionResult> {
    const { mainDb, conversation, sessionId, fenceEpoch, submission } = input;
    const payloadJson = canonicalInputPayloadJson(submission);
    const payloadDigest = sha256Hex(payloadJson);

    const step1 = mainDb.transaction((): {
      readonly row: InputReceiptRow;
      readonly alreadySubmitted: boolean;
    } => {
      const existing = this.findByRequest(mainDb, sessionId, submission.requestId);
      if (existing !== undefined) {
        if (existing.payload_digest !== payloadDigest) {
          throw new YiDotError(
            'INPUT_CONFLICT',
            `Request ${submission.requestId} already bound to a different payload digest`,
            409,
            { sessionId, requestId: submission.requestId },
          );
        }
        return { row: existing, alreadySubmitted: existing.state !== 'admitted' };
      }

      const inputId = InputIdSchema.parse(`in_${crypto.randomUUID()}`);
      const now = new Date().toISOString();
      mainDb
        .prepareCached(
          `INSERT INTO input_receipts(
             id, session_id, request_id, payload_json, payload_digest,
             state, fence_epoch, created_at
           ) VALUES (?, ?, ?, ?, ?, 'admitted', ?, ?)`,
        )
        .run(inputId, sessionId, submission.requestId, payloadJson, payloadDigest, fenceEpoch, now);

      const inserted = this.findByInputId(mainDb, sessionId, inputId);
      if (inserted === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Inserted input receipt missing', 500);
      }
      return { row: inserted, alreadySubmitted: false };
    }, 'immediate');

    if (step1.alreadySubmitted) {
      return {
        receipt: rowToInputReceiptRecord(step1.row),
        deduplicated: true,
      };
    }

    const nativeSub = await conversation.submit(
      {
        requestId: submission.requestId,
        type: 'input',
        content: submission.content,
        ...(submission.whenBusy !== undefined ? { whenBusy: submission.whenBusy } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    const nativeRecord = await nativeSub.status(BACKGROUND_CONTEXT);
    const mapped = mapSubmissionStatusToReceiptState(nativeRecord);
    const completedAt = mapped.state === 'submitted' ? null : new Date().toISOString();

    const updated = mainDb.transaction(() => {
      mainDb
        .prepareCached(
          `UPDATE input_receipts
           SET submission_id = ?, state = ?, failure_json = ?, completed_at = ?, fence_epoch = ?
           WHERE id = ? AND session_id = ?`,
        )
        .run(
          Number(nativeSub.id),
          mapped.state,
          mapped.failureJson,
          completedAt,
          fenceEpoch,
          step1.row.id,
          sessionId,
        );
      const row = this.findByInputId(mainDb, sessionId, step1.row.id);
      if (row === undefined) {
        throw new YiDotError('INTERNAL_ERROR', 'Updated input receipt missing', 500);
      }
      return row;
    }, 'immediate');

    return {
      receipt: rowToInputReceiptRecord(updated),
      deduplicated: false,
    };
  }
}
