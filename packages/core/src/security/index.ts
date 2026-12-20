// Public entrypoint for L6 Security, ACL & Unified Approval Engine.
// INVARIANT: Private capability witness symbols (`AUTH_WITNESS_CAP`, `HOST_EXEC_WITNESS_CAP`,
// `STOP_ONLY_WITNESS_CAP`, `MOUNT_PLAN_WITNESS_CAP`) MUST NEVER be exported here.

export {
  MAX_SECRET_PLAINTEXT_BYTES,
  canonicalJson,
  computeSha256Hex,
} from './crypto-primitives.js';
export {
  SecretsVault,
  type SecretsVaultKeyEntry,
  type SecretsVaultOptions,
} from './crypto-vault.js';
export { buildMachineCallbackPayload } from './auth-helpers.js';
export {
  SecurityKernel,
  type IssuedSessionCookie,
  type SecurityKernelOptions,
} from './auth-and-acl.js';
export {
  MountConfinementPolicy,
  RawContainerMountSchema,
  formatDockerMountArgs,
  type MountConfinementPolicyOptions,
  type RawContainerMount,
} from './mount-confinement.js';
export {
  IdempotencyLedger,
  type IdempotencyLedgerOptions,
  type RunIdempotentInput,
  type RunIdempotentResult,
} from './idempotency-ledger.js';
export {
  ApprovalLedger,
  type ApprovalLedgerOptions,
} from './approval-ledger.js';
export type {
  CancelScopeResult,
  DecideApprovalResult,
  ExecuteWithClaimInput,
  ExecuteWithClaimOutcome,
  IssueGrantInput,
  ProposeApprovalInput,
  RevokeGrantResult,
} from './approval-codec.js';
export {
  AccessSurfaceSchema,
  ApprovalRecordSchema,
  ApprovalSourceRuntimeSchema,
  GrantRecordSchema,
  GrantScopeKindSchema,
  SYSTEM_CLOCK,
  SealedEnvelopeSchema,
  SecretPurposeSchema,
  TokenPurposeSchema,
  parseSealedEnvelope,
  type AccessSurface,
  type ApprovalRecord,
  type ApprovalSourceRuntime,
  type AuthPrincipal,
  type AuthorizedResource,
  type Clock,
  type DeviceDispatchTransport,
  type ExecutionContextTag,
  type GrantRecord,
  type GrantScopeKind,
  type HostExecutionWitness,
  type ResourceAction,
  type ResourceTarget,
  type SealedEnvelope,
  type SecretAadContext,
  type SecretPurpose,
  type StopOnlyWitness,
  type SyncResult,
  type TokenPurpose,
  type VerifiedMountPlan,
  type VerifiedMountSpec,
} from './types.js';
