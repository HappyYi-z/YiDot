import type {
  DotPolicyView,
  DotPromptsView,
  MemoryKind,
  ProviderApiKind,
  RoomId,
} from '@yidot/protocol';
import {
  extractUserErrorMessage,
  isConflictError,
  type ApiClient,
} from '../api/client.js';
import type { WebAppState } from './types.js';

export interface DomainActionsSlice {
  readonly loadMemory: (searchQuery?: string) => Promise<void>;
  readonly createMemory: (input: { kind: MemoryKind; title: string; content: string }) => Promise<boolean>;
  readonly updateMemory: (memoryId: string, input: { expectedRevision: number; kind: MemoryKind; title: string; content: string }) => Promise<boolean>;
  readonly deleteMemory: (memoryId: string, expectedRevision: number) => Promise<boolean>;
  readonly resolveMemoryConflictKeepServer: () => void;
  readonly resolveMemoryConflictOverwrite: () => Promise<boolean>;
  readonly loadWork: () => Promise<void>;
  readonly createGoal: (input: { objective: string; criteria: string[]; budgetMaxRuns: number }) => Promise<boolean>;
  readonly pauseGoal: (goalId: string, expectedRevision: number) => Promise<void>;
  readonly cancelGoal: (goalId: string, expectedRevision: number) => Promise<void>;
  readonly createSchedule: (input: { kind: 'cron' | 'interval' | 'once'; spec: string; prompt: string }) => Promise<boolean>;
  readonly loadRooms: () => Promise<void>;
  readonly selectRoom: (roomId: RoomId) => Promise<void>;
  readonly createRoom: (name: string, description: string) => Promise<boolean>;
  readonly sendRoomMessage: (content: string) => Promise<boolean>;
  readonly handoffRoomToDot: (targetDotId: string) => Promise<boolean>;
  readonly loadSettings: () => Promise<void>;
  readonly updateDot: (dotId: string, input: { displayName?: string; prompts?: DotPromptsView; policy?: DotPolicyView }) => Promise<boolean>;
  readonly createProvider: (input: { name: string; apiKind: ProviderApiKind; baseUrl: string; defaultModel: string; apiKey: string; isDefault: boolean }) => Promise<boolean>;
}

export function createDomainActions(
  api: ApiClient,
  set: (partial: Partial<WebAppState>) => void,
  get: () => WebAppState & DomainActionsSlice,
): DomainActionsSlice {
  return {
    async loadMemory(searchQuery) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return;
      if (searchQuery !== undefined && searchQuery.trim().length > 0) {
        const hits = await api.searchMemory(wsId, searchQuery.trim());
        set({ memoryItems: hits.hits.map((h) => h.item) });
        return;
      }
      const res = await api.listMemory(wsId);
      set({ memoryItems: res.items });
    },

    async createMemory(input) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        await api.createMemory(wsId, input);
        await get().loadMemory();
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not save memory.') } });
        return false;
      }
    },

    async updateMemory(memoryId, input) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        await api.patchMemory(wsId, memoryId, input);
        set({ memoryConflict: null });
        await get().loadMemory();
        return true;
      } catch (error) {
        if (isConflictError(error, 'REVISION_CONFLICT')) {
          // INV-WEB-05: Keep user's local draft side-by-side with refreshed server version.
          const latest = await api.listMemory(wsId);
          const serverItem = latest.items.find((i) => i.memoryId === memoryId);
          set({
            memoryItems: latest.items,
            ...(serverItem !== undefined
              ? {
                  memoryConflict: {
                    memoryId,
                    localTitle: input.title,
                    localContent: input.content,
                    localKind: input.kind,
                    serverItem,
                  },
                }
              : {}),
            notice: { tone: 'error', text: extractUserErrorMessage(error, 'Memory conflict detected.') },
          });
          return false;
        }
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not update memory.') } });
        return false;
      }
    },

    async deleteMemory(memoryId, expectedRevision) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        await api.deleteMemory(wsId, memoryId, expectedRevision);
        await get().loadMemory();
        return true;
      } catch (error) {
        await get().loadMemory();
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not remove memory.') } });
        return false;
      }
    },

    resolveMemoryConflictKeepServer: () => set({ memoryConflict: null }),

    async resolveMemoryConflictOverwrite() {
      const conflict = get().memoryConflict;
      if (conflict === null) return false;
      return get().updateMemory(conflict.memoryId, {
        expectedRevision: conflict.serverItem.revision,
        kind: conflict.localKind,
        title: conflict.localTitle,
        content: conflict.localContent,
      });
    },

    async loadWork() {
      const [goalsRes, schedulesRes] = await Promise.all([api.listGoals(), api.listSchedules()]);
      set({ goals: goalsRes.goals, schedules: schedulesRes.schedules });
    },

    async createGoal(input) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        await api.createGoal({ workspaceId: wsId, ...input });
        await get().loadWork();
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not create goal.') } });
        return false;
      }
    },

    async pauseGoal(goalId, expectedRevision) {
      try {
        await api.pauseGoal(goalId, expectedRevision);
        await get().loadWork();
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not pause goal.') } });
      }
    },

    async cancelGoal(goalId, expectedRevision) {
      try {
        await api.cancelGoal(goalId, expectedRevision);
        await get().loadWork();
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not cancel goal.') } });
      }
    },

    async createSchedule(input) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        await api.createSchedule({ workspaceId: wsId, ...input });
        await get().loadWork();
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not create schedule.') } });
        return false;
      }
    },

    async loadRooms() {
      const res = await api.listRooms();
      set({ rooms: res.rooms });
      const target = get().activeRoomId ?? res.rooms[0]?.roomId ?? null;
      if (target !== null) await get().selectRoom(target);
    },

    async selectRoom(roomId) {
      const msgs = await api.listRoomMessages(roomId);
      set({ activeRoomId: roomId, roomMessages: msgs.messages });
    },

    async createRoom(name, description) {
      const wsId = get().homeWorkspaceId;
      if (wsId === null) return false;
      try {
        const room = await api.createRoom({ workspaceId: wsId, name, description });
        await get().loadRooms();
        await get().selectRoom(room.roomId);
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not create room.') } });
        return false;
      }
    },

    async sendRoomMessage(content) {
      const roomId = get().activeRoomId;
      if (roomId === null) return false;
      try {
        await api.postRoomMessage(roomId, content);
        await get().selectRoom(roomId);
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not send message.') } });
        return false;
      }
    },

    async handoffRoomToDot(targetDotId) {
      const roomId = get().activeRoomId;
      if (roomId === null) return false;
      try {
        const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
        const hoff = await api.createRoomHandoff(roomId, {
          targetDotId,
          allowedTools: ['memory.search'],
          maxCalls: 5,
          expiresAt,
        });
        set({ notice: { tone: 'info', text: `Handed off to assistant (${hoff.sessionId}).` } });
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not start handoff.') } });
        return false;
      }
    },

    async loadSettings() {
      const [dotsRes, usageRes] = await Promise.all([api.listDots(), api.getUsageSummary()]);
      const auth = get().auth;
      const providers =
        auth.kind === 'authenticated' && auth.user.role === 'admin'
          ? (await api.listProviders()).providers
          : [];
      set({ dots: dotsRes.dots, usage: usageRes, providers });
    },

    async updateDot(dotId, input) {
      try {
        await api.patchDot(dotId, input);
        const dotsRes = await api.listDots();
        set({ dots: dotsRes.dots, notice: { tone: 'info', text: 'Assistant updated.' } });
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not update assistant.') } });
        return false;
      }
    },

    async createProvider(input) {
      try {
        await api.createProvider(input);
        await get().loadSettings();
        set({ notice: { tone: 'info', text: 'Model provider added.' } });
        return true;
      } catch (error) {
        set({ notice: { tone: 'error', text: extractUserErrorMessage(error, 'Could not add provider.') } });
        return false;
      }
    },
  };
}
