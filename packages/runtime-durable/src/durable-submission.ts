import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  Harness,
  Storage,
  SubmissionId,
  SubmissionRecord,
  TaskId,
} from '@earendil-works/pi-durable';
import { YiDotError, type DurableTaskToken } from '@yidot/protocol';
import { z } from 'zod';
import type { DurableSubmissionSettlement } from './types.js';

const AssistantEntryMsgSchema = z.object({
  role: z.literal('assistant'),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
});

export async function resolveNativeTaskId(
  harness: Harness,
  token: DurableTaskToken,
): Promise<TaskId | undefined> {
  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  for (const item of inspection.tasks) {
    if (Number(item.record.id) === Number(token)) {
      return item.record.id;
    }
  }
  return undefined;
}

async function resolveNativeSubmissionId(
  harness: Harness,
  storage: Pick<Storage, 'scanSubmissions'>,
  targetId: number,
): Promise<SubmissionId | undefined> {
  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  for (const sub of inspection.submissions) {
    if (Number(sub.id) === targetId) return sub.id;
  }
  const page = await storage.scanSubmissions({}, 256, undefined, BACKGROUND_CONTEXT);
  for (const sub of page.items) {
    if (Number(sub.id) === targetId) return sub.id;
  }
  return undefined;
}

async function mapSettledSubmission(
  storage: Pick<Storage, 'entry'>,
  record: SubmissionRecord & { readonly status: 'done' | 'unanswered' },
): Promise<DurableSubmissionSettlement> {
  if (record.status === 'done') {
    const answerId = record.answer;
    if (answerId === undefined) {
      return { status: 'completed', answerEntryId: '', replyText: '' };
    }
    const found = await storage.entry(answerId, BACKGROUND_CONTEXT);
    const parsed = AssistantEntryMsgSchema.safeParse(found?.entry.model?.[0]);
    const replyText = parsed.success
      ? parsed.data.content
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text ?? '')
          .join('')
      : '';
    return { status: 'completed', answerEntryId: String(answerId), replyText };
  }
  const detailText =
    typeof record.detail === 'string'
      ? record.detail
      : record.detail !== undefined
        ? JSON.stringify(record.detail)
        : undefined;
  if (record.reason === 'aborted') {
    return { status: 'aborted', reason: record.reason, detail: detailText ?? 'Submission aborted' };
  }
  return { status: 'failed', reason: record.reason, detail: detailText ?? `Submission unanswered: ${record.reason}` };
}

export async function awaitDurableSubmission(
  harness: Harness,
  storage: Pick<Storage, 'scanSubmissions' | 'entry'>,
  submissionId: number,
): Promise<DurableSubmissionSettlement> {
  const nativeId = await resolveNativeSubmissionId(harness, storage, submissionId);
  if (nativeId === undefined) {
    throw new YiDotError('NOT_FOUND', `Durable submission ${submissionId} not found`, 404);
  }
  const handle = await harness.submission(nativeId, BACKGROUND_CONTEXT);
  if (handle === undefined) {
    throw new YiDotError('NOT_FOUND', `Durable submission handle ${submissionId} not found`, 404);
  }
  const settled = await handle.wait(BACKGROUND_CONTEXT);
  return mapSettledSubmission(storage, settled);
}

export async function readDurableSubmissionAnswer(
  harness: Harness,
  storage: Pick<Storage, 'scanSubmissions' | 'entry'>,
  submissionId: number,
): Promise<DurableSubmissionSettlement> {
  const nativeId = await resolveNativeSubmissionId(harness, storage, submissionId);
  if (nativeId === undefined) {
    return { status: 'failed', reason: 'not_found', detail: `Submission ${submissionId} not found` };
  }
  const handle = await harness.submission(nativeId, BACKGROUND_CONTEXT);
  if (handle === undefined) {
    return { status: 'failed', reason: 'not_found', detail: `Submission ${submissionId} handle missing` };
  }
  const record = await handle.status(BACKGROUND_CONTEXT);
  if (record.status === 'done' || record.status === 'unanswered') {
    return mapSettledSubmission(storage, record);
  }
  const settled = await handle.wait(BACKGROUND_CONTEXT);
  return mapSettledSubmission(storage, settled);
}
