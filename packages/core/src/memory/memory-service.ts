import crypto from 'node:crypto';
import {
  MemoryProvenanceSchema,
  YiDotError,
  parseMemoryId,
  toUtcIsoTimestamp,
  type MemoryId,
  type MemoryItem,
  type WorkspaceId,
} from '@yidot/protocol';
import type { DatabaseContext } from '../db/index.js';
import type { AuditSink } from '../observability/index.js';
import type { AuthPrincipal, ExecutionContextTag, SecurityKernel } from '../security/index.js';
import {
  MEMORY_COLUMNS,
  MemoryRowSchema,
  SearchRowSchema,
  assertNotReservedKey,
  escapeLikePattern,
  rowToMemoryItem,
} from './memory-codec.js';
import type { MemoryCreateInput, MemorySearchResult, MemoryUpdateInput } from './types.js';

/**
 * Single-source SQLite workspace memory store (INV-L3-03, INV-L3-04, INV-L3-06):
 * - All writes run inside BEGIN IMMEDIATE syncing memory_items, memory_versions,
 *   memory_fts, and workspaces.memory_store_revision atomically.
 * - Soft-delete forget() never touches messages.
 * - Search uses FTS5 trigram for >= 3 code-point tokens and safe LIKE ESCAPE fallback
 *   for shorter tokens (e.g. 1-2 char Chinese terms), always filtering is_reserved_platform = 0.
 */
export class MemoryService {
  private readonly db: DatabaseContext;
  private readonly security: SecurityKernel;
  private readonly audit: AuditSink | undefined;
  private readonly now: () => Date;

  constructor(options: {
    readonly db: DatabaseContext;
    readonly security: SecurityKernel;
    readonly audit?: AuditSink;
    readonly now?: () => Date;
  }) {
    this.db = options.db;
    this.security = options.security;
    this.audit = options.audit;
    this.now = options.now ?? (() => new Date());
  }

  create(actor: AuthPrincipal, ctx: ExecutionContextTag, input: MemoryCreateInput): MemoryItem {
    this.security.authorizeMemoryWrite(actor, ctx);
    assertNotReservedKey(input.canonicalKey);
    const provenance = MemoryProvenanceSchema.parse(input.provenance);
    const memoryId = parseMemoryId(`mem_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    const provenanceJson = JSON.stringify(provenance);
    const canonicalKey = input.canonicalKey ?? null;

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO memory_items(
             id, workspace_id, kind, title, content, canonical_key, is_reserved_platform,
             status, importance, confidence, valid_from, valid_until, expires_at,
             revision, provenance_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          memoryId,
          ctx.workspaceId,
          input.kind,
          input.title,
          input.content,
          canonicalKey,
          input.importance ?? 0.5,
          input.confidence ?? 1.0,
          input.validFrom ?? null,
          input.validUntil ?? null,
          input.expiresAt ?? null,
          provenanceJson,
          nowIso,
          nowIso,
        );
      this.db
        .prepareCached(
          `INSERT INTO memory_fts(memory_id, workspace_id, title, content, canonical_key) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(memoryId, ctx.workspaceId, input.title, input.content, canonicalKey ?? '');
      this.appendVersion(memoryId, ctx.workspaceId, 1, 'create', actor.userId, {
        memoryId,
        kind: input.kind,
        title: input.title,
        content: input.content,
        canonicalKey,
        status: 'active',
        revision: 1,
      }, provenanceJson, nowIso);
      this.bumpWorkspaceRevision(ctx.workspaceId, nowIso);
    }, 'immediate');

    this.audit?.append({
      actorUserId: actor.userId,
      action: 'memory.created',
      resourceKind: 'memory',
      resourceId: memoryId,
      metadata: { workspaceId: ctx.workspaceId, revision: 1 },
    });
    return this.requireById(ctx.workspaceId, memoryId);
  }

  update(
    actor: AuthPrincipal,
    ctx: ExecutionContextTag,
    memoryId: MemoryId,
    input: MemoryUpdateInput,
  ): MemoryItem {
    this.security.authorizeMemoryWrite(actor, ctx);
    const provenance = MemoryProvenanceSchema.parse(input.provenance);
    const nowIso = toUtcIsoTimestamp(this.now());
    const provenanceJson = JSON.stringify(provenance);

    this.db.transaction(() => {
      const existing = this.requireActiveForCas(ctx.workspaceId, memoryId, input.expectedRevision);
      const nextRevision = existing.revision + 1;
      const nextKind = input.kind ?? existing.kind;
      const nextTitle = input.title ?? existing.title;
      const nextContent = input.content ?? existing.content;
      const info = this.db
        .prepareCached(
          `UPDATE memory_items
           SET kind = ?, title = ?, content = ?, importance = ?, confidence = ?,
               valid_until = ?, expires_at = ?, revision = ?, provenance_json = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND is_reserved_platform = 0 AND revision = ?`,
        )
        .run(
          nextKind,
          nextTitle,
          nextContent,
          input.importance ?? existing.importance,
          input.confidence ?? existing.confidence,
          input.validUntil !== undefined ? input.validUntil : existing.valid_until,
          input.expiresAt !== undefined ? input.expiresAt : existing.expires_at,
          nextRevision,
          provenanceJson,
          nowIso,
          memoryId,
          ctx.workspaceId,
          input.expectedRevision,
        );
      if (info.changes !== 1) throw new YiDotError('REVISION_CONFLICT', 'Memory update CAS failed', 409);
      this.db.prepareCached('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
      this.db
        .prepareCached(
          `INSERT INTO memory_fts(memory_id, workspace_id, title, content, canonical_key) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(memoryId, ctx.workspaceId, nextTitle, nextContent, existing.canonical_key ?? '');
      this.appendVersion(memoryId, ctx.workspaceId, nextRevision, 'update', actor.userId, {
        memoryId,
        kind: nextKind,
        title: nextTitle,
        content: nextContent,
        revision: nextRevision,
      }, provenanceJson, nowIso);
      this.bumpWorkspaceRevision(ctx.workspaceId, nowIso);
    }, 'immediate');

    return this.requireById(ctx.workspaceId, memoryId);
  }

  forget(
    actor: AuthPrincipal,
    ctx: ExecutionContextTag,
    memoryId: MemoryId,
    expectedRevision: number,
  ): void {
    this.security.authorizeMemoryWrite(actor, ctx);
    const nowIso = toUtcIsoTimestamp(this.now());

    this.db.transaction(() => {
      const existing = this.requireActiveForCas(ctx.workspaceId, memoryId, expectedRevision);
      const nextRevision = existing.revision + 1;
      this.db
        .prepareCached(
          `UPDATE memory_items
           SET status = 'deleted', revision = ?, deleted_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND is_reserved_platform = 0 AND revision = ?`,
        )
        .run(nextRevision, nowIso, nowIso, memoryId, ctx.workspaceId, expectedRevision);
      this.db.prepareCached('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
      this.appendVersion(
        memoryId,
        ctx.workspaceId,
        nextRevision,
        'forget',
        actor.userId,
        { memoryId, status: 'deleted', revision: nextRevision },
        existing.provenance_json,
        nowIso,
      );
      this.bumpWorkspaceRevision(ctx.workspaceId, nowIso);
    }, 'immediate');
  }

  list(actor: AuthPrincipal, workspaceId: WorkspaceId, limit = 100): readonly MemoryItem[] {
    this.security.authorizeResource(actor, { kind: 'workspace', id: workspaceId }, 'read');
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepareCached(
        `SELECT ${MEMORY_COLUMNS} FROM memory_items
         WHERE workspace_id = ? AND is_reserved_platform = 0 AND status = 'active'
         ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(workspaceId, safeLimit);
    return rows.map((raw) => rowToMemoryItem(MemoryRowSchema.parse(raw)));
  }

  search(
    actor: AuthPrincipal,
    workspaceId: WorkspaceId,
    rawQuery: string,
    limit = 20,
  ): readonly MemorySearchResult[] {
    this.security.authorizeResource(actor, { kind: 'workspace', id: workspaceId }, 'read');
    const trimmed = rawQuery.trim();
    if (trimmed.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
    const canUseTrigram = tokens.length > 0 && tokens.every((t) => Array.from(t).length >= 3);

    if (canUseTrigram) {
      const ftsQuery = tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(' ');
      const rows = this.db
        .prepareCached(
          `SELECT m.id, m.workspace_id, m.kind, m.title, m.content, m.canonical_key, m.status,
                  m.importance, m.confidence, m.valid_from, m.valid_until, m.expires_at,
                  m.revision, m.provenance_json, m.created_at, m.updated_at, m.deleted_at,
                  bm25(memory_fts, 0, 0, 3, 1, 2) AS rank,
                  snippet(memory_fts, 3, '[', ']', '...', 32) AS snippet
           FROM memory_fts
           JOIN memory_items m ON m.id = memory_fts.memory_id
           WHERE memory_fts.workspace_id = ? AND memory_fts MATCH ?
             AND m.is_reserved_platform = 0 AND m.status = 'active'
           ORDER BY rank ASC, m.importance DESC LIMIT ?`,
        )
        .all(workspaceId, ftsQuery, safeLimit);
      return rows.map((raw) => {
        const parsed = SearchRowSchema.parse(raw);
        return Object.freeze({
          item: rowToMemoryItem(parsed),
          rank: parsed.rank,
          snippet: parsed.snippet,
          matchStrategy: 'fts5_trigram' as const,
        });
      });
    }

    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const rows = this.db
      .prepareCached(
        `SELECT ${MEMORY_COLUMNS} FROM memory_items
         WHERE workspace_id = ? AND is_reserved_platform = 0 AND status = 'active'
           AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR COALESCE(canonical_key, '') LIKE ? ESCAPE '\\')
         ORDER BY importance DESC, updated_at DESC LIMIT ?`,
      )
      .all(workspaceId, pattern, pattern, pattern, safeLimit);
    return rows.map((raw) => {
      const parsed = MemoryRowSchema.parse(raw);
      return Object.freeze({
        item: rowToMemoryItem(parsed),
        rank: -parsed.importance,
        snippet: parsed.content.slice(0, 120),
        matchStrategy: 'short_token_like' as const,
      });
    });
  }

  private requireActiveForCas(workspaceId: WorkspaceId, memoryId: MemoryId, expectedRevision: number) {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT ${MEMORY_COLUMNS} FROM memory_items
         WHERE id = ? AND workspace_id = ? AND is_reserved_platform = 0 AND status = 'active'`,
      )
      .get(memoryId, workspaceId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Memory item not found', 404);
    const row = MemoryRowSchema.parse(raw);
    if (row.revision !== expectedRevision) {
      throw new YiDotError(
        'REVISION_CONFLICT',
        `Memory revision conflict: expected ${expectedRevision}, actual ${row.revision}`,
        409,
      );
    }
    return row;
  }

  private appendVersion(
    memoryId: MemoryId,
    workspaceId: WorkspaceId,
    revision: number,
    changeType: 'create' | 'update' | 'forget',
    actorId: string,
    snapshot: Record<string, unknown>,
    provenanceJson: string,
    createdAt: string,
  ): void {
    this.db
      .prepareCached(
        `INSERT INTO memory_versions(
           id, memory_id, workspace_id, revision, change_type, actor_type, actor_id,
           snapshot_json, provenance_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, ?)`,
      )
      .run(
        `mv_${crypto.randomUUID()}`,
        memoryId,
        workspaceId,
        revision,
        changeType,
        actorId,
        JSON.stringify(snapshot),
        provenanceJson,
        createdAt,
      );
  }

  private bumpWorkspaceRevision(workspaceId: WorkspaceId, updatedAt: string): void {
    this.db
      .prepareCached(
        `UPDATE workspaces SET memory_store_revision = memory_store_revision + 1, updated_at = ? WHERE id = ?`,
      )
      .run(updatedAt, workspaceId);
  }

  private requireById(workspaceId: WorkspaceId, memoryId: MemoryId): MemoryItem {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT ${MEMORY_COLUMNS} FROM memory_items WHERE id = ? AND workspace_id = ? AND is_reserved_platform = 0`,
      )
      .get(memoryId, workspaceId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Memory item not found', 404);
    return rowToMemoryItem(MemoryRowSchema.parse(raw));
  }
}
