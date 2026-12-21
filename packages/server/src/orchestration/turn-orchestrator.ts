import crypto from 'node:crypto';
import {
  assessContextBudget,
  buildCapabilityPreview,
  type ApprovalLedger,
  type AuditSink,
  type AuthPrincipal,
  type DatabaseContext,
  type DotRegistry,
  type MemoryService,
  type MountConfinementPolicy,
  type RunContextSnapshotStore,
  type SecurityKernel,
  type UsageStore,
} from '@yidot/core';
import {
  DotIdSchema, ExecutionModeSchema, InteractionModeSchema,
  SessionIdSchema, UserIdSchema, YiDotError,
  parseRunId, parseTurnId, toUtcIsoTimestamp,
  type DurableQueueView, type ProviderId, type SessionId, type SessionSnapshotResponse,
  type Sha256Hex, type StreamEvent, type UserId, type UtcIsoTimestamp, type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { SingleTurnRequest, SingleTurnResult } from '../types.js';
import type { CodingProcessLauncher } from './coding-launcher.js';
import type { HostModelProxy } from './host-model-proxy.js';
import type { SessionQueue } from './session-queue.js';
import { createTurnOutputState, finalizeTurnOutput, reduceTurnOutput } from './turn-output.js';
import {
  EMPTY_MANIFEST_HASH,
  codingPayloadDigest,
  compileTurnContext,
  listSessionMessages,
  loadSessionJoinRow,
  lookupCodingIdempotency,
  persistSessionMessage,
  storeCodingIdempotency,
  type SessionJoinRow,
} from './turn-snapshot.js';

const WorkspaceConfigRowSchema = z.object({
  owner_user_id: UserIdSchema, dot_id: DotIdSchema, execution_mode: ExecutionModeSchema,
  interaction_mode: InteractionModeSchema, is_home: z.number().int(),
  user_role: z.enum(['admin', 'member']), user_status: z.enum(['active', 'disabled', 'deleted']),
});

const MemorySearchBrokerParamsSchema = z.object({
  query: z.string().min(1).max(512),
  limit: z.number().int().min(1).max(50).optional(),
});

export interface DurableSubmitInput {
  readonly sessionId: SessionId;
  readonly ownerUserId: UserId;
  readonly requestId: string;
  readonly content: string;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly verifyOwnerAndAcl: () => Promise<void>;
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
  readonly approvals?: ApprovalLedger;
  readonly mountPolicy?: MountConfinementPolicy;
  readonly getDefaultProviderId?: () => ProviderId | null;
  readonly getLatestSeq?: (sessionId: SessionId) => number;
  readonly getDurableQueue?: (sessionId: SessionId) => DurableQueueView | null;
  readonly onStreamEvent?: (ownerUserId: UserId, event: StreamEvent) => void;
  readonly durableSubmit: (
    input: DurableSubmitInput,
  ) => Promise<{ readonly receiptId: string; readonly text: string }>;
  readonly now?: () => Date;
}

/**
 * Single-Turn Main Spine (<= 5 linear layers):
 * L6 ACL -> L2/L3 Dot/Prompt/Fingerprint -> immutable engine_kind switch
 *   ('coding': idempotency + SessionQueue + HostModelProxy + CodingProcessLauncher + TurnOutput + live StreamEvent)
 *   ('durable': L5 DurableTurnBridge)
 * -> SQLite messages/cursor + UsageStore + RunContextSnapshotStore + AuditSink.
 */
export class TurnOrchestrator {
  private readonly opts: TurnOrchestratorOptions;
  private readonly now: () => Date;
  private readonly inFlightCodingTurns = new Map<string, {
    readonly payloadDigest: Sha256Hex;
    readonly promise: Promise<SingleTurnResult>;
  }>();

  constructor(options: TurnOrchestratorOptions) {
    this.opts = options;
    this.now = options.now ?? (() => new Date());
  }

  /** Computes the exact initial provider_id and config_fingerprint for a new Session. */
  computeInitialSessionConfig(
    workspaceId: WorkspaceId,
    explicitProviderId?: ProviderId | null,
  ): { readonly providerId: ProviderId | null; readonly configFingerprint: Sha256Hex } {
    const wsRaw: unknown = this.opts.db
      .prepareCached(
        `SELECT w.owner_user_id, w.dot_id, w.execution_mode, w.interaction_mode, w.is_home,
                u.role AS user_role, u.status AS user_status
         FROM workspaces w JOIN users u ON u.id = w.owner_user_id WHERE w.id = ?`,
      )
      .get(workspaceId);
    if (wsRaw === undefined) throw new YiDotError('NOT_FOUND', 'Workspace not found', 404);
    const ws = WorkspaceConfigRowSchema.parse(wsRaw);
    const providerId =
      explicitProviderId !== undefined
        ? explicitProviderId
        : (this.opts.getDefaultProviderId?.() ?? null);
    let modelId: string | null = null;
    if (providerId !== null) {
      const pRaw: unknown = this.opts.db
        .prepareCached('SELECT default_model FROM providers WHERE id = ?')
        .get(providerId);
      if (pRaw !== undefined) {
        modelId = z.object({ default_model: z.string().min(1) }).parse(pRaw).default_model;
      }
    }
    const compiled = this.compileSessionContext({
      session_id: SessionIdSchema.parse('init'),
      workspace_id: workspaceId,
      owner_user_id: ws.owner_user_id,
      title: 'init',
      runtime_state: 'ready',
      updated_at: toUtcIsoTimestamp(this.now()),
      engine_kind: 'coding',
      provider_id: providerId,
      dot_id: ws.dot_id,
      execution_mode: ws.execution_mode,
      interaction_mode: ws.interaction_mode,
      is_home: ws.is_home,
      user_role: ws.user_role,
      user_status: ws.user_status,
      model_id: modelId,
    });
    return { providerId, configFingerprint: compiled.configFingerprint };
  }

  getExpectedConfigFingerprint(actor: AuthPrincipal, sessionId: SessionId): {
    readonly ownerUserId: UserId;
    readonly configFingerprint: Sha256Hex;
  } {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    const row = this.loadSessionJoin(sessionId);
    const compiled = this.compileSessionContext(row);
    return { ownerUserId: row.owner_user_id, configFingerprint: compiled.configFingerprint };
  }

  async handleTurn(
    actor: AuthPrincipal,
    sessionId: SessionId,
    request: SingleTurnRequest,
  ): Promise<SingleTurnResult> {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    const row = this.loadSessionJoin(sessionId);
    const compiled = this.compileSessionContext(row);
    const nowIso = toUtcIsoTimestamp(this.now());

    switch (row.engine_kind) {
      case 'durable': {
        const turnId = parseTurnId(`turn_${crypto.randomUUID()}`);
        this.persistMessage(sessionId, 'user', actor.userId, actor.userId, request.content, nowIso);
        const res = await this.opts.durableSubmit({
          sessionId, ownerUserId: row.owner_user_id, requestId: request.requestId, content: request.content,
          expectedConfigFingerprint: compiled.configFingerprint,
          verifyOwnerAndAcl: () => {
            this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
            return Promise.resolve();
          },
        });
        const cursor = this.persistMessage(sessionId, 'dot', row.dot_id, compiled.dotEff.displayName, res.text, toUtcIsoTimestamp(this.now()));
        this.recordSnapshot(sessionId, row.dot_id, compiled, nowIso);
        return {
          engineKind: 'durable', sessionId, workspaceId: row.workspace_id, turnId,
          replyText: res.text, committedCursor: cursor, receiptId: res.receiptId, recordedAt: nowIso,
        };
      }
      case 'coding': {
        const payloadDigest = codingPayloadDigest(request.content);
        const cached = lookupCodingIdempotency(this.opts.db, row.owner_user_id, sessionId, request.requestId, payloadDigest);
        if (cached !== null) return cached;
        const inFlightKey = `${row.owner_user_id}:${sessionId}:${request.requestId}`;
        const existingInFlight = this.inFlightCodingTurns.get(inFlightKey);
        if (existingInFlight !== undefined) {
          if (existingInFlight.payloadDigest !== payloadDigest) {
            throw new YiDotError('IDEMPOTENCY_CONFLICT', 'Message requestId reused with different content', 409);
          }
          return existingInFlight.promise;
        }
        const promise = this.runCodingTurn(actor, row, compiled, request, payloadDigest, nowIso).finally(() => {
          this.inFlightCodingTurns.delete(inFlightKey);
        });
        this.inFlightCodingTurns.set(inFlightKey, { payloadDigest, promise });
        return promise;
      }
    }
  }

  private async runCodingTurn(
    actor: AuthPrincipal,
    row: SessionJoinRow,
    compiled: ReturnType<TurnOrchestrator['compileSessionContext']>,
    request: SingleTurnRequest,
    payloadDigest: Sha256Hex,
    nowIso: UtcIsoTimestamp,
  ): Promise<SingleTurnResult> {
    if (row.provider_id === null) {
      throw new YiDotError('VALIDATION_FAILED', 'Session has no configured provider', 400);
    }
    const sessionId = row.session_id;
    const providerId = row.provider_id;
    const turnId = parseTurnId(`turn_${crypto.randomUUID()}`);
    const runId = parseRunId(`run_${crypto.randomUUID()}`);
    const executionProof = this.resolveExecutionProof(row);
    this.persistMessage(sessionId, 'user', actor.userId, actor.userId, request.content, nowIso);
    const queueKey = { workspaceId: row.workspace_id, sessionId, scope: 'session' as const };
    const replyText = await this.opts.queue.enqueue(queueKey, row.execution_mode, async () => {
      const proxyCred = this.opts.modelProxy.registerRun({
        sessionId, runId, ownerUserId: row.owner_user_id, providerId, modelId: compiled.modelId,
        authorizeDispatch: () => {
          this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
          if (row.execution_mode === 'host') this.opts.security.acquireHostExecutionWitness(row.owner_user_id);
        },
      });
      let outputState = createTurnOutputState({
        interactionMode: row.interaction_mode, visibility: request.visibility,
        hasChannelListener: false, maxProactiveUtterances: 1,
      });
      try {
        const settled = await this.opts.codingLauncher.runSingleTurn({
          executionProof,
          envelope: {
            protocolVersion: 1, runId, sessionId, turnId, workspacePath: process.cwd(),
            prompt: request.content, systemPrompt: compiled.promptPlan.text, modelId: compiled.modelId,
            modelProxy: proxyCred, autoCompactEnabled: compiled.dotEff.effectivePolicy.autoCompactEnabled,
            allowTools: true, toolNames: ['memory.search'], maxTurns: 8,
          },
          onBrokerRequest: (method, params) =>
            Promise.resolve().then(() => this.dispatchBrokerRequest(actor, row, method, params)),
          onEvent: (event) => {
            if (event.type === 'text_delta') {
              outputState = reduceTurnOutput(outputState, { kind: 'text_delta', text: event.delta });
              this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'primary', sessionId, turnId, eventType: 'text_delta', text: event.delta });
            } else if (event.type === 'tool_start') {
              outputState = reduceTurnOutput(outputState, { kind: 'tool_start', toolCallId: event.toolCallId });
              this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'detail', sessionId, turnId, eventType: 'tool_use_start', toolName: event.toolName, toolCallId: event.toolCallId });
            } else if (event.type === 'tool_end') {
              this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'detail', sessionId, turnId, eventType: 'tool_use_end', toolName: event.toolName, toolCallId: event.toolCallId, isError: event.isError });
            } else if (event.type === 'usage') {
              this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'detail', sessionId, turnId, eventType: 'usage', usage: event.usage });
            }
          },
        });
        const finalized = finalizeTurnOutput(outputState);
        const text = finalized.committedText.length > 0 ? finalized.committedText : settled.text;
        this.opts.usage.recordRunUsage({
          runId, userId: row.owner_user_id, workspaceId: row.workspace_id, sessionId, providerId, modelId: compiled.modelId,
          inputTokens: settled.usage?.inputTokens ?? 0, outputTokens: settled.usage?.outputTokens ?? 0,
          cacheReadTokens: settled.usage?.cacheReadInputTokens ?? 0, verifiedCostUsd: settled.usage?.costUsd ?? null,
        });
        this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'primary', sessionId, turnId, eventType: 'turn_finished', finalizationReason: settled.finalizationReason });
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
    const result: SingleTurnResult = {
      engineKind: 'coding', sessionId, workspaceId: row.workspace_id, turnId,
      replyText, committedCursor: cursor, recordedAt: nowIso,
    };
    storeCodingIdempotency(this.opts.db, row.owner_user_id, sessionId, request.requestId, payloadDigest, result, nowIso);
    return result;
  }

  getSnapshot(actor: AuthPrincipal, sessionId: SessionId): SessionSnapshotResponse {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'read');
    const row = this.loadSessionJoin(sessionId);
    const compiled = this.compileSessionContext(row);
    const preview = buildCapabilityPreview({
      sessionId, dotId: row.dot_id, dotIdentityHash: compiled.dotEff.identityHash,
      configFingerprint: compiled.configFingerprint, promptHash: compiled.promptPlan.hash,
      skillManifestHash: EMPTY_MANIFEST_HASH, mcpManifestHash: EMPTY_MANIFEST_HASH,
      estimatedStartupTokens: compiled.promptPlan.estimatedTokens,
      latestSnapshot: this.opts.snapshots.getLatest(sessionId),
    });
    const approvals = this.opts.approvals?.listSessionApprovals(sessionId, actor.userId) ?? [];
    const durableQueue = row.engine_kind === 'durable' ? (this.opts.getDurableQueue?.(sessionId) ?? null) : null;
    return {
      session: {
        sessionId: row.session_id,
        workspaceId: row.workspace_id,
        title: row.title,
        engineKind: row.engine_kind,
        runtimeState: row.runtime_state,
        updatedAt: row.updated_at,
      },
      messages: [...listSessionMessages(this.opts.db, sessionId)],
      approvals: approvals.map((a) => ({ ...a })),
      preview,
      budget: assessContextBudget({ startupTokens: compiled.promptPlan.estimatedTokens }),
      latestSeq: this.opts.getLatestSeq?.(sessionId) ?? 0,
      durableQueue,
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
      return { mode: 'host' as const, witness: this.opts.security.acquireHostExecutionWitness(row.owner_user_id) };
    }
    if (this.opts.mountPolicy === undefined) {
      throw new YiDotError('MOUNT_POLICY_DENIED', 'MountConfinementPolicy is required for container execution', 403);
    }
    return { mode: 'container' as const, mountPlan: this.opts.mountPolicy.resolveContainerMounts([], { isHomeWorkspace: row.is_home === 1 }) };
  }

  private compileSessionContext(row: SessionJoinRow) {
    return compileTurnContext(this.opts.dots, row);
  }

  private loadSessionJoin(sessionId: SessionId): SessionJoinRow {
    return loadSessionJoinRow(this.opts.db, sessionId);
  }

  private persistMessage(
    sessionId: SessionId, senderKind: 'user' | 'dot', senderId: string,
    senderName: string, content: string, createdAt: UtcIsoTimestamp,
  ) {
    return persistSessionMessage(this.opts.db, sessionId, senderKind, senderId, senderName, content, createdAt);
  }

  private recordSnapshot(
    sessionId: SessionId, dotId: SessionJoinRow['dot_id'],
    compiled: ReturnType<TurnOrchestrator['compileSessionContext']>, recordedAt: UtcIsoTimestamp,
  ): void {
    this.opts.snapshots.record({
      sessionId, dotId, dotIdentityHash: compiled.dotEff.identityHash,
      configFingerprint: compiled.configFingerprint, promptHash: compiled.promptPlan.hash,
      skillManifestHash: EMPTY_MANIFEST_HASH, mcpManifestHash: EMPTY_MANIFEST_HASH,
      estimatedStartupTokens: compiled.promptPlan.estimatedTokens, recordedAt,
    });
  }
}
