import { computeSha256Hex } from '@yidot/core';
import type {
  FinalizedTurnOutput,
  TurnDeliveryEffect,
  TurnOutputConfig,
  TurnOutputEvent,
  TurnOutputState,
} from '../types.js';

export function createTurnOutputState(config: TurnOutputConfig): TurnOutputState {
  return Object.freeze({
    config,
    buffer: '',
    committedChunks: [],
    seenFingerprints: [],
    webEmitted: 0,
    imEmitted: 0,
    effects: [],
  });
}

function appendUtterance(state: TurnOutputState, rawText: string): TurnOutputState {
  const text = rawText.trim();
  if (text.length === 0) return state;

  const fingerprint = computeSha256Hex(text);
  if (state.seenFingerprints.includes(fingerprint)) {
    return { ...state, buffer: '' };
  }

  const nextEffects: TurnDeliveryEffect[] = [...state.effects];
  let nextWeb = state.webEmitted;
  let nextIm = state.imEmitted;
  const maxAllowed =
    state.config.interactionMode === 'proactive'
      ? Math.max(0, state.config.maxProactiveUtterances)
      : Number.POSITIVE_INFINITY;

  let emittedAny = false;
  if (nextWeb < maxAllowed) {
    nextEffects.push({ channel: 'web', text, fingerprint });
    nextWeb += 1;
    emittedAny = true;
  }

  // INV-L1-05: web_only visibility strictly blocks IM channel outbound delivery.
  if (
    state.config.visibility === 'shared' &&
    state.config.hasChannelListener &&
    nextIm < maxAllowed
  ) {
    nextEffects.push({ channel: 'channel_outbound', text, fingerprint });
    nextIm += 1;
    emittedAny = true;
  }

  if (!emittedAny) {
    return { ...state, buffer: '' };
  }

  return Object.freeze({
    ...state,
    buffer: '',
    committedChunks: [...state.committedChunks, text],
    seenFingerprints: [...state.seenFingerprints, fingerprint],
    webEmitted: nextWeb,
    imEmitted: nextIm,
    effects: nextEffects,
  });
}

/**
 * Pure functional stream reducer (INV-L1-04, INV-L1-05):
 * - Drops buffered narration text when a tool starts before committing.
 * - Enforces proactive maxProactiveUtterances strictly outside the prompt.
 * - Strictly isolates web_only visibility from IM channel outbound effects.
 */
export function reduceTurnOutput(
  state: TurnOutputState,
  event: TurnOutputEvent,
): TurnOutputState {
  switch (event.kind) {
    case 'text_delta':
      return Object.freeze({ ...state, buffer: `${state.buffer}${event.text}` });
    case 'tool_start':
      return Object.freeze({ ...state, buffer: '' });
    case 'commit_utterance':
      return appendUtterance(state, event.text);
  }
}

export function finalizeTurnOutput(state: TurnOutputState): FinalizedTurnOutput {
  const settled = state.buffer.trim().length > 0 ? appendUtterance(state, state.buffer) : state;
  return Object.freeze({
    committedText: settled.committedChunks.join('\n\n'),
    effects: settled.effects,
  });
}
