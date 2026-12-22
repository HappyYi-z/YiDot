import { describe, expect, it, vi } from 'vitest';
import {
  parseDotId,
  parseSessionId,
  parseTurnId,
  parseUserId,
  parseWorkspaceId,
  toUtcIsoTimestamp,
  type SessionSnapshotResponse,
} from '@yidot/protocol';
import { createApiClient, type ApiClient } from '../src/api/client.js';
import type { WebSocketLike } from '../src/api/ws-reconciler.js';
import { createAppStore } from '../src/state/app-store.js';

const NOW = toUtcIsoTimestamp(new Date('2026-12-22T00:00:00.000Z'));
const USER_ID = parseUserId('u_5c');
const WS_ID = parseWorkspaceId('ws_5c');
const DOT_ID = parseDotId('dot_5c');
const S1 = parseSessionId('sess_1');
const S2 = parseSessionId('sess_2');
const T1 = parseTurnId('turn_1');
const HASH = 'a'.repeat(64);

function makeSnap(sessionId: typeof S1 | typeof S2, text: string): SessionSnapshotResponse {
  return {
    session: { sessionId, workspaceId: WS_ID, title: text, engineKind: 'coding', runtimeState: 'ready', updatedAt: NOW },
    messages: [{ id: `m_${sessionId}`, senderKind: 'dot', senderId: DOT_ID, senderName: 'YiDot', content: text, createdAt: NOW }],
    approvals: [],
    preview: {
      sessionId, dotId: DOT_ID, freshness: 'current',
      expectedDotIdentityHash: HASH, expectedConfigFingerprint: HASH,
      promptHash: HASH, skillManifestHash: HASH, mcpManifestHash: HASH,
      estimatedStartupTokens: 50, lastRunAt: NOW,
    },
    budget: { status: 'ok', startupTokens: 50 },
    latestSeq: 1,
    durableQueue: null,
  };
}

class StubSocket implements WebSocketLike {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}

function makeStubApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const unused = async (): Promise<never> => {
    throw new Error('unused');
  };
  return {
    getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
    register: unused,
    login: unused,
    logout: async () => ({ ok: true }),
    listWorkspaces: async () => ({ workspaces: [{ workspaceId: WS_ID, dotId: DOT_ID, name: 'Home', executionMode: 'container', isHome: 1 }] }),
    createWorkspace: unused,
    patchWorkspace: unused,
    listSessions: async () => ({ sessions: [] }),
    createSession: unused,
    getSessionSnapshot: async (sid) => makeSnap(sid === S1 ? S1 : S2, sid),
    sendMessage: unused,
    stopSession: async () => ({ stopped: true, sessionId: S1 }),
    listApprovals: async () => ({ approvals: [] }),
    decideApproval: unused,
    applyQueueControl: unused,
    listDots: async () => ({ dots: [] }),
    patchDot: unused,
    listDotVersions: async () => ({ versions: [] }),
    listMemory: async () => ({ items: [] }),
    searchMemory: async () => ({ hits: [] }),
    createMemory: unused,
    patchMemory: unused,
    deleteMemory: async () => ({ deleted: true, memoryId: 'm' }),
    listSchedules: async () => ({ schedules: [] }),
    createSchedule: unused,
    listScheduleRuns: async () => ({ runs: [] }),
    listGoals: async () => ({ goals: [] }),
    createGoal: unused,
    pauseGoal: unused,
    cancelGoal: unused,
    listRooms: async () => ({ rooms: [] }),
    createRoom: unused,
    listRoomMessages: async () => ({ messages: [] }),
    postRoomMessage: unused,
    createRoomHandoff: unused,
    listProviders: async () => ({ providers: [] }),
    createProvider: unused,
    getUsageSummary: async () => ({ totalRuns: 0, pricedRuns: 0, unpricedRuns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, verifiedCostUsd: 0 }),
    ...overrides,
  };
}

describe('Slice 5C P1-10 & P1-8: Web store race safety, error containment, and pending durable sends', () => {
  it('prevents stale selectSession snapshot from overriding activeSessionId or WS subscription', async () => {
    let resolveS1: ((s: SessionSnapshotResponse) => void) | null = null;
    const sockets: StubSocket[] = [];
    const store = createAppStore(
      makeStubApi({
        getSessionSnapshot: (sid) => {
          if (sid === S1) {
            return new Promise<SessionSnapshotResponse>((resolve) => {
              resolveS1 = resolve;
            });
          }
          return Promise.resolve(makeSnap(S2, 'fresh-s2'));
        },
      }),
      {
        wsFactory: () => {
          const s = new StubSocket();
          sockets.push(s);
          return s;
        },
      },
    );

    const p1 = store.getState().selectSession(S1);
    const p2 = store.getState().selectSession(S2);
    await p2;
    expect(store.getState().activeSessionId).toBe(S2);
    expect(store.getState().messages[0]?.content).toBe('fresh-s2');

    // Late S1 snapshot resolves after user already switched to S2
    resolveS1!(makeSnap(S1, 'stale-s1'));
    await p1;
    expect(store.getState().activeSessionId).toBe(S2);
    expect(store.getState().messages[0]?.content).toBe('fresh-s2');
    expect(sockets.length).toBe(1);
  });

  it('keeps auth authenticated when hydrate fails after getMe succeeds', async () => {
    const store = createAppStore(
      makeStubApi({
        listWorkspaces: async () => {
          throw new Error('temporary 500');
        },
      }),
    );
    await store.getState().bootstrapAuth();
    expect(store.getState().auth.kind).toBe('authenticated');
    expect(store.getState().notice?.tone).toBe('error');
  });

  it('catches selectSession and turn_finished snapshot errors without unhandled rejections', async () => {
    const store = createAppStore(
      makeStubApi({
        getSessionSnapshot: async () => {
          throw new Error('snapshot down');
        },
      }),
    );
    await expect(store.getState().selectSession(S1)).resolves.toBeUndefined();
    expect(store.getState().notice?.tone).toBe('error');

    store.getState().applyStreamEvent(S1, {
      scope: 'main', displayLevel: 'primary', sessionId: S1, turnId: T1,
      eventType: 'turn_finished', finalizationReason: 'completed',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getState().notice?.tone).toBe('error');
  });

  it('parses createWorkspace response cleanly and surfaces durable pending notice without fake assistant message', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ workspaceId: WS_ID, dotId: DOT_ID, name: 'Work', executionMode: 'container', isHome: 0, onboardingState: 'skipped' }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = createApiClient('', mockFetch);
    const ws = await client.createWorkspace({ name: 'Work' });
    expect(ws.isHome).toBe(0);

    const store = createAppStore(
      makeStubApi({
        listSessions: async () => ({
          sessions: [{ sessionId: S1, workspaceId: WS_ID, title: 'Durable', engineKind: 'durable', runtimeState: 'ready', updatedAt: NOW }],
        }),
        getSessionSnapshot: async () => ({ ...makeSnap(S1, ''), messages: [] }),
        sendMessage: async () => ({
          engineKind: 'durable',
          status: 'pending',
          sessionId: S1,
          workspaceId: WS_ID,
          turnId: T1,
          replyText: '',
          committedCursor: null,
          receiptId: 'in_1',
          recordedAt: NOW,
        }),
      }),
    );
    await store.getState().bootstrapAuth();
    store.getState().setDraftText('queue this');
    await store.getState().submitDraft();
    expect(store.getState().draft).toEqual({ status: 'idle', text: '' });
    expect(store.getState().notice?.tone).toBe('info');
    expect(store.getState().notice?.text).toMatch(/queued/i);
  });
});
