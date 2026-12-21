import crypto from 'node:crypto';
import {
  DotIdSchema,
  Sha256HexSchema,
  UserIdSchema,
  UtcIsoTimestampSchema,
  YiDotError,
  parseDotId,
  toUtcIsoTimestamp,
  type DotId,
  type Sha256Hex,
  type UserId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import type { AuditSink } from '../observability/index.js';
import { canonicalJson, computeSha256Hex } from '../security/index.js';
import {
  DotPolicySchema,
  DotPromptsSchema,
  type DotPolicy,
  type DotProfileRecord,
  type DotPromptVersionRecord,
  type DotPrompts,
  type EffectiveDotResolution,
  type LiveUserPolicyContext,
} from './types.js';

const DotRowSchema = z.object({
  id: DotIdSchema,
  owner_user_id: UserIdSchema,
  display_name: z.string().min(1),
  avatar_emoji: z.string().nullable(),
  avatar_color: z.string().nullable(),
  avatar_shape: z.string().nullable(),
  is_default: z.number().int(),
  version: z.number().int().positive(),
  prompts_json: z.string(),
  policy_json: z.string(),
  identity_hash: Sha256HexSchema,
  status: z.enum(['active', 'archived']),
  created_at: UtcIsoTimestampSchema,
  updated_at: UtcIsoTimestampSchema,
});

const DotPromptVersionRowSchema = z.object({
  id: z.string().min(1),
  dot_id: DotIdSchema,
  version: z.number().int().positive(),
  prompts_json: z.string(),
  identity_hash: Sha256HexSchema,
  created_at: UtcIsoTimestampSchema,
});

function computeIdentityHash(prompts: DotPrompts): Sha256Hex {
  return computeSha256Hex(canonicalJson(prompts));
}

function rowToDotRecord(raw: unknown): DotProfileRecord {
  const row = DotRowSchema.parse(raw);
  const promptsRaw: unknown = JSON.parse(row.prompts_json);
  const policyRaw: unknown = JSON.parse(row.policy_json);
  return Object.freeze({
    dotId: row.id,
    ownerUserId: row.owner_user_id,
    displayName: row.display_name,
    avatarEmoji: row.avatar_emoji,
    avatarColor: row.avatar_color,
    avatarShape: row.avatar_shape,
    isDefault: row.is_default === 1,
    version: row.version,
    prompts: Object.freeze(DotPromptsSchema.parse(promptsRaw)),
    policy: Object.freeze(DotPolicySchema.parse(policyRaw)),
    identityHash: row.identity_hash,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export interface CreateDotInput {
  readonly dotId?: DotId;
  readonly ownerUserId: UserId;
  readonly displayName: string;
  readonly avatarEmoji?: string | null;
  readonly avatarColor?: string | null;
  readonly avatarShape?: string | null;
  readonly isDefault?: boolean;
  readonly prompts: DotPrompts;
  readonly policy: DotPolicy;
}

export interface UpdateDotInput {
  readonly displayName?: string;
  readonly prompts?: DotPrompts;
  readonly policy?: DotPolicy;
}

export class DotRegistry {
  private readonly db: DatabaseContext;
  private readonly audit: AuditSink | undefined;
  private readonly now: () => Date;

  constructor(
    db: DatabaseContext,
    options?: { readonly audit?: AuditSink; readonly now?: () => Date },
  ) {
    this.db = db;
    this.audit = options?.audit;
    this.now = options?.now ?? (() => new Date());
  }

  create(input: CreateDotInput): DotProfileRecord {
    const prompts = DotPromptsSchema.parse(input.prompts);
    const policy = DotPolicySchema.parse(input.policy);
    const displayName = input.displayName.trim();
    if (displayName.length === 0) {
      throw new YiDotError('VALIDATION_FAILED', 'Dot displayName must not be empty', 400);
    }
    const dotId = input.dotId ?? parseDotId(`dot_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());
    const identityHash = computeIdentityHash(prompts);
    const promptsJson = canonicalJson(prompts);
    const policyJson = canonicalJson(policy);
    const isDefault = input.isDefault === true ? 1 : 0;

    this.db.transaction(() => {
      if (isDefault === 1) {
        this.db
          .prepareCached(
            `UPDATE dots SET is_default = 0, updated_at = ? WHERE owner_user_id = ? AND is_default = 1 AND status = 'active'`,
          )
          .run(nowIso, input.ownerUserId);
      }
      this.db
        .prepareCached(
          `INSERT INTO dots(
             id, owner_user_id, display_name, avatar_emoji, avatar_color, avatar_shape,
             is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          dotId,
          input.ownerUserId,
          displayName,
          input.avatarEmoji ?? null,
          input.avatarColor ?? null,
          input.avatarShape ?? null,
          isDefault,
          promptsJson,
          policyJson,
          identityHash,
          nowIso,
          nowIso,
        );
      this.db
        .prepareCached(
          `INSERT INTO dot_prompt_versions(id, dot_id, version, prompts_json, identity_hash, created_at)
           VALUES (?, ?, 1, ?, ?, ?)`,
        )
        .run(`dpv_${crypto.randomUUID()}`, dotId, promptsJson, identityHash, nowIso);
    }, 'immediate');

    this.audit?.append({
      actorUserId: input.ownerUserId,
      action: 'dot.created',
      resourceKind: 'dot',
      resourceId: dotId,
      metadata: { version: 1, isDefault: isDefault === 1 },
    });

    return this.requireById(dotId);
  }

  update(dotId: DotId, patch: UpdateDotInput): DotProfileRecord {
    const existing = this.requireById(dotId);
    const nextDisplayName = (patch.displayName ?? existing.displayName).trim();
    if (nextDisplayName.length === 0) {
      throw new YiDotError('VALIDATION_FAILED', 'Dot displayName must not be empty', 400);
    }
    const nextPrompts = patch.prompts !== undefined ? DotPromptsSchema.parse(patch.prompts) : existing.prompts;
    const nextPolicy = patch.policy !== undefined ? DotPolicySchema.parse(patch.policy) : existing.policy;
    const nextVersion = existing.version + 1;
    const nextIdentityHash = computeIdentityHash(nextPrompts);
    const promptsJson = canonicalJson(nextPrompts);
    const policyJson = canonicalJson(nextPolicy);
    const nowIso = toUtcIsoTimestamp(this.now());

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `UPDATE dots
           SET display_name = ?, version = ?, prompts_json = ?, policy_json = ?, identity_hash = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextDisplayName, nextVersion, promptsJson, policyJson, nextIdentityHash, nowIso, dotId);
      this.db
        .prepareCached(
          `INSERT INTO dot_prompt_versions(id, dot_id, version, prompts_json, identity_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`dpv_${crypto.randomUUID()}`, dotId, nextVersion, promptsJson, nextIdentityHash, nowIso);
    }, 'immediate');

    this.audit?.append({
      actorUserId: existing.ownerUserId,
      action: 'dot.updated',
      resourceKind: 'dot',
      resourceId: dotId,
      metadata: { version: nextVersion },
    });

    return this.requireById(dotId);
  }

  getById(dotId: DotId): DotProfileRecord | null {
    const raw: unknown = this.db
      .prepareCached(
        `SELECT id, owner_user_id, display_name, avatar_emoji, avatar_color, avatar_shape,
                is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at
         FROM dots WHERE id = ?`,
      )
      .get(dotId);
    return raw === undefined ? null : rowToDotRecord(raw);
  }

  requireById(dotId: DotId): DotProfileRecord {
    const record = this.getById(dotId);
    if (record === null) {
      throw new YiDotError('NOT_FOUND', 'Dot not found', 404);
    }
    return record;
  }

  listByOwner(ownerUserId: UserId): readonly DotProfileRecord[] {
    const rows = this.db
      .prepareCached(
        `SELECT id, owner_user_id, display_name, avatar_emoji, avatar_color, avatar_shape,
                is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at
         FROM dots WHERE owner_user_id = ? AND status = 'active'
         ORDER BY is_default DESC, created_at ASC`,
      )
      .all(ownerUserId);
    return rows.map((raw) => rowToDotRecord(raw));
  }

  listPromptVersions(dotId: DotId): readonly DotPromptVersionRecord[] {
    const rows = this.db
      .prepareCached(
        `SELECT id, dot_id, version, prompts_json, identity_hash, created_at
         FROM dot_prompt_versions WHERE dot_id = ? ORDER BY version ASC`,
      )
      .all(dotId);
    return rows.map((raw) => {
      const row = DotPromptVersionRowSchema.parse(raw);
      const parsedPrompts: unknown = JSON.parse(row.prompts_json);
      return Object.freeze({
        id: row.id,
        dotId: row.dot_id,
        version: row.version,
        prompts: Object.freeze(DotPromptsSchema.parse(parsedPrompts)),
        identityHash: row.identity_hash,
        createdAt: row.created_at,
      });
    });
  }

  /**
   * Recomputes effective capabilities against the user's live role/status (INV-L2-03, INV-L2-04).
   * Non-active or non-admin users have hostContextEnabled and hostSkills forcefully disabled.
   */
  resolveEffectiveDot(dotId: DotId, liveUser: LiveUserPolicyContext): EffectiveDotResolution {
    const dot = this.requireById(dotId);
    const isActiveAdmin = liveUser.role === 'admin' && liveUser.status === 'active';
    const hadHostCapability =
      dot.policy.hostContextEnabled || dot.policy.hostSkills.mode !== 'disabled';
    const downgradedHostCapabilities = !isActiveAdmin && hadHostCapability;

    const effectivePolicy: DotPolicy = Object.freeze({
      managedSkills: dot.policy.managedSkills,
      hostSkills: isActiveAdmin ? dot.policy.hostSkills : { mode: 'disabled' as const },
      hostContextEnabled: isActiveAdmin ? dot.policy.hostContextEnabled : false,
      allowedMcpServerIds: [...dot.policy.allowedMcpServerIds],
      autoCompactEnabled: dot.policy.autoCompactEnabled,
    });

    return Object.freeze({
      dotId: dot.dotId,
      version: dot.version,
      isDefault: dot.isDefault,
      displayName: dot.displayName,
      prompts: dot.prompts,
      effectivePolicy,
      downgradedHostCapabilities,
      identityHash: dot.identityHash,
      policyHash: computeSha256Hex(canonicalJson(effectivePolicy)),
    });
  }
}
