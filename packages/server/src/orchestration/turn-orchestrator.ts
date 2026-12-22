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
  type StructuredLogger,
  type UsageStore,
} from '@yidot/core';
import {
  DotIdSchema, ExecutionModeSchema, InteractionModeSchema,
  SessionIdSchema, UserIdSchema, YiDotError,
  parseRunId, parseTurnId, toUtcIsoTimestamp,
  type DotId, type DurableQueueView, type ProviderId, type RuntimeEvent, type SessionId,
  type SessionSnapshotResponse, type Sha256Hex, type StreamEvent, type TurnId,
  type UserId, type UtcIsoTimestamp, type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';
import type { SingleTurnRequest, SingleTurnResult } from '../types.js';
import type { CodingProcessLauncher } from './coding-launcher.js';
import type { DurableBridgeSubmitInput, DurableTurnOutcome } from './durable-bridge.js';
export type { DurableBridgeSubmitInput as DurableSubmitInput };
import type { HostModelProxy } from './host-model-proxy.js';
import type { SessionQueue } from './session-queue.js';
import { DEFAULT_ALLOWED_TOOL_NAMES, HostToolBroker } from './tool-broker.js';
import { createTurnOutputState, finalizeTurnOutput, reduceTurnOutput } from './turn-output.js';
import {
  EMPTY_MANIFEST_HASH,
  codingPayloadDigest,
  commitCodingTurnAtomically,
  commitDurableTurnAtomically,
  compileTurnContext,
  listSessionMessages,
  loadSessionJoinRow,
  lookupCodingIdempotency,
  mapRuntimeEventToStreamEvent,
  markDurableReceiptFailed,
  readPersistedMessageContent,
  syncSessionConfigFingerprints,
  type SessionJoinRow,
} from './turn-snapshot.js';

const WorkspaceConfigRowSchema = z.object({
  owner_user_id: UserIdSchema, dot_id: DotIdSchema, execution_mode: ExecutionModeSchema,
  interaction_mode: InteractionModeSchema, is_home: z.number().int(),
  user_role: z.enum(['admin', 'member']), user_status: z.enum(['active', 'disabled', 'deleted']),
});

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
  readonly toolBroker?: HostToolBroker;
  readonly logger?: StructuredLogger;
  readonly approvals?: ApprovalLedger;
  readonly mountPolicy?: MountConfinementPolicy;
  readonly getDefaultProviderId?: () => ProviderId | null;
  readonly getLatestSeq?: (sessionId: SessionId) => number;
  readonly getDurableQueue?: (sessionId: SessionId) => DurableQueueView | null;
  readonly onStreamEvent?: (ownerUserId: UserId, event: StreamEvent) => void;
  readonly durableExecute: (input: DurableBridgeSubmitInput) => Promise<DurableTurnOutcome>;
  readonly now?: () => Date;
}

/**
 * Single-Turn Main Spine (<= 5 linear layers):
 * L6 ACL -> L2/L3 Dot/Prompt/Fingerprint -> immutable engine_kind switch
 *   ('coding': atomic idempotency + bounded tool loop + HostToolBroker)
 *   ('durable': L5 real Harness execution + streamed event projection + atomic settlement)
 */
export class TurnOrchestrator {
  private readonly opts: TurnOrchestratorOptions;
  private readonly toolBroker: HostToolBroker;
  private readonly now: () => Date;
  private readonly inFlightTurns = new Map<string, { readonly payloadDigest: Sha256Hex; readonly promise: Promise<SingleTurnResult> }>();

  constructor(options: TurnOrchestratorOptions) {
    this.opts = options;
    this.toolBroker = options.toolBroker ?? new HostToolBroker({
      db: options.db, security: options.security, memory: options.memory,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    });
    this.now = options.now ?? (() => new Date());
  }

  computeInitialSessionConfig(
    workspaceId: WorkspaceId,
    explicitProviderId?: ProviderId | null,
    explicitDotId?: DotId,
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
    const providerId = explicitProviderId !== undefined ? explicitProviderId : (this.opts.getDefaultProviderId?.() ?? null);
    let modelId: string | null = null;
    if (providerId !== null) {
      const pRaw: unknown = this.opts.db.prepareCached('SELECT default_model FROM providers WHERE id = ?').get(providerId);
      if (pRaw !== undefined) modelId = z.object({ default_model: z.string().min(1) }).parse(pRaw).default_model;
    }
    const compiled = compileTurnContext(this.opts.dots, {
      session_id: SessionIdSchema.parse('init'), workspace_id: workspaceId, owner_user_id: ws.owner_user_id,
      title: 'init', runtime_state: 'ready', updated_at: toUtcIsoTimestamp(this.now()),
      engine_kind: 'coding', provider_id: providerId, dot_id: explicitDotId ?? ws.dot_id,
      execution_mode: ws.execution_mode, interaction_mode: ws.interaction_mode, is_home: ws.is_home,
      user_role: ws.user_role, user_status: ws.user_status, model_id: modelId,
    });
    return { providerId, configFingerprint: compiled.configFingerprint };
  }

  getExpectedConfigFingerprint(actor: AuthPrincipal, sessionId: SessionId): { readonly ownerUserId: UserId; readonly configFingerprint: Sha256Hex } {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    const row = loadSessionJoinRow(this.opts.db, sessionId);
    return { ownerUserId: row.owner_user_id, configFingerprint: compileTurnContext(this.opts.dots, row).configFingerprint };
  }

  syncWorkspaceFingerprints(workspaceId: WorkspaceId): readonly SessionId[] {
    return syncSessionConfigFingerprints(this.opts.db, this.opts.dots, { workspaceId }, toUtcIsoTimestamp(this.now()));
  }

  syncDotFingerprints(dotId: DotId): readonly SessionId[] {
    return syncSessionConfigFingerprints(this.opts.db, this.opts.dots, { dotId }, toUtcIsoTimestamp(this.now()));
  }

  async handleTurn(actor: AuthPrincipal, sessionId: SessionId, request: SingleTurnRequest): Promise<SingleTurnResult> {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
    const row = loadSessionJoinRow(this.opts.db, sessionId);
    const compiled = compileTurnContext(this.opts.dots, row);
    const nowIso = toUtcIsoTimestamp(this.now());
    const payloadDigest = codingPayloadDigest(request.content);
    const inFlightKey = `${row.owner_user_id}:${sessionId}:${request.requestId}`;

    if (row.engine_kind === 'coding') {
      const cached = lookupCodingIdempotency(this.opts.db, row.owner_user_id, sessionId, request.requestId, payloadDigest);
      if (cached !== null) return cached;
    }

    const existingInFlight = this.inFlightTurns.get(inFlightKey);
    if (existingInFlight !== undefined) {
      if (existingInFlight.payloadDigest !== payloadDigest) {
        const errCode = row.engine_kind === 'durable' ? 'INPUT_CONFLICT' : 'IDEMPOTENCY_CONFLICT';
        throw new YiDotError(errCode, 'Message requestId reused with different content', 409);
      }
      return existingInFlight.promise;
    }

    const promise = (
      row.engine_kind === 'durable'
        ? this.runDurableTurn(actor, row, compiled, request, nowIso)
        : this.runCodingTurn(actor, row, compiled, request, payloadDigest, nowIso)
    ).finally(() => {
      this.inFlightTurns.delete(inFlightKey);
    });
    this.inFlightTurns.set(inFlightKey, { payloadDigest, promise });
    return promise;
  }

  private async runDurableTurn(
    actor: AuthPrincipal,
    row: SessionJoinRow,
    compiled: ReturnType<typeof compileTurnContext>,
    request: SingleTurnRequest,
    nowIso: UtcIsoTimestamp,
  ): Promise<SingleTurnResult> {
    if (row.provider_id === null) {
      throw new YiDotError('VALIDATION_FAILED', 'Session has no configured provider', 400);
    }
    const turnId = parseTurnId(`turn_${crypto.randomUUID()}`);
    const startedAt = Date.now();
    const outcome = await this.opts.durableExecute({
      sessionId: row.session_id,
      ownerUserId: row.owner_user_id,
      providerId: row.provider_id,
      modelId: compiled.modelId,
      instructions: compiled.promptPlan.text,
      requestId: request.requestId,
      content: request.content,
      expectedConfigFingerprint: compiled.configFingerprint,
      verifyOwnerAndAcl: () => {
        this.opts.security.authorizeResource(actor, { kind: 'session', id: row.session_id }, 'modify');
        return Promise.resolve();
      },
      onEvent: (event) => this.forwardEvent(row.owner_user_id, row.session_id, turnId, event),
    });

    const settledAt = toUtcIsoTimestamp(this.now());
    this.opts.logger?.info('turn.durable', {
      sessionId: row.session_id, turnId, requestId: request.requestId,
      status: outcome.kind, durationMs: Math.max(0, Date.now() - startedAt),
    });

    switch (outcome.kind) {
      case 'completed': {
        const cursor = commitDurableTurnAtomically({
          db: this.opts.db, sessionId: row.session_id, receiptId: outcome.receiptId,
          senderId: actor.userId, userContent: request.content, dotId: row.dot_id,
          dotDisplayName: compiled.dotEff.displayName, replyText: outcome.replyText,
          userCreatedAt: nowIso, dotCreatedAt: settledAt,
        });
        this.recordSnapshot(row.session_id, row.dot_id, compiled, settledAt);
        this.opts.onStreamEvent?.(row.owner_user_id, {
          scope: 'main', displayLevel: 'primary', sessionId: row.session_id, turnId,
          eventType: 'turn_finished', finalizationReason: 'completed',
        });
        this.opts.audit.append({
          actorUserId: actor.userId, action: 'turn.completed', resourceKind: 'session',
          resourceId: row.session_id, metadata: { engineKind: 'durable', receiptId: outcome.receiptId },
        });
        return {
          engineKind: 'durable', status: 'completed', sessionId: row.session_id, workspaceId: row.workspace_id,
          turnId, replyText: outcome.replyText, committedCursor: cursor, receiptId: outcome.receiptId, recordedAt: nowIso,
        };
      }
      case 'replayed_completed': {
        const replyText = outcome.recoveredReplyText ?? readPersistedMessageContent(this.opts.db, outcome.answerMessageId);
        return {
          engineKind: 'durable', status: 'completed', sessionId: row.session_id, workspaceId: row.workspace_id,
          turnId, replyText, committedCursor: null, receiptId: outcome.receiptId, recordedAt: nowIso,
        };
      }
      case 'aborted':
        markDurableReceiptFailed({ db: this.opts.db, sessionId: row.session_id, receiptId: outcome.receiptId, code: 'TURN_ABORTED', message: outcome.detail, settledAt });
        this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'primary', sessionId: row.session_id, turnId, eventType: 'turn_finished', finalizationReason: 'interrupted' });
        throw new YiDotError('TURN_ABORTED', outcome.detail, 409);
      case 'failed':
        markDurableReceiptFailed({ db: this.opts.db, sessionId: row.session_id, receiptId: outcome.receiptId, code: 'PROVIDER_ERROR', message: outcome.detail, settledAt });
        this.opts.onStreamEvent?.(row.owner_user_id, { scope: 'main', displayLevel: 'primary', sessionId: row.session_id, turnId, eventType: 'turn_finished', finalizationReason: 'error' });
        throw new YiDotError('PROVIDER_ERROR', outcome.detail, 502);
      case 'replayed_failed':
        throw new YiDotError(outcome.code === 'TURN_ABORTED' ? 'TURN_ABORTED' : 'PROVIDER_ERROR', outcome.message, outcome.code === 'TURN_ABORTED' ? 409 : 502);
    }
  }

  private async runCodingTurn(
    actor: AuthPrincipal,
    row: SessionJoinRow,
    compiled: ReturnType<typeof compileTurnContext>,
    request: SingleTurnRequest,
    payloadDigest: Sha256Hex,
    nowIso: UtcIsoTimestamp,
  ): Promise<SingleTurnResult> {
    if (row.provider_id === null) throw new YiDotError('VALIDATION_FAILED', 'Session has no configured provider', 400);
    const sessionId = row.session_id;
    const providerId = row.provider_id;
    const turnId = parseTurnId(`turn_${crypto.randomUUID()}`);
    const runId = parseRunId(`run_${crypto.randomUUID()}`);
    const executionProof = this.resolveExecutionProof(row);
    const allowedToolNames = DEFAULT_ALLOWED_TOOL_NAMES;
    const tools = this.toolBroker.resolveAllowedToolDefinitions(allowedToolNames);
    const queueKey = { workspaceId: row.workspace_id, sessionId, scope: 'session' as const };

    const replyText = await this.opts.queue.enqueue(queueKey, row.execution_mode, async (_gen, signal) => {
      const proxyCred = this.opts.modelProxy.registerRun({
        sessionId, runId, ownerUserId: row.owner_user_id, providerId, modelId: compiled.modelId, signal,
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
          executionProof, signal,
          envelope: {
            protocolVersion: 1, runId, sessionId, turnId, workspacePath: process.cwd(),
            prompt: request.content, systemPrompt: compiled.promptPlan.text, modelId: compiled.modelId,
            modelProxy: proxyCred, autoCompactEnabled: compiled.dotEff.effectivePolicy.autoCompactEnabled,
            allowTools: true, toolNames: [...allowedToolNames], tools: [...tools], maxTurns: 8,
          },
          onBrokerRequest: (method, params) => {
            const outcome = this.toolBroker.executeToolCall({
              actor, sessionId, workspaceId: row.workspace_id, allowedToolNames,
              toolName: method, rawArgs: params, turnId, requestId: request.requestId,
            });
            switch (outcome.kind) {
              case 'ok': return Promise.resolve(outcome.output);
              case 'denied': return Promise.reject(new YiDotError(outcome.code, outcome.message, 403));
              case 'unknown_tool': return Promise.reject(new YiDotError('TOOL_NOT_ALLOWED', outcome.message, 404));
              case 'error': return Promise.reject(new YiDotError(outcome.code, outcome.message, 500));
            }
          },
          onEvent: (event) => {
            if (event.type === 'text_delta') outputState = reduceTurnOutput(outputState, { kind: 'text_delta', text: event.delta });
            else if (event.type === 'tool_start') outputState = reduceTurnOutput(outputState, { kind: 'tool_start', toolCallId: event.toolCallId });
            this.forwardEvent(row.owner_user_id, sessionId, turnId, event);
          },
        });
        if (signal.aborted) throw new YiDotError('TURN_ABORTED', 'Coding turn aborted', 409);
        switch (settled.finalizationReason) {
          case 'completed': break;
          case 'truncated':
            if (settled.error === 'MAX_STEPS_EXCEEDED') throw new YiDotError('MAX_STEPS_EXCEEDED', 'Maximum tool steps exceeded', 409);
            break;
          case 'interrupted': throw new YiDotError('TURN_ABORTED', settled.error ?? 'Coding turn aborted', 409);
          case 'error': throw new YiDotError('PROVIDER_ERROR', settled.error ?? 'Coding turn failed', 502);
        }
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

    const result = commitCodingTurnAtomically({
      db: this.opts.db, ownerUserId: row.owner_user_id, workspaceId: row.workspace_id,
      sessionId, requestId: request.requestId, payloadDigest, turnId,
      userContent: request.content, dotId: row.dot_id, dotDisplayName: compiled.dotEff.displayName,
      replyText, userCreatedAt: nowIso, dotCreatedAt: toUtcIsoTimestamp(this.now()),
    });
    this.recordSnapshot(sessionId, row.dot_id, compiled, nowIso);
    this.opts.audit.append({
      actorUserId: actor.userId, action: 'turn.completed', resourceKind: 'session',
      resourceId: sessionId, metadata: { engineKind: 'coding', visibility: request.visibility },
    });
    return result;
  }

  getSnapshot(actor: AuthPrincipal, sessionId: SessionId): SessionSnapshotResponse {
    this.opts.security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'read');
    const row = loadSessionJoinRow(this.opts.db, sessionId);
    const compiled = compileTurnContext(this.opts.dots, row);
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
      session: { sessionId: row.session_id, workspaceId: row.workspace_id, title: row.title, engineKind: row.engine_kind, runtimeState: row.runtime_state, updatedAt: row.updated_at },
      messages: [...listSessionMessages(this.opts.db, sessionId)],
      approvals: approvals.map((a) => ({ ...a })),
      preview,
      budget: assessContextBudget({ startupTokens: compiled.promptPlan.estimatedTokens }),
      latestSeq: this.opts.getLatestSeq?.(sessionId) ?? 0,
      durableQueue,
    };
  }

  private forwardEvent(ownerUserId: UserId, sessionId: SessionId, turnId: TurnId, event: RuntimeEvent): void {
    const mapped = mapRuntimeEventToStreamEvent(sessionId, turnId, event);
    if (mapped !== null) this.opts.onStreamEvent?.(ownerUserId, mapped);
  }

  private resolveExecutionProof(row: SessionJoinRow) {
    if (row.execution_mode === 'host') return { mode: 'host' as const, witness: this.opts.security.acquireHostExecutionWitness(row.owner_user_id) };
    if (this.opts.mountPolicy === undefined) throw new YiDotError('MOUNT_POLICY_DENIED', 'MountConfinementPolicy is required for container execution', 403);
    return { mode: 'container' as const, mountPlan: this.opts.mountPolicy.resolveContainerMounts([], { isHomeWorkspace: row.is_home === 1 }) };
  }

  private recordSnapshot(sessionId: SessionId, dotId: SessionJoinRow['dot_id'], compiled: ReturnType<typeof compileTurnContext>, recordedAt: UtcIsoTimestamp): void {
    this.opts.snapshots.record({
      sessionId, dotId, dotIdentityHash: compiled.dotEff.identityHash,
      configFingerprint: compiled.configFingerprint, promptHash: compiled.promptPlan.hash,
      skillManifestHash: EMPTY_MANIFEST_HASH, mcpManifestHash: EMPTY_MANIFEST_HASH,
      estimatedStartupTokens: compiled.promptPlan.estimatedTokens, recordedAt,
    });
  }
}
