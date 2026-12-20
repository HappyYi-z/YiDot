import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness, Storage } from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import {
  GoalIdSchema,
  YiDotError,
  type FenceEpoch,
  type SessionId,
} from '@yidot/protocol';
import {
  SessionDbRowSchema,
  type DurableBlockReason,
  type DurableOwnershipLease,
  type DurableVerificationContext,
} from './types.js';

export interface ReconcileHook {
  reconcileBeforeActivate(input: {
    readonly mainDb: DatabaseContext;
    readonly harness: Harness;
    readonly storage: Pick<Storage, 'submissionByRequest' | 'scanSubmissions' | 'entry'>;
    readonly sessionId: SessionId;
    readonly fenceEpoch: FenceEpoch;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
}

export type PreActivationDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DurableBlockReason; readonly persistBlocked: boolean };

export function persistSessionBlocked(mainDb: DatabaseContext, sessionId: SessionId): void {
  mainDb
    .prepareCached(`UPDATE sessions SET runtime_state = 'blocked', updated_at = ? WHERE id = ?`)
    .run(new Date().toISOString(), sessionId);
}

/**
 * Executes the 4-stage pre-activation verification gate (INV-L5-02/03/04/05) strictly BEFORE
 * `harness.resume()` is ever called.
 */
export async function runPreActivationGate(input: {
  readonly mainDb: DatabaseContext;
  readonly harness: Harness;
  readonly storage: Pick<Storage, 'submissionByRequest' | 'scanSubmissions' | 'entry'>;
  readonly lease: DurableOwnershipLease;
  readonly verification: DurableVerificationContext;
  readonly reconcileHook?: ReconcileHook;
}): Promise<PreActivationDecision> {
  const { mainDb, harness, storage, lease, verification, reconcileHook } = input;

  const rawRow: unknown = mainDb
    .prepareCached(
      `SELECT id, workspace_id, owner_user_id, engine_kind, runtime_state,
              config_fingerprint, fence_epoch, origin_kind, origin_id
       FROM sessions WHERE id = ?`,
    )
    .get(lease.sessionId);
  if (rawRow === undefined) {
    return {
      ok: false,
      persistBlocked: false,
      reason: {
        code: 'STORAGE_MISSING_OR_CORRUPT',
        detail: 'Session row missing from main database',
      },
    };
  }

  const row = SessionDbRowSchema.parse(rawRow);
  if (row.fence_epoch !== lease.fenceEpoch) {
    throw new YiDotError(
      'STALE_FENCE_EPOCH',
      `Fence epoch drifted during verification for session ${lease.sessionId}`,
      409,
    );
  }

  if (row.runtime_state === 'blocked') {
    return {
      ok: false,
      persistBlocked: false,
      reason: {
        code: 'BACKUP_SKEW_OR_DIGEST_MISMATCH',
        detail: 'Session is already marked blocked in main database',
      },
    };
  }

  // 1. Live owner & ACL gate
  if (row.owner_user_id !== verification.ownerUserId) {
    return {
      ok: false,
      persistBlocked: false,
      reason: { code: 'OWNER_OR_ACL_REVOKED', detail: 'Session owner mismatch' },
    };
  }
  try {
    await verification.verifyOwnerAndAcl();
  } catch (err) {
    return {
      ok: false,
      persistBlocked: true,
      reason: {
        code: 'OWNER_OR_ACL_REVOKED',
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }

  // 2. Config fingerprint drift gate
  if (row.config_fingerprint !== verification.expectedConfigFingerprint) {
    return {
      ok: false,
      persistBlocked: true,
      reason: {
        code: 'CONFIG_FINGERPRINT_DRIFT',
        expected: verification.expectedConfigFingerprint,
        actual: row.config_fingerprint,
      },
    };
  }

  // 3. Goal Scheduler Lease gate (INV-L5-04: refuse activation without poisoning healthy DB state)
  if (row.origin_kind === 'goal' && row.origin_id !== null) {
    const parsedGoalId = GoalIdSchema.parse(row.origin_id);
    const providedLease = verification.goalLease;
    let leaseValid = providedLease !== undefined && providedLease.goalId === parsedGoalId;
    if (leaseValid && providedLease !== undefined && verification.verifyGoalLease !== undefined) {
      leaseValid = await verification.verifyGoalLease(parsedGoalId, providedLease.leaseToken);
    }
    if (!leaseValid) {
      return {
        ok: false,
        persistBlocked: false,
        reason: { code: 'GOAL_LEASE_REQUIRED', goalId: parsedGoalId },
      };
    }
  }

  // 4. Full ledger reconciliation before activation (INV-L5-02/05, INV-L6-05)
  if (reconcileHook !== undefined) {
    const reconciled = await reconcileHook.reconcileBeforeActivate({
      mainDb,
      harness,
      storage,
      sessionId: lease.sessionId,
      fenceEpoch: lease.fenceEpoch,
    });
    if (!reconciled.ok) {
      return {
        ok: false,
        persistBlocked: true,
        reason: { code: 'BACKUP_SKEW_OR_DIGEST_MISMATCH', detail: reconciled.detail },
      };
    }
  }

  // Confirm scheduling is still paused right before caller activates
  const preInspect = await harness.inspect(BACKGROUND_CONTEXT);
  if (preInspect.scheduling !== 'paused') {
    return {
      ok: false,
      persistBlocked: true,
      reason: {
        code: 'BACKUP_SKEW_OR_DIGEST_MISMATCH',
        detail: `Unexpected harness scheduling state '${preInspect.scheduling}' before activation`,
      },
    };
  }

  return { ok: true };
}
