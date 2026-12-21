import {
  ApprovalLedger,
  AuditSink,
  CORE_MIGRATIONS,
  DatabaseContext,
  DotRegistry,
  MemoryService,
  MountConfinementPolicy,
  OtlpTraceExporter,
  OwnerProfileService,
  RunContextSnapshotStore,
  SecretsVault,
  SecurityKernel,
  UsageStore,
} from '@yidot/core';
import { WorkspaceIdSchema } from '@yidot/protocol';
import {
  GoalEngine,
  GoalStore,
  HandoffService,
  MeteredModelTransport,
} from '@yidot/runtime-durable';
import { z } from 'zod';
import { ChannelRouter } from './channels/channel-router.js';
import { HttpWsGateway } from './http/gateway.js';
import { CodingProcessLauncher } from './orchestration/coding-launcher.js';
import { HostModelProxy } from './orchestration/host-model-proxy.js';
import { Scheduler } from './orchestration/scheduler.js';
import { SessionQueue } from './orchestration/session-queue.js';
import { TurnOrchestrator } from './orchestration/turn-orchestrator.js';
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
  readonly queue: SessionQueue;
  readonly scheduler: Scheduler;
  readonly channels: ChannelRouter;
  readonly rooms: RoomService;
  readonly modelProxy: HostModelProxy;
  readonly orchestrator: TurnOrchestrator;
  readonly gateway: HttpWsGateway;
  shutdown(): Promise<readonly ShutdownPhase[]>;
}

/**
 * Single explicit composition root (L7 -> L6 -> L2 -> L3 -> L5 -> L1, zero global singletons).
 * Implements idempotent 5-phase reverse-order graceful shutdown.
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

  // L5: Goals, Handoffs, MeteredModelTransport
  const goals = new GoalEngine(new GoalStore(db));
  const handoffs = new HandoffService(db, now);
  const transport = new MeteredModelTransport({ now: () => Date.now() });

  // L1: Queue, Proxy, Launcher, Orchestrator, Scheduler, Channels, Rooms, Gateway
  const queue = new SessionQueue({ maxConcurrentContainers: config.maxConcurrentContainers });
  const modelProxy = new HostModelProxy({
    transport,
    security,
    invokeProvider: () =>
      Promise.reject(new Error('No live LLM provider driver configured in offline AppContext')),
  });
  const codingLauncher = new CodingProcessLauncher({ cliPath: config.runnerCliPath });
  const orchestrator = new TurnOrchestrator({
    db,
    security,
    dots,
    memory,
    snapshots,
    usage,
    audit,
    queue,
    modelProxy,
    codingLauncher,
    mountPolicy,
    durableSubmit: () => Promise.resolve({ receiptId: 'ir_pending', text: 'durable accepted' }),
    now,
  });
  const scheduler = new Scheduler({
    db,
    security,
    now,
    executeRun: () => Promise.resolve(),
  });
  const channels = new ChannelRouter({ db, vault, security, now });
  const rooms = new RoomService({ db, security, approvals, handoffs, now });

  const gateway = new HttpWsGateway({
    allowedOrigins: config.allowedOrigins,
    services: {
      db,
      security,
      dots,
      memory,
      ownerProfile,
      approvals,
      queue,
      orchestrator,
      scheduler,
      goals,
      rooms,
      channels,
      stopSession: async (sessionId) => {
        const raw: unknown = db.prepareCached('SELECT workspace_id FROM sessions WHERE id = ?').get(sessionId);
        if (raw !== undefined) {
          const row = z.object({ workspace_id: WorkspaceIdSchema }).parse(raw);
          const handle = await queue.quiesce({
            workspaceId: row.workspace_id,
            sessionId,
            scope: 'session',
          });
          handle.release();
        }
      },
      now,
    },
  });

  let shutdownPromise: Promise<readonly ShutdownPhase[]> | null = null;
  const shutdown = (): Promise<readonly ShutdownPhase[]> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      const completed: ShutdownPhase[] = [];

      // Phase 1: Pause inbound HTTP/WS & external channel adapters
      gateway.pauseInbound();
      await channels.pauseAllInbound();
      completed.push('pause_inbound');

      // Phase 2: Drain scheduler
      await scheduler.stop();
      completed.push('drain_scheduler');

      // Phase 3: Stop active runtimes & disconnect channels
      await queue.stopAll();
      await channels.disconnectAll();
      await gateway.close();
      completed.push('stop_runtimes');

      // Phase 4: Flush telemetry (bounded <= 3s inside OtlpTraceExporter)
      if (otlp !== null) {
        await otlp.shutdown();
      }
      completed.push('flush_telemetry');

      // Phase 5: Zeroize secrets, close proxy & SQLite DB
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
    snapshots, goals, handoffs, queue, scheduler, channels, rooms, modelProxy,
    orchestrator, gateway, shutdown,
  };
}
