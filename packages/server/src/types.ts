import { z } from 'zod';
import {
  SessionIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
  type EngineKind,
  type InteractionMode,
  type SessionId,
  type TurnId,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';

export const SessionQueueKeySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  sessionId: SessionIdSchema,
  scope: z.enum(['session', 'isolated_run']),
});
export type SessionQueueKey = z.infer<typeof SessionQueueKeySchema>;

export function serializeQueueKey(key: SessionQueueKey): string {
  return `${key.workspaceId}:${key.sessionId}:${key.scope}`;
}

export const MessageCursorSchema = z.object({
  timestamp: UtcIsoTimestampSchema,
  messageId: z.string().min(1).max(128),
});
export type MessageCursor = z.infer<typeof MessageCursorSchema>;

export function compareMessageCursor(a: MessageCursor, b: MessageCursor): -1 | 0 | 1 {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  if (a.messageId === b.messageId) return 0;
  return a.messageId < b.messageId ? -1 : 1;
}

export type TurnVisibility = 'web_only' | 'shared';

export interface TurnOutputConfig {
  readonly interactionMode: InteractionMode;
  readonly visibility: TurnVisibility;
  readonly hasChannelListener: boolean;
  readonly maxProactiveUtterances: number;
}

export type TurnOutputEvent =
  | { readonly kind: 'text_delta'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly toolCallId: string }
  | { readonly kind: 'commit_utterance'; readonly text: string };

export interface TurnDeliveryEffect {
  readonly channel: 'web' | 'channel_outbound';
  readonly text: string;
  readonly fingerprint: string;
}

export interface TurnOutputState {
  readonly config: TurnOutputConfig;
  readonly buffer: string;
  readonly committedChunks: readonly string[];
  readonly seenFingerprints: readonly string[];
  readonly webEmitted: number;
  readonly imEmitted: number;
  readonly effects: readonly TurnDeliveryEffect[];
}

export interface FinalizedTurnOutput {
  readonly committedText: string;
  readonly effects: readonly TurnDeliveryEffect[];
}

export const SingleTurnRequestSchema = z.object({
  content: z.string().trim().min(1).max(64_000),
  requestId: z.string().trim().min(1).max(256),
  visibility: z.enum(['web_only', 'shared']).default('web_only'),
});
export type SingleTurnRequest = z.infer<typeof SingleTurnRequestSchema>;

export interface SingleTurnResult {
  readonly engineKind: EngineKind;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly turnId: TurnId;
  readonly replyText: string;
  readonly committedCursor: MessageCursor | null;
  readonly receiptId?: string;
  readonly recordedAt: UtcIsoTimestamp;
}
