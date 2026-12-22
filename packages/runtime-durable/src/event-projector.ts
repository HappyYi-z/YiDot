import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  watchEvents,
  type AgentEvent,
  type Conversation,
  type Harness,
} from '@earendil-works/pi-durable';
import type { RuntimeEvent, SessionId } from '@yidot/protocol';
import { z } from 'zod';

const ToolResultModelMsgSchema = z.object({
  role: z.literal('toolResult'),
  isError: z.boolean(),
});

const AssistantModelMsgSchema = z.object({
  role: z.literal('assistant'),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
  usage: z
    .object({
      input: z.number().int().nonnegative().default(0),
      output: z.number().int().nonnegative().default(0),
      cacheRead: z.number().int().nonnegative().default(0),
    })
    .optional(),
});

export type DurableProjectionInput =
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'thinking_delta'; readonly delta: string }
  | {
      readonly type: 'tool_start';
      readonly toolName: string;
      readonly toolCallId: string;
      readonly input?: unknown;
    }
  | {
      readonly type: 'tool_update';
      readonly toolName: string;
      readonly toolCallId: string;
      readonly progressText?: string;
    }
  | {
      readonly type: 'tool_end';
      readonly toolName: string;
      readonly toolCallId: string;
      readonly isError: boolean;
      readonly resultSummary?: string;
    }
  | { readonly type: 'compaction_start'; readonly reason?: string }
  | { readonly type: 'compaction_end'; readonly error?: string }
  | { readonly type: 'status'; readonly statusText: string }
  | { readonly type: 'error'; readonly error: string; readonly fatal: boolean };

export function projectAgentEventToRuntimeEvents(
  sessionId: SessionId,
  event: DurableProjectionInput,
): RuntimeEvent[] {
  switch (event.type) {
    case 'text_delta':
      return [{ type: 'text_delta', sessionId, delta: event.delta }];
    case 'thinking_delta':
      return [{ type: 'thinking_delta', sessionId, delta: event.delta }];
    case 'tool_start':
      return [
        {
          type: 'tool_start',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          ...(event.input !== undefined ? { input: event.input } : {}),
        },
      ];
    case 'tool_update':
      return [
        {
          type: 'tool_update',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          ...(event.progressText !== undefined ? { progressText: event.progressText } : {}),
        },
      ];
    case 'tool_end':
      return [
        {
          type: 'tool_end',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          isError: event.isError,
          ...(event.resultSummary !== undefined ? { resultSummary: event.resultSummary } : {}),
        },
      ];
    case 'compaction_start':
      return [
        {
          type: 'compaction_start',
          sessionId,
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        },
      ];
    case 'compaction_end':
      return [
        {
          type: 'compaction_end',
          sessionId,
          ...(event.error !== undefined ? { error: event.error } : {}),
        },
      ];
    case 'status':
      return [{ type: 'status', sessionId, statusText: event.statusText }];
    case 'error':
      return [{ type: 'error', sessionId, error: event.error, fatal: event.fatal }];
  }
}

export function projectPiAgentEventToRuntimeEvents(
  sessionId: SessionId,
  event: AgentEvent,
): RuntimeEvent[] {
  switch (event.type) {
    case 'message_update': {
      const out: RuntimeEvent[] = [];
      for (const change of event.changes) {
        if (change.type === 'text_delta') {
          out.push({ type: 'text_delta', sessionId, delta: change.delta });
        } else if (change.type === 'thinking_delta') {
          out.push({ type: 'thinking_delta', sessionId, delta: change.delta });
        }
      }
      return out;
    }
    case 'tool_execution_start':
      return [
        {
          type: 'tool_start',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: event.args,
        },
      ];
    case 'tool_execution_update': {
      const progressText =
        event.output === undefined
          ? undefined
          : 'set' in event.output
            ? event.output.set
            : event.output.append;
      return [
        {
          type: 'tool_update',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          ...(progressText !== undefined ? { progressText } : {}),
        },
      ];
    }
    case 'tool_execution_end': {
      const entryMsg = event.entry?.model?.[0];
      const parsedEntry = ToolResultModelMsgSchema.safeParse(entryMsg);
      const isError =
        event.result !== undefined
          ? event.result.isError
          : parsedEntry.success
            ? parsedEntry.data.isError
            : event.entry === undefined;
      return [
        {
          type: 'tool_end',
          sessionId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          isError,
        },
      ];
    }
    case 'compaction_start':
      return [{ type: 'compaction_start', sessionId, reason: event.reason }];
    case 'compaction_end':
      return [
        {
          type: 'compaction_end',
          sessionId,
          ...(event.error !== undefined ? { error: event.error } : {}),
        },
      ];
    case 'task_failed':
      return [{ type: 'error', sessionId, error: event.message, fatal: false }];
    case 'run_start':
      return [{ type: 'status', sessionId, statusText: 'running' }];
    case 'run_end':
      return [{ type: 'status', sessionId, statusText: 'idle' }];
    case 'snapshot':
    case 'turn_start':
    case 'turn_end':
    case 'message_start':
    case 'message_end':
    case 'inbox_update':
    case 'submission':
    case 'auto_retry_start':
    case 'auto_retry_end':
    case 'deferred_poll':
    case 'entry_appended':
    case 'agent_changed':
    case 'usage_changed':
      return [];
  }
}

export function watchConversationRuntimeEvents(input: {
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly sessionId: SessionId;
  readonly listener: (event: RuntimeEvent) => void;
}): () => void {
  let stopped = false;
  let stopStream: (() => Promise<unknown>) | undefined;
  let streamedTextLen = 0;

  void watchEvents(input.harness, input.conversation.id, BACKGROUND_CONTEXT)
    .then((stream) => {
      if (stopped) {
        return stream.stop();
      }
      stopStream = () => stream.stop();
      stream.start((events) => {
        if (stopped) return Promise.resolve();
        for (const evt of events) {
          if (evt.type === 'message_start') {
            streamedTextLen = 0;
          } else if (evt.type === 'message_update') {
            for (const change of evt.changes) {
              if (change.type === 'text_delta') streamedTextLen += change.delta.length;
            }
          } else if (evt.type === 'message_end') {
            const parsedMsg = AssistantModelMsgSchema.safeParse(evt.entry.model?.[0]);
            if (parsedMsg.success) {
              const fullText = parsedMsg.data.content
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text ?? '')
                .join('');
              if (fullText.length > streamedTextLen) {
                input.listener({
                  type: 'text_delta',
                  sessionId: input.sessionId,
                  delta: fullText.slice(streamedTextLen),
                });
              }
              streamedTextLen = 0;
              if (parsedMsg.data.usage !== undefined) {
                input.listener({
                  type: 'usage',
                  sessionId: input.sessionId,
                  usage: {
                    inputTokens: parsedMsg.data.usage.input,
                    outputTokens: parsedMsg.data.usage.output,
                    cacheReadInputTokens: parsedMsg.data.usage.cacheRead,
                  },
                });
              }
            }
          }
          for (const projected of projectPiAgentEventToRuntimeEvents(input.sessionId, evt)) {
            input.listener(projected);
          }
        }
        return Promise.resolve();
      });
      return undefined;
    })
    .catch(() => {
      // Stream attachment errors end silently if harness already closed.
    });

  return () => {
    stopped = true;
    if (stopStream !== undefined) {
      void stopStream().catch(() => {});
    }
  };
}
