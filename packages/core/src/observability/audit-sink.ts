import crypto from 'node:crypto';
import { toUtcIsoTimestamp, YiDotError } from '@yidot/protocol';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import {
  AuditEventInputSchema,
  AuditEventRowSchema,
  AuditMetadataValueSchema,
  SENSITIVE_LOG_KEY_REGEX,
  type AuditEventInput,
  type AuditEventRecord,
  type AuditMetadataValue,
  type AuditQueryFilter,
} from './types.js';

const AuditMetadataMapSchema = z.record(z.string(), AuditMetadataValueSchema);

function assertNoForbiddenMetadataKeys(metadata: Readonly<Record<string, AuditMetadataValue>>): void {
  for (const key of Object.keys(metadata)) {
    if (SENSITIVE_LOG_KEY_REGEX.test(key)) {
      throw new YiDotError(
        'VALIDATION_FAILED',
        `Audit metadata key '${key}' is forbidden (secret or body content)`,
        400,
      );
    }
  }
}

export class AuditSink {
  private readonly db: DatabaseContext;
  private readonly now: () => Date;

  constructor(db: DatabaseContext, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  append(input: AuditEventInput): AuditEventRecord {
    const parsed = AuditEventInputSchema.parse(input);
    assertNoForbiddenMetadataKeys(parsed.metadata);
    const id = `aud_${crypto.randomUUID()}`;
    const createdAt = toUtcIsoTimestamp(this.now());
    const metadataJson = JSON.stringify(parsed.metadata);

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO audit_events(id, actor_user_id, action, resource_kind, resource_id, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          parsed.actorUserId,
          parsed.action,
          parsed.resourceKind,
          parsed.resourceId,
          metadataJson,
          createdAt,
        );
    }, 'immediate');

    return Object.freeze({
      id,
      actorUserId: parsed.actorUserId,
      action: parsed.action,
      resourceKind: parsed.resourceKind,
      resourceId: parsed.resourceId,
      metadata: Object.freeze({ ...parsed.metadata }),
      createdAt,
    });
  }

  query(filter: AuditQueryFilter = {}): readonly AuditEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.actorUserId !== undefined) {
      clauses.push('actor_user_id = ?');
      params.push(filter.actorUserId);
    }
    if (filter.action !== undefined) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter.resourceKind !== undefined) {
      clauses.push('resource_kind = ?');
      params.push(filter.resourceKind);
    }
    if (filter.resourceId !== undefined) {
      clauses.push('resource_id = ?');
      params.push(filter.resourceId);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1_000));
    params.push(limit);

    const rows = this.db
      .prepareCached(
        `SELECT id, actor_user_id, action, resource_kind, resource_id, metadata_json, created_at
         FROM audit_events
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params);

    return rows.map((raw) => {
      const row = AuditEventRowSchema.parse(raw);
      const parsedMeta: unknown = JSON.parse(row.metadata_json);
      const metadata = AuditMetadataMapSchema.parse(parsedMeta);
      return Object.freeze({
        id: row.id,
        actorUserId: row.actor_user_id,
        action: row.action,
        resourceKind: row.resource_kind,
        resourceId: row.resource_id,
        metadata: Object.freeze({ ...metadata }),
        createdAt: row.created_at,
      });
    });
  }
}
