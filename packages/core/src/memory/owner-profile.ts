import crypto from 'node:crypto';
import {
  OWNER_PREFERRED_ADDRESS_KEY,
  YiDotError,
  toUtcIsoTimestamp,
  type TurnId,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import type { AuditSink } from '../observability/index.js';
import type { AuthPrincipal, ExecutionContextTag, SecurityKernel } from '../security/index.js';
import {
  OnboardingStateSchema,
  type OwnerProfileState,
  type TransitionOnboardingInput,
} from './types.js';

const WorkspaceOnboardingRowSchema = z.object({
  onboarding_state: OnboardingStateSchema,
  onboarding_revision: z.number().int().nonnegative(),
});

const AddressRowSchema = z.object({
  content: z.string(),
});

export class OwnerProfileService {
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

  readOwnerProfile(
    actor: AuthPrincipal,
    ctx: ExecutionContextTag,
    expectedTurnId: TurnId,
  ): OwnerProfileState {
    this.security.authorizeOwnerProfile(actor, ctx, expectedTurnId);
    return this.readState(ctx.workspaceId);
  }

  setPreferredAddress(
    actor: AuthPrincipal,
    ctx: ExecutionContextTag,
    expectedTurnId: TurnId,
    preferredAddress: string,
  ): OwnerProfileState {
    this.security.authorizeOwnerProfile(actor, ctx, expectedTurnId);
    const cleaned = preferredAddress.trim();
    if (cleaned.length === 0 || cleaned.length > 64) {
      throw new YiDotError('VALIDATION_FAILED', 'preferredAddress must be 1..64 characters', 400);
    }
    const nowIso = toUtcIsoTimestamp(this.now());
    const provenanceJson = JSON.stringify({
      sourceType: 'web_user',
      sourceId: expectedTurnId,
      observedAt: nowIso,
    });

    this.db.transaction(() => {
      this.db
        .prepareCached(
          `INSERT INTO memory_items(
             id, workspace_id, kind, title, content, canonical_key, is_reserved_platform,
             status, importance, confidence, revision, provenance_json, created_at, updated_at
           ) VALUES (?, ?, 'fact', 'Owner Preferred Address', ?, ?, 1, 'active', 1.0, 1.0, 1, ?, ?, ?)
           ON CONFLICT(workspace_id, canonical_key) WHERE is_reserved_platform = 1 AND canonical_key IS NOT NULL
           DO UPDATE SET content = excluded.content, revision = memory_items.revision + 1,
                         provenance_json = excluded.provenance_json, updated_at = excluded.updated_at`,
        )
        .run(
          `mem_owner_${crypto.randomUUID()}`,
          ctx.workspaceId,
          cleaned,
          OWNER_PREFERRED_ADDRESS_KEY,
          provenanceJson,
          nowIso,
          nowIso,
        );
    }, 'immediate');

    this.audit?.append({
      actorUserId: actor.userId,
      action: 'owner_profile.updated',
      resourceKind: 'workspace',
      resourceId: ctx.workspaceId,
      metadata: { updated: true },
    });

    return this.readState(ctx.workspaceId);
  }

  transitionOnboarding(
    actor: AuthPrincipal,
    ctx: ExecutionContextTag,
    expectedTurnId: TurnId,
    input: TransitionOnboardingInput,
  ): OwnerProfileState {
    this.security.authorizeOwnerProfile(actor, ctx, expectedTurnId);
    const nextState = OnboardingStateSchema.parse(input.targetState);
    const nowIso = toUtcIsoTimestamp(this.now());

    this.db.transaction(() => {
      const info = this.db
        .prepareCached(
          `UPDATE workspaces
           SET onboarding_state = ?, onboarding_revision = onboarding_revision + 1, updated_at = ?
           WHERE id = ? AND onboarding_revision = ?`,
        )
        .run(nextState, nowIso, ctx.workspaceId, input.expectedRevision);
      if (info.changes !== 1) {
        throw new YiDotError(
          'REVISION_CONFLICT',
          `Onboarding revision conflict for workspace ${ctx.workspaceId}`,
          409,
        );
      }
    }, 'immediate');

    return this.readState(ctx.workspaceId);
  }

  private readState(workspaceId: WorkspaceId): OwnerProfileState {
    const wsRaw: unknown = this.db
      .prepareCached(`SELECT onboarding_state, onboarding_revision FROM workspaces WHERE id = ?`)
      .get(workspaceId);
    if (wsRaw === undefined) {
      throw new YiDotError('NOT_FOUND', 'Workspace not found', 404);
    }
    const ws = WorkspaceOnboardingRowSchema.parse(wsRaw);

    const addrRaw: unknown = this.db
      .prepareCached(
        `SELECT content FROM memory_items
         WHERE workspace_id = ? AND canonical_key = ? AND is_reserved_platform = 1 AND status = 'active'`,
      )
      .get(workspaceId, OWNER_PREFERRED_ADDRESS_KEY);
    const preferredAddress = addrRaw !== undefined ? AddressRowSchema.parse(addrRaw).content : null;

    return Object.freeze({
      workspaceId,
      preferredAddress,
      onboardingState: ws.onboarding_state,
      onboardingRevision: ws.onboarding_revision,
    });
  }
}
