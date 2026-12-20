import crypto from 'node:crypto';
import {
  buildCapabilityPreview,
  buildPromptPlan,
  computeConfigFingerprint,
  computeSha256Hex,
  type AuditSink,
  type AuthPrincipal,
  type CapabilityPreview,
  type DatabaseContext,
  type DotRegistry,
  type MemoryService,
  type MountConfinementPolicy,
  type RunContextSnapshotStore,
  type SecurityKernel,
  type UsageStore,
} from '@yidot/core';
import {
  DotIdSchema,
  EngineKindSchema,
  ExecutionModeSchema,
  InteractionModeSchema,
  ProviderIdSchema,
  SessionIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  YiDotError,
  parseRunId,
  parseTurnId,
  toUtcIsoTimestamp,
  type SessionId,
  type UtcIsoTimestamp,
} from '@yidot/protocol';
import { z } from 'zod';
import type { MessageCursor, SingleTurnRequest, SingleTurnResult } from '../types.js';
import type { CodingProcessLauncher } from './coding-launcher.js';
import type { HostModelProxy } from './host-model-proxy.js';
import type { SessionQueue } from './session-queue.js';
import { createTurnOutputState, finalizeTurnOutput, reduceTurnOutput } from './turn-output.js';

const SessionJoinRowSchema = z.object({
  session_id: SessionIdSchema,
  workspace_id: WorkspaceIdSchema,
  owner_user_id: UserIdSchema,
  engine_kind: EngineKindSchema,
  provider_id: ProviderIdSchema.nullable(),
  dot_id: DotIdSchema,
  execution_mode: ExecutionModeSchema,
  interaction_mode: InteractionModeSchema,
  is_home: z.number().int(),
  user_role: z.enum(['admin', 'member']),
  user_status: z.enum(['active', 'disabled', 'deleted']),
  model_id: z.string().min(1).nullable(),
});
type SessionJoinRow = z.infer<typeof SessionJoinRowSchema>;

const MemorySearchBrokerParamsSchema = z.object({
  query: z.string().min(1).max(512),
  limit: z.number().int().min(1).max(50).optional(),
});

const EMPTY_MANIFEST_HASH = computeSha256Hex('[]');

export interface DurableSubmitInput {
  readonly sessionId: SessionId;
  readonly requestId: string;
  readonly content: string;
}

export interface TurnOrchestratorOptions {
  readonly db: DatabaseContext;
  readonly security: SecurityKernel;
  readonly dots: DotRegistry;
  readonly memory: MemoryService;
  readonly snapshots: RunContextSnapshotStore;
  readonly usage: UsageStore;
  readonly audit: AuditSink;
  readonly queue: SessionQueue;
  readonly modelProxy: HostModelProxy;
  readonly codingLauncher: CodingProcessLauncher;
  readonly mountPolicy?: MountConfinementPolicy;
  readonly durableSubmit: (
    input: DurableSubmitInput,
  ) => Promise<{ readonly receiptId: string; readonly text: string }>;
  readonly now?: () => Date;
}

/**
 * Single-Turn Main Spine (<= 5 linear layers):
 * L6 ACL -> L2/L3 Dot/Prompt/Fingerprint -> immutable engine_kind switch
 *   ('coding': SessionQueue + HostModelProxy + CodingProcessLauncher + TurnOutput)
 *   ('durable': L5 DurableSubmit seam)
 * -> SQLite messages/cursor + UsageStore + RunContextSnapshotStore + AuditSink.
 */
export class TurnOrchestrator {
  private readonly opts: TurnOrchestratorOptions;
  private readonly now: () => Date;

  constructor(options: TurnOrchestratorOptions) {
    this.opts = options;
    this.now = options.now ?? (() => new Date());
  }

  async handleTurn(
    actor: AuthPrincipal,
    sessionId: SessionId,
    request: SingleTurnRequest,
  ): Promise<SingleTurnResult> {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    const row = this.loadSessionJoin(sessionId);
    const compiled = this.compileSessionContext(row);
    const turnId = parseTurnId(`turn_${crypto.randomUUID()}`);
    const runId = parseRunId(`run_${crypto.randomUUID()}`);
    const nowIso = toUtcIsoTimestamp(this.now());

    this.persistMessage(sessionId, 'user', actor.userId, actor.userId, request.content, nowIso);

    switch (row.engine_kind) {
      case 'durable': {
        const res = await this.opts.durableSubmit({
          sessionId,
          requestId: request.requestId,
          content: request.content,
        });
        const cursor = this.persistMessage(sessionId, 'dot', row.dot_id, compiled.dotEff.displayName, res.text, toUtcIsoTimestamp(this.now()));
        this.recordSnapshot(sessionId, row.dot_id, compiled, nowIso);
        return {
          engineKind: 'durable', sessionId, workspaceId: row.workspace_id, turnId,
          replyText: res.text, committedCursor: cursor, receiptId: res.receiptId, recordedAt: nowIso,
        };
      }
      case 'coding': {
        if (row.provider_id === null) {
          throw new YiDotError('VALIDATION_FAILED', 'Session has no configured provider', 400);
        }
        const providerId = row.provider_id;
        const executionProof = this.resolveExecutionProof(row);
        const queueKey = { workspaceId: row.workspace_id, sessionId, scope: 'session' as const };

        const replyText = await this.opts.queue.enqueue(queueKey, row.execution_mode, async () => {
          const proxyCred = this.opts.modelProxy.registerRun({
            sessionId,
            runId,
            ownerUserId: row.owner_user_id,
            providerId,
            modelId: compiled.modelId,
            authorizeDispatch: () => {
              this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
              if (row.execution_mode === 'host') {
                this.opts.security.acquireHostExecutionWitness(row.owner_user_id);
              }
            },
          });
          let outputState = createTurnOutputState({
            interactionMode: row.interaction_mode,
            visibility: request.visibility,
            hasChannelListener: false,
            maxProactiveUtterances: 1,
          });
          try {
            const settled = await this.opts.codingLauncher.runSingleTurn({
              executionProof,
              envelope: {
                protocolVersion: 1,
                runId,
                sessionId,
                turnId,
                workspacePath: process.cwd(),
                prompt: request.content,
                systemPrompt: compiled.promptPlan.text,
                modelId: compiled.modelId,
                modelProxy: proxyCred,
                autoCompactEnabled: compiled.dotEff.effectivePolicy.autoCompactEnabled,
                allowTools: true,
                toolNames: ['memory.search'],
                maxTurns: 8,
              },
              onBrokerRequest: (method, params) =>
                Promise.resolve().then(() => this.dispatchBrokerRequest(actor, row, method, params)),
              onEvent: (event) => {
                if (event.type === 'text_delta') {
                  outputState = reduceTurnOutput(outputState, { kind: 'text_delta', text: event.delta });
                } else if (event.type === 'tool_start') {
                  outputState = reduceTurnOutput(outputState, { kind: 'tool_start', toolCallId: event.toolCallId });
                }
              },
            });
            const finalized = finalizeTurnOutput(outputState);
            const text = finalized.committedText.length > 0 ? finalized.committedText : settled.text;
            this.opts.usage.recordRunUsage({
              runId,
              userId: row.owner_user_id,
              workspaceId: row.workspace_id,
              sessionId,
              providerId,
              modelId: compiled.modelId,
              inputTokens: settled.usage?.inputTokens ?? 0,
              outputTokens: settled.usage?.outputTokens ?? 0,
              cacheReadTokens: settled.usage?.cacheReadInputTokens ?? 0,
              verifiedCostUsd: settled.usage?.costUsd ?? null,
            });
            return text;
          } finally {
            this.opts.modelProxy.revokeRun(runId);
          }
        });

        const cursor = this.persistMessage(sessionId, 'dot', row.dot_id, compiled.dotEff.displayName, replyText, toUtcIsoTimestamp(this.now()));
        this.recordSnapshot(sessionId, row.dot_id, compiled, nowIso);
        this.opts.audit.append({
          actorUserId: actor.userId, action: 'turn.completed', resourceKind: 'session',
          resourceId: sessionId, metadata: { engineKind: 'coding', visibility: request.visibility },
        });
        return {
          engineKind: 'coding', sessionId, workspaceId: row.workspace_id, turnId,
          replyText, committedCursor: cursor, recordedAt: nowIso,
        };
      }
    }
  }

  getSnapshot(actor: AuthPrincipal, sessionId: SessionId): { readonly preview: CapabilityPreview } {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'read');
    const row = this.loadSessionJoin(sessionId);
    const compiled = this.compileSessionContext(row);
    return {
      preview: buildCapabilityPreview({
        sessionId,
        dotId: row.dot_id,
        dotIdentityHash: compiled.dotEff.identityHash,
        configFingerprint: compiled.configFingerprint,
        promptHash: compiled.promptPlan.hash,
        skillManifestHash: EMPTY_MANIFEST_HASH,
        mcpManifestHash: EMPTY_MANIFEST_HASH,
        estimatedStartupTokens: compiled.promptPlan.estimatedTokens,
        latestSnapshot: this.opts.snapshots.getLatest(sessionId),
      }),
    };
  }

  /** Host-authoritative broker dispatch: ignores any workspaceId/userId claimed by runner. */
  dispatchBrokerRequest(
    actor: AuthPrincipal,
    row: Pick<SessionJoinRow, 'workspace_id'>,
    method: string,
    params: Record<string, unknown>,
  ): unknown {
    if (method === 'memory.search') {
      const parsed = MemorySearchBrokerParamsSchema.parse({
        query: params.query,
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      return this.opts.memory.search(actor, row.workspace_id, parsed.query, parsed.limit);
    }
    throw new YiDotError('FORBIDDEN', `Unauthorized broker method: ${method}`, 403);
  }

  private resolveExecutionProof(row: SessionJoinRow) {
    if (row.execution_mode === 'host') {
      return {
        mode: 'host' as const,
        witness: this.opts.security.acquireHostExecutionWitness(row.owner_user_id),
      };
    }
    if (this.opts.mountPolicy === undefined) {
      throw new YiDotError(
        'MOUNT_POLICY_DENIED',
        'MountConfinementPolicy is required for container execution',
        403,
      );
    }
    return {
      mode: 'container' as const,
      mountPlan: this.opts.mountPolicy.resolveContainerMounts([], {
        isHomeWorkspace: row.is_home === 1,
      }),
    };
  }

  private compileSessionContext(row: SessionJoinRow) {
    const dotEff = this.opts.dots.resolveEffectiveDot(row.dot_id, {
      userId: row.owner_user_id, role: row.user_role, status: row.user_status,
    });
    const promptPlan = buildPromptPlan({
      targetScope: 'main',
      blocks: [
        { id: 'dot.identity', version: dotEff.version, scope: 'both', owner: 'dot', required: true, condition: 'always', text: dotEff.prompts.identity },
        { id: 'dot.soul', version: dotEff.version, scope: 'main', owner: 'dot', required: false, condition: 'main', text: dotEff.prompts.soul },
      ],
    });
    const modelId = row.model_id ?? 'default-model';
    const configFingerprint = computeConfigFingerprint({
      dotIdentityHash: dotEff.identityHash,
      providerId: row.provider_id ?? 'none',
      modelId,
      skillManifestHash: EMPTY_MANIFEST_HASH,
      mcpManifestHash: EMPTY_MANIFEST_HASH,
      executionMode: row.execution_mode,
      autoCompactEnabled: dotEff.effectivePolicy.autoCompactEnabled,
    });
    return { dotEff, promptPlan, modelId, configFingerprint };
  }

  private loadSessionJoin(sessionId: SessionId): SessionJoinRow {
    const raw: unknown = this.opts.db
      .prepareCached(
        `SELECT s.id AS session_id, s.workspace_id, s.owner_user_id, s.engine_kind, s.provider_id,
                w.dot_id, w.execution_mode, w.interaction_mode, w.is_home,
                u.role AS user_role, u.status AS user_status, p.default_model AS model_id
         FROM sessions s
         JOIN workspaces w ON w.id = s.workspace_id
         JOIN users u ON u.id = s.owner_user_id
         LEFT JOIN providers p ON p.id = s.provider_id
         WHERE s.id = ?`,
      )
      .get(sessionId);
    if (raw === undefined) throw new YiDotError('NOT_FOUND', 'Session not found', 404);
    return SessionJoinRowSchema.parse(raw);
  }

  private persistMessage(
    sessionId: SessionId,
    senderKind: 'user' | 'dot',
    senderId: string,
    senderName: string,
    content: string,
    createdAt: UtcIsoTimestamp,
  ): MessageCursor {
    const id = `msg_${crypto.randomUUID()}`;
    const cursor: MessageCursor = { timestamp: createdAt, messageId: id };
    this.opts.db.transaction(() => {
      this.opts.db
        .prepareCached(
          `INSERT INTO messages(id, scope_kind, scope_id, sender_kind, sender_id, sender_name, content, created_at)
           VALUES (?, 'session', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, sessionId, senderKind, senderId, senderName, content, createdAt);
      this.opts.db
        .prepareCached(`UPDATE sessions SET committed_cursor_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(cursor), createdAt, sessionId);
    }, 'immediate');
    return cursor;
  }

  private recordSnapshot(
    sessionId: SessionId,
    dotId: SessionJoinRow['dot_id'],
    compiled: ReturnType<TurnOrchestrator['compileSessionContext']>,
    recordedAt: UtcIsoTimestamp,
  ): void {
    this.opts.snapshots.record({
      sessionId,
      dotId,
      dotIdentityHash: compiled.dotEff.identityHash,
      configFingerprint: compiled.configFingerprint,
      promptHash: compiled.promptPlan.hash,
      skillManifestHash: EMPTY_MANIFEST_HASH,
      mcpManifestHash: EMPTY_MANIFEST_HASH,
      estimatedStartupTokens: compiled.promptPlan.estimatedTokens,
      recordedAt,
    });
  }
}
