import { createStore, type StoreApi } from 'zustand/vanilla';
import type {
  ApprovalId,
  SessionId,
  SessionSnapshotResponse,
  StreamEvent,
} from '@yidot/protocol';
import {
  createApiClient,
  extractUserErrorMessage,
  isConflictError,
  type ApiClient,
  type QueueControlWireInput,
} from '../api/client.js';
import {
  WsReconciler,
  createBrowserSocket,
  resolveDefaultWsUrl,
  type DeltaFrame,
  type WebSocketLike,
} from '../api/ws-reconciler.js';
import { createDomainActions, type DomainActionsSlice } from './store-actions.js';
import type {
  AppNotice,
  PrimaryRoute,
  SecondarySurface,
  StreamingTurnBuffer,
  ToolTraceItem,
  WebAppState,
} from './types.js';

export interface CoreActionsSlice {
  readonly bootstrapAuth: () => Promise<void>;
  readonly login: (username: string, password: string) => Promise<boolean>;
  readonly register: (username: string, displayName: string, password: string) => Promise<boolean>;
  readonly logout: () => Promise<void>;
  readonly setRoute: (route: PrimaryRoute) => void;
  readonly setOnline: (online: boolean) => void;
  readonly clearNotice: () => void;
  readonly setNotice: (notice: AppNotice) => void;
  readonly openSecondarySurface: (surface: SecondarySurface) => void;
  readonly closeSecondarySurface: () => void;
  readonly selectSession: (sessionId: SessionId) => Promise<void>;
  readonly startNewChat: () => void;
  readonly setDraftText: (text: string) => void;
  readonly submitDraft: () => Promise<void>;
  readonly retryDraft: () => Promise<void>;
  readonly stopActiveSession: () => Promise<void>;
  readonly refreshApprovals: () => Promise<void>;
  readonly decideApproval: (approvalId: ApprovalId, decision: 'approve' | 'deny') => Promise<void>;
  readonly sendQueueControl: (command: QueueControlWireInput) => Promise<void>;
  readonly applySnapshot: (sessionId: SessionId, snapshot: SessionSnapshotResponse) => void;
  readonly applyDeltaBatch: (sessionId: SessionId, deltas: readonly DeltaFrame[]) => void;
  readonly applyStreamEvent: (sessionId: SessionId, event: StreamEvent) => void;
  readonly dispose: () => void;
}

export type AppStoreFull = WebAppState & CoreActionsSlice & DomainActionsSlice;

export interface CreateAppStoreOptions {
  readonly wsUrl?: string;
  readonly wsFactory?: (url: string) => WebSocketLike;
  readonly scheduleRaf?: (cb: () => void) => number;
  readonly cancelRaf?: (id: number) => void;
  readonly scheduleTimeout?: (cb: () => void, ms: number) => number;
  readonly clearTimeoutFn?: (id: number) => void;
}

function generateRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

const INITIAL_STATE: WebAppState = {
  auth: { kind: 'checking' }, authError: null, route: 'conversation', sync: { phase: 'disconnected' },
  isOnline: typeof globalThis.navigator?.onLine === 'boolean' ? globalThis.navigator.onLine : true,
  secondarySurface: { kind: 'none' }, notice: null, workspaces: [], homeWorkspaceId: null,
  dots: [], activeDotId: null, sessions: [], activeSessionId: null, messages: [], approvals: [],
  preview: null, budget: null, durableQueue: null, streaming: null, toolTrace: [],
  draft: { status: 'idle', text: '' }, memoryItems: [], memoryConflict: null,
  goals: [], schedules: [], rooms: [], activeRoomId: null, roomMessages: [], providers: [], usage: null,
};

export function createAppStore(api: ApiClient, options: CreateAppStoreOptions = {}): StoreApi<AppStoreFull> {
  const canUseWs = options.wsFactory !== undefined || (typeof globalThis.WebSocket === 'function' && typeof globalThis.location !== 'undefined');
  let reconciler: WsReconciler | null = null;

  return createStore<AppStoreFull>((set, get) => {
    if (canUseWs) {
      reconciler = new WsReconciler({
        wsUrl: options.wsUrl ?? resolveDefaultWsUrl(),
        createSocket: options.wsFactory ?? createBrowserSocket,
        fetchSnapshot: (sid) => api.getSessionSnapshot(sid),
        ...(options.scheduleRaf !== undefined ? { scheduleRaf: options.scheduleRaf } : {}),
        ...(options.cancelRaf !== undefined ? { cancelRaf: options.cancelRaf } : {}),
        ...(options.scheduleTimeout !== undefined ? { scheduleTimeout: options.scheduleTimeout } : {}),
        ...(options.clearTimeoutFn !== undefined ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
        onPhaseChange: (sync) => set({ sync }),
        onSnapshot: (sid, snap) => get().applySnapshot(sid, snap),
        onDeltaBatch: (sid, deltas) => get().applyDeltaBatch(sid, deltas),
        onStreamEvent: (sid, _seq, ev) => get().applyStreamEvent(sid, ev),
      });
    }

    async function hydrateAuthenticatedShell(): Promise<void> {
      const [wsRes, dotsRes] = await Promise.all([api.listWorkspaces(), api.listDots()]);
      const home = wsRes.workspaces.find((w) => w.isHome === true || w.isHome === 1) ?? wsRes.workspaces[0] ?? null;
      const defaultDot = dotsRes.dots.find((d) => d.isDefault) ?? dotsRes.dots[0] ?? null;
      set({
        workspaces: wsRes.workspaces,
        homeWorkspaceId: home?.workspaceId ?? null,
        dots: dotsRes.dots,
        activeDotId: defaultDot?.dotId ?? null,
      });
      if (home === null) return;
      const sessionsRes = await api.listSessions(home.workspaceId);
      set({ sessions: sessionsRes.sessions });
      const latest = sessionsRes.sessions[0];
      // INV-WEB-01: Fresh account with 0 sessions creates NO empty session on load.
      if (latest !== undefined) {
        await get().selectSession(latest.sessionId);
      }
    }

    async function executeSend(content: string, requestId: string): Promise<void> {
      const trimmed = content.trim();
      if (trimmed.length === 0) return;
      set({ draft: { status: 'submitting', text: content, requestId }, notice: null });
      try {
        let sessionId = get().activeSessionId;
        if (sessionId === null) {
          const homeWsId = get().homeWorkspaceId;
          if (homeWsId === null) throw new Error('No default workspace');
          const created = await api.createSession(homeWsId, { title: trimmed.slice(0, 48), engineKind: 'coding' });
          sessionId = created.sessionId;
          const sessionsRes = await api.listSessions(homeWsId);
          set({ activeSessionId: sessionId, sessions: sessionsRes.sessions });
          reconciler?.connect(sessionId);
        }
        await api.sendMessage(sessionId, { content: trimmed, requestId });
        const snap = await api.getSessionSnapshot(sessionId);
        get().applySnapshot(sessionId, snap);
        set({ draft: { status: 'idle', text: '' }, streaming: null });
      } catch (error) {
        set({
          draft: {
            status: 'failed',
            text: content,
            requestId,
            userMessage: extractUserErrorMessage(error, 'Message could not be sent. Retry to resend safely.'),
          },
        });
      }
    }

    return {
      ...INITIAL_STATE,
      ...createDomainActions(api, set, get),

      async bootstrapAuth() {
        try {
          const user = await api.getMe();
          set({ auth: { kind: 'authenticated', user }, authError: null });
          await hydrateAuthenticatedShell();
        } catch {
          set({ auth: { kind: 'unauthenticated' }, authError: null });
        }
      },

      async login(username, password) {
        set({ authError: null });
        try {
          await api.login({ username, password });
          const user = await api.getMe();
          set({ auth: { kind: 'authenticated', user }, route: 'conversation', authError: null });
          await hydrateAuthenticatedShell();
          return true;
        } catch (error) {
          set({ authError: extractUserErrorMessage(error, 'Invalid username or password.') });
          return false;
        }
      },

      async register(username, displayName, password) {
        set({ authError: null });
        try {
          await api.register({ username, displayName, password });
          const user = await api.getMe();
          set({ auth: { kind: 'authenticated', user }, route: 'conversation', authError: null });
          await hydrateAuthenticatedShell();
          return true;
        } catch (error) {
          set({ authError: extractUserErrorMessage(error, 'Could not create account.') });
          return false;
        }
      },

      async logout() {
        reconciler?.disconnect();
        try {
          await api.logout();
        } catch {
          // clear local session regardless
        }
        set({ ...INITIAL_STATE, auth: { kind: 'unauthenticated' }, isOnline: get().isOnline });
      },

      setRoute(route) {
        set({ route });
        if (route === 'memory') {
          void get().loadMemory();
        } else if (route === 'settings') {
          void get().loadSettings();
        } else if (route === 'work') {
          void get().loadWork();
        } else if (route === 'rooms') {
          void get().loadRooms();
        }
      },

      setOnline(online) {
        set({ isOnline: online });
        if (online && get().activeSessionId !== null) reconciler?.triggerReconnectNow();
      },

      clearNotice: () => set({ notice: null }),
      setNotice: (notice) => set({ notice }),
      openSecondarySurface: (secondarySurface) => set({ secondarySurface }),
      closeSecondarySurface: () => set({ secondarySurface: { kind: 'none' } }),

      async selectSession(sessionId) {
        set({ activeSessionId: sessionId, streaming: null, toolTrace: [], route: 'conversation', notice: null });
        const snap = await api.getSessionSnapshot(sessionId);
        get().applySnapshot(sessionId, snap);
        reconciler?.switchSession(sessionId);
      },

      startNewChat() {
        reconciler?.disconnect();
        set({
          route: 'conversation', activeSessionId: null, messages: [], approvals: [],
          preview: null, budget: null, durableQueue: null, streaming: null, toolTrace: [],
          secondarySurface: { kind: 'none' }, draft: { status: 'idle', text: '' }, notice: null,
        });
      },

      setDraftText(text) {
        if (get().draft.status === 'submitting') return;
        set({ draft: { status: 'idle', text } });
      },

      async submitDraft() {
        const draft = get().draft;
        if (draft.status === 'submitting') return;
        await executeSend(draft.text, generateRequestId());
      },

      async retryDraft() {
        const draft = get().draft;
        if (draft.status !== 'failed') return;
        // INV-WEB-03: Manual retry strictly reuses the exact same requestId.
        await executeSend(draft.text, draft.requestId);
      },

      async stopActiveSession() {
        const sessionId = get().activeSessionId;
        if (sessionId === null) return;
        try {
          await api.stopSession(sessionId);
          set({ streaming: null, notice: { tone: 'info', text: 'Stopped current run.' } });
        } catch (error) {
          set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not stop the active run.') } });
        }
      },

      async refreshApprovals() {
        const sessionId = get().activeSessionId;
        if (sessionId === null) return;
        const res = await api.listApprovals(sessionId);
        set({ approvals: res.approvals });
      },

      async decideApproval(approvalId, decision) {
        const rendered = get().approvals.find((a) => a.approvalId === approvalId);
        if (rendered === undefined) return;
        try {
          await api.decideApproval(approvalId, {
            requestId: generateRequestId(),
            parametersDigest: rendered.parametersDigest,
            decision,
          });
          await get().refreshApprovals();
          set({ notice: { tone: 'info', text: decision === 'approve' ? 'Approval recorded.' : 'Request denied.' } });
        } catch (error) {
          if (isConflictError(error)) await get().refreshApprovals();
          set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Approval decision failed.') } });
        }
      },

      async sendQueueControl(command) {
        const sessionId = get().activeSessionId;
        const queue = get().durableQueue;
        if (sessionId === null || queue === null) return;
        try {
          await api.applyQueueControl(sessionId, {
            requestId: generateRequestId(),
            expectedQueueDigest: queue.queueDigest,
            command,
          });
          const snap = await api.getSessionSnapshot(sessionId);
          get().applySnapshot(sessionId, snap);
          set({ notice: { tone: 'info', text: 'Queue updated.' } });
        } catch (error) {
          if (isConflictError(error)) {
            const snap = await api.getSessionSnapshot(sessionId);
            get().applySnapshot(sessionId, snap);
          }
          set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Queue action could not be applied.') } });
        }
      },

      applySnapshot(sessionId, snapshot) {
        if (get().activeSessionId !== sessionId) return;
        set({
          messages: snapshot.messages,
          approvals: snapshot.approvals,
          preview: snapshot.preview,
          budget: snapshot.budget,
          durableQueue: snapshot.durableQueue ?? null,
        });
      },

      applyDeltaBatch(sessionId, deltas) {
        if (get().activeSessionId !== sessionId || deltas.length === 0) return;
        let current: StreamingTurnBuffer | null = get().streaming;
        for (const d of deltas) {
          if (current === null || current.turnId !== d.turnId) {
            current = { turnId: d.turnId, text: '', thinking: '', statusText: null };
          }
          current =
            d.kind === 'text_delta'
              ? { ...current, text: `${current.text}${d.text}` }
              : { ...current, thinking: `${current.thinking}${d.text}` };
        }
        set({ streaming: current });
      },

      applyStreamEvent(sessionId, event) {
        if (get().activeSessionId !== sessionId) return;
        switch (event.eventType) {
          case 'text_delta':
          case 'thinking_delta':
            get().applyDeltaBatch(sessionId, [{ seq: 0, turnId: event.turnId, kind: event.eventType, text: event.text }]);
            break;
          case 'tool_use_start': {
            const next: ToolTraceItem = { toolCallId: event.toolCallId, toolName: event.toolName, status: 'running', turnId: event.turnId };
            set({ toolTrace: [...get().toolTrace, next] });
            break;
          }
          case 'tool_use_end':
            set({
              toolTrace: get().toolTrace.map((t) =>
                t.toolCallId === event.toolCallId ? { ...t, status: event.isError ? 'error' : 'completed' } : t,
              ),
            });
            break;
          case 'status': {
            const prev = get().streaming;
            set({
              streaming: prev !== null && prev.turnId === event.turnId
                ? { ...prev, statusText: event.statusText }
                : { turnId: event.turnId, text: '', thinking: '', statusText: event.statusText },
            });
            break;
          }
          case 'approval_required':
            void get().refreshApprovals();
            break;
          case 'usage':
            break;
          case 'turn_finished':
            set({ streaming: null });
            void api.getSessionSnapshot(sessionId).then((snap) => get().applySnapshot(sessionId, snap));
            break;
        }
      },

      dispose: () => {
        reconciler?.disconnect();
      },
    };
  });
}

export const defaultApiClient = createApiClient('');
export const defaultAppStore = createAppStore(defaultApiClient);
