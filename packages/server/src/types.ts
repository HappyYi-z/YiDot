import type { StructuredLogger } from '@yidot/core';
import { z } from 'zod';
import {
  SessionIdSchema,
  UtcIsoTimestampSchema,
  WorkspaceIdSchema,
  type ChannelAccountId,
  type ChannelBindingId,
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
  readonly status: 'completed' | 'failed' | 'aborted' | 'pending';
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly turnId: TurnId;
  readonly replyText: string;
  readonly committedCursor: MessageCursor | null;
  readonly receiptId?: string;
  readonly recordedAt: UtcIsoTimestamp;
}

/** Pure public routing metadata: MUST NEVER carry tokens, credentials, or signing secrets (INV-L1-03). */
export interface ChannelTurnContext {
  readonly provider: string;
  readonly channelAccountId: ChannelAccountId;
  readonly bindingId: ChannelBindingId;
  readonly externalAddress: string;
  readonly messageId: string;
  readonly senderExternalId: string;
  readonly isGroupChat: boolean;
}

export interface NormalizedInboundMessage {
  readonly provider: string;
  readonly channelAccountId: ChannelAccountId;
  readonly externalAddress: string;
  readonly externalMessageId: string;
  readonly senderExternalId: string;
  readonly senderDisplayName: string;
  readonly isGroupChat: boolean;
  readonly mentionedBot: boolean;
  readonly text: string;
  readonly timestamp: UtcIsoTimestamp;
}

export interface OutboundChannelEnvelope {
  readonly deliveryId: string;
  readonly idempotencyKey: string;
  readonly channelAccountId: ChannelAccountId;
  readonly externalAddress: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly artifactPaths?: readonly string[];
}

/** Narrow 5-method external channel seam (zero vendor IM SDKs inside YiDot core). */
export interface ChannelAdapter {
  readonly provider: string;
  connect(onInbound: (event: NormalizedInboundMessage) => Promise<void>): Promise<void>;
  pauseInbound(): Promise<void>;
  disconnect(): Promise<void>;
  send(envelope: OutboundChannelEnvelope): Promise<{ readonly providerMessageId: string }>;
}

export type ShutdownPhase =
  | 'pause_inbound'
  | 'drain_scheduler'
  | 'stop_runtimes'
  | 'flush_telemetry'
  | 'zeroize_and_close_db';

export interface ServerConfig {
  readonly dbPath: string;
  readonly durableStorageDir: string;
  readonly masterKeyBuffer: Uint8Array;
  readonly masterKeyId: string;
  readonly mountAllowlistPath: string;
  readonly runnerCliPath: string;
  readonly allowedOrigins: readonly string[];
  readonly defaultEngineKind: EngineKind;
  readonly maxConcurrentContainers: number;
  readonly otlpEndpoint?: string;
  readonly otlpAllowInsecureLoopback?: boolean;
  readonly otlpAuthHeader?: string;
  readonly allowInsecureLoopbackProviders?: boolean;
  readonly staticWebDir?: string;
  readonly logger?: StructuredLogger;
}
