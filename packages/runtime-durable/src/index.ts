import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry } from '@earendil-works/pi-durable';
import type { DatabaseContext } from '@yidot/core';
import { watchConversationRuntimeEvents } from './event-projector.js';
import { InputLedgerStore } from './input-ledger.js';
import { DurableOwnershipRegistry } from './ownership.js';
import { QueueControlEngine } from './queue-control.js';
import { DurableReconciler } from './reconciler.js';
import type { ActivatedSessionHooks, ReconcileHook } from './session-handles.js';
import { DurableSessionManager } from './session-pool.js';

export { DurableOwnershipRegistry } from './ownership.js';
export {
  DurableSessionManager,
  type DurableSessionManagerOptions,
} from './session-pool.js';
export {
  computeQueueDigest,
  type ActivatedSessionHooks,
  type ReconcileHook,
} from './session-handles.js';
export {
  canonicalInputPayloadJson,
  InputLedgerStore,
  mapSubmissionStatusToReceiptState,
  rowToInputReceiptRecord,
  sha256Hex,
} from './input-ledger.js';
export {
  DurableReconciler,
  type ReadOnlyDurableStorage,
  type ReconciliationSummary,
} from './reconciler.js';
export {
  computeQueueDigestFromItems,
  QueueControlEngine,
} from './queue-control.js';
export {
  defineApprovalGatedZodTool,
  defineZodTool,
  zodToPiJsonSchema,
  type ApprovalDispatchContext,
  type ApprovalGatedZodToolSpec,
  type ApprovedToolEffectResult,
  type ZodToolSpec,
} from './zod-tool-bridge.js';
export {
  DEFAULT_MODEL_TRANSPORT_TIMEOUT_MS,
  MeteredModelTransport,
  type MeteredDispatchRequest,
  type MeteredDispatchResult,
  type MeteredModelTransportOptions,
  type ModelTelemetryRecord,
  type ProviderInvokeOptions,
  type ProviderInvokeResult,
} from './metered-transport.js';
export {
  projectAgentEventToRuntimeEvents,
  projectPiAgentEventToRuntimeEvents,
  watchConversationRuntimeEvents,
  type DurableProjectionInput,
} from './event-projector.js';
export { GoalStore, type CreateGoalParams } from './goal-store.js';
export {
  DEFAULT_GOAL_STOP_TIMEOUT_MS,
  GoalEngine,
  type GoalEngineOptions,
} from './goal-engine.js';
export { HandoffService, type CreateHandoffParams } from './handoff-service.js';
export {
  GoalEvidenceSchema,
  GoalRowSchema,
  GoalStateSchema,
  HandoffOriginKindSchema,
  HandoffRowSchema,
  HandoffStateSchema,
  InputReceiptRowSchema,
  InputReceiptStateSchema,
  QueueControlCommandSchema,
  QueueControlRowSchema,
  QueueControlStateSchema,
  SessionDbRowSchema,
  SessionOriginKindSchema,
  type ActivatedDurableSession,
  type ApprovalDispatchPort,
  type BlockedDurableSession,
  type DurableBlockReason,
  type DurableInputSubmission,
  type DurableOwnershipLease,
  type DurableSessionSnapshot,
  type DurableVerificationContext,
  type GoalEvidence,
  type GoalRecord,
  type GoalRow,
  type GoalState,
  type HandoffOriginKind,
  type HandoffRecord,
  type HandoffRow,
  type HandoffState,
  type InputAdmissionResult,
  type InputReceiptRecord,
  type InputReceiptRow,
  type InputReceiptState,
  type QueueControlCommand,
  type QueueControlReceipt,
  type QueueControlRequest,
  type QueueControlRow,
  type QueueControlState,
  type SessionActivationOutcome,
  type SessionDbRow,
  type SessionOriginKind,
  type StopOnlyDurableSession,
  type StopOnlyResult,
  type UnverifiedDurableSession,
} from './types.js';

export interface DefaultDurableHooks {
  readonly inputLedger: InputLedgerStore;
  readonly queueControl: QueueControlEngine;
  readonly reconciler: ReconcileHook;
  readonly activated: ActivatedSessionHooks;
}

export function createDefaultDurableHooks(
  reconciler?: DurableReconciler,
  watchEventsFn?: ActivatedSessionHooks['watchEvents'],
): DefaultDurableHooks {
  const inputLedger = new InputLedgerStore();
  const queueControl = new QueueControlEngine(inputLedger);
  const effectiveReconciler = reconciler ?? new DurableReconciler(inputLedger);
  const activated: ActivatedSessionHooks = {
    submitInput: (args) => inputLedger.admitAndSubmit(args),
    applyQueueControl: (args) => queueControl.applyControl(args),
    watchEvents: watchEventsFn ?? watchConversationRuntimeEvents,
  };
  return {
    inputLedger,
    queueControl,
    reconciler: effectiveReconciler,
    activated,
  };
}

export interface DefaultDurableManagerOptions {
  readonly mainDb: DatabaseContext;
  readonly storageDir: string;
  readonly maxWarmSessions?: number;
  readonly idleCloseMs?: number;
}

/**
 * Convenience factory encapsulating pi-durable/pi-ai defaults inside `@yidot/runtime-durable`
 * so `@yidot/server` never imports `@earendil-works/*` directly.
 */
export function createDefaultDurableSessionManager(
  options: DefaultDurableManagerOptions,
): DurableSessionManager {
  const ownership = new DurableOwnershipRegistry(options.mainDb);
  const hooks = createDefaultDurableHooks();
  return new DurableSessionManager({
    mainDb: options.mainDb,
    storageDir: options.storageDir,
    ownership,
    models: createModels(),
    registry: createRegistry(),
    reconcileHook: hooks.reconciler,
    activatedHooks: hooks.activated,
    ...(options.maxWarmSessions !== undefined ? { maxWarmSessions: options.maxWarmSessions } : {}),
    ...(options.idleCloseMs !== undefined ? { idleCloseMs: options.idleCloseMs } : {}),
  });
}
