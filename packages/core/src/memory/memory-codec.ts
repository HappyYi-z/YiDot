import {
  MemoryIdSchema,
  MemoryKindSchema,
  MemoryProvenanceSchema,
  MemoryStatusSchema,
  OWNER_PREFERRED_ADDRESS_KEY,
  WorkspaceIdSchema,
  YiDotError,
  type MemoryItem,
} from '@yidot/protocol';
import { z } from 'zod';

export const MEMORY_COLUMNS =
  'id, workspace_id, kind, title, content, canonical_key, status, importance, confidence, valid_from, valid_until, expires_at, revision, provenance_json, created_at, updated_at, deleted_at';

export const MemoryRowSchema = z.object({
  id: MemoryIdSchema,
  workspace_id: WorkspaceIdSchema,
  kind: MemoryKindSchema,
  title: z.string(),
  content: z.string(),
  canonical_key: z.string().nullable(),
  status: MemoryStatusSchema,
  importance: z.number(),
  confidence: z.number(),
  valid_from: z.string().nullable(),
  valid_until: z.string().nullable(),
  expires_at: z.string().nullable(),
  revision: z.number().int().positive(),
  provenance_json: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
});

export const SearchRowSchema = MemoryRowSchema.extend({
  rank: z.number(),
  snippet: z.string(),
});

export function rowToMemoryItem(raw: z.infer<typeof MemoryRowSchema>): MemoryItem {
  const provenanceRaw: unknown = JSON.parse(raw.provenance_json);
  const provenance = MemoryProvenanceSchema.parse(provenanceRaw);
  return Object.freeze({
    memoryId: raw.id,
    workspaceId: raw.workspace_id,
    kind: raw.kind,
    title: raw.title,
    content: raw.content,
    canonicalKey: raw.canonical_key,
    status: raw.status,
    importance: raw.importance,
    confidence: raw.confidence,
    validFrom: raw.valid_from,
    validUntil: raw.valid_until,
    expiresAt: raw.expires_at,
    revision: raw.revision,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    deletedAt: raw.deleted_at,
    provenance,
  });
}

export function escapeLikePattern(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function assertNotReservedKey(canonicalKey: string | null | undefined): void {
  if (canonicalKey === OWNER_PREFERRED_ADDRESS_KEY) {
    throw new YiDotError(
      'FORBIDDEN',
      'Reserved platform memory key cannot be accessed through MemoryService',
      403,
    );
  }
}
