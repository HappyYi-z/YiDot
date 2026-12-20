import { z } from 'zod';

export const MemoryKindSchema = z.enum(['fact', 'decision', 'lesson', 'open_loop']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryStatusSchema = z.enum([
  'active',
  'proposed',
  'conflicted',
  'superseded',
  'deleted',
]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemorySourceTypeSchema = z.enum([
  'web_user',
  'agent_runtime',
  'schedule',
  'migration',
]);
export type MemorySourceType = z.infer<typeof MemorySourceTypeSchema>;

export const MemoryProvenanceSchema = z.object({
  sourceType: MemorySourceTypeSchema,
  sourceId: z.string().min(1).nullable().optional(),
  sessionId: z.string().min(1).nullable().optional(),
  observedAt: z.string().min(1),
});
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;

export const MemoryItemSchema = z.object({
  memoryId: z.string().min(1),
  workspaceId: z.string().min(1),
  kind: MemoryKindSchema,
  title: z.string().max(256),
  content: z.string().min(1),
  canonicalKey: z.string().max(256).nullable().optional(),
  status: MemoryStatusSchema,
  importance: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  validFrom: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  revision: z.number().int().positive(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  deletedAt: z.string().nullable().optional(),
  provenance: MemoryProvenanceSchema,
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const OWNER_PREFERRED_ADDRESS_KEY = 'yidot.owner.preferred_address' as const;
