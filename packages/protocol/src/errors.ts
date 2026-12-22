import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'HOST_EXECUTION_FORBIDDEN',
  'HOME_WORKSPACE_IMMUTABLE',
  'REVISION_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'INPUT_CONFLICT',
  'ENGINE_UNSUPPORTED',
  'ENGINE_IMMUTABLE',
  'DURABLE_DATABASE_OWNED',
  'DURABLE_SESSION_BLOCKED',
  'STALE_FENCE_EPOCH',
  'QUEUE_DIGEST_MISMATCH',
  'APPROVAL_TRANSITION_INVALID',
  'APPROVAL_DIGEST_MISMATCH',
  'APPROVAL_EXPIRED',
  'EFFECT_NOT_SENT',
  'EFFECT_UNCERTAIN',
  'GOAL_STOP_PENDING',
  'GOAL_LEASE_REQUIRED',
  'GOAL_BUDGET_EXHAUSTED',
  'GOAL_EVIDENCE_REQUIRED',
  'GRANT_INVALID',
  'MOUNT_POLICY_DENIED',
  'SCHEMA_DOWNGRADE_REFUSED',
  'SCHEMA_BACKUP_FAILED',
  'PROVIDER_ERROR',
  'PROVIDER_TIMEOUT',
  'TURN_ABORTED',
  'TOOL_NOT_ALLOWED',
  'TOOL_EXECUTION_FAILED',
  'MAX_STEPS_EXCEEDED',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export class YiDotError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'YiDotError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
