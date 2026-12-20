import { z } from 'zod';
import {
  type DotId,
  type McpServerId,
  type Sha256Hex,
  type UserId,
  type UserRole,
  type UserStatus,
  type UtcIsoTimestamp,
} from '@yidot/protocol';

/** Strictly 5 skill layers ordered from lowest to highest precedence. */
export const SkillLayerSourceSchema = z.enum([
  'builtin',
  'host',
  'project',
  'managed',
  'workspace',
]);
export type SkillLayerSource = z.infer<typeof SkillLayerSourceSchema>;

export const SKILL_LAYER_PRECEDENCE: readonly SkillLayerSource[] = [
  'builtin',
  'host',
  'project',
  'managed',
  'workspace',
];

export const SkillSelectionPolicySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inherit') }),
  z.object({ mode: z.literal('disabled') }),
  z.object({ mode: z.literal('custom'), ids: z.array(z.string().min(1).max(128)) }),
]);
export type SkillSelectionPolicy = z.infer<typeof SkillSelectionPolicySchema>;

export const DotPromptsSchema = z.object({
  identity: z.string().max(64_000),
  soul: z.string().max(64_000),
  workflow: z.string().max(64_000),
  tools: z.string().max(64_000),
});
export type DotPrompts = z.infer<typeof DotPromptsSchema>;

export const DotPolicySchema = z.object({
  managedSkills: SkillSelectionPolicySchema,
  hostSkills: SkillSelectionPolicySchema,
  hostContextEnabled: z.boolean(),
  allowedMcpServerIds: z.array(z.string().min(1).max(128)),
  autoCompactEnabled: z.boolean(),
});
export type DotPolicy = z.infer<typeof DotPolicySchema>;

export interface DotProfileRecord {
  readonly dotId: DotId;
  readonly ownerUserId: UserId;
  readonly displayName: string;
  readonly avatarEmoji: string | null;
  readonly avatarColor: string | null;
  readonly avatarShape: string | null;
  readonly isDefault: boolean;
  readonly version: number;
  readonly prompts: DotPrompts;
  readonly policy: DotPolicy;
  readonly identityHash: Sha256Hex;
  readonly status: 'active' | 'archived';
  readonly createdAt: UtcIsoTimestamp;
  readonly updatedAt: UtcIsoTimestamp;
}

export interface DotPromptVersionRecord {
  readonly id: string;
  readonly dotId: DotId;
  readonly version: number;
  readonly prompts: DotPrompts;
  readonly identityHash: Sha256Hex;
  readonly createdAt: UtcIsoTimestamp;
}

export interface LiveUserPolicyContext {
  readonly userId: UserId;
  readonly role: UserRole;
  readonly status: UserStatus;
}

export interface EffectiveDotResolution {
  readonly dotId: DotId;
  readonly version: number;
  readonly isDefault: boolean;
  readonly displayName: string;
  readonly prompts: DotPrompts;
  readonly effectivePolicy: DotPolicy;
  readonly downgradedHostCapabilities: boolean;
  readonly identityHash: Sha256Hex;
  readonly policyHash: Sha256Hex;
}

export interface SkillLayerRoot {
  readonly source: SkillLayerSource;
  readonly rootDir: string;
  readonly disabledIds?: ReadonlySet<string>;
}

export interface SkillEntry {
  readonly id: string;
  readonly source: SkillLayerSource;
  readonly resolvedPath: string;
  readonly definitionHash: Sha256Hex;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly overrides: readonly SkillLayerSource[];
}

export interface SkillManifest {
  readonly schemaVersion: 1;
  readonly hash: Sha256Hex;
  readonly selected: readonly SkillEntry[];
  readonly conflicts: readonly string[];
  readonly missingManagedIds: readonly string[];
  readonly missingHostIds: readonly string[];
}

export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()),
    cwd: z.string().min(1).optional(),
  }),
  z.object({
    transport: z.literal('streamable-http'),
    url: z.string().url(),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

const NonWildcardToolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((name) => !name.includes('*'), 'Wildcard tool names are forbidden (INV-L2-06)');

export const McpServerPolicySchema = z.object({
  allowedToolNames: z.array(NonWildcardToolNameSchema),
  requireApprovalTools: z.array(NonWildcardToolNameSchema).default([]),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
});
export type McpServerPolicy = z.infer<typeof McpServerPolicySchema>;

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
}

export interface McpToolBinding {
  readonly serverId: McpServerId;
  readonly serverName: string;
  readonly originalName: string;
  readonly registeredName: string;
  readonly description: string;
  readonly requireApproval: boolean;
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  readonly inputSchemaDigest: Sha256Hex;
}

export interface McpManifest {
  readonly schemaVersion: 1;
  readonly hash: Sha256Hex;
  readonly servers: readonly {
    readonly serverId: McpServerId;
    readonly serverName: string;
    readonly transport: 'stdio' | 'streamable-http';
    readonly tools: readonly McpToolBinding[];
    readonly definitionDigest: Sha256Hex;
  }[];
  readonly conflicts: readonly string[];
  readonly missingServerIds: readonly McpServerId[];
}
