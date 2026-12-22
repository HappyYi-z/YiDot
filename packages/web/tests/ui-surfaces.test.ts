// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  type DotSummary,
  type MemoryItem,
  type SessionSnapshotResponse,
} from '@yidot/protocol';
import type { ApiClient } from '../src/api/client.js';
import { App } from '../src/App.js';
import { createAppStore } from '../src/state/app-store.js';

afterEach(() => {
  cleanup();
});

const NOW_ISO = toUtcIsoTimestamp(new Date('2026-12-21T12:00:00.000Z'));
const USER_ID = parseUserId('usr_ui');
const WS_ID = parseWorkspaceId('ws_home_ui');
const DOT_ID = parseDotId('dot_ui');
const SESS_ID = parseSessionId('sess_ui');
const APR_ID = parseApprovalId('apr_ui_1');
const TURN_ID = parseTurnId('turn_ui_1');
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function makeDot(): DotSummary {
  return {
    dotId: DOT_ID,
    ownerUserId: USER_ID,
    displayName: 'Nova',
    avatarEmoji: null,
    avatarColor: null,
    avatarShape: null,
    isDefault: true,
    version: 1,
    prompts: { identity: 'I am Nova.', soul: 'Clear.', workflow: 'Step.', tools: 'Safe.' },
    policy: {
      managedSkills: { mode: 'inherit' },
      hostSkills: { mode: 'disabled' },
      hostContextEnabled: false,
      allowedMcpServerIds: [],
      autoCompactEnabled: true,
    },
    identityHash: DIGEST_A,
    status: 'active',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeApproval(overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    approvalId: APR_ID,
    ownerUserId: USER_ID,
    sessionId: SESS_ID,
    grantId: null,
    operation: { kind: 'artifact.create_private', label: 'audit.md', contentBytes: 42 },
    targetDescriptor: 'create private artifact audit.md',
    sourceRuntime: 'coding',
    sourceKey: 'sk_1',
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

function makeSnapshot(overrides: Partial<SessionSnapshotResponse> = {}): SessionSnapshotResponse {
  return {
    session: {
      sessionId: SESS_ID,
      workspaceId: WS_ID,
      title: 'UI Test Chat',
      engineKind: 'coding',
      runtimeState: 'ready',
      updatedAt: NOW_ISO,
    },
    messages: [],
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
      estimatedStartupTokens: 100,
      lastRunAt: NOW_ISO,
    },
    budget: { status: 'ok', startupTokens: 100, totalTokens: 100, maxTokens: 100_000 },
    latestSeq: 1,
    durableQueue: null,
    ...overrides,
  };
}

function makeMemory(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    memoryId: 'mem_ui_1',
    workspaceId: WS_ID,
    kind: 'fact',
    title: 'Coffee',
    content: 'Prefers pour-over',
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

function makeStubApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected API call');
  };
  return {
    getMe: async () => {
      throw Object.assign(new Error('unauth'), { status: 401, code: 'UNAUTHORIZED', userMessage: 'Please sign in' });
    },
    register: unexpected,
    login: async () => ({ userId: USER_ID, role: 'admin' }),
    logout: async () => ({ ok: true }),
    listWorkspaces: async () => ({ workspaces: [{ workspaceId: WS_ID, dotId: DOT_ID, name: 'Home', executionMode: 'container', isHome: 1 }] }),
    createWorkspace: unexpected,
    patchWorkspace: unexpected,
    listSessions: async () => ({ sessions: [] }),
    createSession: async (_wsId, body) => ({ sessionId: SESS_ID, workspaceId: WS_ID, title: body.title, engineKind: 'coding', providerId: null }),
    getSessionSnapshot: async () => makeSnapshot(),
    sendMessage: async (_sid, body) => ({
      engineKind: 'coding',
      status: 'completed',
      sessionId: SESS_ID,
      workspaceId: WS_ID,
      turnId: TURN_ID,
      replyText: `Reply: ${body.content}`,
      committedCursor: null,
      recordedAt: NOW_ISO,
    }),
    stopSession: async () => ({ stopped: true, sessionId: SESS_ID }),
    listApprovals: async () => ({ approvals: [] }),
    decideApproval: unexpected,
    applyQueueControl: unexpected,
    listDots: async () => ({ dots: [makeDot()] }),
    patchDot: unexpected,
    listDotVersions: async () => ({ versions: [] }),
    listMemory: async () => ({ items: [] }),
    searchMemory: async () => ({ hits: [] }),
    createMemory: unexpected,
    patchMemory: unexpected,
    deleteMemory: async () => ({ deleted: true, memoryId: 'mem_ui_1' }),
    listSchedules: async () => ({ schedules: [] }),
    createSchedule: unexpected,
    listScheduleRuns: async () => ({ runs: [] }),
    listGoals: async () => ({ goals: [] }),
    createGoal: unexpected,
    pauseGoal: unexpected,
    cancelGoal: unexpected,
    listRooms: async () => ({ rooms: [] }),
    createRoom: unexpected,
    listRoomMessages: async () => ({ messages: [] }),
    postRoomMessage: unexpected,
    createRoomHandoff: unexpected,
    listProviders: async () => ({ providers: [] }),
    createProvider: unexpected,
    getUsageSummary: async () => ({ totalRuns: 0, pricedRuns: 0, unpricedRuns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, verifiedCostUsd: 0 }),
    ...overrides,
  };
}

describe('Slice 5B.4 Swiss Conversation-First UI surfaces', () => {
  it('AuthGate does not call protected endpoints when unauthenticated', async () => {
    const listWorkspaces = vi.fn(async () => ({ workspaces: [] }));
    const listSessions = vi.fn(async () => ({ sessions: [] }));
    const store = createAppStore(makeStubApi({ listWorkspaces, listSessions }));

    render(React.createElement(App, { store }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Sign in/i })).toBeTruthy();
    });
    expect(listWorkspaces).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('INV-WEB-01, INV-WEB-02, INV-WEB-07: fresh account creates 0 empty sessions, forbids infra jargon, uses 100dvh and zero mobile bottom nav', async () => {
    const createSession = vi.fn(async (_wsId: string, body: { title: string }) => ({
      sessionId: SESS_ID,
      workspaceId: WS_ID,
      title: body.title,
      engineKind: 'coding' as const,
      providerId: null,
    }));
    const sendMessage = vi.fn(async (_sid: string, body: { content: string; requestId: string }) => ({
      engineKind: 'coding' as const,
      status: 'completed' as const,
      sessionId: SESS_ID,
      workspaceId: WS_ID,
      turnId: TURN_ID,
      replyText: `Echo ${body.content}`,
      committedCursor: null,
      recordedAt: NOW_ISO,
    }));
    const store = createAppStore(
      makeStubApi({
        getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
        createSession: createSession as ApiClient['createSession'],
        sendMessage: sendMessage as ApiClient['sendMessage'],
      }),
    );

    const { container } = render(React.createElement(App, { store }));
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/Message/i)).toBeTruthy();
    });

    // Zero empty sessions created before first explicit send
    expect(createSession).toHaveBeenCalledTimes(0);

    // Zero forbidden infrastructure terms or hardcoded legacy persona names in primary UI
    const visibleText = container.textContent ?? '';
    expect(visibleText).not.toMatch(/\b(Workspace|Runtime|JID|Harness|Checkpoint|Lease)\b/i);
    expect(visibleText).not.toMatch(/\bChief\b/i);

    // Full-viewport 100dvh and no mobile bottom tab bar
    expect(container.querySelector('[class*="100dvh"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-bottom-nav"]')).toBeNull();

    // First explicit send creates exactly 1 session and sends message with requestId
    const input = screen.getByPlaceholderText(/Message/i);
    fireEvent.change(input, { target: { value: 'Hello Nova' } });
    fireEvent.click(screen.getByRole('button', { name: /Send/i }));
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
    expect(sendMessage.mock.calls[0]?.[1].requestId.length).toBeGreaterThan(0);
  });

  it('INV-WEB-04 & INV-WEB-06: renders safe Markdown without XSS, enforces single SecondarySurface, and binds Approval parametersDigest with 409 refresh', async () => {
    const staleApproval = makeApproval({ parametersDigest: DIGEST_A });
    const freshApproval = makeApproval({ parametersDigest: DIGEST_B });
    const decideApproval = vi.fn<ApiClient['decideApproval']>(async () => {
      throw Object.assign(new Error('digest'), { status: 409, code: 'APPROVAL_DIGEST_MISMATCH', userMessage: 'Approval updated — review again.' });
    });
    const listApprovals = vi.fn(async () => ({ approvals: [freshApproval] }));

    const store = createAppStore(
      makeStubApi({
        getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
        listSessions: async () => ({
          sessions: [{ sessionId: SESS_ID, workspaceId: WS_ID, title: 'Chat', engineKind: 'coding', runtimeState: 'ready', updatedAt: NOW_ISO }],
        }),
        getSessionSnapshot: async () =>
          makeSnapshot({
            messages: [
              {
                id: 'msg_xss',
                senderKind: 'dot',
                senderId: DOT_ID,
                senderName: 'Nova',
                content: '<script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)',
                createdAt: NOW_ISO,
              },
            ],
            approvals: [staleApproval],
          }),
        decideApproval: decideApproval as ApiClient['decideApproval'],
        listApprovals: listApprovals as ApiClient['listApprovals'],
      }),
    );

    const { container } = render(React.createElement(App, { store }));
    await waitFor(() => {
      expect(screen.getByText('ok')).toBeTruthy();
    });

    // Safe Markdown checks
    expect(container.querySelectorAll('script').length).toBe(0);
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com/');
    expect(links[0]?.getAttribute('rel')).toContain('noopener');

    // Open ApprovalSurface -> click Approve -> sends rendered digest -> 409 refreshes without retry
    fireEvent.click(screen.getByRole('button', { name: /Approvals/i }));
    await waitFor(() => {
      expect(screen.getByText(/create private artifact audit.md/i)).toBeTruthy();
    });
    expect(screen.getAllByRole('dialog').length).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    await waitFor(() => {
      expect(decideApproval).toHaveBeenCalledTimes(1);
    });
    expect(decideApproval.mock.calls[0]?.[1].parametersDigest).toBe(DIGEST_A);
    await waitFor(() => {
      expect(screen.getByText(/Approval updated/i)).toBeTruthy();
    });

    // Uncertain approval terminal state warning
    act(() => {
      store.setState({ approvals: [makeApproval({ state: 'uncertain', parametersDigest: DIGEST_B })] });
    });
    await waitFor(() => {
      expect(screen.getByText(/may have been sent/i)).toBeTruthy();
    });
    const approveBtn = screen.queryByRole('button', { name: /^Approve$/i }) as HTMLButtonElement | null;
    expect(approveBtn === null || approveBtn.disabled).toBe(true);
  });

  it('INV-WEB-05: preserves local memory draft side-by-side with server version on 409 REVISION_CONFLICT', async () => {
    const serverV2 = makeMemory({ revision: 2, title: 'Coffee v2', content: 'Server espresso note' });
    let listCalls = 0;
    const store = createAppStore(
      makeStubApi({
        getMe: async () => ({ userId: USER_ID, username: 'alice', displayName: 'Alice', role: 'admin', status: 'active' }),
        listMemory: async () => {
          listCalls += 1;
          return { items: [listCalls === 1 ? makeMemory({ revision: 1 }) : serverV2] };
        },
        patchMemory: async () => {
          throw Object.assign(new Error('conflict'), { status: 409, code: 'REVISION_CONFLICT', userMessage: 'Conflict detected' });
        },
      }),
    );

    render(React.createElement(App, { store }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Memory$/i })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /^Memory$/i }));
    await waitFor(() => {
      expect(screen.getByText('Coffee')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
    const contentBox = screen.getByDisplayValue('Prefers pour-over');
    fireEvent.change(contentBox, { target: { value: 'My local matcha draft' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      expect(screen.getByText(/draft was preserved/i)).toBeTruthy();
      expect(screen.getAllByText(/My local matcha draft/i).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText(/Server espresso note/i)).toBeTruthy();
    });
  });
});
