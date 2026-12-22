import {
  ApprovalLedger, AuditSink, CORE_MIGRATIONS, DatabaseContext, DotRegistry, MemoryService,
  MountConfinementPolicy, OtlpTraceExporter, OwnerProfileService, RunContextSnapshotStore,
  SecretsVault, SecurityKernel, StructuredLogger, UsageStore, type AuthPrincipal,
} from '@yidot/core';
import {
  EngineKindSchema, PermissionSchema, SessionIdSchema, UserRoleSchema, UserStatusSchema,
  WorkspaceIdSchema, YiDotError, parseSessionId, toUtcIsoTimestamp,
  type StreamEvent, type UserId,
} from '@yidot/protocol';
import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import {
  GoalEngine, GoalStore, HandoffService, MeteredModelTransport,
  createDefaultDurableSessionManager,
} from '@yidot/runtime-durable';
import { z } from 'zod';
import { ChannelRouter } from './channels/channel-router.js';
import { HttpWsGateway } from './http/gateway.js';
import { CodingProcessLauncher } from './orchestration/coding-launcher.js';
import { DurableTurnBridge, createDurableModelDelegate } from './orchestration/durable-bridge.js';
import { HostModelProxy } from './orchestration/host-model-proxy.js';
import { Scheduler } from './orchestration/scheduler.js';
import { SessionQueue } from './orchestration/session-queue.js';
import { HostToolBroker } from './orchestration/tool-broker.js';
import { TurnOrchestrator } from './orchestration/turn-orchestrator.js';
import { ProviderRegistry } from './providers/provider-client.js';
import { RoomService } from './rooms/room-service.js';
import type { ServerConfig, ShutdownPhase } from './types.js';

export interface AppContext {
  readonly db: DatabaseContext;
  readonly vault: SecretsVault;
  readonly security: SecurityKernel;
  readonly audit: AuditSink;
  readonly usage: UsageStore;
  readonly otlp: OtlpTraceExporter | null;
  readonly approvals: ApprovalLedger;
  readonly dots: DotRegistry;
  readonly memory: MemoryService;
  readonly ownerProfile: OwnerProfileService;
  readonly snapshots: RunContextSnapshotStore;
  readonly goals: GoalEngine;
  readonly handoffs: HandoffService;
  readonly durableBridge: DurableTurnBridge;
  readonly providers: ProviderRegistry;
  readonly queue: SessionQueue;
  readonly scheduler: Scheduler;
  readonly channels: ChannelRouter;
  readonly rooms: RoomService;
  readonly modelProxy: HostModelProxy;
  readonly orchestrator: TurnOrchestrator;
  readonly gateway: HttpWsGateway;
  start(options: { readonly host: string; readonly port: number }): Promise<{
    readonly port: number;
    readonly proxyBaseUrl: string;
  }>;
  shutdown(): Promise<readonly ShutdownPhase[]>;
}

const LiveUserRowSchema = z.object({
  role: UserRoleSchema,
  status: UserStatusSchema,
  permissions_json: z.string(),
});

function loadInternalPrincipal(db: DatabaseContext, userId: UserId, surface: AuthPrincipal['surface']): AuthPrincipal | null {
  const raw: unknown = db
    .prepareCached('SELECT role, status, permissions_json FROM users WHERE id = ?')
    .get(userId);
  if (raw === undefined) return null;
  const row = LiveUserRowSchema.parse(raw);
  if (row.status !== 'active') return null;
  const parsedPerms = z.array(PermissionSchema).parse(JSON.parse(row.permissions_json));
  return Object.freeze({
    userId,
    role: row.role,
    status: row.status,
    permissions: new Set(parsedPerms),
    authSessionId: `internal:${surface}:${userId}`,
    surface,
  });
}

/**
 * Single explicit composition root (L7 -> L6 -> L2 -> L3 -> L5 -> L1, zero global singletons).
 * Wires real ProviderRegistry, DurableSessionManager, Scheduler, ChannelRouter, and live WS push.
 */
export function createAppContext(config: ServerConfig): AppContext {
  const now = (): Date => new Date();
  const clock = { now };

  // L7: Database, Audit, Usage, optional OTLP
  const db = DatabaseContext.open({ path: config.dbPath });
  db.migrate(CORE_MIGRATIONS);
  const audit = new AuditSink(db, now);
  const usage = new UsageStore(db, now);
  const otlp =
    config.otlpEndpoint !== undefined
      ? new OtlpTraceExporter({
          endpoint: config.otlpEndpoint,
          allowInsecureLoopback: config.otlpAllowInsecureLoopback ?? false,
          ...(config.otlpAuthHeader !== undefined ? { authHeader: config.otlpAuthHeader } : {}),
        })
      : null;

  // L6: Vault, SecurityKernel, MountConfinement, ApprovalLedger
  const vault = new SecretsVault({
    activeKeyId: config.masterKeyId,
    keys: [{ keyId: config.masterKeyId, key: config.masterKeyBuffer }],
    clock,
  });
  const security = new SecurityKernel({ db, vault, clock });
  const mountPolicy = new MountConfinementPolicy({ allowlistPath: config.mountAllowlistPath, clock });
  const approvals = new ApprovalLedger({ db, vault, clock });

  // L2 & L3: Dots, Memory, OwnerProfile, Snapshots
  const dots = new DotRegistry(db, { audit, now });
  const memory = new MemoryService({ db, security, audit, now });
  const ownerProfile = new OwnerProfileService({ db, security, audit, now });
  const snapshots = new RunContextSnapshotStore();

  // L5: Goals, Handoffs, MeteredModelTransport, real DurableSessionManager
  const logger = config.logger ?? new StructuredLogger({
    level: 'info',
    destination: new Writable({ write(_chunk, _enc, cb) { cb(); } }),
  });
  const providers = new ProviderRegistry({
    db,
    vault,
    allowInsecureLoopback: config.allowInsecureLoopbackProviders ?? false,
    logger,
    now,
  });
  const toolBroker = new HostToolBroker({ db, security, memory, logger });
  const goals = new GoalEngine(new GoalStore(db));
  const handoffs = new HandoffService(db, now);
  const transport = new MeteredModelTransport({ now: () => Date.now() });
  const durableManager = createDefaultDurableSessionManager({
    mainDb: db,
    storageDir: config.durableStorageDir,
    toolSpecsFactory: (sessionId) => toolBroker.createDurableToolSpecs(sessionId),
    modelDelegate: createDurableModelDelegate({
      db,
      security,
      transport,
      providers,
      usage,
      loadOwnerPrincipal: (userId) => loadInternalPrincipal(db, userId, 'tool_ipc'),
    }),
  });
  const durableBridge = new DurableTurnBridge(durableManager);

  // L1: Queue, Proxy, Launcher, Orchestrator, Scheduler, Channels, Rooms, Gateway
  const queue = new SessionQueue({ maxConcurrentContainers: config.maxConcurrentContainers });
  const modelProxy = new HostModelProxy({
    transport,
    security,
    invokeProvider: (input) => providers.invoke(input),
  });
  const codingLauncher = new CodingProcessLauncher({ cliPath: config.runnerCliPath });

  let broadcastFn: (ownerUserId: UserId, event: StreamEvent) => number = () => 0;
  let getLatestSeqFn: (sessionId: string) => number = () => 0;
  const orchestrator = new TurnOrchestrator({
    db, security, dots, memory, snapshots, usage, audit, queue, modelProxy, codingLauncher,
    toolBroker,
    logger,
    approvals,
    mountPolicy,
    getDefaultProviderId: () => providers.getDefaultProviderId(),
    getLatestSeq: (sid) => getLatestSeqFn(sid),
    getDurableQueue: (sid) => {
      const snap = durableBridge.getCachedSnapshot(sid);
      if (snap === null) return null;
      return {
        scheduling: snap.scheduling,
        fenceEpoch: snap.fenceEpoch,
        runtimeState: snap.runtimeState,
        liveTaskIds: [...snap.liveTaskIds],
        pendingSubmissionCount: snap.pendingSubmissionCount,
        queueDigest: snap.queueDigest,
      };
    },
    onStreamEvent: (ownerUserId, event) => {
      broadcastFn(ownerUserId, event);
    },
    durableExecute: (input) => durableBridge.executeTurn(input),
    now,
  });

  const scheduler = new Scheduler({
    db,
    security,
    now,
    executeRun: async (job) => {
      if (job.goalId !== null && job.leaseToken !== null) {
        goals.recordScheduledRun({
          goalId: job.goalId,
          leaseToken: job.leaseToken,
          verifyLease: (gId, tok) => scheduler.verifyGoalLease(gId, tok),
        });
      }
      const actor = loadInternalPrincipal(db, job.ownerUserId, 'tool_ipc');
      if (actor === null) {
        throw new YiDotError('UNAUTHORIZED', 'Schedule owner account is not active', 401);
      }
      switch (job.contextMode) {
        case 'session': {
          if (job.sessionId === null) {
            throw new YiDotError('VALIDATION_FAILED', 'Session schedule is missing sessionId', 400);
          }
          await orchestrator.handleTurn(actor, job.sessionId, {
            content: job.prompt,
            requestId: `sched:${job.runId}`,
            visibility: 'web_only',
          });
          return;
        }
        case 'isolated': {
          const initCfg = orchestrator.computeInitialSessionConfig(job.workspaceId);
          if (initCfg.providerId === null) {
            throw new YiDotError('VALIDATION_FAILED', 'No configured provider for isolated schedule run', 400);
          }
          const isoSessionId = parseSessionId(`sess_sch_${crypto.randomUUID()}`);
          const nowIso = toUtcIsoTimestamp(now());
          db.prepareCached(
            `INSERT INTO sessions(id, workspace_id, owner_user_id, title, engine_kind, runtime_state, provider_id, config_fingerprint, runtime_revision, fence_epoch, origin_kind, origin_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'coding', 'ready', ?, ?, 1, 0, 'schedule', ?, ?, ?)`,
          ).run(isoSessionId, job.workspaceId, job.ownerUserId, `Schedule: ${job.prompt.slice(0, 40)}`, initCfg.providerId, initCfg.configFingerprint, job.scheduleId, nowIso, nowIso);
          await orchestrator.handleTurn(actor, isoSessionId, {
            content: job.prompt,
            requestId: `sched:${job.runId}`,
            visibility: 'web_only',
          });
          return;
        }
      }
    },
  });

  const channels = new ChannelRouter({
    db,
    vault,
    security,
    now,
    onInboundTurn: async (payload) => {
      if (payload.sessionId === null) return;
      const actor = loadInternalPrincipal(db, payload.ownerUserId, 'channel');
      if (actor === null) return;
      const result = await orchestrator.handleTurn(actor, payload.sessionId, {
        content: payload.text,
        requestId: `ch:${payload.channelContext.messageId}`,
        visibility: 'shared',
      });
      channels.enqueueOutbound({
        channelAccountId: payload.channelContext.channelAccountId,
        idempotencyKey: `chout:${payload.channelContext.messageId}`,
        externalAddress: payload.channelContext.externalAddress,
        text: result.replyText,
        turnId: result.turnId,
        replyToMessageId: payload.channelContext.messageId,
      });
    },
  });

  const rooms = new RoomService({
    db,
    security,
    approvals,
    handoffs,
    computeSessionConfig: (workspaceId, dotId) =>
      orchestrator.computeInitialSessionConfig(workspaceId, undefined, dotId),
    now,
  });

  const gateway = new HttpWsGateway({
    allowedOrigins: config.allowedOrigins,
    ...(config.staticWebDir !== undefined ? { staticWebDir: config.staticWebDir } : {}),
    services: {
      db, security, dots, memory, ownerProfile, approvals, usage, queue, orchestrator,
      scheduler, goals, rooms, channels, providers,
      durableQueueControl: async (actor, sessionId, request) => {
        const expected = orchestrator.getExpectedConfigFingerprint(actor, sessionId);
        return durableBridge.applyQueueControl({
          sessionId,
          ownerUserId: expected.ownerUserId,
          expectedConfigFingerprint: expected.configFingerprint,
          verifyOwnerAndAcl: () => {
            security.authorizeResource(actor, { kind: 'session', id: sessionId }, 'modify');
            return Promise.resolve();
          },
          request,
        });
      },
      stopSession: async (sessionId) => {
        const raw: unknown = db
          .prepareCached('SELECT workspace_id, engine_kind FROM sessions WHERE id = ?')
          .get(sessionId);
        if (raw === undefined) return;
        const row = z.object({ workspace_id: WorkspaceIdSchema, engine_kind: EngineKindSchema }).parse(raw);
        if (row.engine_kind === 'durable') {
          await durableBridge.stopSession(sessionId);
          return;
        }
        await queue.stop({ workspaceId: row.workspace_id, sessionId, scope: 'session' });
      },
      deleteWorkspace: async (actor, wsId) => {
        security.authorizeResource(actor, { kind: 'workspace', id: wsId }, 'delete');
        const rows = db.prepareCached('SELECT id, engine_kind FROM sessions WHERE workspace_id = ?').all(wsId);
        const sessions = rows.map((r) => z.object({ id: SessionIdSchema, engine_kind: EngineKindSchema }).parse(r));
        const codingLeases = await Promise.all(
          sessions
            .filter((s) => s.engine_kind === 'coding')
            .map(async (s) => {
              await queue.stop({ workspaceId: wsId, sessionId: s.id, scope: 'session' }, 'Workspace deleted');
              return queue.quiesce({ workspaceId: wsId, sessionId: s.id, scope: 'session' });
            }),
        );
        try {
          for (const s of sessions) {
            if (s.engine_kind === 'durable') {
              await durableBridge.destroySession(s.id);
            }
          }
          db.prepareCached('DELETE FROM workspaces WHERE id = ?').run(wsId);
        } finally {
          for (const lease of codingLeases) lease.release();
        }
      },
      onWorkspaceConfigChanged: async (wsId) => {
        const ids = orchestrator.syncWorkspaceFingerprints(wsId);
        await durableBridge.evictSessions(ids);
      },
      onDotUpdated: async (dotId) => {
        const ids = orchestrator.syncDotFingerprints(dotId);
        await durableBridge.evictSessions(ids);
      },
      onAuthSessionRevoked: (authSessionId) => {
        gateway.disconnectAuthSession(authSessionId);
      },
      now,
    },
  });
  broadcastFn = (ownerUserId, event) => gateway.broadcastStreamEvent(ownerUserId, event);
  getLatestSeqFn = (sessionId) => gateway.getLatestSeq(sessionId);

  const start = async (options: { readonly host: string; readonly port: number }) => {
    await modelProxy.start();
    scheduler.recoverOnBoot();
    channels.recoverStaleOutbox();
    const port = await gateway.listen(options.port, options.host);
    return { port, proxyBaseUrl: modelProxy.baseUrl };
  };

  let shutdownPromise: Promise<readonly ShutdownPhase[]> | null = null;
  const shutdown = (): Promise<readonly ShutdownPhase[]> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      const completed: ShutdownPhase[] = [];

      gateway.pauseInbound();
      await channels.pauseAllInbound();
      completed.push('pause_inbound');

      await scheduler.stop();
      completed.push('drain_scheduler');

      await queue.stopAll();
      await durableBridge.closeAll();
      await channels.disconnectAll();
      await gateway.close();
      completed.push('stop_runtimes');

      if (otlp !== null) {
        await otlp.shutdown();
      }
      completed.push('flush_telemetry');

      await modelProxy.close();
      vault.close();
      db.close();
      completed.push('zeroize_and_close_db');

      return Object.freeze(completed);
    })();
    return shutdownPromise;
  };

  return {
    db, vault, security, audit, usage, otlp, approvals, dots, memory, ownerProfile,
    snapshots, goals, handoffs, durableBridge, providers, queue, scheduler, channels,
    rooms, modelProxy, orchestrator, gateway, start, shutdown,
  };
}
