import type { StreamEvent } from '@yidot/protocol';
import type { DeltaFrame } from '../api/ws-reconciler.js';
import type { StreamingTurnBuffer, ToolTraceItem, WebAppState } from './types.js';

export function reduceDeltaBatch(
  current: StreamingTurnBuffer | null,
  deltas: readonly DeltaFrame[],
): StreamingTurnBuffer | null {
  let next = current;
  for (const d of deltas) {
    if (next === null || next.turnId !== d.turnId) {
      next = { turnId: d.turnId, text: '', thinking: '', statusText: null };
    }
    next =
      d.kind === 'text_delta'
        ? { ...next, text: `${next.text}${d.text}` }
        : { ...next, thinking: `${next.thinking}${d.text}` };
  }
  return next;
}

export type StreamSideEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'refresh_approvals' }
  | { readonly kind: 'refresh_snapshot' };

export interface StreamEventReduction {
  readonly patch: Partial<WebAppState>;
  readonly effect: StreamSideEffect;
}

export function reduceStreamEvent(
  state: Pick<WebAppState, 'streaming' | 'toolTrace'>,
  event: StreamEvent,
): StreamEventReduction {
  switch (event.eventType) {
    case 'text_delta':
    case 'thinking_delta':
      return {
        patch: {
          streaming: reduceDeltaBatch(state.streaming, [
            { seq: 0, turnId: event.turnId, kind: event.eventType, text: event.text },
          ]),
        },
        effect: { kind: 'none' },
      };
    case 'tool_use_start': {
      const next: ToolTraceItem = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: 'running',
        turnId: event.turnId,
      };
      return {
        patch: { toolTrace: [...state.toolTrace, next] },
        effect: { kind: 'none' },
      };
    }
    case 'tool_use_end':
      return {
        patch: {
          toolTrace: state.toolTrace.map((t) =>
            t.toolCallId === event.toolCallId
              ? { ...t, status: event.isError ? 'error' : 'completed' }
              : t,
          ),
        },
        effect: { kind: 'none' },
      };
    case 'status': {
      const prev = state.streaming;
      return {
        patch: {
          streaming:
            prev !== null && prev.turnId === event.turnId
              ? { ...prev, statusText: event.statusText }
              : { turnId: event.turnId, text: '', thinking: '', statusText: event.statusText },
        },
        effect: { kind: 'none' },
      };
    }
    case 'approval_required':
      return { patch: {}, effect: { kind: 'refresh_approvals' } };
    case 'usage':
      return { patch: {}, effect: { kind: 'none' } };
    case 'turn_finished':
      return { patch: { streaming: null }, effect: { kind: 'refresh_snapshot' } };
  }
}
