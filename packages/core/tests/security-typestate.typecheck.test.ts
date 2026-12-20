import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  type ApprovalDispatchPort,
  type ApprovalId,
  type RequestId,
  type SessionId,
  type Sha256Hex,
  type UserId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';
import * as corePublic from '../src/index.js';
import * as securityPublic from '../src/security/index.js';
import {
  formatDockerMountArgs,
  type ApprovalLedger,
  type AuthPrincipal,
  type AuthorizedResource,
  type HostExecutionWitness,
  type IdempotencyLedger,
  type SealedEnvelope,
  type SecretsVault,
  type SecurityKernel,
  type StopOnlyWitness,
  type VerifiedMountPlan,
} from '../src/index.js';

/**
 * Compile-time negative typestate & capability witness proofs.
 * Enforced by `tsc --noEmit -p packages/core/tsconfig.tests.json` inside `npm run check`.
 * Removing ANY `@ts-expect-error` below turns CI red.
 */
function assertExternalCodeCannotForgeWitnesses(
  actor: AuthPrincipal,
  userId: UserId,
  approvalId: ApprovalId,
  sessionId: SessionId,
  ts: UtcIsoTimestamp,
  digest: Sha256Hex,
): void {
  // @ts-expect-error Private AUTH_WITNESS_CAP symbol is not exported; AuthorizedResource cannot be forged
  const forgedAuth: AuthorizedResource<'approval'> = {
    kind: 'approval',
    resourceId: approvalId,
    ownerUserId: userId,
    actor,
    action: 'decide',
  };
  void forgedAuth;

  // @ts-expect-error Private HOST_EXEC_WITNESS_CAP symbol is not exported; HostExecutionWitness cannot be forged
  const forgedHost: HostExecutionWitness = {
    ownerUserId: userId,
    verifiedAt: ts,
    revocationEpoch: 0,
  };
  void forgedHost;

  // @ts-expect-error Private STOP_ONLY_WITNESS_CAP symbol is not exported; StopOnlyWitness cannot be forged
  const forgedStop: StopOnlyWitness = {
    ownerUserId: userId,
    sessionId,
    actorUserId: userId,
  };
  void forgedStop;

  // @ts-expect-error Private MOUNT_PLAN_WITNESS_CAP symbol is not exported; VerifiedMountPlan cannot be forged
  const forgedMount: VerifiedMountPlan = {
    mounts: [],
    allowlistDigest: digest,
    validatedAt: ts,
  };
  void forgedMount;

  // @ts-expect-error Plain object cannot satisfy VerifiedMountPlan in proof-carrying Docker formatter
  formatDockerMountArgs({ mounts: [], allowlistDigest: digest, validatedAt: ts });
}

function assertWitnessSymbolsAreNotExported(): void {
  // @ts-expect-error AUTH_WITNESS_CAP MUST NOT be exported from @yidot/core
  void corePublic.AUTH_WITNESS_CAP;
  // @ts-expect-error HOST_EXEC_WITNESS_CAP MUST NOT be exported from @yidot/core
  void corePublic.HOST_EXEC_WITNESS_CAP;
  // @ts-expect-error STOP_ONLY_WITNESS_CAP MUST NOT be exported from @yidot/core
  void corePublic.STOP_ONLY_WITNESS_CAP;
  // @ts-expect-error MOUNT_PLAN_WITNESS_CAP MUST NOT be exported from @yidot/core
  void corePublic.MOUNT_PLAN_WITNESS_CAP;
  // @ts-expect-error AUTH_WITNESS_CAP MUST NOT be exported from security barrel
  void securityPublic.AUTH_WITNESS_CAP;
}

function assertIdempotencyRejectsAsyncCallbacks(
  ledger: IdempotencyLedger,
  userId: UserId,
  requestId: RequestId,
  digest: Sha256Hex,
): void {
  const OkSchema = z.object({ ok: z.boolean() });

  ledger.runIdempotent({
    ownerUserId: userId,
    scope: 'test.async',
    requestId,
    payloadDigest: digest,
    responseSchema: OkSchema,
    // @ts-expect-error INV-L6-10: async callbacks MUST be rejected at compile time
    execute: async () => ({ ok: true }),
  });

  const PromiseSchema = z.custom<Promise<number>>(() => true);
  ledger.runIdempotent({
    ownerUserId: userId,
    scope: 'test.promise',
    requestId,
    payloadDigest: digest,
    responseSchema: PromiseSchema,
    // @ts-expect-error INV-L6-10: PromiseLike return types collapse SyncResult<T> to never
    execute: () => Promise.resolve(42),
  });
}

function assertBrandedPrimitivesAndDistributiveWitnessSafety(
  vault: SecretsVault,
  kernel: SecurityKernel,
  ledger: ApprovalLedger,
  actor: AuthPrincipal,
  userId: UserId,
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  wsWitness: AuthorizedResource<'workspace'>,
  stopWitness: StopOnlyWitness,
  unionWitness: AuthorizedResource<'session' | 'workspace'>,
): void {
  // @ts-expect-error Bare string is not assignable to UtcIsoTimestamp
  const badTs: UtcIsoTimestamp = '2026-12-20T09:00:00+08:00';
  void badTs;

  // @ts-expect-error Bare string is not assignable to SealedEnvelope
  const badEnv: SealedEnvelope = 'v1:k1:a:b:c';
  void badEnv;

  // @ts-expect-error Bare string is not assignable to SealedEnvelope parameter
  vault.open({ ownerUserId: userId, recordId: 'r1', purpose: 'provider.api_key' }, 'v1:k1:a:b:c', z.string());

  // @ts-expect-error Workspace target cannot take SessionId
  kernel.authorizeResource(actor, { kind: 'workspace', id: sessionId }, 'read');

  // @ts-expect-error Workspace witness cannot be passed to decideApproval (requires approval witness)
  ledger.decideApproval(wsWitness, {
    requestId: 'req_1',
    parametersDigest: 'a'.repeat(64),
    decision: 'approve',
  });

  // @ts-expect-error StopOnlyWitness cannot be passed to decideApproval
  ledger.decideApproval(stopWitness, {
    requestId: 'req_2',
    parametersDigest: 'a'.repeat(64),
    decision: 'approve',
  });

  // @ts-expect-error Workspace witness cannot revoke a grant
  ledger.revokeGrant(wsWitness);

  // Positive proof: distributive AuthorizedResource<'session' | 'workspace'> narrows resourceId automatically
  if (unionWitness.kind === 'session') {
    expectTypeOf(unionWitness.resourceId).toEqualTypeOf<SessionId>();
  } else {
    expectTypeOf(unionWitness.resourceId).toEqualTypeOf<WorkspaceId>();
  }
  void workspaceId;
}

describe('Suite 1: L6 compile-time capability witnesses & typestate guarantees', () => {
  it('keeps all capability witness symbols strictly unexported at runtime and proves ApprovalLedger implements ApprovalDispatchPort', () => {
    expectTypeOf<ApprovalLedger>().toMatchTypeOf<ApprovalDispatchPort>();

    const forbiddenNames = [
      'AUTH_WITNESS_CAP',
      'HOST_EXEC_WITNESS_CAP',
      'STOP_ONLY_WITNESS_CAP',
      'MOUNT_PLAN_WITNESS_CAP',
    ];
    for (const name of forbiddenNames) {
      expect(name in corePublic).toBe(false);
      expect(name in securityPublic).toBe(false);
    }
    expect(
      Object.getOwnPropertySymbols(corePublic).filter((s) => s !== Symbol.toStringTag),
    ).toHaveLength(0);
    expect(
      Object.getOwnPropertySymbols(securityPublic).filter((s) => s !== Symbol.toStringTag),
    ).toHaveLength(0);
    expect(Object.values(corePublic).filter((v) => typeof v === 'symbol')).toHaveLength(0);
    expect(Object.values(securityPublic).filter((v) => typeof v === 'symbol')).toHaveLength(0);

    expect(typeof assertExternalCodeCannotForgeWitnesses).toBe('function');
    expect(typeof assertWitnessSymbolsAreNotExported).toBe('function');
    expect(typeof assertIdempotencyRejectsAsyncCallbacks).toBe('function');
    expect(typeof assertBrandedPrimitivesAndDistributiveWitnessSafety).toBe('function');
  });
});
