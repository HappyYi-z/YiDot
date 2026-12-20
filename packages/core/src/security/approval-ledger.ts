import crypto from 'node:crypto';
import type { z } from 'zod';
import {
  ApprovalDecisionRequestSchema,
  ApprovalOperationSchema,
  UtcIsoTimestampSchema,
  YiDotError,
  parseApprovalId,
  parseRequestId,
  toUtcIsoTimestamp,
  type ApprovalDecisionRequest,
  type ApprovalDispatchPort,
  type ApprovalId,
  type FenceEpoch,
  type SessionId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import {
  APPROVAL_SELECT_COLUMNS,
  ApprovalCiphertextRowSchema,
  ApprovalResultCiphertextRowSchema,
  ApprovalRowSchema,
  IdempotencyCheckRowSchema,
  SessionFenceRowSchema,
  assertGrantUsable,
  insertGrantRecord,
  isGrantCurrentlyValid,
  requireApprovalRow,
  revokeGrantAndCascade,
  rowToApprovalRecord,
  type CancelScopeResult,
  type DecideApprovalResult,
  type ExecuteWithClaimInput,
  type ExecuteWithClaimOutcome,
  type IssueGrantInput,
  type ProposeApprovalInput,
  type RevokeGrantResult,
} from './approval-codec.js';
import {
  cancelApprovalsInScope,
  claimApprovalDispatch,
  completeApprovalDispatch,
  executeApprovalWithClaim,
  markApprovalUncertain,
} from './approval-dispatch.js';
import { canonicalJson, computeSha256Hex } from './crypto-primitives.js';
import type { SecretsVault } from './crypto-vault.js';
import { IdempotencyLedger } from './idempotency-ledger.js';
import {
  ApprovalRecordSchema,
  SYSTEM_CLOCK,
  SealedEnvelopeSchema,
  type ApprovalRecord,
  type AuthorizedResource,
  type Clock,
  type GrantRecord,
  type StopOnlyWitness,
} from './types.js';

export interface ApprovalLedgerOptions {
  readonly db: DatabaseContext;
  readonly vault: SecretsVault;
  readonly idempotency?: IdempotencyLedger;
  readonly clock?: Clock;
}

export class ApprovalLedger implements ApprovalDispatchPort {
  private readonly db: DatabaseContext;
  private readonly vault: SecretsVault;
  private readonly idempotency: IdempotencyLedger;
  private readonly clock: Clock;

  constructor(options: ApprovalLedgerOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.idempotency =
      options.idempotency ?? new IdempotencyLedger({ db: options.db, clock: this.clock });
  }

  static computeParametersDigest(argumentsPayload: Record<string, unknown>): Sha256Hex {
    return computeSha256Hex(canonicalJson(argumentsPayload));
  }

  issueGrant(input: IssueGrantInput): GrantRecord {
    return insertGrantRecord(this.db, this.clock, input);
  }

  revokeGrant(
    witness: AuthorizedResource<'grant'>,
    options?: { readonly reason?: string },
  ): RevokeGrantResult {
    return revokeGrantAndCascade(this.db, this.clock, witness, options?.reason ?? 'grant_revoked');
  }

  proposeApproval(input: ProposeApprovalInput): ApprovalRecord {
    // INV-L6-07: readOnlyHint is intentionally ignored; every proposal enters 'pending'.
    void input.readOnlyHint;
    const expiresParsed = UtcIsoTimestampSchema.safeParse(input.expiresAt);
    if (!expiresParsed.success) {
      throw new YiDotError('VALIDATION_FAILED', 'Approval expiresAt must be canonical UTC ISO-8601', 400);
    }
    const nowIso = toUtcIsoTimestamp(this.clock.now());
    if (expiresParsed.data <= nowIso) {
      throw new YiDotError('APPROVAL_EXPIRED', 'Approval expiresAt must be in the future', 400);
    }
    const opParsed = ApprovalOperationSchema.safeParse(input.operation);
    if (!opParsed.success || input.targetDescriptor.trim().length === 0 || input.sourceKey.trim().length === 0) {
      throw new YiDotError('VALIDATION_FAILED', 'Invalid approval operation or descriptor', 400);
    }
    const intentJson = canonicalJson(opParsed.data);
    const parametersDigest = ApprovalLedger.computeParametersDigest(input.argumentsPayload);

    return this.db.transaction(() => {
      const sessionRaw: unknown = this.db
        .prepareCached('SELECT id, owner_user_id, workspace_id, fence_epoch FROM sessions WHERE id = ?')
        .get(input.sessionId);
      if (sessionRaw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
      const session = SessionFenceRowSchema.parse(sessionRaw);
      if (session.owner_user_id !== input.ownerUserId) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
      if (input.fenceEpoch !== undefined && input.fenceEpoch !== session.fence_epoch) {
        throw new YiDotError('STALE_FENCE_EPOCH', 'Approval proposal fenceEpoch is stale', 409);
      }

      const grantId = input.grantId ?? null;
      const existingRaw: unknown = this.db
        .prepareCached(
          `SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals
           WHERE session_id = ? AND source_runtime = ? AND source_key = ?`,
        )
        .get(input.sessionId, input.sourceRuntime, input.sourceKey);
      if (existingRaw !== undefined) {
        const existing = ApprovalRowSchema.parse(existingRaw);
        if (
          existing.owner_user_id === input.ownerUserId &&
          existing.parameters_digest === parametersDigest &&
          existing.operation_kind === opParsed.data.kind &&
          existing.target_descriptor === input.targetDescriptor &&
          existing.intent_json === intentJson &&
          existing.grant_id === grantId
        ) {
          return rowToApprovalRecord(existing);
        }
        throw new YiDotError('IDEMPOTENCY_CONFLICT', 'Approval sourceKey reused with conflicting intent', 409);
      }

      if (grantId !== null) {
        assertGrantUsable(this.db, grantId, input.ownerUserId, session.id, session.workspace_id, opParsed.data, nowIso);
      }

      const approvalId = input.approvalId ?? parseApprovalId(`apr_${crypto.randomUUID()}`);
      const sealedArgs = this.vault.seal(
        { ownerUserId: input.ownerUserId, recordId: approvalId, purpose: 'approval.arguments' },
        input.argumentsPayload,
      );
      this.db
        .prepareCached(
          `INSERT INTO approvals(
             id, owner_user_id, session_id, grant_id, operation_kind, target_descriptor,
             source_runtime, source_key, intent_json, parameters_digest, arguments_ciphertext,
             fence_epoch, state, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          approvalId,
          input.ownerUserId,
          input.sessionId,
          grantId,
          opParsed.data.kind,
          input.targetDescriptor,
          input.sourceRuntime,
          input.sourceKey,
          intentJson,
          parametersDigest,
          sealedArgs,
          session.fence_epoch,
          nowIso,
          expiresParsed.data,
        );
      return rowToApprovalRecord(requireApprovalRow(this.db, approvalId, input.ownerUserId));
    }, 'immediate');
  }

  /** Pure read-only lookup (ZERO database writes). */
  getApproval(approvalId: ApprovalId, ownerUserId: UserId): ApprovalRecord | null {
    const raw: unknown = this.db
      .prepareCached(`SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals WHERE id = ? AND owner_user_id = ?`)
      .get(approvalId, ownerUserId);
    return raw === undefined ? null : rowToApprovalRecord(ApprovalRowSchema.parse(raw));
  }

  /** Pure read-only session listing (ZERO database writes). */
  listSessionApprovals(sessionId: SessionId, ownerUserId: UserId): readonly ApprovalRecord[] {
    const rows: unknown[] = this.db
      .prepareCached(
        `SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals
         WHERE session_id = ? AND owner_user_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(sessionId, ownerUserId);
    return rows.map((raw) => rowToApprovalRecord(ApprovalRowSchema.parse(raw)));
  }

  decideApproval(witness: AuthorizedResource<'approval'>, req: ApprovalDecisionRequest): DecideApprovalResult {
    if (witness.action !== 'decide' || (witness.actor.surface !== 'http' && witness.actor.surface !== 'ws')) {
      throw new YiDotError('FORBIDDEN', 'Approval decisions require an interactive human HTTP/WS witness', 403);
    }
    const parsedReq = ApprovalDecisionRequestSchema.safeParse(req);
    if (!parsedReq.success) throw new YiDotError('VALIDATION_FAILED', 'Invalid approval decision request', 400);
    const requestId = parseRequestId(parsedReq.data.requestId);
    const payloadDigest = computeSha256Hex(
      canonicalJson({
        approvalId: witness.resourceId,
        parametersDigest: parsedReq.data.parametersDigest,
        decision: parsedReq.data.decision,
      }),
    );
    const nowIso = toUtcIsoTimestamp(this.clock.now());

    const outcome = this.db.transaction(
      ():
        | { readonly kind: 'ok'; readonly result: DecideApprovalResult }
        | { readonly kind: 'expired' }
        | { readonly kind: 'grant_invalid' } => {
        const existingIdemRaw: unknown = this.db
          .prepareCached(
            `SELECT payload_digest, response_json FROM idempotency_keys
             WHERE owner_user_id = ? AND scope = 'approval.decide' AND request_id = ?`,
          )
          .get(witness.ownerUserId, requestId);
        if (existingIdemRaw !== undefined) {
          const existingIdem = IdempotencyCheckRowSchema.parse(existingIdemRaw);
          if (existingIdem.payload_digest !== payloadDigest) {
            throw new YiDotError('IDEMPOTENCY_CONFLICT', 'Decision requestId reused with different payload', 409);
          }
          return {
            kind: 'ok',
            result: { approval: ApprovalRecordSchema.parse(JSON.parse(existingIdem.response_json)), deduplicated: true },
          };
        }

        const row = requireApprovalRow(this.db, witness.resourceId, witness.ownerUserId);
        if (row.parameters_digest !== parsedReq.data.parametersDigest) {
          throw new YiDotError('APPROVAL_DIGEST_MISMATCH', 'Decision parametersDigest does not match approval', 409);
        }
        if ((row.state === 'pending' || row.state === 'approved') && nowIso >= row.expires_at) {
          this.db
            .prepareCached(`UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = 'expired_before_decision' WHERE id = ? AND state IN ('pending', 'approved')`)
            .run(nowIso, row.id);
          return { kind: 'expired' };
        }
        if (
          row.state === 'pending' &&
          parsedReq.data.decision === 'approve' &&
          row.grant_id !== null &&
          !isGrantCurrentlyValid(this.db, row.grant_id, witness.ownerUserId, nowIso)
        ) {
          this.db
            .prepareCached(`UPDATE approvals SET state = 'cancelled', settled_at = ?, resolution = 'grant_invalid_before_decision' WHERE id = ? AND state = 'pending'`)
            .run(nowIso, row.id);
          return { kind: 'grant_invalid' };
        }

        const idem = this.idempotency.runIdempotent({
          ownerUserId: witness.ownerUserId,
          scope: 'approval.decide',
          requestId,
          payloadDigest,
          resourceId: witness.resourceId,
          responseSchema: ApprovalRecordSchema,
          execute: () => {
            if (parsedReq.data.decision === 'approve') {
              if (row.state === 'approved') return rowToApprovalRecord(row);
              if (row.state !== 'pending') {
                throw new YiDotError('APPROVAL_TRANSITION_INVALID', `Cannot approve approval in state '${row.state}'`, 409);
              }
              this.db.prepareCached(`UPDATE approvals SET state = 'approved', decided_at = ? WHERE id = ? AND state = 'pending'`).run(nowIso, row.id);
              return rowToApprovalRecord(requireApprovalRow(this.db, row.id, witness.ownerUserId));
            }
            if (row.state === 'denied') return rowToApprovalRecord(row);
            if (row.state !== 'pending' && row.state !== 'approved') {
              throw new YiDotError('APPROVAL_TRANSITION_INVALID', `Cannot deny approval in state '${row.state}'`, 409);
            }
            this.db
              .prepareCached(`UPDATE approvals SET state = 'denied', decided_at = COALESCE(decided_at, ?), settled_at = ?, resolution = 'denied_by_owner' WHERE id = ? AND state IN ('pending', 'approved')`)
              .run(nowIso, nowIso, row.id);
            return rowToApprovalRecord(requireApprovalRow(this.db, row.id, witness.ownerUserId));
          },
        });
        return { kind: 'ok', result: { approval: idem.response, deduplicated: idem.deduplicated } };
      },
      'immediate',
    );

    if (outcome.kind === 'expired') throw new YiDotError('APPROVAL_EXPIRED', 'Approval expired and converged to cancelled', 409);
    if (outcome.kind === 'grant_invalid') throw new YiDotError('GRANT_INVALID', 'Bound grant is invalid', 409);
    return outcome.result;
  }

  readDecryptedArguments<T>(approvalId: ApprovalId, ownerUserId: UserId, schema: z.ZodType<T>): T {
    const raw: unknown = this.db
      .prepareCached('SELECT arguments_ciphertext FROM approvals WHERE id = ? AND owner_user_id = ?')
      .get(approvalId, ownerUserId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
    const envelope = SealedEnvelopeSchema.parse(ApprovalCiphertextRowSchema.parse(raw).arguments_ciphertext);
    return this.vault.open({ ownerUserId, recordId: approvalId, purpose: 'approval.arguments' }, envelope, schema);
  }

  readDecryptedResult<T>(approvalId: ApprovalId, ownerUserId: UserId, schema: z.ZodType<T>): T | null {
    const raw: unknown = this.db
      .prepareCached('SELECT result_ciphertext FROM approvals WHERE id = ? AND owner_user_id = ?')
      .get(approvalId, ownerUserId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Resource not found', 404);
    const ciphertext = ApprovalResultCiphertextRowSchema.parse(raw).result_ciphertext;
    if (ciphertext === null) return null;
    return this.vault.open({ ownerUserId, recordId: approvalId, purpose: 'approval.result' }, SealedEnvelopeSchema.parse(ciphertext), schema);
  }

  claimDispatch(input: {
    readonly approvalId: ApprovalId;
    readonly sessionId: SessionId;
    readonly parametersDigest: Sha256Hex;
    readonly fenceEpoch: FenceEpoch;
    readonly dispatchOwner: string;
  }): 'claimed' | 'not_approved' | 'stale_fence' {
    return claimApprovalDispatch(this.db, this.clock, input);
  }

  completeDispatch(input: { readonly approvalId: ApprovalId; readonly resultCiphertext: string; readonly resultDigest: Sha256Hex }): void {
    completeApprovalDispatch(this.db, this.clock, input);
  }

  markUncertain(input: { readonly approvalId: ApprovalId; readonly reason: string }): void {
    markApprovalUncertain(this.db, this.clock, input);
  }

  executeWithClaim<TResult>(input: ExecuteWithClaimInput<TResult>): Promise<ExecuteWithClaimOutcome<TResult>> {
    return executeApprovalWithClaim(
      {
        db: this.db,
        vault: this.vault,
        port: this,
        getApproval: (approvalId, ownerUserId) => this.getApproval(approvalId, ownerUserId),
      },
      input,
    );
  }

  cancelApprovalsForScope(
    witness: StopOnlyWitness | AuthorizedResource<'session' | 'workspace'>,
    options?: { readonly reason?: string },
  ): CancelScopeResult {
    return cancelApprovalsInScope(this.db, this.clock, witness, options?.reason ?? 'cancelled_by_scope');
  }
}
