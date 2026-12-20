import { z } from 'zod';
import {
  Sha256HexSchema,
  type ApprovalId,
  type FenceEpoch,
  type SessionId,
  type Sha256Hex,
} from './ids.js';

export const ApprovalStateSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'dispatching',
  'completed',
  'uncertain',
  'cancelled',
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

export const ApprovalOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('mcp.call'),
    serverId: z.string().min(1),
    toolName: z.string().min(1),
    registeredName: z.string().min(1),
  }),
  z.object({
    kind: z.literal('artifact.create_private'),
    label: z.string().min(1).max(256),
    contentBytes: z.number().int().nonnegative().max(65_536),
  }),
  z.object({
    kind: z.literal('device.call'),
    deviceId: z.string().min(1),
    capability: z.string().min(1),
    resourcePath: z.string().min(1),
  }),
]);
export type ApprovalOperation = z.infer<typeof ApprovalOperationSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  requestId: z.string().trim().min(1).max(256),
  parametersDigest: Sha256HexSchema,
  decision: z.enum(['approve', 'deny']),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;

/** Shared two-phase claim-before-dispatch port implemented by L6 ApprovalLedger and consumed by L5. */
export interface ApprovalDispatchPort {
  claimDispatch(input: {
    readonly approvalId: ApprovalId;
    readonly sessionId: SessionId;
    readonly parametersDigest: Sha256Hex;
    readonly fenceEpoch: FenceEpoch;
    readonly dispatchOwner: string;
  }): 'claimed' | 'not_approved' | 'stale_fence';
  completeDispatch(input: {
    readonly approvalId: ApprovalId;
    readonly resultCiphertext: string;
    readonly resultDigest: Sha256Hex;
  }): void;
  markUncertain(input: {
    readonly approvalId: ApprovalId;
    readonly reason: string;
  }): void;
}

const LEGAL_APPROVAL_TRANSITIONS: Record<ApprovalState, readonly ApprovalState[]> = {
  pending: ['approved', 'denied', 'cancelled'],
  approved: ['dispatching', 'denied', 'cancelled'],
  dispatching: ['completed', 'uncertain'],
  denied: [],
  cancelled: [],
  completed: [],
  uncertain: [],
};

export function isLegalApprovalTransition(
  from: ApprovalState,
  to: ApprovalState,
): boolean {
  return LEGAL_APPROVAL_TRANSITIONS[from].includes(to);
}
