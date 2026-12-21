import {
  WsServerFrameSchema,
  type SessionId,
  type SessionSnapshotResponse,
  type StreamEvent,
} from '@yidot/protocol';
import type { SyncState } from '../state/types.js';

export interface WebSocketLike {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DeltaFrame {
  readonly seq: number;
  readonly turnId: string;
  readonly kind: 'text_delta' | 'thinking_delta';
  readonly text: string;
}

export interface WsReconcilerOptions {
  readonly wsUrl: string;
  readonly createSocket: (url: string) => WebSocketLike;
  readonly fetchSnapshot: (sessionId: SessionId) => Promise<SessionSnapshotResponse>;
  readonly scheduleRaf?: (cb: () => void) => number;
  readonly cancelRaf?: (id: number) => void;
  readonly scheduleTimeout?: (cb: () => void, ms: number) => number;
  readonly clearTimeoutFn?: (id: number) => void;
  readonly onPhaseChange: (sync: SyncState) => void;
  readonly onSnapshot: (sessionId: SessionId, snapshot: SessionSnapshotResponse) => void;
  readonly onDeltaBatch: (sessionId: SessionId, deltas: readonly DeltaFrame[]) => void;
  readonly onStreamEvent: (sessionId: SessionId, seq: number, event: StreamEvent) => void;
}

const MAX_BACKOFF_MS = 15_000;
const BASE_BACKOFF_MS = 500;

/**
 * Single authoritative Snapshot-Then-Delta WebSocket reconciler.
 * - Phases: disconnected -> connecting -> syncing_snapshot -> live -> reconnecting.
 * - Buffers in-flight WS frames while fetching authoritative HTTP snapshot,
 *   then drops seq <= snapshot.latestSeq and replays remaining frames in strict seq order.
 * - Coalesces high-frequency text_delta / thinking_delta frames per animation frame.
 * - INV-WEB-03: NEVER reads or submits ComposerDraft on open or reconnect.
 */
export class WsReconciler {
  private readonly opts: WsReconcilerOptions;
  private readonly scheduleRaf: (cb: () => void) => number;
  private readonly cancelRaf: (id: number) => void;
  private readonly scheduleTimeout: (cb: () => void, ms: number) => number;
  private readonly clearTimeoutFn: (id: number) => void;

  private socket: WebSocketLike | null = null;
  private sessionId: SessionId | null = null;
  private phase: SyncState = { phase: 'disconnected' };
  private latestSeq = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private rafId: number | null = null;
  private manualDisconnect = true;
  private buffered: Array<{ readonly seq: number; readonly event: StreamEvent }> = [];
  private pendingDeltas: DeltaFrame[] = [];
  private syncEpoch = 0;

  constructor(options: WsReconcilerOptions) {
    this.opts = options;
    this.scheduleRaf =
      options.scheduleRaf ??
      ((cb) => (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame(cb) : Number(setTimeout(cb, 16))));
    this.cancelRaf =
      options.cancelRaf ??
      ((id) => {
        if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id);
        else clearTimeout(id);
      });
    this.scheduleTimeout = options.scheduleTimeout ?? ((cb, ms) => Number(setTimeout(cb, ms)));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => clearTimeout(id));
  }

  get currentPhase(): SyncState {
    return this.phase;
  }

  connect(sessionId: SessionId): void {
    this.clearTimers();
    this.manualDisconnect = false;
    this.sessionId = sessionId;
    this.reconnectAttempt = 0;
    this.latestSeq = 0;
    this.buffered = [];
    this.pendingDeltas = [];
    this.openSocket();
  }

  switchSession(sessionId: SessionId): void {
    if (this.sessionId === sessionId && this.socket !== null) return;
    this.connect(sessionId);
  }

  triggerReconnectNow(): void {
    if (this.manualDisconnect || this.sessionId === null) return;
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.openSocket();
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.syncEpoch += 1;
    this.clearTimers();
    this.buffered = [];
    this.pendingDeltas = [];
    const sock = this.socket;
    this.socket = null;
    if (sock !== null) {
      sock.onopen = null;
      sock.onclose = null;
      sock.onerror = null;
      sock.onmessage = null;
      sock.close();
    }
    this.setPhase({ phase: 'disconnected' });
  }

  private openSocket(): void {
    if (this.manualDisconnect || this.sessionId === null) return;
    const prev = this.socket;
    if (prev !== null) {
      prev.onopen = null;
      prev.onclose = null;
      prev.onerror = null;
      prev.onmessage = null;
      prev.close();
      this.socket = null;
    }

    const activeSession = this.sessionId;
    const epoch = ++this.syncEpoch;
    this.setPhase({ phase: 'connecting' });
    const sock = this.opts.createSocket(this.opts.wsUrl);
    this.socket = sock;

    sock.onopen = () => {
      if (this.socket !== sock || epoch !== this.syncEpoch) return;
      this.buffered = [];
      this.setPhase({ phase: 'syncing_snapshot' });
      sock.send(JSON.stringify({ type: 'subscribe', sessionId: activeSession }));
      void this.reconcileSnapshot(activeSession, epoch);
    };

    sock.onmessage = (event) => {
      if (this.socket !== sock || epoch !== this.syncEpoch) return;
      this.handleRawFrame(activeSession, event.data);
    };

    sock.onerror = () => {
      // Handled by onclose backoff cycle
    };

    sock.onclose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      if (this.manualDisconnect) return;
      this.reconnectAttempt += 1;
      this.setPhase({ phase: 'reconnecting', attempt: this.reconnectAttempt });
      const expDelay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(this.reconnectAttempt - 1, 5));
      this.reconnectTimer = this.scheduleTimeout(() => {
        this.reconnectTimer = null;
        this.openSocket();
      }, expDelay);
    };
  }

  private async reconcileSnapshot(sessionId: SessionId, epoch: number): Promise<void> {
    try {
      const snapshot = await this.opts.fetchSnapshot(sessionId);
      if (this.manualDisconnect || epoch !== this.syncEpoch || this.sessionId !== sessionId) return;
      this.latestSeq = snapshot.latestSeq;
      this.reconnectAttempt = 0;
      this.opts.onSnapshot(sessionId, snapshot);

      const toReplay = [...this.buffered]
        .filter((f) => f.seq > this.latestSeq && f.event.sessionId === sessionId)
        .sort((a, b) => a.seq - b.seq);
      this.buffered = [];

      this.setPhase({ phase: 'live', latestSeq: this.latestSeq });
      for (const frame of toReplay) {
        this.dispatchEvent(sessionId, frame.seq, frame.event);
      }
    } catch {
      if (this.manualDisconnect || epoch !== this.syncEpoch) return;
      // Retry snapshot via close/reconnect cycle without touching ComposerDraft.
      this.socket?.close();
    }
  }

  private handleRawFrame(sessionId: SessionId, rawData: unknown): void {
    if (typeof rawData !== 'string') return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawData);
    } catch {
      return;
    }
    const parsed = WsServerFrameSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (!('seq' in frame)) return;
    if (frame.event.sessionId !== sessionId) return;

    if (this.phase.phase === 'syncing_snapshot') {
      this.buffered.push({ seq: frame.seq, event: frame.event });
      return;
    }
    if (this.phase.phase === 'live') {
      this.dispatchEvent(sessionId, frame.seq, frame.event);
    }
  }

  private dispatchEvent(sessionId: SessionId, seq: number, event: StreamEvent): void {
    if (seq <= this.latestSeq) return;
    this.latestSeq = seq;
    this.setPhase({ phase: 'live', latestSeq: seq });

    if (event.eventType === 'text_delta' || event.eventType === 'thinking_delta') {
      this.pendingDeltas.push({
        seq,
        turnId: event.turnId,
        kind: event.eventType,
        text: event.text,
      });
      this.ensureRafFlush(sessionId);
      return;
    }

    this.flushDeltasNow(sessionId);
    this.opts.onStreamEvent(sessionId, seq, event);
  }

  private ensureRafFlush(sessionId: SessionId): void {
    if (this.rafId !== null) return;
    this.rafId = this.scheduleRaf(() => {
      this.rafId = null;
      this.flushDeltasNow(sessionId);
    });
  }

  private flushDeltasNow(sessionId: SessionId): void {
    if (this.pendingDeltas.length === 0) return;
    const batch = this.pendingDeltas;
    this.pendingDeltas = [];
    this.opts.onDeltaBatch(sessionId, batch);
  }

  private setPhase(next: SyncState): void {
    this.phase = next;
    this.opts.onPhaseChange(next);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.rafId !== null) {
      this.cancelRaf(this.rafId);
      this.rafId = null;
    }
  }
}

export function resolveDefaultWsUrl(): string {
  if (typeof globalThis.location === 'undefined') {
    return 'ws://127.0.0.1/api/ws';
  }
  const proto = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${globalThis.location.host}/api/ws`;
}

export function createBrowserSocket(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  const adapter: WebSocketLike = {
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: (data: string) => ws.send(data),
    close: () => ws.close(),
  };
  ws.addEventListener('open', () => adapter.onopen?.());
  ws.addEventListener('close', () => adapter.onclose?.());
  ws.addEventListener('error', () => adapter.onerror?.());
  ws.addEventListener('message', (event) => {
    const raw: unknown = event.data;
    adapter.onmessage?.({ data: raw });
  });
  return adapter;
}
