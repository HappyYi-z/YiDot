import { z } from 'zod';
import {
  RequestIdSchema,
  Sha256HexSchema,
  UserIdSchema,
  YiDotError,
  toUtcIsoTimestamp,
  type RequestId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import { SYSTEM_CLOCK, type Clock, type SyncResult } from './types.js';

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

const ScopeSchema = z
  .string()
  .trim()
  .min(1, 'Idempotency scope must not be empty')
  .max(128, 'Idempotency scope must not exceed 128 characters')
  .refine((v) => !CONTROL_CHAR_REGEX.test(v), 'Idempotency scope contains control characters');

const IdempotencyRowSchema = z.object({
  payload_digest: Sha256HexSchema,
  response_json: z.string(),
});

export interface IdempotencyLedgerOptions {
  readonly db: DatabaseContext;
  readonly clock?: Clock;
}

export interface RunIdempotentInput<T> {
  readonly ownerUserId: UserId;
  readonly scope: string;
  readonly requestId: RequestId;
  readonly payloadDigest: Sha256Hex;
  readonly resourceId?: string;
  readonly responseSchema: z.ZodType<T>;
  readonly execute: () => SyncResult<T>;
}

export interface RunIdempotentResult<T> {
  readonly response: T;
  readonly deduplicated: boolean;
}

function isPromiseLikeValue(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  return 'then' in value && typeof value.then === 'function';
}

export class IdempotencyLedger {
  private readonly db: DatabaseContext;
  private readonly clock: Clock;

  constructor(options: IdempotencyLedgerOptions) {
    this.db = options.db;
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  runIdempotent<T>(input: RunIdempotentInput<T>): RunIdempotentResult<T> {
    const ownerUserId = UserIdSchema.parse(input.ownerUserId);
    const scope = ScopeSchema.parse(input.scope);
    const requestId = RequestIdSchema.parse(input.requestId);
    const payloadDigest = Sha256HexSchema.parse(input.payloadDigest);

    return this.db.transaction(() => {
      const existingRaw: unknown = this.db
        .prepareCached(
          `SELECT payload_digest, response_json
           FROM idempotency_keys
           WHERE owner_user_id = ? AND scope = ? AND request_id = ?`,
        )
        .get(ownerUserId, scope, requestId);

      if (existingRaw !== undefined) {
        const existing = IdempotencyRowSchema.parse(existingRaw);
        if (existing.payload_digest !== payloadDigest) {
          throw new YiDotError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key '${requestId}' in scope '${scope}' was already used with a different payload digest`,
            409,
            { scope, requestId },
          );
        }
        let decodedJson: unknown;
        try {
          decodedJson = JSON.parse(existing.response_json);
        } catch {
          throw new YiDotError('INTERNAL_ERROR', 'Corrupted cached idempotency response JSON', 500);
        }
        const parsedStored = input.responseSchema.safeParse(decodedJson);
        if (!parsedStored.success) {
          throw new YiDotError('INTERNAL_ERROR', 'Cached idempotency response failed schema validation', 500);
        }
        return {
          response: parsedStored.data,
          deduplicated: true,
        };
      }

      const rawResult: unknown = input.execute();
      if (isPromiseLikeValue(rawResult)) {
        throw new YiDotError(
          'INTERNAL_ERROR',
          'Asynchronous PromiseLike callbacks are forbidden inside synchronous IdempotencyLedger transactions',
          500,
        );
      }

      const validated = input.responseSchema.parse(rawResult);
      const serialized = JSON.stringify(validated);
      if (serialized === undefined) {
        throw new YiDotError('VALIDATION_FAILED', 'Idempotent response must be JSON-serializable', 400);
      }

      const createdAt = toUtcIsoTimestamp(this.clock.now());
      this.db
        .prepareCached(
          `INSERT INTO idempotency_keys(
             owner_user_id, scope, request_id, payload_digest, resource_id, response_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ownerUserId,
          scope,
          requestId,
          payloadDigest,
          input.resourceId ?? null,
          serialized,
          createdAt,
        );

      return {
        response: validated,
        deduplicated: false,
      };
    }, 'immediate');
  }
}
