import { z } from 'zod';
import { Sha256HexSchema } from './ids.js';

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
