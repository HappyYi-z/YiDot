import {
  Sha256HexSchema,
  YiDotError,
  toUtcIsoTimestamp,
  type ApprovalDispatchPort,
  type ApprovalId,
  type FenceEpoch,
  type SessionId,
  type Sha256Hex,
  type UserId,
  type UtcIsoTimestamp,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import {
  APPROVAL_SELECT_COLUMNS,
  ApprovalOwnerStateRowSchema,
  ApprovalRowSchema,
  SessionFenceRowSchema,
  requireApprovalRow,
  rowToApprovalRecord,
  type CancelScopeResult,
  type ExecuteWithClaimInput,
  type ExecuteWithClaimOutcome,
} from './approval-codec.js';
import { canonicalJson, computeSha256Hex } from './crypto-primitives.js';
import type { SecretsVault } from './crypto-vault.js';
import {
  STOP_ONLY_WITNESS_CAP,
  type ApprovalRecord,
  type AuthorizedResource,
  type Clock,
  type StopOnlyWitness,
} from './types.js';

export function claimApprovalDispatch(
  db: DatabaseContext,
  clock: Clock,
  input: {
    readonly approvalId: ApprovalId;
    readonly sessionId: SessionId;
    readonly parametersDigest: Sha256Hex;
    readonly fenceEpoch: FenceEpoch;
    readonly dispatchOwner: string;
  },
): 'claimed' | 'not_approved' | 'stale_fence' {
  if (input.dispatchOwner.trim().length === 0) {
    throw new YiDotError('VALIDATION_FAILED', 'dispatchOwner must not be empty', 400);
  }
  const nowIso = toUtcIsoTimestamp(clock.now());
  return db.transaction(() => {
    const sessionRaw: unknown = db
      .prepareCached('SELECT id, owner_user_id, workspace_id, fence_epoch FROM sessions WHERE id = ?')
      .get(input.sessionId);
    if (sessionRaw === undefined) return 'stale_fence';
    const session = SessionFenceRowSchema.parse(sessionRaw);
    if (session.fence_epoch !== input.fenceEpoch) return 'stale_fence';

    const approvalRaw: unknown = db
      .prepareCached(`SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals WHERE id = ? AND session_id = ?`)
      .get(input.approvalId, input.sessionId);
    if (approvalRaw === undefined) return 'not_approved';
    const row = ApprovalRowSchema.parse(approvalRaw);
    if (row.state !== 'approved') return 'not_approved';
    if (row.fence_epoch !== session.fence_epoch) return 'stale_fence';
    if (row.parameters_digest !== input.parametersDigest) return 'not_approved';

    if (nowIso >= row.expires_at) {
      db.prepareCached(
        `UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = 'expired_before_dispatch'
         WHERE id = ? AND state = 'approved'`,
      ).run(nowIso, row.id);
      return 'not_approved';
    }
    if (row.grant_id !== null) {
      const consume = db
        .prepareCached(
          `UPDATE grants SET calls_used = calls_used + 1, revision = revision + 1
           WHERE id = ? AND owner_user_id = ? AND revoked_at IS NULL AND expires_at > ? AND calls_used < max_calls`,
        )
        .run(row.grant_id, row.owner_user_id, nowIso);
      if (Number(consume.changes) !== 1) {
        db.prepareCached(
          `UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = 'grant_invalid_before_dispatch'
           WHERE id = ? AND state = 'approved'`,
        ).run(nowIso, row.id);
        return 'not_approved';
      }
    }
    const claimed = db
      .prepareCached(
        `UPDATE approvals SET state = 'dispatching', dispatched_at = ?, dispatch_owner = ?, fence_epoch = ?
         WHERE id = ? AND session_id = ? AND state = 'approved' AND parameters_digest = ?`,
      )
      .run(nowIso, input.dispatchOwner, input.fenceEpoch, row.id, input.sessionId, input.parametersDigest);
    return Number(claimed.changes) === 1 ? 'claimed' : 'not_approved';
  }, 'immediate');
}

export function completeApprovalDispatch(
  db: DatabaseContext,
  clock: Clock,
  input: { readonly approvalId: ApprovalId; readonly resultCiphertext: string; readonly resultDigest: Sha256Hex },
): void {
  const digest = Sha256HexSchema.parse(input.resultDigest);
  if (input.resultCiphertext.length === 0) {
    throw new YiDotError('VALIDATION_FAILED', 'resultCiphertext must not be empty', 400);
  }
  const nowIso = toUtcIsoTimestamp(clock.now());
  db.transaction(() => {
    const updated = db
      .prepareCached(
        `UPDATE approvals SET state = 'completed', settled_at = ?, result_ciphertext = ?, result_digest = ?, resolution = 'completed'
         WHERE id = ? AND state = 'dispatching'`,
      )
      .run(nowIso, input.resultCiphertext, digest, input.approvalId);
    if (Number(updated.changes) !== 1) {
      throw new YiDotError('APPROVAL_TRANSITION_INVALID', 'Approval is not in dispatching state', 409);
    }
  }, 'immediate');
}

export function markApprovalUncertain(
  db: DatabaseContext,
  clock: Clock,
  input: { readonly approvalId: ApprovalId; readonly reason: string },
): void {
  const nowIso = toUtcIsoTimestamp(clock.now());
  const resolution = input.reason.trim().length > 0 ? input.reason.slice(0, 512) : 'uncertain';
  db.transaction(() => {
    const raw: unknown = db
      .prepareCached('SELECT owner_user_id, state FROM approvals WHERE id = ?')
      .get(input.approvalId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
    const row = ApprovalOwnerStateRowSchema.parse(raw);
    if (row.state === 'uncertain') return;
    if (row.state !== 'dispatching') {
      throw new YiDotError('APPROVAL_TRANSITION_INVALID', `Cannot mark approval in state '${row.state}' as uncertain`, 409);
    }
    db.prepareCached(
      `UPDATE approvals SET state = 'uncertain', settled_at = ?, resolution = ? WHERE id = ? AND state = 'dispatching'`,
    ).run(nowIso, resolution, input.approvalId);
  }, 'immediate');
}

export async function executeApprovalWithClaim<TResult>(
  deps: {
    readonly db: DatabaseContext;
    readonly vault: SecretsVault;
    readonly port: ApprovalDispatchPort;
    readonly getApproval: (approvalId: ApprovalId, ownerUserId: UserId) => ApprovalRecord | null;
  },
  input: ExecuteWithClaimInput<TResult>,
): Promise<ExecuteWithClaimOutcome<TResult>> {
  if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)) {
    throw new YiDotError('VALIDATION_FAILED', 'timeoutMs must be a positive finite number', 400);
  }
  const preCheck = deps.getApproval(input.approvalId, input.ownerUserId);
  if (preCheck === null) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
  if (input.signal?.aborted) return { status: 'not_sent', reason: 'not_approved' };

  const claim = deps.port.claimDispatch({
    approvalId: input.approvalId,
    sessionId: input.sessionId,
    parametersDigest: input.parametersDigest,
    fenceEpoch: input.fenceEpoch,
    dispatchOwner: input.dispatchOwner,
  });
  if (claim !== 'claimed') return { status: 'not_sent', reason: claim };

  const settleUncertain = (reason: string): ExecuteWithClaimOutcome<TResult> => {
    deps.port.markUncertain({ approvalId: input.approvalId, reason });
    return {
      status: 'uncertain',
      approval: rowToApprovalRecord(requireApprovalRow(deps.db, input.approvalId, input.ownerUserId)),
      reason,
    };
  };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settledReason: string | null = null;
  const onExternalAbort = (): void => {
    settledReason = 'dispatch_aborted';
    controller.abort(input.signal?.reason ?? new Error('dispatch_aborted'));
  };
  if (input.signal !== undefined) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const abortPromise = new Promise<never>((_, reject) => {
    const rejectAbort = (): void => reject(new Error(settledReason ?? 'dispatch_aborted'));
    if (controller.signal.aborted) {
      rejectAbort();
      return;
    }
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  void abortPromise.catch(() => undefined);

  if (input.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      settledReason = `dispatch_timeout_${input.timeoutMs}ms`;
      controller.abort(new Error(settledReason));
    }, input.timeoutMs);
  }

  try {
    const dispatchPromise = Promise.resolve().then(() => input.dispatchFn({ signal: controller.signal }));
    void dispatchPromise.catch(() => undefined);
    const output = await Promise.race([dispatchPromise, abortPromise]);
    if (controller.signal.aborted) {
      return settleUncertain(settledReason ?? 'dispatch_aborted');
    }

    const parsedResult = input.resultSchema.safeParse(output.result);
    if (!parsedResult.success) {
      return settleUncertain(`invalid_result_schema: ${parsedResult.error.message}`);
    }
    const computedDigest = computeSha256Hex(canonicalJson(parsedResult.data));
    if (output.resultDigest !== undefined) {
      const parsedDigest = Sha256HexSchema.safeParse(output.resultDigest);
      if (!parsedDigest.success || parsedDigest.data !== computedDigest) {
        return settleUncertain('invalid_result_digest');
      }
    }
    const sealedResult = deps.vault.seal(
      { ownerUserId: input.ownerUserId, recordId: input.approvalId, purpose: 'approval.result' },
      parsedResult.data,
    );
    try {
      deps.port.completeDispatch({
        approvalId: input.approvalId,
        resultCiphertext: sealedResult,
        resultDigest: computedDigest,
      });
    } catch {
      const current = deps.getApproval(input.approvalId, input.ownerUserId);
      if (current !== null && current.state === 'uncertain') {
        return { status: 'uncertain', approval: current, reason: current.resolution ?? 'settled_uncertain' };
      }
      return settleUncertain('complete_dispatch_failed');
    }
    return {
      status: 'completed',
      approval: rowToApprovalRecord(requireApprovalRow(deps.db, input.approvalId, input.ownerUserId)),
      result: parsedResult.data,
    };
  } catch (err) {
    return settleUncertain(settledReason ?? (err instanceof Error ? err.message : String(err)));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (input.signal !== undefined) input.signal.removeEventListener('abort', onExternalAbort);
  }
}

function cancelForSession(
  db: DatabaseContext,
  sessionId: SessionId,
  ownerUserId: UserId,
  nowIso: UtcIsoTimestamp,
  reason: string,
): CancelScopeResult {
  const cancelled = db
    .prepareCached(
      `UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = ?
       WHERE session_id = ? AND owner_user_id = ? AND state IN ('pending', 'approved')`,
    )
    .run(nowIso, reason, sessionId, ownerUserId);
  const uncertain = db
    .prepareCached(
      `UPDATE approvals SET state = 'uncertain', settled_at = ?, resolution = ?
       WHERE session_id = ? AND owner_user_id = ? AND state = 'dispatching'`,
    )
    .run(nowIso, reason, sessionId, ownerUserId);
  return { cancelledCount: Number(cancelled.changes), uncertainCount: Number(uncertain.changes) };
}

export function cancelApprovalsInScope(
  db: DatabaseContext,
  clock: Clock,
  witness: StopOnlyWitness | AuthorizedResource<'session' | 'workspace'>,
  reason: string,
): CancelScopeResult {
  if (!(STOP_ONLY_WITNESS_CAP in witness) && witness.action !== 'modify' && witness.action !== 'delete') {
    throw new YiDotError('FORBIDDEN', 'Cancelling scope approvals requires a modify, delete, or StopOnly witness', 403);
  }
  const nowIso = toUtcIsoTimestamp(clock.now());
  return db.transaction(() => {
    if (STOP_ONLY_WITNESS_CAP in witness) {
      return cancelForSession(db, witness.sessionId, witness.ownerUserId, nowIso, reason);
    }
    switch (witness.kind) {
      case 'session':
        return cancelForSession(db, witness.resourceId, witness.ownerUserId, nowIso, reason);
      case 'workspace': {
        const cancelled = db
          .prepareCached(
            `UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = ?
             WHERE owner_user_id = ? AND session_id IN (SELECT id FROM sessions WHERE workspace_id = ? AND owner_user_id = ?)
               AND state IN ('pending', 'approved')`,
          )
          .run(nowIso, reason, witness.ownerUserId, witness.resourceId, witness.ownerUserId);
        const uncertain = db
          .prepareCached(
            `UPDATE approvals SET state = 'uncertain', settled_at = ?, resolution = ?
             WHERE owner_user_id = ? AND session_id IN (SELECT id FROM sessions WHERE workspace_id = ? AND owner_user_id = ?)
               AND state = 'dispatching'`,
          )
          .run(nowIso, reason, witness.ownerUserId, witness.resourceId, witness.ownerUserId);
        return { cancelledCount: Number(cancelled.changes), uncertainCount: Number(uncertain.changes) };
      }
    }
  }, 'immediate');
}
