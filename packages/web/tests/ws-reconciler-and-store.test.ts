import { describe, expect, it, vi } from 'vitest';
import {
  parseApprovalId,
  parseDotId,
  parseFenceEpoch,
  parseSessionId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
  type ApprovalView,
  type MemoryItem,
  type SessionSnapshotResponse,
} from '@yidot/protocol';
import type { ApiClient } from '../src/api/client.js';
import { WsReconciler, type WebSocketLike } from '../src/api/ws-reconciler.js';
import { createAppStore } from '../src/state/app-store.js';

const NOW_ISO = toUtcIsoTimestamp(new Date('2026-12-21T12:00:00.000Z'));
const USER_ID = parseUserId('usr_test');
const WS_ID = parseWorkspaceId('ws_home');
const DOT_ID = parseDotId('dot_default');
const SESS_ID = parseSessionId('sess_main');
const APR_ID = parseApprovalId('apr_1');
const TURN_ID = parseTurnId('turn_1');
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function makeSnapshot(latestSeq: number, messageTexts: string[] = []): SessionSnapshotResponse {
  return {
    session: {
      sessionId: SESS_ID,
      workspaceId: WS_ID,
      title: 'Main Chat',
      engineKind: 'coding',
      runtimeState: 'ready',
      updatedAt: NOW_ISO,
    },
    messages: messageTexts.map((content, idx) => ({
      id: `msg_${idx + 1}`,
      senderKind: idx % 2 === 0 ? 'user' : 'dot',
      senderId: idx % 2 === 0 ? USER_ID : DOT_ID,
      senderName: idx % 2 === 0 ? 'Alice' : 'YiDot',
      content,
      createdAt: NOW_ISO,
    })),
    approvals: [],
    preview: {
      sessionId: SESS_ID,
      dotId: DOT_ID,
      freshness: 'current',
      expectedDotIdentityHash: DIGEST_A,
      expectedConfigFingerprint: DIGEST_A,
      promptHash: DIGEST_A,
      skillManifestHash: DIGEST_A,
      mcpManifestHash: DIGEST_A,
      estimatedStartupTokens: 120,
      lastRunAt: NOW_ISO,
    },
    budget: { status: 'ok', startupTokens: 120 },
    latestSeq,
    durableQueue: null,
  };
}

function makeApproval(overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    approvalId: APR_ID,
    ownerUserId: USER_ID,
    sessionId: SESS_ID,
    grantId: null,
    operation: { kind: 'artifact.create_private', label: 'report.txt', contentBytes: 12 },
    targetDescriptor: 'private artifact report.txt',
    sourceRuntime: 'coding',
    sourceKey: 'src_1',
    parametersDigest: DIGEST_A,
    fenceEpoch: parseFenceEpoch(1),
    state: 'pending',
    createdAt: NOW_ISO,
    expiresAt: toUtcIsoTimestamp(new Date('2026-12-22T12:00:00.000Z')),
    decidedAt: null,
    dispatchedAt: null,
    dispatchOwner: null,
    settledAt: null,
    resultDigest: null,
    resolution: null,
    ...overrides,
  };
}

function makeMemory(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    memoryId: 'mem_1',
    workspaceId: WS_ID,
    kind: 'fact',
    title: 'Editor',
    content: 'Prefers concise diffs',
    canonicalKey: null,
    status: 'active',
    importance: 0.5,
    confidence: 1,
    validFrom: null,
    validUntil: null,
    expiresAt: null,
    revision: 1,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    deletedAt: null,
    provenance: { sourceType: 'web_user', observedAt: NOW_ISO },
    ...overrides,
  };
}

class FakeWebSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.onclose?.();
  }
  emitOpen(): void {
    this.onopen?.();
  }
  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  emitClose(): void {
    this.onclose?.();
  }
}

function makeStubApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const notUsed = async (): Promise<never> => {
    throw new Error('Unexpected API call in test');
  };
  return {
    getMe: notUsed,
    register: notUsed,
    login: notUsed,
    logout: async () => ({ ok: true }),
    listWorkspaces: async () => ({ workspaces: [{ workspaceId: WS_ID, dotId: DOT_ID, name: 'Home', executionMode: 'container', isHome: 1 }] }),
    createWorkspace: notUsed,
    patchWorkspace: notUsed,
    listSessions: async () => ({ sessions: [] }),
    createSession: notUsed,
    getSessionSnapshot: async () => makeSnapshot(0),
    sendMessage: notUsed,
    stopSession: async () => ({ stopped: true, sessionId: SESS_ID }),
    listApprovals: async () => ({ approvals: [] }),
    decideApproval: notUsed,
    applyQueueControl: notUsed,
    listDots: async () => ({ dots: [] }),
    patchDot: notUsed,
    listDotVersions: async () => ({ versions: [] }),
    listMemory: async () => ({ items: [] }),
    searchMemory: async () => ({ hits: [] }),
    createMemory: notUsed,
    patchMemory: notUsed,
    deleteMemory: async () => ({ deleted: true, memoryId: 'mem_1' }),
    listSchedules: async () => ({ schedules: [] }),
    createSchedule: notUsed,
    listScheduleRuns: async () => ({ runs: [] }),
    listGoals: async () => ({ goals: [] }),
    createGoal: notUsed,
    pauseGoal: notUsed,
    cancelGoal: notUsed,
    listRooms: async () => ({ rooms: [] }),
    createRoom: notUsed,
    listRoomMessages: async () => ({ messages: [] }),
    postRoomMessage: notUsed,
    createRoomHandoff: notUsed,
    listProviders: async () => ({ providers: [] }),
    createProvider: notUsed,
    getUsageSummary: async () => ({ totalRuns: 0, pricedRuns: 0, unpricedRuns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, verifiedCostUsd: 0 }),
    ...overrides,
  };
}

describe('WsReconciler & AppStore invariants', () => {
  it('reconciles snapshot-then-delta in monotonic seq order, batches rAF deltas, and drops stale/malformed frames', async () => {
    const sockets: FakeWebSocket[] = [];
    const phases: string[] = [];
    const deltaBatches: Array<Array<{ turnId: string; text: string }>> = [];
    const rafQueue: Array<() => void> = [];
    let resolveSnapshot: ((snap: SessionSnapshotResponse) => void) | null = null;

    const reconciler = new WsReconciler({
      wsUrl: 'ws://127.0.0.1/api/ws',
      createSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchSnapshot: () =>
        new Promise<SessionSnapshotResponse>((resolve) => {
          resolveSnapshot = resolve;
        }),
      scheduleRaf: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelRaf: () => {},
      scheduleTimeout: (cb) => {
        void cb;
        return 1;
      },
      clearTimeoutFn: () => {},
      onPhaseChange: (sync) => phases.push(sync.phase),
      onSnapshot: () => {},
      onDeltaBatch: (_sessionId, deltas) => {
        deltaBatches.push(deltas.map((d) => ({ turnId: d.turnId, text: d.text })));
      },
      onStreamEvent: () => {},
    });

    reconciler.connect(SESS_ID);
    expect(phases).toEqual(['connecting']);
    const ws = sockets[0]!;
    ws.emitOpen();
    expect(phases).toEqual(['connecting', 'syncing_snapshot']);
    expect(ws.sent.some((s) => s.includes('"subscribe"'))).toBe(true);

    // Malformed frame ignored safely; seq 2 (stale), seq 3 & seq 4 arrive during syncing_snapshot
    ws.onmessage?.({ data: '{not-json' });
    ws.emitFrame({ seq: 2, event: { scope: 'main', displayLevel: 'primary', sessionId: SESS_ID, turnId: TURN_ID, eventType: 'text_delta', text: 'stale' } });
    ws.emitFrame({ seq: 4, event: { scope: 'main', displayLevel: 'primary', sessionId: SESS_ID, turnId: TURN_ID, eventType: 'text_delta', text: ' world' } });
    ws.emitFrame({ seq: 3, event: { scope: 'main', displayLevel: 'primary', sessionId: SESS_ID, turnId: TURN_ID, eventType: 'text_delta', text: 'hello' } });

    // No deltas flushed before snapshot lands
    expect(deltaBatches.length).toBe(0);

    resolveSnapshot!(makeSnapshot(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(phases).toContain('live');

    // Duplicate seq 3 after live must be ignored
    ws.emitFrame({ seq: 3, event: { scope: 'main', displayLevel: 'primary', sessionId: SESS_ID, turnId: TURN_ID, eventType: 'text_delta', text: 'dup' } });
    // Flush rAF batch
    while (rafQueue.length > 0) rafQueue.shift()?.();

    const combined = deltaBatches.flat().map((d) => d.text).join('');
    expect(combined).toBe('hello world');
    reconciler.disconnect();
  });

  it('INV-WEB-03: never auto-submits composer draft across 5 reconnect cycles and reuses requestId on manual retry', async () => {
    const sendMessage = vi.fn(async (_sid: string, body: { content: string; requestId: string }) => {
      if (sendMessage.mock.calls.length === 1) {
        throw new Error('network down');
      }
      return {
        engineKind: 'coding' as const,
        status: 'completed' as const,
        sessionId: SESS_ID,
        workspaceId: WS_ID,
        turnId: TURN_ID,
        replyText: `ack:${body.content}`,
        committedCursor: null,
        recordedAt: NOW_ISO,
      };
    });

    const timers: Array<() => void> = [];
    const sockets: FakeWebSocket[] = [];
    const api = makeStubApi({
      getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
      listSessions: async () => ({
        sessions: [{ sessionId: SESS_ID, workspaceId: WS_ID, title: 'Main', engineKind: 'coding', runtimeState: 'ready', updatedAt: NOW_ISO }],
      }),
      sendMessage: sendMessage as ApiClient['sendMessage'],
    });

    const store = createAppStore(api, {
      wsFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      scheduleRaf: (cb) => {
        cb();
        return 1;
      },
      cancelRaf: () => {},
      scheduleTimeout: (cb) => {
        timers.push(cb);
        return timers.length;
      },
      clearTimeoutFn: () => {},
    });

    await store.getState().bootstrapAuth();
    store.getState().setDraftText('unsent critical prompt');

    // Simulate 5 disconnect/reconnect cycles with non-empty idle draft
    for (let i = 0; i < 5; i++) {
      const ws = sockets[sockets.length - 1]!;
      ws.emitOpen();
      await Promise.resolve();
      ws.emitClose();
      const next = timers.shift();
      next?.();
    }
    expect(sendMessage).toHaveBeenCalledTimes(0);

    // Explicit submit fails once -> retains text & requestId
    await store.getState().submitDraft();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const draftAfterFail = store.getState().draft;
    expect(draftAfterFail.status).toBe('failed');
    const firstReqId = draftAfterFail.status === 'failed' ? draftAfterFail.requestId : '';
    expect(firstReqId.length).toBeGreaterThan(0);

    // Another reconnect while failed MUST NOT auto-submit
    sockets[sockets.length - 1]!.emitOpen();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Explicit manual retry reuses the EXACT same requestId
    await store.getState().retryDraft();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]?.[1].requestId).toBe(firstReqId);
    expect(store.getState().draft).toEqual({ status: 'idle', text: '' });
  });

  it('INV-WEB-04 & INV-WEB-05: forces single secondary surface, refreshes approvals on 409 without retrying, and preserves memory draft on 409', async () => {
    const staleApproval = makeApproval({ parametersDigest: DIGEST_A });
    const refreshedApproval = makeApproval({ parametersDigest: DIGEST_B });
    const decideApproval = vi.fn<ApiClient['decideApproval']>(async () => {
      const err = Object.assign(new Error('digest mismatch'), { status: 409, code: 'APPROVAL_DIGEST_MISMATCH', userMessage: 'Approval changed; refreshed.' });
      throw err;
    });
    const listApprovals = vi.fn(async () => ({ approvals: [refreshedApproval] }));

    const serverV2 = makeMemory({ revision: 2, title: 'Server Title', content: 'Server Content' });
    const patchMemory = vi.fn(async () => {
      throw Object.assign(new Error('conflict'), { status: 409, code: 'REVISION_CONFLICT', userMessage: 'Conflict' });
    });
    const listMemory = vi.fn(async () => ({ items: [serverV2] }));

    const api = makeStubApi({
      getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
      listSessions: async () => ({
        sessions: [{ sessionId: SESS_ID, workspaceId: WS_ID, title: 'Main', engineKind: 'coding', runtimeState: 'ready', updatedAt: NOW_ISO }],
      }),
      getSessionSnapshot: async () => ({ ...makeSnapshot(1), approvals: [staleApproval] }),
      listApprovals: listApprovals as ApiClient['listApprovals'],
      decideApproval: decideApproval as ApiClient['decideApproval'],
      patchMemory: patchMemory as ApiClient['patchMemory'],
      listMemory: listMemory as ApiClient['listMemory'],
    });

    const store = createAppStore(api);
    await store.getState().bootstrapAuth();

    // Single-slot SecondarySurface
    store.getState().openSecondarySurface({ kind: 'approval', approvalId: APR_ID });
    expect(store.getState().secondarySurface.kind).toBe('approval');
    store.getState().openSecondarySurface({ kind: 'context_budget' });
    expect(store.getState().secondarySurface.kind).toBe('context_budget');

    // Approval 409 -> refreshes, NEVER retries with stale digest
    await store.getState().decideApproval(APR_ID, 'approve');
    expect(decideApproval).toHaveBeenCalledTimes(1);
    expect(decideApproval.mock.calls[0]?.[1].parametersDigest).toBe(DIGEST_A);
    expect(store.getState().approvals[0]?.parametersDigest).toBe(DIGEST_B);

    // Memory 409 -> preserves local draft side-by-side with server v2
    store.setState({ memoryItems: [makeMemory({ revision: 1 })] });
    await store.getState().updateMemory('mem_1', {
      expectedRevision: 1,
      kind: 'fact',
      title: 'My Local Title',
      content: 'My Local Content',
    });
    const conflict = store.getState().memoryConflict;
    expect(conflict).not.toBeNull();
    expect(conflict?.localTitle).toBe('My Local Title');
    expect(conflict?.localContent).toBe('My Local Content');
    expect(conflict?.serverItem.revision).toBe(2);
    expect(conflict?.serverItem.content).toBe('Server Content');
  });
});
